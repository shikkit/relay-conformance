import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "node:test";
import { loadSetup, type Setup } from "../src/setup/load.ts";
import { RelayFailure, type CheckDefinition, type Outcome } from "../src/checks/list.ts";
import { runFull } from "../src/run.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function startStubRelay(): Promise<{ port: number; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    if (path.endsWith("/hang")) return;
    if (path.endsWith("/big")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, pad: "x".repeat(5000) }));
      return;
    }
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function makeSetup(
  relayPort: number,
  overrides: Record<string, unknown> = {},
): Promise<Setup> {
  const providerPort = await freePort();
  const keysPort = await freePort();
  const silentKeysPort = await freePort();
  const raw = {
    arrangements: { main: { baseUrl: `http://127.0.0.1:${relayPort}/v1` } },
    listen: { providerPort, keysPort, silentKeysPort },
    limits: {
      runSeconds: 5,
      requestSeconds: 0.4,
      startSeconds: 2,
      recordSeconds: 0.2,
      toleranceSeconds: 0.2,
    },
    ...overrides,
  };
  const dir = mkdtempSync(join(tmpdir(), "rc-runner-"));
  tempDirs.push(dir);
  const file = join(dir, "setup.json");
  writeFileSync(file, JSON.stringify(raw));
  return loadSetup(file);
}

function first(name = "endpoint.chat"): CheckDefinition {
  return {
    id: name,
    title: "first step",
    contract: "wire.relay",
    version: "1.10.1",
    section: "1",
    levels: ["full"],
    stage: "first",
    run: () => ({ result: "passed" }),
  };
}

function check(partial: Partial<CheckDefinition> & { run: CheckDefinition["run"] }): CheckDefinition {
  return {
    id: "stub.rule",
    title: "stub rule",
    contract: "wire.relay",
    version: "1.10.1",
    section: "4",
    levels: ["full"],
    stage: "parallel",
    ...partial,
  };
}

const passed = (): Outcome => ({ result: "passed" });

test("each rule ends as one of the four results with its details", async () => {
  const relay = await startStubRelay();
  try {
    const setup = await makeSetup(relay.port, { declared: { maxTokens: 64 } });
    const checks: CheckDefinition[] = [
      first(),
      check({ id: "a.pass", run: passed }),
      check({
        id: "a.fail",
        run: () => ({ result: "failed", expected: "200", observed: "500" }),
      }),
      check({ id: "a.offered", optional: "cors", run: passed }),
      check({ id: "a.checked", run: () => ({ result: "not_checked", reason: "why not" }) }),
      check({
        id: "a.relay",
        run: () => {
          throw new RelayFailure("an answer", "no answer at all");
        },
      }),
      check({ id: "a.suite", run: () => { throw new Error("suite part broke"); } }),
      check({
        id: "a.no-answer",
        run: async (ctx) => {
          const res = await ctx.client.request({ method: "GET", path: "/hang" });
          return res.timedOut
            ? { result: "failed", expected: "an answer", observed: "no answer" }
            : { result: "passed" };
        },
      }),
      check({
        id: "a.too-large",
        run: async (ctx) => {
          const res = await ctx.client.request({
            method: "GET",
            path: "/big",
            maxReplyBytes: 100,
          });
          return res.tooLarge
            ? { result: "failed", expected: "at most 100 bytes", observed: "larger" }
            : { result: "passed" };
        },
      }),
    ];
    const run = await runFull({ setup, checks });
    const byId = new Map(run.report.results.map((r) => [r.id, r]));
    assert.equal(byId.get("a.pass")?.result, "passed");
    assert.equal(byId.get("a.fail")?.result, "failed");
    assert.equal(byId.get("a.fail")?.expected, "200");
    assert.equal(byId.get("a.fail")?.observed, "500");
    assert.equal(byId.get("a.relay")?.result, "failed");
    assert.equal(byId.get("a.relay")?.expected, "an answer");
    assert.equal(byId.get("a.suite")?.result, "not_checked");
    assert.match(byId.get("a.suite")?.reason ?? "", /suite part broke/);
    assert.equal(byId.get("a.no-answer")?.result, "failed");
    assert.equal(byId.get("a.too-large")?.result, "failed");
    assert.equal(byId.get("a.checked")?.result, "not_checked");
    assert.equal(byId.get("a.checked")?.reason, "why not");
    for (const result of run.report.results) {
      assert.ok(["passed", "failed", "not_offered", "not_checked"].includes(result.result));
    }
  } finally {
    await relay.close();
  }
});

