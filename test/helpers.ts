import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReportData } from "../src/report/report.ts";

const here = import.meta.dirname;
const repoRoot = join(here, "..");
const cliPath = join(repoRoot, "src", "cli.ts");
const relayMainPath = join(here, "model-relay", "main.ts");

export const PLAN_DECLARED = {
  maxTokens: 64,
  tokensPerUser: 100,
  requestsAtOnce: 2,
  maxRequestBytes: 4096,
  turnGraceCalls: 4,
  turnGraceSeconds: 4,
  providerTimeoutSeconds: 2,
  streamSilenceSeconds: 2,
  keyWaitSeconds: 10,
};

export const PLAN_OPTIONAL = {
  cors: true,
  reports: true,
  actionsOff: true,
  turnGrace: true,
  admittedUsers: true,
  interactions: false,
  tenantLimits: false,
  requestId: true,
};

export interface HelperRunOptions {
  switch?: string | string[];
  variant?: string;
  tokenType?: "keyset" | "shared_secret";
  declared?: Record<string, number>;
  optional?: Record<string, boolean>;
  limits?: Partial<Record<"runSeconds" | "requestSeconds" | "startSeconds" | "recordSeconds" | "toleranceSeconds", number>>;
  records?: Record<string, unknown> | null;
  setupOverrides?: Record<string, unknown>;
  omitArrangements?: string[];
  arrangementOverrides?: Record<string, unknown>;
  relayEnv?: Record<string, string>;
  report?: boolean;
  timeoutMs?: number;
  cliArgs?: string[];
  interruptAfterMs?: number;
}

export interface HelperRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  screen: string;
  report?: ReportData;
  reportText?: string;
  setupPath: string;
  reportPath?: string;
}

function relayEnv(
  base: Record<string, string>,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    ...base,
    ...extra,
  };
}

export async function runConformance(
  options: HelperRunOptions = {},
): Promise<HelperRunResult> {
  const dir = mkdtempSync(join(tmpdir(), "rc-helper-"));
  const setupPath = join(dir, "setup.json");
  const reportPath = options.report === false ? undefined : join(dir, "report.json");
  const tokenType = options.tokenType ?? "keyset";
  const switches = Array.isArray(options.switch)
    ? options.switch.join(",")
    : (options.switch ?? "");
  const declared = { ...PLAN_DECLARED, ...(options.declared ?? {}) };
  const baseEnv: Record<string, string> = {
    AUTH_MODE: tokenType === "shared_secret" ? "shared_secret" : "jwks",
    JWKS_URL: "{jwksUrl}",
    SHARED_SECRET: "{sharedSecret}",
    JWT_ISSUER: "{issuer}",
    JWT_AUDIENCE: "{audience}",
    UPSTREAM_BASE_URL: "{providerUrl}",
    PROVIDER_API_KEY: "{providerKey}",
    MODEL: "relay-conformance",
    PORT: "{port}",
    BASE_PATH: "/x/v1",
    LIMIT_TOKENS: String(declared.tokensPerUser),
    MAX_OUTPUT_TOKENS: String(declared.maxTokens),
    MAX_REQUEST_BYTES: String(declared.maxRequestBytes),
    MAX_CONCURRENT_PER_USER: String(declared.requestsAtOnce),
    TURN_GRACE_CALLS: String(declared.turnGraceCalls),
    TURN_GRACE_SECONDS: String(declared.turnGraceSeconds),
    UPSTREAM_TIMEOUT_SECONDS: String(declared.providerTimeoutSeconds),
    STREAM_IDLE_TIMEOUT_SECONDS: String(declared.streamSilenceSeconds),
    KEY_WAIT_SECONDS: String(declared.keyWaitSeconds),
    CORS_ALLOWED_ORIGINS: "{origin}",
    ACTIONS_OFF: "pay",
    SWITCH: switches,
  };
  if (options.variant !== undefined) baseEnv.VARIANT = options.variant;
  if (options.relayEnv !== undefined) Object.assign(baseEnv, options.relayEnv);

  const arrangement = (extraEnv: Record<string, string> = {}) => ({
    command: process.execPath,
    args: [relayMainPath],
    env: relayEnv(baseEnv, extraEnv),
    baseUrl: "http://127.0.0.1:{port}/x/v1",
  });

  const optional: Record<string, boolean> = {
    ...PLAN_OPTIONAL,
    tenantLimits: true,
    interactions: true,
    ...(options.optional ?? {}),
  };
  const arrangements: Record<string, unknown> = {
    main: arrangement(),
    switched_off: arrangement({ KILL_SWITCH: "on" }),
    admitted_users: arrangement({ ALLOWLIST: "{admittedUser}" }),
    silent_keys: arrangement({ JWKS_URL: "{silentJwksUrl}" }),
    tenant_at_limit: arrangement({ TENANT_AT_LIMIT: "on" }),
    messages_on: arrangement({ LOG_MESSAGES: "on", MAX_REQUEST_BYTES: "32768" }),
    action_content_on: arrangement({ LOG_ACTION_CONTENT: "on" }),
  };
  for (const name of options.omitArrangements ?? []) delete arrangements[name];
  if (options.arrangementOverrides !== undefined) {
    Object.assign(arrangements, options.arrangementOverrides);
  }
  const passedOptional = options.optional ?? {};
  if (
    passedOptional.recordedMessages === undefined &&
    arrangements.messages_on !== undefined
  ) {
    optional.recordedMessages = true;
  }
  if (
    passedOptional.recordedActionContent === undefined &&
    arrangements.action_content_on !== undefined &&
    optional.reports === true
  ) {
    optional.recordedActionContent = true;
  }
  const raw: Record<string, unknown> = {
    arrangements,
    tokens: { type: tokenType },
    declared,
    optional,
    limits: {
      runSeconds: 60,
      requestSeconds: 5,
      startSeconds: 10,
      recordSeconds: 3,
      toleranceSeconds: 2,
      ...(options.limits ?? {}),
    },
  };
  if (options.records === null) {
    // leave records out
  } else if (options.records !== undefined) {
    raw.records = options.records;
  } else {
    raw.records = { from: "stdout", interactionField: "interaction" };
  }
  if (options.setupOverrides !== undefined) {
    Object.assign(raw, options.setupOverrides);
  }
  writeFileSync(setupPath, JSON.stringify(raw, null, 2));

  const args = ["full", setupPath];
  if (reportPath !== undefined) args.push("--report", reportPath);
  if (options.cliArgs !== undefined) args.push(...options.cliArgs);

  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const timeoutMs = options.timeoutMs ?? 90_000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
  }, timeoutMs);
  timer.unref?.();
  let interruptTimer: NodeJS.Timeout | undefined;
  if (options.interruptAfterMs !== undefined) {
    interruptTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGINT");
      }
    }, options.interruptAfterMs);
    interruptTimer.unref?.();
  }

  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once("close", (code, signal) => resolve({ code, signal }));
    },
  );
  clearTimeout(timer);
  if (interruptTimer) clearTimeout(interruptTimer);
  if (timedOut && stderr.length === 0) stderr = "helper timeout\n";

  let report: ReportData | undefined;
  let reportText: string | undefined;
  if (reportPath !== undefined && existsSync(reportPath)) {
    try {
      reportText = readFileSync(reportPath, "utf8");
      report = JSON.parse(reportText) as ReportData;
    } catch {
      report = undefined;
    }
  }
  rmSync(dir, { recursive: true, force: true });
  return {
    exitCode: result.code,
    signal: result.signal,
    stdout,
    stderr,
    screen: stdout + stderr,
    report,
    reportText,
    setupPath,
    reportPath,
  };
}
