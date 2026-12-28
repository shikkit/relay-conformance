import { randomBytes } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import {
  CHECKS,
  RelayFailure,
  type CheckContext,
  type CheckDefinition,
  type Need,
  type Outcome,
  type TokenFactory,
  type NotOfferedProbe,
} from "./checks/list.ts";
import { FakeProvider } from "./provider/fake.ts";
import { HttpClient, Ledger, type HttpResult, type RequestOptions } from "./http/client.ts";
import { describeResponse, isChatPath } from "./checks/common.ts";
import {
  QUICK_BUDGET_REASON,
  QUICK_REQUEST_TIMEOUT_MS,
  QUICK_RUN_LIMIT_MS,
  QUICK_SAVED_REASON,
  alterTokenNotLast,
  authQuickOutcome,
  errorsNoSecretsQuickOutcome,
  errorsShapeQuickOutcome,
  normalizeQuickBaseUrl,
  notAToken,
  offeredQuickOutcome,
  quickHeaderAllowOrigin,
  quickChatBody,
  replyJsonQuickOutcome,
  replyStreamQuickOutcome,
  unknownOrigin,
} from "./checks/quick.ts";
import { KeyServers } from "./keys/server.ts";
import { bearerValue, createToken, generateKeyMaterial } from "./keys/tokens.ts";
import {
  resolveArrangement,
  type PlaceholderValues,
  type ResolvedArrangement,
  type Setup,
} from "./setup/load.ts";
import { startChildProcess, stopAllChildren, type ChildAttempt, type ChildProcessHandle } from "./setup/processes.ts";
import { reservePort, type PortLease } from "./setup/ports.ts";
import { FileRecordSource, RecordStore } from "./setup/records.ts";
import { registerSecret, resetSecrets } from "./report/output.ts";
import {
  buildReport,
  computeFullVerdict,
  computeQuickVerdict,
  formatReport,
  sanitizeQuickReport,
  sanitizeQuickScreen,
  toReportResult,
  type CheckRun,
  type ReportData,
} from "./report/report.ts";

export interface RunOptions {
  setup: Setup;
  checks?: CheckDefinition[];
  signal?: AbortSignal;
  now?: () => number;
}

export interface FullRunResult {
  report: ReportData;
  screen: string;
  exitCode: number;
  runs: CheckRun[];
}

const POOL_SIZE = 8;

