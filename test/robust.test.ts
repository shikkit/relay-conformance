import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "node:test";
import { runConformance } from "./helpers.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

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

function pidsFrom(file: string): number[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => Number(line))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function assertPidsGone(pids: number[], label: string): void {
  assert.ok(pids.length > 0, `${label}: the relay started at least one process`);
  const alive: number[] = [];
  for (const pid of pids) {
    if (isAlive(pid)) alive.push(pid);
  }
  assert.deepEqual(alive, [], `${label}: relay processes left behind`);
}

async function runHang(
  mode: string,
  limits: Record<string, number>,
): Promise<{ pids: number[]; result: Awaited<ReturnType<typeof runConformance>> }> {
  const dir = mkdtempSync(join(tmpdir(), "rc-robust-"));
  tempDirs.push(dir);
  const pidFile = join(dir, "pids.txt");
  const result = await runConformance({
    declared: FAST_DECLARED,
    limits: {
      runSeconds: 2,
      requestSeconds: 8,
      startSeconds: 8,
      recordSeconds: 1,
      toleranceSeconds: 1,
      ...limits,
    },
    relayEnv: { HANG_MODE: mode, PID_FILE: pidFile },
  });
  return { pids: pidsFrom(pidFile), result };
}

for (const scenario of [
  { mode: "never-answer", limits: { runSeconds: 3, requestSeconds: 0.6 } },
  { mode: "endless-reply", limits: { runSeconds: 1.5, requestSeconds: 8 } },
  { mode: "silent-stream", limits: { runSeconds: 1.5, requestSeconds: 8 } },
]) {
  test(`a ${scenario.mode} relay ends within the run limit, reports not_checked and leaves no child`, async () => {
    const started = Date.now();
    const { pids, result } = await runHang(scenario.mode, scenario.limits);
    const elapsed = Date.now() - started;
    assert.ok(result.report, `${scenario.mode}: no report; screen:\n${result.screen}`);
    assert.ok(
      elapsed < 15_000,
      `${scenario.mode}: took ${elapsed} ms, too far past the run limit`,
    );
    assert.notEqual(result.report.verdict, "conformant", `screen:\n${result.screen}`);
    assert.equal(result.exitCode, 2, `screen:\n${result.screen}`);
    const notChecked = result.report.results.filter(
      (entry) => entry.result === "not_checked",
    );
    assert.ok(notChecked.length > 0, `${scenario.mode}: no not_checked rules`);
    assert.ok(
      notChecked.every((entry) => entry.reason.length > 0),
      `${scenario.mode}: every not_checked rule has a reason`,
    );
    assert.match(result.screen, /not checked/i);
    assertPidsGone(pids, scenario.mode);
  });
}

test("SIGINT during a run exits 2 without conformant and leaves no child process", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rc-robust-"));
  tempDirs.push(dir);
  const pidFile = join(dir, "pids.txt");
  const started = Date.now();
  const result = await runConformance({
    declared: FAST_DECLARED,
    limits: {
      runSeconds: 20,
      requestSeconds: 10,
      startSeconds: 8,
      recordSeconds: 1,
      toleranceSeconds: 1,
    },
    relayEnv: { HANG_MODE: "endless-reply", PID_FILE: pidFile },
    interruptAfterMs: 1500,
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 15_000, `interrupted run took ${elapsed} ms`);
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.notEqual(result.report.verdict, "conformant", `screen:\n${result.screen}`);
  assert.equal(result.exitCode, 2, `screen:\n${result.screen}`);
  assert.match(result.screen, /not checked/i);
  assert.ok(
    result.report.results.some(
      (entry) => entry.result === "not_checked" && /interrupt/i.test(entry.reason),
    ),
    `screen:\n${result.screen}`,
  );
  assertPidsGone(pidsFrom(pidFile), "SIGINT");
});
