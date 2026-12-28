import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSetup } from "../src/setup/load.ts";
import { runFull, runQuick } from "../src/run.ts";
import { RelayFailure, type CheckDefinition } from "../src/checks/list.ts";
import { chatBody, makeToken } from "../src/checks/common.ts";
import { runConformance } from "./helpers.ts";

const modelRelayMain = join(import.meta.dirname, "model-relay", "main.ts");

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const FAST_LIMITS = {
  runSeconds: 40,
  requestSeconds: 4,
  startSeconds: 8,
  recordSeconds: 1,
  toleranceSeconds: 1,
};

const FAST_DECLARED = {
  keyWaitSeconds: 1,
  turnGraceSeconds: 1,
};

const FAST = {
  declared: FAST_DECLARED,
  limits: FAST_LIMITS,
};

test("records from a relative file path are read relative to the setup file", async () => {
  const dir = tempDir("rc-relative-");
  const setupPath = join(dir, "setup.json");
  const env: Record<string, string> = {
    AUTH_MODE: "jwks",
    JWKS_URL: "{jwksUrl}",
    JWT_ISSUER: "{issuer}",
    JWT_AUDIENCE: "{audience}",
    UPSTREAM_BASE_URL: "{providerUrl}",
    PROVIDER_API_KEY: "{providerKey}",
    MODEL: "relay-conformance",
    PORT: "{port}",
    BASE_PATH: "/x/v1",
    LIMIT_TOKENS: "100",
    MAX_OUTPUT_TOKENS: "64",
    MAX_REQUEST_BYTES: "4096",
    MAX_CONCURRENT_PER_USER: "2",
    TURN_GRACE_CALLS: "4",
    TURN_GRACE_SECONDS: "1",
    UPSTREAM_TIMEOUT_SECONDS: "2",
    STREAM_IDLE_TIMEOUT_SECONDS: "2",
    KEY_WAIT_SECONDS: "1",
    CORS_ALLOWED_ORIGINS: "{origin}",
    ACTIONS_OFF: "pay",
  };
  const raw = {
    arrangements: {
      main: {
        command: "/bin/sh",
        args: ["-c", `exec "${process.execPath}" "${modelRelayMain}" > records.jsonl`],
        env,
        baseUrl: "http://127.0.0.1:{port}/x/v1",
      },
    },
    records: { from: "file", path: "records.jsonl" },
    limits: {
      runSeconds: 20,
      requestSeconds: 4,
      startSeconds: 8,
      recordSeconds: 2,
      toleranceSeconds: 1,
    },
  };
  writeFileSync(setupPath, JSON.stringify(raw));
  const setup = loadSetup(setupPath);
  const check: CheckDefinition = {
    id: "records.relative-file",
    title: "records from a relative file path are read",
    contract: "wire.relay",
    version: "1.11.1",
    section: "14",
    levels: ["full"],
    stage: "first",
    async run(ctx) {
      const behavior = ctx.fake.register({ kind: "reply", text: "ok" });
      const token = makeToken(ctx);
      const res = await ctx.client.chat(chatBody(behavior.marker), {
        token,
        user: ctx.user,
      });
      if (res.status !== 200) {
        throw new RelayFailure("200 from the relay", `status ${String(res.status)}`);
      }
      const ok = await ctx.records.waitFor(1, ctx.limits.recordSeconds * 1000);
      if (!ok) {
        throw new RelayFailure(
          "a record line from records.jsonl",
          "no record line arrived",
        );
      }
      return { result: "passed" };
    },
  };
  const result = await runFull({ setup, checks: [check] });
  assert.equal(
    result.report.results[0].result,
    "passed",
    `screen:\n${result.screen}`,
  );
});