test("a missing need gives not_checked naming it and a missing keyset gives not_offered", async () => {
  const relay = await startStubRelay();
  try {
    const setup = await makeSetup(relay.port);
    const checks: CheckDefinition[] = [
      first(),
      check({ id: "needs.max", needs: ["maxTokens"], run: passed }),
      check({ id: "needs.keyset", needs: ["keyset"], run: passed }),
    ];
    const keyed = await runFull({ setup, checks });
    const max = keyed.report.results.find((r) => r.id === "needs.max");
    assert.equal(max?.result, "not_checked");
    assert.match(max?.reason ?? "", /maxTokens/);
    const keyset = keyed.report.results.find((r) => r.id === "needs.keyset");
    assert.equal(keyset?.result, "passed");

    const secretSetup: Setup = { ...setup, tokens: { ...setup.tokens, type: "shared_secret" } };
    const secretRun = await runFull({
      setup: secretSetup,
      checks: [
        first(),
        check({ id: "needs.keyset", needs: ["keyset"], run: passed }),
      ],
    });
    assert.equal(
      secretRun.report.results.find((r) => r.id === "needs.keyset")?.result,
      "not_offered",
    );
  } finally {
    await relay.close();
  }
});

test("optional features: true checked, false not_offered after probe, omitted not_checked", async () => {
  const relay = await startStubRelay();
  try {
    const setup = await makeSetup(relay.port, {
      optional: { cors: true, reports: false },
      declared: { maxTokens: 64 },
    });
    const checks: CheckDefinition[] = [
      first(),
      check({ id: "opt.true", optional: "cors", run: passed }),
      check({
        id: "opt.false",
        optional: "reports",
        run: passed,
        notOffered: () => ({ offered: false }),
      }),
      check({
        id: "opt.bad",
        optional: "reports",
        run: passed,
        notOffered: () => ({ offered: true, observed: "answered 200" }),
      }),
      check({ id: "opt.omitted", optional: "actionsOff", run: passed }),
    ];
    const run = await runFull({ setup, checks });
    const byId = new Map(run.report.results.map((r) => [r.id, r]));
    assert.equal(byId.get("opt.true")?.result, "passed");
    assert.equal(byId.get("opt.false")?.result, "not_offered");
    assert.equal(byId.get("opt.bad")?.result, "failed");
    assert.match(byId.get("opt.bad")?.observed ?? "", /answered 200/);
    assert.equal(byId.get("opt.omitted")?.result, "not_checked");
    // Reports are declared offered (false is offered? no: false = not offered), cors true passed.
    // The failed probe prevents conformant, exit 1.
    assert.equal(run.exitCode, 1);
    assert.notEqual(run.report.verdict, "conformant");
  } finally {
    await relay.close();
  }
});

test("verdict and exit codes: failed wins over not_checked; omitted optional does not prevent", async () => {
  const relay = await startStubRelay();
  try {
    const setup = await makeSetup(relay.port, { declared: { maxTokens: 64 } });
    const okRun = await runFull({
      setup,
      checks: [
        first(),
        check({ id: "ok", run: passed }),
        check({ id: "declared-off", optional: "cors", run: passed }),
      ],
    });
    assert.equal(okRun.report.verdict, "conformant");
    assert.equal(okRun.exitCode, 0);
    const omitted = okRun.report.results.find((r) => r.id === "declared-off");
    assert.equal(omitted?.result, "not_checked");

    const notCheckedRun = await runFull({
      setup,
      checks: [
        first(),
        check({ id: "nc", run: () => ({ result: "not_checked", reason: "missing thing" }) }),
      ],
    });
    assert.notEqual(notCheckedRun.report.verdict, "conformant");
    assert.equal(notCheckedRun.exitCode, 2);

    const failedRun = await runFull({
      setup,
      checks: [
        first(),
        check({ id: "f", run: () => ({ result: "failed", expected: "a", observed: "b" }) }),
        check({ id: "nc", run: () => ({ result: "not_checked", reason: "missing thing" }) }),
      ],
    });
    assert.notEqual(failedRun.report.verdict, "conformant");
    assert.equal(failedRun.exitCode, 1);

    const offeredSetup = await makeSetup(relay.port, {
      optional: { cors: true },
      declared: {},
    });
    const offeredRun = await runFull({
      setup: offeredSetup,
      checks: [
        first(),
        check({ id: "offered", optional: "cors", needs: ["maxTokens"], run: passed }),
      ],
    });
    assert.equal(offeredRun.report.results.find((r) => r.id === "offered")?.result, "not_checked");
    assert.notEqual(offeredRun.report.verdict, "conformant");
    assert.equal(offeredRun.exitCode, 2);
  } finally {
    await relay.close();
  }
});

