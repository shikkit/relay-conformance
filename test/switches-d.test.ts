import test from "node:test";
import assert from "node:assert/strict";
import { runConformance } from "./helpers.ts";
import { SWITCHES } from "./model-relay/switches.ts";

const PHASE_D_CHECKS = [
  "limits.per-user",
  "limits.turn-grace",
  "limits.concurrency",
  "limits.kill-switch",
  "limits.admitted-users",
  "limits.tenant",
  "estimate.broken-reply",
  "estimate.stopped-reply",
  "estimate.counts-toward-limit",
];

const ROWS = SWITCHES.filter((row) => PHASE_D_CHECKS.includes(row.check));

test("every rule of part D (limits and estimates) has a switch row", () => {
  const covered = new Set(SWITCHES.map((row) => row.check));
  for (const id of PHASE_D_CHECKS) {
    assert.ok(covered.has(id), `missing switch row for ${id}`);
  }
  assert.equal(ROWS.length, PHASE_D_CHECKS.length);
});

for (const row of ROWS) {
  test(`switch ${row.switch} fails ${row.check} and nothing else`, async () => {
    const result = await runConformance({
      switch: row.switch,
      declared: { keyWaitSeconds: 1, turnGraceSeconds: 1 },
    });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    const failed = result.report.results
      .filter((item) => item.result === "failed")
      .map((item) => item.id)
      .sort();
    const expectedFailed = [row.check, ...row.alsoFails.map((item) => item.check)].sort();
    assert.deepEqual(failed, expectedFailed, `screen:\n${result.screen}`);

    const target = result.report.results.find((item) => item.id === row.check);
    assert.equal(target?.result, "failed", `screen:\n${result.screen}`);
    assert.ok((target?.section ?? "").length > 0, "section is recorded");
    assert.ok((target?.expected ?? "").length > 0, "expected is recorded");
    assert.ok((target?.observed ?? "").length > 0, "observed is recorded");
    assert.equal(result.exitCode, 1);
  });
}
