import test from "node:test";
import assert from "node:assert/strict";
import { PLAN_OPTIONAL, runConformance } from "./helpers.ts";

const FAST_DECLARED = {
  maxTokens: 64,
  tokensPerUser: 100,
  requestsAtOnce: 2,
  maxRequestBytes: 4096,
  turnGraceCalls: 2,
  turnGraceSeconds: 1,
  providerTimeoutSeconds: 1,
  streamSilenceSeconds: 1,
  keyWaitSeconds: 1,
};

const FAST_LIMITS = {
  runSeconds: 40,
  requestSeconds: 4,
  startSeconds: 8,
  recordSeconds: 2,
  toleranceSeconds: 1,
};

const FAST = { declared: FAST_DECLARED, limits: FAST_LIMITS };

function withoutKey(
  obj: Record<string, number>,
  key: string,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, value] of Object.entries(obj)) {
    if (name !== key) out[name] = value;
  }
  return out;
}

test("a no-switch run is conformant and has no not_checked must-check rule", async () => {
  const result = await runConformance(FAST);
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(result.report.verdict, "conformant", `screen:\n${result.screen}`);
  assert.equal(result.exitCode, 0);
  const notChecked = result.report.results.filter(
    (entry) => entry.result === "not_checked",
  );
  assert.deepEqual(notChecked.map((entry) => entry.id), []);
  const failed = result.report.results.filter((entry) => entry.result === "failed");
  assert.deepEqual(failed.map((entry) => entry.id), []);
});

test("a feature declared true whose rule cannot be checked prevents conformant", async () => {
  const result = await runConformance({
    ...FAST,
    records: { from: "stdout" },
    optional: { interactions: true },
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  const target = result.report.results.find((entry) => entry.id === "interactions.count");
  assert.equal(target?.result, "not_checked", `screen:\n${result.screen}`);
  assert.match(target?.reason ?? "", /interactionField/);
  assert.notEqual(result.report.verdict, "conformant");
  assert.equal(result.exitCode, 2);
});

test("a feature left out of optional is listed and does not prevent conformant", async () => {
  const optional: Record<string, boolean | undefined> = {
    ...PLAN_OPTIONAL,
    interactions: true,
    tenantLimits: true,
  };
  delete optional.cors;
  const result = await runConformance({
    ...FAST,
    setupOverrides: { optional },
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  const target = result.report.results.find((entry) => entry.id === "cors.preflight");
  assert.equal(target?.result, "not_checked", `screen:\n${result.screen}`);
  assert.match(target?.reason ?? "", /optional feature "cors"/);
  assert.match(result.screen, /cors\.preflight/);
  assert.match(result.screen, /not checked/i);
  assert.equal(result.report.verdict, "conformant", `screen:\n${result.screen}`);
  assert.equal(result.exitCode, 0);
});

test("a shared-secret run is conformant with the four keyset rules not offered", async () => {
  const result = await runConformance({
    ...FAST,
    tokenType: "shared_secret",
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(result.report.verdict, "conformant", `screen:\n${result.screen}`);
  assert.equal(result.exitCode, 0);
  const keysetRules = [
    "auth.issuer",
    "auth.audience",
    "auth.unusable-key",
    "auth.key-server-silent",
  ];
  for (const id of keysetRules) {
    assert.equal(
      result.report.results.find((entry) => entry.id === id)?.result,
      "not_offered",
      `${id}; screen:\n${result.screen}`,
    );
  }
  const otherFailures = result.report.results.filter(
    (entry) =>
      !keysetRules.includes(entry.id) &&
      entry.result !== "passed",
  );
  assert.deepEqual(otherFailures.map((entry) => entry.id), []);
});

const DECLARED_RULES: { key: string; check: string }[] = [
  { key: "maxTokens", check: "forward.max-tokens" },
  { key: "tokensPerUser", check: "limits.per-user" },
  { key: "requestsAtOnce", check: "limits.concurrency" },
  { key: "maxRequestBytes", check: "limits.request-size" },
  { key: "turnGraceCalls", check: "limits.turn-grace" },
  { key: "turnGraceSeconds", check: "limits.turn-grace" },
  { key: "providerTimeoutSeconds", check: "upstream.timeout" },
  { key: "streamSilenceSeconds", check: "stream.silent" },
  { key: "keyWaitSeconds", check: "auth.key-server-silent" },
];

test("lacking each declared value or records is not_checked with its reason and not conformant", async () => {
  const tasks: {
    entry: { key: string; check: string };
    run: () => Promise<Awaited<ReturnType<typeof runConformance>>>;
  }[] = [
    ...DECLARED_RULES.map((entry) => ({
      entry,
      run: () =>
        runConformance({
          ...FAST,
          setupOverrides: {
            declared: withoutKey(FAST_DECLARED, entry.key),
          },
        }),
    })),
    {
      entry: { key: "records", check: "records.one-per-request" },
      run: () => runConformance({ ...FAST, records: null }),
    },
  ];
  const runs: {
    entry: { key: string; check: string };
    result: Awaited<ReturnType<typeof runConformance>>;
  }[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= tasks.length) return;
      const task = tasks[index];
      runs.push({ entry: task.entry, result: await task.run() });
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  for (const { entry, result } of runs) {
    assert.ok(result.report, `${entry.key}: no report; screen:\n${result.screen}`);
    const target = result.report.results.find((item) => item.id === entry.check);
    assert.equal(target?.result, "not_checked", `${entry.key}: ${entry.check}; screen:\n${result.screen}`);
    assert.match(target?.reason ?? "", new RegExp(entry.key), `${entry.key}: reason`);
    assert.equal(
      result.report.results.find((item) => item.id === "endpoint.chat")?.result,
      "passed",
      `${entry.key}: endpoint.chat should still run and pass`,
    );
    assert.notEqual(result.report.verdict, "conformant", `${entry.key}: verdict`);
    assert.equal(result.exitCode, 2, `${entry.key}: exit code`);
  }
});