test("a child that writes a large amount to stdout before listening still starts and is read", async () => {
  const result = await runConformance({
    ...FAST,
    relayEnv: { STARTUP_PADDING_BYTES: "262144" },
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(result.report.verdict, "conformant", `screen:\n${result.screen}`);
  assert.equal(result.exitCode, 0);
});

test("admittedUsers false makes a rule needing admitted_users not_offered when the arrangement is absent", async () => {
  const result = await runConformance({
    ...FAST,
    optional: { admittedUsers: false },
    omitArrangements: ["admitted_users"],
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(
    result.report.results.find((item) => item.id === "actions-off.not-admitted")?.result,
    "not_offered",
    `screen:\n${result.screen}`,
  );
});

test("a not_offered need wins over a missing declared value", async () => {
  const result = await runConformance({
    ...FAST,
    tokenType: "shared_secret",
    declared: { ...FAST_DECLARED, keyWaitSeconds: undefined as unknown as number },
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(
    result.report.results.find((item) => item.id === "auth.key-server-silent")?.result,
    "not_offered",
    `screen:\n${result.screen}`,
  );
});

test("quick errors rules are not_checked, not passed, when no request gets an answer", async () => {
  const server = http.createServer((req, _res) => {
    req.resume();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const result = await runQuick({
      baseUrl: `http://127.0.0.1:${port}/x/v1`,
      token: "quick-test-token-0123456789",
      requestTimeoutMs: 60,
      runTimeoutMs: 3000,
    });
    assert.equal(result.exitCode, 2, result.screen);
    for (const id of ["errors.shape", "errors.no-secrets"]) {
      const item = result.report.results.find((entry) => entry.id === id);
      assert.equal(item?.result, "not_checked", `${id}; screen:\n${result.screen}`);
      assert.match(item?.reason ?? "", /no request got an answer/);
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("records rules fail when no records are received, not passed", async () => {
  const dir = tempDir("rc-norecords-");
  const result = await runConformance({
    declared: FAST_DECLARED,
    limits: { ...FAST_LIMITS, recordSeconds: 0.2 },
    records: { from: "file", path: join(dir, "missing.jsonl") },
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  for (const id of [
    "records.identity",
    "records.kind",
    "records.tokens",
    "records.outcome",
    "records.other-fields",
  ]) {
    assert.equal(
      result.report.results.find((item) => item.id === id)?.result,
      "failed",
      `${id}; screen:\n${result.screen}`,
    );
  }
});

test("records.no-content fails when no record lines are received", async () => {
  const dir = tempDir("rc-nocontent-");
  const result = await runConformance({
    declared: FAST_DECLARED,
    limits: { ...FAST_LIMITS, recordSeconds: 0.2 },
    records: { from: "file", path: join(dir, "missing.jsonl") },
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(
    result.report.results.find((item) => item.id === "records.no-content")?.result,
    "failed",
    `screen:\n${result.screen}`,
  );
});

test("a not offered turn grace probe runs with only tokensPerUser", async () => {
  const offered = await runConformance({
    ...FAST,
    optional: { turnGrace: false },
    declared: {
      ...FAST_DECLARED,
      turnGraceCalls: undefined as unknown as number,
      turnGraceSeconds: undefined as unknown as number,
    },
  });
  assert.ok(offered.report, `no report; screen:\n${offered.screen}`);
  assert.equal(
    offered.report.results.find((item) => item.id === "limits.turn-grace")?.result,
    "failed",
    `screen:\n${offered.screen}`,
  );

  const cannotProbe = await runConformance({
    ...FAST,
    optional: { turnGrace: false },
    declared: {
      ...FAST_DECLARED,
      tokensPerUser: undefined as unknown as number,
    },
  });
  assert.ok(cannotProbe.report, `no report; screen:\n${cannotProbe.screen}`);
  assert.equal(
    cannotProbe.report.results.find((item) => item.id === "limits.turn-grace")?.result,
    "not_offered",
    `screen:\n${cannotProbe.screen}`,
  );
});

test("switched-off actions probes need no arrangement or declared value", async () => {
  const cases: {
    check: string;
    options: Parameters<typeof runConformance>[0];
  }[] = [
    {
      check: "actions-off.kill-switch",
      options: { ...FAST, optional: { actionsOff: false }, omitArrangements: ["switched_off"] },
    },
    {
      check: "actions-off.not-admitted",
      options: { ...FAST, optional: { actionsOff: false }, omitArrangements: ["admitted_users"] },
    },
    {
      check: "actions-off.no-slot",
      options: {
        ...FAST,
        optional: { actionsOff: false },
        declared: { ...FAST_DECLARED, requestsAtOnce: undefined as unknown as number },
      },
    },
  ];
  for (const item of cases) {
    const result = await runConformance(item.options);
    assert.ok(result.report, `${item.check}: no report; screen:\n${result.screen}`);
    assert.equal(
      result.report.results.find((entry) => entry.id === item.check)?.result,
      "failed",
      `${item.check}; screen:\n${result.screen}`,
    );
  }

  const notOffered = await runConformance({
    ...FAST,
    optional: { actionsOff: false },
    omitArrangements: ["switched_off"],
    relayEnv: { ALLOWANCES: "off" },
  });
  assert.ok(notOffered.report, `no report; screen:\n${notOffered.screen}`);
  assert.equal(
    notOffered.report.results.find((entry) => entry.id === "actions-off.kill-switch")?.result,
    "not_offered",
    `screen:\n${notOffered.screen}`,
  );
});
