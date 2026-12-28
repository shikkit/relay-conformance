import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKS } from "../src/checks/list.ts";
import { runQuick } from "../src/run.ts";
import { FakeProvider } from "../src/provider/fake.ts";
import type { ReportData } from "../src/report/report.ts";

const repoRoot = join(import.meta.dirname, "..");
const cliPath = join(repoRoot, "src", "cli.ts");
const relayMainPath = join(repoRoot, "test", "model-relay", "main.ts");

function makeSecret(): string {
  return randomBytes(32).toString("base64url");
}

function signToken(secret: string, userId = "quick-user"): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      iss: "https://relay-conformance.invalid",
      aud: "relay-conformance",
      iat: now,
      exp: now + 300,
      sub: userId,
    }),
  ).toString("base64url");
  const signature = createHmac("sha256", Buffer.from(secret, "base64url"))
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function tokenWindows(token: string): string[] {
  const out: string[] = [];
  if (token.length < 16) return out;
  for (let i = 0; i + 16 <= token.length; i++) out.push(token.slice(i, i + 16));
  return out;
}

function assertNoConformant(screen: string, report?: ReportData): void {
  for (const line of screen.split("\n")) {
    assert.ok(!/conformant/i.test(line), `screen line contains conformant: ${line}`);
  }
  if (report) {
    assert.ok(
      !JSON.stringify(report).toLowerCase().includes("conformant"),
      "report contains conformant",
    );
  }
}

function assertFullOnlyRulesNotChecked(report: ReportData): void {
  for (const check of CHECKS) {
    if (check.levels.includes("quick")) continue;
    const item = report.results.find((entry) => entry.id === check.id);
    assert.ok(item, `missing result for ${check.id}`);
    assert.equal(item.result, "not_checked", `${check.id} should be not_checked`);
    assert.match(item.reason, /needs the full level/, `${check.id}: ${item.reason}`);
  }
}

interface RequestLog {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface TestServer {
  port: number;
  baseUrl: string;
  requests: RequestLog[];
  close(): Promise<void>;
}

async function startTestServer(
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: string,
    requests: RequestLog[],
  ) => void | Promise<void>,
): Promise<TestServer> {
  const requests: RequestLog[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry: RequestLog = {
        method: req.method ?? "GET",
        path: (req.url ?? "/").split("?")[0],
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(entry);
      void Promise.resolve(handler(req, res, entry.body, requests)).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        if (!res.writableEnded) res.end();
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function sendErrorJson(
  res: http.ServerResponse,
  status: number,
  code: string,
  message = "refused",
): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { code, type: "test", message } }));
}

function sendJsonReply(res: http.ServerResponse): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      id: "chatcmpl-quick",
      object: "chat.completion",
      created: 1,
      model: "relay-conformance",
      choices: [
        { index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  );
}

function sendSseReply(res: http.ServerResponse, includeUsage = true): void {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const chunk = (payload: Record<string, unknown>): void => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  chunk({
    id: "chatcmpl-quick",
    object: "chat.completion.chunk",
    created: 1,
    model: "relay-conformance",
    choices: [{ index: 0, delta: { content: "hello" }, finish_reason: null }],
  });
  chunk({
    id: "chatcmpl-quick",
    object: "chat.completion.chunk",
    created: 1,
    model: "relay-conformance",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  });
  if (includeUsage) {
    chunk({
      id: "chatcmpl-quick",
      object: "chat.completion.chunk",
      created: 1,
      model: "relay-conformance",
      choices: [],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }
  res.write("data: [DONE]\n\n");
  res.end();
}

function waitForExit(child: ReturnType<typeof spawn>): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once("close", (code) => resolve(code));
  });
}

interface ModelRelayOptions {
  secret: string;
  switches?: string[];
  relayEnv?: Record<string, string>;
  upstreamUrl?: string;
}