function urlHost(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freshUser(): string {
  return `user-${randomBytes(6).toString("hex")}`;
}

const ARRANGEMENT_NEEDS: Partial<Record<Need, string>> = {
  switched_off: "switched_off",
  admitted_users: "admitted_users",
  silent_keys: "silent_keys",
  tenant_at_limit: "tenant_at_limit",
  messages_on: "messages_on",
  action_content_on: "action_content_on",
};

const DECLARED_NEEDS: Need[] = [
  "maxTokens",
  "tokensPerUser",
  "requestsAtOnce",
  "maxRequestBytes",
  "turnGraceCalls",
  "turnGraceSeconds",
  "providerTimeoutSeconds",
  "streamSilenceSeconds",
  "keyWaitSeconds",
];

export async function runFull(options: RunOptions): Promise<FullRunResult> {
  const { setup } = options;
  resetSecrets();
  const startedAtMs = (options.now ?? Date.now)();
  const controller = new AbortController();
  const activeChecks = (options.checks ?? CHECKS).filter((check) =>
    check.levels.includes("full"),
  );

  let stopReason: string | undefined;
  let firstStepFailed = false;

  const onInterrupt = (): void => {
    if (stopReason === undefined) stopReason = "interrupted";
    controller.abort();
  };
  const onExternalAbort = (): void => onInterrupt();
  if (options.signal) {
    if (options.signal.aborted) onInterrupt();
    else options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onInterrupt);

  const limitTimer = setTimeout(() => {
    if (stopReason === undefined) {
      stopReason = `run time limit reached (${setup.limits.runSeconds} s)`;
    }
    controller.abort();
  }, Math.max(0, setup.limits.runSeconds * 1000));
  limitTimer.unref?.();

  const fake = new FakeProvider({
    host: setup.listen.host,
    port: setup.listen.providerPort,
  });
  const providerKey = `pk-${randomBytes(16).toString("hex")}`;
  registerSecret(providerKey);
  const keyMaterial = generateKeyMaterial(setup.tokens);
  const keyServers = new KeyServers({
    host: setup.listen.host,
    advertiseHost: setup.listen.advertiseHost,
    keysPort: setup.listen.keysPort,
    silentKeysPort: setup.listen.silentKeysPort,
    keys: keyMaterial,
  });
  const recordStore = new RecordStore();
  let fileSource: FileRecordSource | undefined;
  const portLeases: PortLease[] = [];
  const handleByArrangement = new Map<string, ChildProcessHandle>();
  const clients: Record<string, HttpClient> = {};
  const startedArrangements = new Set<string>();
  const arrangementErrors = new Map<string, string>();
  const ledger = new Ledger();
  const tokens: TokenFactory = {
    create: (tokenOptions) => createToken(keyMaterial, tokenOptions),
    bearer: bearerValue,
  };

  const runByCheck = new Map<CheckDefinition, Outcome>();
  let halted = false;
  let finishing = false;
  const exitMessage = (name: string, code: number | null | undefined): string =>
    `the "${name}" arrangement exited during the run${typeof code === "number" ? ` (code ${code})` : ""}`;
  const noteChildExit = (name: string, code: number | null): void => {
    if (finishing || controller.signal.aborted) return;
    if (stopReason === undefined) stopReason = exitMessage(name, code);
    controller.abort();
  };
  const assertArrangementRunning = (name: string): void => {
    const handle = handleByArrangement.get(name);
    if (!handle || handle.running) return;
    const observed = exitMessage(name, handle.exitCode);
    if (stopReason === undefined) stopReason = observed;
    halted = true;
    controller.abort();
    throw new RelayFailure(
      `the "${name}" arrangement stays running during the run`,
      observed,
    );
  };
  const guardClient = (name: string, client: HttpClient): void => {
    const original = client.request.bind(client);
    client.request = async (options?: RequestOptions): Promise<HttpResult> => {
      if (halted) {
        throw new RelayFailure(
          "the run stops sending requests",
          stopReason ?? "the run was stopped",
        );
      }
      assertArrangementRunning(name);
      const res = await original(options);
      assertArrangementRunning(name);
      const exchange = res.exchange;
      if (
        name !== "main" &&
        !halted &&
        res.status === 200 &&
        exchange.sent.method === "POST" &&
        isChatPath(exchange.sent.path) &&
        exchange.sent.marker !== undefined &&
        fake.getCall(exchange.sent.marker) === undefined
      ) {
        halted = true;
        if (stopReason === undefined) {
          stopReason =
            `the "${name}" arrangement answered a chat request with 200 but the suite's provider did not receive it; ` +
            `the "${name}" arrangement may be connected to a real, paid model`;
        }
        controller.abort();
        throw new RelayFailure(
          `the suite's provider receives the "${name}" arrangement's chat request`,
          `no provider call carried the marker; the "${name}" arrangement may be connected to a real, paid model`,
        );
      }
      return res;
    };
  };

  try {
    if (!controller.signal.aborted) {
      await fake.start();
      await keyServers.start();
    }

    const advertiseHost = urlHost(setup.listen.advertiseHost);
    const baseValues: Omit<PlaceholderValues, "port"> = {
      providerUrl: `http://${advertiseHost}:${fake.port}/v1`,
      providerKey,
      jwksUrl: keyServers.jwksUrl,
      silentJwksUrl: keyServers.silentJwksUrl,
      issuer: setup.tokens.issuer,
      audience: setup.tokens.audience,
      sharedSecret: keyMaterial.sharedSecret,
      origin: setup.origin,
      admittedUser: setup.admittedUser,
    };

    if (setup.records?.from === "file" && setup.records.path !== undefined) {
      const rawPath = setup.records.path;
      const path = isAbsolute(rawPath) ? rawPath : resolve(setup.dir, rawPath);
      fileSource = new FileRecordSource(recordStore, "file", path, 20);
      fileSource.start();
    }

    const resolveFor = async (
      name: string,
    ): Promise<{ resolved: ResolvedArrangement; lease?: PortLease }> => {
      const arrangement = setup.arrangements[name];
      if (!arrangement) throw new Error(`unknown arrangement "${name}"`);
      if (arrangement.urlOnly) {
        return {
          resolved: resolveArrangement(setup, name, { ...baseValues, port: 0 }),
        };
      }
      const lease = await reservePort(setup.listen.host);
      portLeases.push(lease);
      try {
        return {
          resolved: resolveArrangement(setup, name, { ...baseValues, port: lease.port }),
          lease,
        };
      } catch (err) {
        lease.release();
        throw err;
      }
    };

    const startArrangement = async (name: string): Promise<void> => {
      let current = await resolveFor(name);
      const attemptOf = (resolved: ResolvedArrangement): ChildAttempt => {
        if (resolved.command === undefined) {
          throw new Error(`arrangement "${name}" has no command`);
        }
        return {
          command: resolved.command,
          args: resolved.args,
          env: resolved.env,
          cwd: resolved.cwd,
          baseUrl: resolved.baseUrl,
        };
      };
      if (!current.resolved.urlOnly && current.resolved.command !== undefined) {
        const first = attemptOf(current.resolved);
        const restart = async (): Promise<ChildAttempt> => {
          current.lease?.release();
          current = await resolveFor(name);
          return attemptOf(current.resolved);
        };
        const handle = await startChildProcess({
          name,
          ...first,
          startSeconds: setup.limits.startSeconds,
          signal: controller.signal,
          restart,
          ...(setup.records?.from === "stdout"
            ? { onStdout: (chunk: Buffer | string) => recordStore.ingestChunk(name, chunk) }
            : {}),
        });
        handleByArrangement.set(name, handle);
        void handle.exited.then((code) => noteChildExit(name, code));
      }
      const client = new HttpClient({
        baseUrl: current.resolved.baseUrl,
        deadlineMs: setup.limits.requestSeconds * 1000,
        ledger,
      });
      guardClient(name, client);
      clients[name] = client;
      startedArrangements.add(name);
    };

    const needStatus = (
      need: Need,
    ): { available: boolean; notOffered?: boolean; reason?: string } => {
      if (need === "keyset") {
        if (setup.tokens.type !== "keyset") {
          return { available: false, notOffered: true, reason: "keyset is not used" };
        }
        return { available: true };
      }
      if (need === "records") {
        if (setup.records === undefined) {
          return { available: false, reason: 'need "records" is not configured in the setup' };
        }
        return { available: true };
      }
      if (need === "interactionField") {
        if (setup.records?.interactionField === undefined) {
          return {
            available: false,
            reason: 'need "interactionField" is not configured in the setup',
          };
        }
        return { available: true };
      }
      const arrangementName = ARRANGEMENT_NEEDS[need];
      if (arrangementName !== undefined) {
        if (arrangementName === "admitted_users" && setup.optional.admittedUsers === false) {
          return {
            available: false,
            notOffered: true,
            reason: 'optional feature "admittedUsers" is not offered',
          };
        }
        if (!startedArrangements.has(arrangementName)) {
          const detail = arrangementErrors.get(arrangementName);
          return {
            available: false,
            reason: detail
              ? `need "${need}" is not available: ${detail}`
              : `need "${need}" arrangement is not configured`,
          };
        }
        return { available: true };
      }
      if (DECLARED_NEEDS.includes(need)) {
        const value = (setup.declared as Record<string, unknown>)[need];
        if (value === undefined) {
          return { available: false, reason: `need "${need}" is not declared in the setup` };
        }
        return { available: true };
      }
      return { available: false, reason: `need "${need}" is not available` };
    };

    const makeContext = (arrangement: string): CheckContext => {
      const client = clients[arrangement];
      if (!client) throw new Error(`arrangement "${arrangement}" is not started`);
      return {
        setup,
        arrangement,
        baseUrl: client.baseUrl,
        client,
        clients,
        fake,
        keys: keyServers,
        keyMaterial,
        tokens,
        records: recordStore,
        ledger,
        declared: setup.declared,
        limits: setup.limits,
        origin: setup.origin,
        admittedUser: setup.admittedUser,
        providerKey,
        user: freshUser(),
        newUser: freshUser,
        signal: controller.signal,
      };
    };

    const abortedOutcome = (): Outcome => ({
      result: "not_checked",
      reason: stopReason ?? "the run was interrupted",
    });

    const raceAbort = <T>(promise: Promise<T>): Promise<{ aborted: true } | { value: T }> => {
      return new Promise((resolve, reject) => {
        if (controller.signal.aborted) {
          promise.catch(() => undefined);
          resolve({ aborted: true });
          return;
        }
        let settled = false;
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          promise.catch(() => undefined);
          resolve({ aborted: true });
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (value) => {
            if (settled) return;
            settled = true;
            controller.signal.removeEventListener("abort", onAbort);
            resolve({ value });
          },
          (err) => {
            if (settled) return;
            settled = true;
            controller.signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    };

    const outcomeFromError = (err: unknown): Outcome => {
      if (err instanceof RelayFailure) {
        return { result: "failed", expected: err.expected, observed: err.observed };
      }
      const message = err instanceof Error ? err.message : String(err);
      return { result: "not_checked", reason: `suite error: ${message}` };
    };

    const missingNeedOutcome = (check: CheckDefinition): Outcome | undefined => {
      let missingNeed: string | undefined;
      for (const need of check.needs ?? []) {
        const status = needStatus(need);
        if (!status.available) {
          if (status.notOffered) return { result: "not_offered" };
          if (missingNeed === undefined) {
            missingNeed = status.reason ?? `need "${need}" is not available`;
          }
        }
      }
      return missingNeed !== undefined
        ? { result: "not_checked", reason: missingNeed }
        : undefined;
    };

    const probeNeedOutcome = (check: CheckDefinition): Outcome | undefined => {
      for (const need of check.notOfferedNeeds ?? []) {
        if (!needStatus(need).available) return { result: "not_offered" };
      }
      return undefined;
    };

    const runCheck = async (check: CheckDefinition): Promise<Outcome> => {
      if (controller.signal.aborted) return abortedOutcome();

      if (check.optional !== undefined) {
        const declared = setup.optional[check.optional];
        if (declared === undefined) {
          return {
            result: "not_checked",
            reason: `optional feature "${check.optional}" is not declared in the setup`,
          };
        }
        if (declared === false) {
          if (!check.notOffered) return { result: "not_offered" };
          const probeUnavailable = probeNeedOutcome(check);
          if (probeUnavailable !== undefined) return probeUnavailable;
          if (!clients.main) return abortedOutcome();
          try {
            const probe = await raceAbort(
              Promise.resolve(check.notOffered(makeContext("main"))),
            );
            if ("aborted" in probe) return abortedOutcome();
            const result: NotOfferedProbe = probe.value;
            if (result.offered) {
              return {
                result: "failed",
                expected: `feature "${check.optional}" is not offered`,
                observed: result.observed ?? "the feature answered",
              };
            }
            return { result: "not_offered" };
          } catch (err) {
            return outcomeFromError(err);
          }
        }
      }

      const unmet = missingNeedOutcome(check);
      if (unmet !== undefined) return unmet;

      if (!clients.main) {
        return {
          result: "not_checked",
          reason: "the main arrangement did not start",
        };
      }
      try {
        const context = makeContext("main");
        const raced = await raceAbort(Promise.resolve(check.run(context)));
        if ("aborted" in raced) return abortedOutcome();
        return raced.value;
      } catch (err) {
        return outcomeFromError(err);
      }
    };

    let mainStarted = false;
    if (!controller.signal.aborted) {
      try {
        await startArrangement("main");
        mainStarted = true;
      } catch (err) {
        arrangementErrors.set("main", err instanceof Error ? err.message : String(err));
      }
    }

    const firstChecks = activeChecks.filter((check) => check.stage === "first");
    const laterChecks = activeChecks.filter(
      (check) => check.stage === "parallel" || check.stage === "final",
    );

    if (!mainStarted) {
      if (controller.signal.aborted) {
        for (const check of activeChecks) {
          runByCheck.set(check, abortedOutcome());
        }
      } else {
        const message = arrangementErrors.get("main") ?? "the main arrangement did not start";
        for (const check of firstChecks) {
          runByCheck.set(check, {
            result: "failed",
            expected: "the relay starts and answers",
            observed: message,
          });
        }
        stopReason = `the first step failed: ${message}; the relay may be connected to a real, paid model`;
        firstStepFailed = true;
        for (const check of laterChecks) {
          runByCheck.set(check, {
            result: "not_checked",
            reason: "the first step did not pass, so no other request was sent",
          });
        }
      }
    } else {
      let firstPassed = true;
      for (const check of firstChecks) {
        const outcome = await runCheck(check);
        runByCheck.set(check, outcome);
        if (outcome.result !== "passed") {
          firstPassed = false;
          if (!controller.signal.aborted) firstStepFailed = true;
          break;
        }
      }
      if (!firstPassed) {
        if (controller.signal.aborted) {
          const reason = stopReason ?? "the run was interrupted";
          for (const check of activeChecks) {
            if (!runByCheck.has(check)) {
              runByCheck.set(check, { result: "not_checked", reason });
            }
          }
        } else {
          stopReason =
            stopReason ??
            "the first step failed: the relay may be connected to a real, paid model; nothing more was sent";
          for (const check of activeChecks) {
            if (!runByCheck.has(check)) {
              runByCheck.set(check, {
                result: "not_checked",
                reason: "the first step did not pass, so no other request was sent",
              });
            }
          }
        }
      } else {
        for (const name of Object.keys(setup.arrangements)) {
          if (name === "main") continue;
          if (controller.signal.aborted) break;
          try {
            await startArrangement(name);
          } catch (err) {
            arrangementErrors.set(name, err instanceof Error ? err.message : String(err));
          }
        }

        const parallelChecks = laterChecks.filter((check) => check.stage === "parallel");
        const finalChecks = laterChecks.filter((check) => check.stage === "final");

        let nextIndex = 0;
        const worker = async (): Promise<void> => {
          for (;;) {
            const index = nextIndex++;
            if (index >= parallelChecks.length) return;
            const check = parallelChecks[index];
            const outcome = await runCheck(check);
            runByCheck.set(check, outcome);
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(POOL_SIZE, parallelChecks.length) }, () => worker()),
        );
        for (const check of finalChecks) {
          const outcome = await runCheck(check);
          runByCheck.set(check, outcome);
        }
        for (const check of activeChecks) {
          if (!runByCheck.has(check)) runByCheck.set(check, abortedOutcome());
        }
      }
    }

    for (const check of activeChecks) {
      if (!runByCheck.has(check)) {
        runByCheck.set(check, {
          result: "not_checked",
          reason: firstStepFailed
            ? "the first step did not pass, so no other request was sent"
            : (stopReason ?? "the rule was not reached"),
        });
      }
    }

    const runs: CheckRun[] = activeChecks.map((check) => ({
      check,
      outcome: runByCheck.get(check) ?? abortedOutcome(),
    }));
    const completed = stopReason === undefined && !controller.signal.aborted && !firstStepFailed;
    const verdict = computeFullVerdict(runs, setup, {
      completed,
      stopReason,
      firstStepFailed,
    });
    const endedAtMs = (options.now ?? Date.now)();
    const report = buildReport({
      level: "full",
      startedAtMs,
      durationMs: endedAtMs - startedAtMs,
      verdict: verdict.verdict,
      reasons: verdict.reasons,
      results: runs.map((run) => toReportResult(run.check, run.outcome)),
    });
    const screen = formatReport(report);
    return { report, screen, exitCode: verdict.exitCode, runs };
  } finally {
    finishing = true;
    clearTimeout(limitTimer);
    if (options.signal) options.signal.removeEventListener("abort", onExternalAbort);
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onInterrupt);
    fileSource?.close();
    await sleep(0);
    await Promise.allSettled([
      stopAllChildren(),
      fake.close(),
      keyServers.close(),
    ]);
    for (const lease of portLeases) lease.release();
  }
}

export interface QuickRunOptions {
  baseUrl: string;
  token: string;
  requestTimeoutMs?: number;
  runTimeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
}

export interface QuickRunResult {
  report: ReportData;
  screen: string;
  exitCode: number;
}

export async function runQuick(options: QuickRunOptions): Promise<QuickRunResult> {
  const baseUrl = normalizeQuickBaseUrl(options.baseUrl);
  resetSecrets();
  registerSecret(options.token);
  const requestTimeoutMs = options.requestTimeoutMs ?? QUICK_REQUEST_TIMEOUT_MS;
  const runTimeoutMs = options.runTimeoutMs ?? QUICK_RUN_LIMIT_MS;
  const startedAtMs = (options.now ?? Date.now)();
  const controller = new AbortController();
  let stopReason: string | undefined;
  const onInterrupt = (): void => {
    if (stopReason === undefined) stopReason = "interrupted";
    controller.abort();
  };
  const onExternalAbort = (): void => onInterrupt();
  if (options.signal) {
    if (options.signal.aborted) onInterrupt();
    else options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onInterrupt);
  const limitTimer = setTimeout(() => {
    if (stopReason === undefined) {
      stopReason = `run time limit reached (${runTimeoutMs / 1000} s)`;
    }
    controller.abort();
  }, Math.max(0, runTimeoutMs));
  limitTimer.unref?.();

  const ledger = new Ledger();
  const client = new HttpClient({ baseUrl, deadlineMs: requestTimeoutMs, ledger });
  const outcomes = new Map<string, Outcome>();
  const stoppedOutcome = (): Outcome => ({
    result: "not_checked",
    reason: stopReason ?? "the run was interrupted",
  });
  let reachedModel = 0;
  let answeredAny = false;

  const markAnswer = (res: HttpResult): void => {
    if (res.status !== undefined) answeredAny = true;
  };

  type ChatSend =
    | { ok: true; res: HttpResult }
    | { ok: false; outcome: Outcome };

  const sendChat = async (
    extra: Record<string, unknown> = {},
    chatOptions: { token?: string | null; origin?: string } = {},
  ): Promise<ChatSend> => {
    if (controller.signal.aborted) return { ok: false, outcome: stoppedOutcome() };
    if (reachedModel >= 2) {
      return { ok: false, outcome: { result: "not_checked", reason: QUICK_BUDGET_REASON } };
    }
    const res = await client.chat(quickChatBody(extra), {
      token: chatOptions.token ?? null,
      ...(chatOptions.origin !== undefined ? { origin: chatOptions.origin } : {}),
      signal: controller.signal,
    });
    if (controller.signal.aborted) return { ok: false, outcome: stoppedOutcome() };
    markAnswer(res);
    if (res.status !== 401) reachedModel += 1;
    return { ok: true, res };
  };

  try {
    if (!controller.signal.aborted) {
      const sent = await sendChat({}, { token: null });
      outcomes.set(
        "auth.missing-token",
        sent.ok ? authQuickOutcome(sent.res) : sent.outcome,
      );
    }
    if (!controller.signal.aborted) {
      const sent = await sendChat({}, { token: notAToken() });
      outcomes.set(
        "auth.not-a-token",
        sent.ok ? authQuickOutcome(sent.res) : sent.outcome,
      );
    }
    if (!controller.signal.aborted) {
      const wrong = alterTokenNotLast(options.token);
      registerSecret(wrong);
      const sent = await sendChat({}, { token: wrong });
      outcomes.set(
        "auth.wrong-signature",
        sent.ok ? authQuickOutcome(sent.res) : sent.outcome,
      );
    }

    if (!controller.signal.aborted) {
      const origin = unknownOrigin();
      const preflight = await client.request({
        method: "OPTIONS",
        path: "/chat/completions",
        headers: {
          Origin: origin,
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization, content-type",
        },
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        // Pending rules become not_checked with the stop reason below.
      } else {
        markAnswer(preflight);
        const preAllow = quickHeaderAllowOrigin(preflight);
        if (preflight.status === undefined) {
          outcomes.set("cors.other-origin", {
            result: "failed",
            expected: "no Access-Control-Allow-Origin names the other origin",
            observed: describeResponse(preflight),
          });
        } else if (preAllow === origin) {
          outcomes.set("cors.other-origin", {
            result: "failed",
            expected: "no Access-Control-Allow-Origin names the other origin",
            observed: "the preflight allowed the other origin",
          });
        } else {
          const sent = await sendChat({}, { token: null, origin });
          if (!sent.ok) {
            outcomes.set("cors.other-origin", sent.outcome);
          } else {
            const allow = quickHeaderAllowOrigin(sent.res);
            if (allow === origin) {
              outcomes.set("cors.other-origin", {
                result: "failed",
                expected: "no Access-Control-Allow-Origin names the other origin",
                observed: "the response allowed the other origin",
              });
            } else {
              outcomes.set("cors.other-origin", { result: "passed" });
            }
          }
        }
      }
    }

    if (!controller.signal.aborted) {
      const res = await client.request({
        method: "POST",
        path: "/events",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ events: [] }),
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        markAnswer(res);
        outcomes.set("reports.offered", offeredQuickOutcome(res, "reports"));
      }
    }

    if (!controller.signal.aborted) {
      const res = await client.request({
        method: "GET",
        path: "/allowances",
        signal: controller.signal,
      });
      if (!controller.signal.aborted) {
        markAnswer(res);
        outcomes.set("actions-off.offered", offeredQuickOutcome(res, "actions-off"));
      }
    }

    if (!controller.signal.aborted) {
      const sent = await sendChat({}, { token: options.token });
      outcomes.set(
        "reply.json",
        sent.ok ? replyJsonQuickOutcome(sent.res) : sent.outcome,
      );
    }

    if (!controller.signal.aborted) {
      const sent = await sendChat({ stream: true }, { token: options.token });
      outcomes.set(
        "reply.stream",
        sent.ok ? replyStreamQuickOutcome(sent.res) : sent.outcome,
      );
    }

    if (!controller.signal.aborted) {
      outcomes.set("errors.shape", errorsShapeQuickOutcome(ledger));
      outcomes.set("errors.no-secrets", errorsNoSecretsQuickOutcome(ledger));
    }

    const completed = !controller.signal.aborted && stopReason === undefined;
    const runs: CheckRun[] = CHECKS.map((check) => {
      if (!check.levels.includes("quick")) {
        return {
          check,
          outcome: { result: "not_checked", reason: QUICK_SAVED_REASON },
        };
      }
      const outcome =
        outcomes.get(check.id) ??
        (stopReason !== undefined
          ? { result: "not_checked", reason: stopReason }
          : { result: "not_checked", reason: "the rule was not reached" });
      return { check, outcome };
    });
    const verdict = computeQuickVerdict(runs, {
      completed,
      stopReason,
      noAnswerAtAll: !answeredAny,
    });
    const endedAtMs = (options.now ?? Date.now)();
    const rawReport = buildReport({
      level: "quick",
      startedAtMs,
      durationMs: endedAtMs - startedAtMs,
      verdict: verdict.verdict,
      reasons: verdict.reasons,
      results: runs.map((run) => toReportResult(run.check, run.outcome)),
    });
    const report = sanitizeQuickReport(rawReport);
    const screen = sanitizeQuickScreen(formatReport(report));
    return { report, screen, exitCode: verdict.exitCode };
  } finally {
    clearTimeout(limitTimer);
    if (options.signal) options.signal.removeEventListener("abort", onExternalAbort);
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onInterrupt);
  }
}