test("a failed first step stops the run, marks the rest not_checked and exits 2", async () => {
  const relay = await startStubRelay();
  try {
    const setup = await makeSetup(relay.port, { declared: { maxTokens: 64 } });
    let ran = false;
    const checks: CheckDefinition[] = [
      first(),
      check({ id: "endpoint.chat", stage: "first", run: () => ({ result: "failed", expected: "200", observed: "404" }) }),
      check({ id: "other", run: () => { ran = true; return passed(); } }),
      check({ id: "other.final", stage: "final", run: () => { ran = true; return passed(); } }),
    ];
    // Remove the first passing stub so the failing one is the only first stage check.
    checks.splice(0, 1);
    const run = await runFull({ setup, checks });
    assert.equal(ran, false);
    const other = run.report.results.find((r) => r.id === "other");
    assert.equal(other?.result, "not_checked");
    assert.ok(run.report.results.every((r) => r.result !== "passed"));
    assert.equal(run.exitCode, 2);
    assert.notEqual(run.report.verdict, "conformant");
    assert.match(run.screen, /real, paid model/);
  } finally {
    await relay.close();
  }
});

test("run limit and interrupt mark pending rules not_checked and never conformant", async () => {
  const relay = await startStubRelay();
  try {
    const setup = await makeSetup(relay.port, {
      limits: {
        runSeconds: 0.15,
        requestSeconds: 0.2,
        startSeconds: 2,
        recordSeconds: 0.1,
        toleranceSeconds: 0.1,
      },
    });
    const hang = check({
      id: "hangs",
      run: (ctx) =>
        new Promise<Outcome>((resolve) => {
          if (ctx.signal.aborted) return resolve({ result: "not_checked", reason: "aborted" });
          ctx.signal.addEventListener("abort", () => resolve({ result: "not_checked", reason: "aborted" }), { once: true });
        }),
    });
    const limited = await runFull({ setup, checks: [first(), hang] });
    const hung = limited.report.results.find((r) => r.id === "hangs");
    assert.equal(hung?.result, "not_checked");
    assert.match(hung?.reason ?? "", /time limit|limit/i);
    assert.notEqual(limited.report.verdict, "conformant");
    assert.equal(limited.exitCode, 2);

    const longSetup = await makeSetup(relay.port, {
      limits: {
        runSeconds: 5,
        requestSeconds: 0.2,
        startSeconds: 2,
        recordSeconds: 0.1,
        toleranceSeconds: 0.1,
      },
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    const interrupted = await runFull({
      setup: longSetup,
      checks: [first(), hang],
      signal: controller.signal,
    });
    const pending = interrupted.report.results.find((r) => r.id === "hangs");
    assert.equal(pending?.result, "not_checked");
    assert.match(pending?.reason ?? "", /interrupt/i);
    assert.notEqual(interrupted.report.verdict, "conformant");
    assert.equal(interrupted.exitCode, 2);
  } finally {
    await relay.close();
  }
});

test("report includes contracts, never checked list, notes and screen sections", async () => {
  const relay = await startStubRelay();
  try {
    const setup = await makeSetup(relay.port, { declared: { maxTokens: 64 } });
    const run = await runFull({
      setup,
      checks: [first(), check({ id: "one", title: "one rule", run: passed })],
    });
    assert.equal(run.report.suite, "relay-conformance");
    assert.equal(run.report.level, "full");
    assert.deepEqual(run.report.contracts, [
      { id: "wire.relay", version: "1.10.1" },
      { id: "auth.relay", version: "1.3.0" },
    ]);
    assert.equal(
      run.report.publicContract,
      "https://github.com/shikkit/shikkit-flutter/blob/main/docs/contracts/proxy-wire.md",
    );
    assert.equal(run.report.neverChecked.length, 5);
    assert.ok(run.report.notes.some((n) => /not in the OpenAI chat-completions format/.test(n)));
    assert.match(run.screen, /endpoint\.chat/);
    assert.match(run.screen, /verdict/i);
    assert.match(run.screen, /never checked/i);
    assert.match(run.screen, /not checked/i);
  } finally {
    await relay.close();
  }
});