async function startModelRelay(options: ModelRelayOptions): Promise<{
  url: string;
  fake?: FakeProvider;
  close(): Promise<void>;
}> {
  const fake = options.upstreamUrl === undefined ? new FakeProvider({ host: "127.0.0.1", port: 0 }) : undefined;
  if (fake) await fake.start();
  const upstreamUrl = options.upstreamUrl ?? `${fake!.url}/v1`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AUTH_MODE: "shared_secret",
    SHARED_SECRET: options.secret,
    JWT_ISSUER: "https://relay-conformance.invalid",
    JWT_AUDIENCE: "relay-conformance",
    USER_CLAIM: "sub",
    UPSTREAM_BASE_URL: upstreamUrl,
    PROVIDER_API_KEY: "pk-quick-test-0123456789",
    MODEL: "relay-conformance",
    PORT: "0",
    BASE_PATH: "/x/v1",
    LIMIT_TOKENS: "100",
    MAX_OUTPUT_TOKENS: "64",
    MAX_REQUEST_BYTES: "4096",
    MAX_CONCURRENT_PER_USER: "2",
    TURN_GRACE_CALLS: "4",
    TURN_GRACE_SECONDS: "4",
    UPSTREAM_TIMEOUT_SECONDS: "2",
    STREAM_IDLE_TIMEOUT_SECONDS: "2",
    KEY_WAIT_SECONDS: "10",
    CORS_ALLOWED_ORIGINS: "https://app.example",
    ACTIONS_OFF: "pay",
    REPORTS: "on",
    ALLOWANCES: "on",
    REQUEST_ID: "on",
    SWITCH: (options.switches ?? []).join(","),
    ...(options.relayEnv ?? {}),
  };
  const child = spawn(process.execPath, [relayMainPath], {
    cwd: repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  child.stderr.setEncoding("utf8");
  let stderr = "";
  let port: number;
  try {
    port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`model relay did not start: ${stderr}`)), 8_000);
      timer.unref?.();
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
        const match = stderr.match(/listening on (\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        reject(new Error(`model relay exited ${code}: ${stderr}`));
      });
    });
  } catch (err) {
    child.kill("SIGKILL");
    await fake?.close();
    throw err;
  }
  return {
    url: `http://127.0.0.1:${port}/x/v1`,
    fake,
    close: async () => {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        const kill = setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL");
        }, 2_000);
        kill.unref?.();
        await waitForExit(child);
        clearTimeout(kill);
      }
      await fake?.close();
    },
  };
}

interface QuickCliResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  screen: string;
  report?: ReportData;
  rawReport?: string;
}

async function invokeQuick(
  args: string[],
  options: {
    token?: string | null;
    env?: Record<string, string>;
    withReport?: boolean;
    timeoutMs?: number;
  } = {},
): Promise<QuickCliResult> {
  const dir = mkdtempSync(join(tmpdir(), "rc-quick-"));
  const reportPath = join(dir, "report.json");
  const cliArgs = [cliPath, "quick", ...args];
  if (options.withReport !== false) cliArgs.push("--report", reportPath);
  const env: NodeJS.ProcessEnv = { ...process.env, ...(options.env ?? {}) };
  if (options.token === undefined || options.token === null) delete env.RELAY_TOKEN;
  else env.RELAY_TOKEN = options.token;
  const child = spawn(process.execPath, cliArgs, {
    cwd: repoRoot,
    env,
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
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, options.timeoutMs ?? 20_000);
  timer.unref?.();
  const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once("close", (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
    },
  );
  clearTimeout(timer);
  if (timedOut && stderr.length === 0) stderr = "quick helper timeout\n";
  let rawReport: string | undefined;
  let report: ReportData | undefined;
  if (existsSync(reportPath)) {
    rawReport = readFileSync(reportPath, "utf8");
    try {
      report = JSON.parse(rawReport) as ReportData;
    } catch {
      report = undefined;
    }
  }
  rmSync(dir, { recursive: true, force: true });
  return {
    exitCode: code,
    signal,
    stdout,
    stderr,
    screen: stdout + stderr,
    report,
    rawReport,
  };
}

test("quick prints the cost notice and sends nothing without --accept-cost", async () => {
  const server = await startTestServer((_req, res) => {
    res.writeHead(500);
    res.end();
  });
  try {
    const secret = makeSecret();
    const token = signToken(secret);
    const result = await invokeQuick([`${server.baseUrl}/x/v1`], {
      token,
      withReport: false,
    });
    assert.equal(result.exitCode, 2, result.screen);
    assert.equal(server.requests.length, 0, "no request may be sent without --accept-cost");
    assert.match(result.screen, /real model/i);
    assert.match(result.screen, /cost money/i);
    assert.match(result.screen, /at most 2 requests/i);
    assert.match(result.screen, /very short repl/i);
  } finally {
    await server.close();
  }
});

test("quick refuses missing token, token argument, non-loopback http and user info before any request", async () => {
  const server = await startTestServer((_req, res) => {
    res.writeHead(500);
    res.end();
  });
  try {
    const secret = makeSecret();
    const token = signToken(secret);
    const local = `${server.baseUrl}/x/v1`;

    const noToken = await invokeQuick([local, "--accept-cost"], {
      token: null,
      withReport: false,
    });
    assert.equal(noToken.exitCode, 2, noToken.screen);
    assert.match(noToken.screen, /RELAY_TOKEN/);
    assert.equal(server.requests.length, 0);

    const tokenArgument = await invokeQuick([local, token, "--accept-cost"], {
      token,
      withReport: false,
    });
    assert.equal(tokenArgument.exitCode, 2, tokenArgument.screen);
    assert.equal(server.requests.length, 0);
    assert.ok(!tokenArgument.screen.includes(token), "the refused token argument is not printed");

    const tokenOption = await invokeQuick([local, "--token", token, "--accept-cost"], {
      token,
      withReport: false,
    });
    assert.equal(tokenOption.exitCode, 2, tokenOption.screen);
    assert.equal(server.requests.length, 0);
    assert.ok(!tokenOption.screen.includes(token), "a token option is not printed");

    const remote = await invokeQuick(["http://192.0.2.1:9/x/v1", "--accept-cost"], {
      token,
      withReport: false,
      timeoutMs: 8_000,
    });
    assert.equal(remote.exitCode, 2, remote.screen);
    assert.match(remote.screen, /loopback|http/i);
    assert.equal(server.requests.length, 0);

    const userInfo = await invokeQuick(
      [`http://user:pass@127.0.0.1:${server.port}/x/v1`, "--accept-cost"],
      { token, withReport: false },
    );
    assert.equal(userInfo.exitCode, 2, userInfo.screen);
    assert.match(userInfo.screen, /user info/i);
    assert.equal(server.requests.length, 0);
  } finally {
    await server.close();
  }
});

test("quick removes a trailing slash, passes every quick rule and never shows the token or conformant", async () => {
  const secret = makeSecret();
  const token = signToken(secret);
  const relay = await startModelRelay({ secret });
  try {
    const result = await invokeQuick([`${relay.url}/`, "--accept-cost"], { token });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    const report: ReportData = result.report;
    assert.equal(result.exitCode, 0, result.screen);
    assert.equal(report.verdict, "nothing failed");
    assert.equal(report.level, "quick");
    const quickChecks = CHECKS.filter((check) => check.levels.includes("quick"));
    assert.deepEqual(
      quickChecks.map((check) => check.id).sort(),
      [
        "actions-off.offered",
        "auth.missing-token",
        "auth.not-a-token",
        "auth.wrong-signature",
        "cors.other-origin",
        "errors.no-secrets",
        "errors.shape",
        "reply.json",
        "reply.stream",
        "reports.offered",
      ].sort(),
    );
    for (const check of quickChecks) {
      const item: ReportData["results"][number] | undefined = report.results.find(
        (entry) => entry.id === check.id,
      );
      assert.equal(item?.result, "passed", `${check.id}; screen:\n${result.screen}`);
    }
    assert.deepEqual(
      report.results.filter((entry) => entry.result === "failed").map((entry) => entry.id),
      [],
    );
    assertFullOnlyRulesNotChecked(report);
    assert.ok(relay.fake, "the fake provider was started");
    assert.equal(relay.fake!.calls.length, 2, "only the two model requests reach the provider");
    for (const call of relay.fake!.calls) {
      const body = call.body as { max_tokens?: unknown };
      assert.equal(body.max_tokens, 16, "every chat request asks for at most 16 tokens");
    }
    assertNoConformant(result.screen, report);
    for (const text of [result.screen, result.rawReport ?? ""]) {
      assert.ok(!text.includes(token), "the token is not in output");
      for (const part of tokenWindows(token)) {
        assert.ok(!text.includes(part), "no 16-character part of the token is in output");
      }
    }
  } finally {
    await relay.close();
  }
});

test("quick sends at most 9 requests and at most 2 to the model, even when bad tokens are accepted", async () => {
  const secret = makeSecret();
  const token = signToken(secret);
  const relay = await startModelRelay({
    secret,
    switches: ["accept-missing-token", "accept-garbage", "skip-signature"],
  });
  try {
    const result = await invokeQuick([relay.url, "--accept-cost"], { token });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    assertNoConformant(result.screen, result.report);
    assert.ok(relay.fake, "the fake provider was started");
    assert.equal(relay.fake!.calls.length, 2, "no more than two requests may reach the provider");
    for (const call of relay.fake!.calls) {
      const body = call.body as { max_tokens?: unknown };
      assert.equal(body.max_tokens, 16);
    }
  } finally {
    await relay.close();
  }

  const stub = await startTestServer((req, res, body) => {
    if ((req.method ?? "GET") === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === "/x/v1/events" || req.url === "/x/v1/allowances") {
      sendErrorJson(res, 401, "unauthenticated");
      return;
    }
    if (req.url === "/x/v1/chat/completions" && req.method === "POST") {
      let parsed: { stream?: unknown } = {};
      try {
        parsed = JSON.parse(body) as { stream?: unknown };
      } catch {
        parsed = {};
      }
      if (parsed.stream === true) sendSseReply(res);
      else sendJsonReply(res);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", type: "test", message: "no" } }));
  });
  try {
    const result = await invokeQuick([`${stub.baseUrl}/x/v1`, "--accept-cost"], { token });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    assert.ok(stub.requests.length <= 9, `saw ${stub.requests.length} requests`);
    const chatRequests = stub.requests.filter(
      (req) => req.method === "POST" && req.path === "/x/v1/chat/completions",
    );
    assert.ok(chatRequests.length <= 2, `${chatRequests.length} chat requests were sent`);
    for (const req of chatRequests) {
      const body = JSON.parse(req.body) as { max_tokens?: unknown };
      assert.equal(body.max_tokens, 16, "every chat request carries max_tokens 16");
    }
    assertNoConformant(result.screen, result.report);
    assertFullOnlyRulesNotChecked(result.report);
  } finally {
    await stub.close();
  }
});

test("quick lists the nine new content rules as not_checked and sends the same nine requests", async () => {
  const secret = makeSecret();
  const token = signToken(secret);
  const server = await startTestServer((req, res, body) => {
    if ((req.method ?? "GET") === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === "/x/v1/events" || req.url === "/x/v1/allowances") {
      sendErrorJson(res, 401, "unauthenticated");
      return;
    }
    if (req.url === "/x/v1/chat/completions" && req.method === "POST") {
      if (req.headers.authorization !== `Bearer ${token}`) {
        sendErrorJson(res, 401, "unauthenticated");
        return;
      }
      let parsed: { stream?: unknown } = {};
      try {
        parsed = JSON.parse(body) as { stream?: unknown };
      } catch {
        parsed = {};
      }
      if (parsed.stream === true) sendSseReply(res);
      else sendJsonReply(res);
      return;
    }
    sendErrorJson(res, 404, "not_found");
  });
  try {
    const result = await invokeQuick([`${server.baseUrl}/x/v1`, "--accept-cost"], { token });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    const report: ReportData = result.report;
    const newContentRules = [
      "content.message-text",
      "content.message-permission",
      "content.message-scope",
      "content.message-cut",
      "content.message-called",
      "content.message-only",
      "content.action-record",
      "content.action-only",
      "content.no-secrets",
    ];
    for (const id of newContentRules) {
      const item: ReportData["results"][number] | undefined = report.results.find(
        (entry) => entry.id === id,
      );
      assert.ok(item, `missing result for ${id}`);
      assert.equal(item.result, "not_checked", `${id} should be not_checked`);
      assert.match(item.reason, /needs the full level/, `${id}: ${item.reason}`);
    }
    assert.equal(server.requests.length, 9, `saw ${server.requests.length} requests`);
  } finally {
    await server.close();
  }
});

test("quick ends against a never-answering relay and lists the rules it did not check", async () => {
  const server = await startTestServer(() => {
    // Never answer.
  });
  try {
    const token = signToken(makeSecret());
    const started = Date.now();
    const result = await runQuick({
      baseUrl: `${server.baseUrl}/x/v1`,
      token,
      requestTimeoutMs: 120,
      runTimeoutMs: 500,
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 4_000, `quick took ${elapsed} ms`);
    assert.equal(result.exitCode, 2, result.screen);
    assert.equal(result.report.verdict, "incomplete");
    assert.ok(result.report.results.length >= CHECKS.length);
    assertFullOnlyRulesNotChecked(result.report);
    assert.ok(
      result.report.results.some(
        (item) =>
          item.result === "not_checked" &&
          /time limit|no answer|interrupt/i.test(item.reason),
      ),
      `screen:\n${result.screen}`,
    );
    assertNoConformant(result.screen, result.report);
  } finally {
    await server.close();
  }
});

test("quick marks refusals of the two model requests not_checked with the code and a wrong-shaped 200 failed", async () => {
  const secret = makeSecret();
  const token = signToken(secret);
  let mode: "refusals" | "wrong-shape" = "refusals";
  const server = await startTestServer((req, res, body) => {
    if ((req.method ?? "GET") === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === "/x/v1/events" || req.url === "/x/v1/allowances") {
      sendErrorJson(res, 401, "unauthenticated");
      return;
    }
    if (req.url === "/x/v1/chat/completions" && req.method === "POST") {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${token}`) {
        sendErrorJson(res, 401, "unauthenticated");
        return;
      }
      let parsed: { stream?: unknown } = {};
      try {
        parsed = JSON.parse(body) as { stream?: unknown };
      } catch {
        parsed = {};
      }
      if (mode === "refusals") {
        if (parsed.stream === true) sendErrorJson(res, 503, "upstream_unavailable");
        else sendErrorJson(res, 429, "usage_limit_reached");
        return;
      }
      if (parsed.stream === true) sendSseReply(res);
      else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [] }));
      }
      return;
    }
    sendErrorJson(res, 404, "not_found");
  });
  try {
    const refused = await invokeQuick([`${server.baseUrl}/x/v1`, "--accept-cost"], { token });
    assert.ok(refused.report, `no report; screen:\n${refused.screen}`);
    const replyJson = refused.report.results.find((item) => item.id === "reply.json");
    const replyStream = refused.report.results.find((item) => item.id === "reply.stream");
    assert.equal(replyJson?.result, "not_checked", refused.screen);
    assert.match(replyJson?.reason ?? "", /usage_limit_reached/);
    assert.equal(replyStream?.result, "not_checked", refused.screen);
    assert.match(replyStream?.reason ?? "", /upstream_unavailable/);
    assert.deepEqual(
      refused.report.results.filter((item) => item.result === "failed").map((item) => item.id),
      [],
    );
    assert.equal(refused.report.verdict, "nothing failed");
    assert.equal(refused.exitCode, 0, refused.screen);
    assertNoConformant(refused.screen, refused.report);

    mode = "wrong-shape";
    const wrong = await invokeQuick([`${server.baseUrl}/x/v1`, "--accept-cost"], { token });
    assert.ok(wrong.report, `no report; screen:\n${wrong.screen}`);
    const target = wrong.report.results.find((item) => item.id === "reply.json");
    assert.equal(target?.result, "failed", `screen:\n${wrong.screen}`);
    assert.ok((target?.expected ?? "").length > 0);
    assert.ok((target?.observed ?? "").length > 0);
    assert.deepEqual(
      wrong.report.results.filter((item) => item.result === "failed").map((item) => item.id),
      ["reply.json"],
      `screen:\n${wrong.screen}`,
    );
    assert.equal(wrong.report.verdict, "failed");
    assert.equal(wrong.exitCode, 1);
    assert.equal(
      wrong.report.results.find((item) => item.id === "reply.stream")?.result,
      "passed",
    );
    assertNoConformant(wrong.screen, wrong.report);
  } finally {
    await server.close();
  }
});

test("quick hides a token repeated in an error body on screen and in the report", async () => {
  const secret = makeSecret();
  const token = signToken(secret);
  const server = await startTestServer((req, res, body) => {
    if ((req.method ?? "GET") === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.url === "/x/v1/events" || req.url === "/x/v1/allowances") {
      sendErrorJson(res, 401, "unauthenticated");
      return;
    }
    if (req.url === "/x/v1/chat/completions" && req.method === "POST") {
      if (req.headers.authorization !== `Bearer ${token}`) {
        sendErrorJson(res, 401, "unauthenticated");
        return;
      }
      let parsed: { stream?: unknown } = {};
      try {
        parsed = JSON.parse(body) as { stream?: unknown };
      } catch {
        parsed = {};
      }
      if (parsed.stream === true) {
        sendSseReply(res);
        return;
      }
      sendErrorJson(res, 400, "invalid_request", `the caller sent ${token}`);
      return;
    }
    sendErrorJson(res, 404, "not_found");
  });
  try {
    const result = await invokeQuick([`${server.baseUrl}/x/v1`, "--accept-cost"], { token });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    const failed = result.report.results
      .filter((entry) => entry.result === "failed")
      .map((entry) => entry.id);
    assert.deepEqual(failed, ["errors.no-secrets"], `screen:\n${result.screen}`);
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.verdict, "failed");
    assert.match(result.screen, /\[hidden\]/);
    assert.match(result.rawReport ?? "", /\[hidden\]/);
    for (const text of [result.screen, result.rawReport ?? ""]) {
      assert.ok(!text.includes(token), "the token is not in output");
      for (const part of tokenWindows(token)) {
        assert.ok(!text.includes(part), "no 16-character part of the token is in output");
      }
    }
    assertNoConformant(result.screen, result.report);
  } finally {
    await server.close();
  }
});

test("each quick rule fails under its switch against the model relay", async (t) => {
  const cases: { check: string; switches: string[] }[] = [
    { check: "auth.missing-token", switches: ["accept-missing-token"] },
    { check: "auth.not-a-token", switches: ["accept-garbage"] },
    { check: "auth.wrong-signature", switches: ["skip-signature"] },
    { check: "errors.shape", switches: ["error-type-missing"] },
    { check: "errors.no-secrets", switches: ["token-in-error"] },
    { check: "reply.stream", switches: ["drop-done"] },
    { check: "cors.other-origin", switches: ["allow-any-origin"] },
    { check: "reports.offered", switches: ["reports-offered-200"] },
    { check: "actions-off.offered", switches: ["actions-offered-200"] },
  ];
  for (const item of cases) {
    await t.test(`${item.switches[0]} fails ${item.check}`, async () => {
      const secret = makeSecret();
      const token = signToken(secret);
      const relay = await startModelRelay({ secret, switches: item.switches });
      try {
        const result = await invokeQuick([relay.url, "--accept-cost"], { token });
        assert.ok(result.report, `no report; screen:\n${result.screen}`);
        const target = result.report.results.find((entry) => entry.id === item.check);
        assert.equal(target?.result, "failed", `screen:\n${result.screen}`);
        assert.ok((target?.expected ?? "").length > 0, "expected is filled");
        assert.ok((target?.observed ?? "").length > 0, "observed is filled");
        assert.deepEqual(
          result.report.results
            .filter((entry) => entry.result === "failed")
            .map((entry) => entry.id),
          [item.check],
          `screen:\n${result.screen}`,
        );
        assert.equal(result.exitCode, 1, result.screen);
        assert.equal(result.report.verdict, "failed");
        assertNoConformant(result.screen, result.report);
      } finally {
        await relay.close();
      }
    });
  }
});

test("quick reply.json fails against a model relay that returns a wrong-shaped 200", async () => {
  const upstream = await startTestServer((req, res, body) => {
    if ((req.method ?? "GET") !== "POST" || !(req.url ?? "").endsWith("/chat/completions")) {
      sendErrorJson(res, 404, "not_found");
      return;
    }
    let parsed: { stream?: unknown } = {};
    try {
      parsed = JSON.parse(body) as { stream?: unknown };
    } catch {
      parsed = {};
    }
    if (parsed.stream === true) {
      sendSseReply(res);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [] }));
  });
  const secret = makeSecret();
  const token = signToken(secret);
  const relay = await startModelRelay({
    secret,
    upstreamUrl: `${upstream.baseUrl}/v1`,
  });
  try {
    const result = await invokeQuick([relay.url, "--accept-cost"], { token });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    assert.deepEqual(
      result.report.results
        .filter((entry) => entry.result === "failed")
        .map((entry) => entry.id),
      ["reply.json"],
      `screen:\n${result.screen}`,
    );
    assert.equal(result.exitCode, 1);
    assert.equal(result.report.verdict, "failed");
    assert.equal(
      result.report.results.find((entry) => entry.id === "reply.stream")?.result,
      "passed",
    );
    assertNoConformant(result.screen, result.report);
  } finally {
    await relay.close();
    await upstream.close();
  }
});

test("quick reports offered and switched-off actions as not_offered when the relay says 404", async () => {
  const secret = makeSecret();
  const token = signToken(secret);
  const relay = await startModelRelay({
    secret,
    relayEnv: { REPORTS: "off", ALLOWANCES: "off" },
  });
  try {
    const result = await invokeQuick([relay.url, "--accept-cost"], { token });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    assert.equal(
      result.report.results.find((entry) => entry.id === "reports.offered")?.result,
      "not_offered",
    );
    assert.equal(
      result.report.results.find((entry) => entry.id === "actions-off.offered")?.result,
      "not_offered",
    );
    assert.deepEqual(
      result.report.results.filter((entry) => entry.result === "failed").map((entry) => entry.id),
      [],
      `screen:\n${result.screen}`,
    );
    assert.equal(result.report.verdict, "nothing failed");
    assert.equal(result.exitCode, 0, result.screen);
    assertNoConformant(result.screen, result.report);
  } finally {
    await relay.close();
  }
});
