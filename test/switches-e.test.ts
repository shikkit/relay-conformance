import test from "node:test";
import assert from "node:assert/strict";
import { PLAN_OPTIONAL, runConformance } from "./helpers.ts";
import { SWITCHES } from "./model-relay/switches.ts";

const PHASE_E_CHECKS = [
  "cors.preflight",
  "cors.many-headers",
  "cors.other-origin",
  "cors.expose",
  "cors.no-wildcard",
  "reports.accepted",
  "reports.bad-body",
  "reports.too-large",
  "reports.token",
  "reports.kill-switch",
  "reports.at-limit",
  "reports.no-slot",
  "actions-off.list",
  "actions-off.token",
  "actions-off.kill-switch",
  "actions-off.not-admitted",
  "actions-off.at-limit",
  "actions-off.no-slot",
  "records.request-id",
];

const ROWS = SWITCHES.filter((row) => PHASE_E_CHECKS.includes(row.check));

test("every rule of part E (origins, reports, actions, request id) has a switch row", () => {
  const covered = new Set(SWITCHES.map((row) => row.check));
  for (const id of PHASE_E_CHECKS) {
    assert.ok(covered.has(id), `missing switch row for ${id}`);
  }
  assert.equal(ROWS.length, PHASE_E_CHECKS.length);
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

interface OptionalGroup {
  feature: "cors" | "reports" | "actionsOff" | "requestId";
  rules: string[];
  offEnv: Record<string, string>;
}

const OPTIONAL_GROUPS: OptionalGroup[] = [
  {
    feature: "cors",
    rules: ["cors.preflight", "cors.many-headers", "cors.expose"],
    offEnv: { CORS_ALLOWED_ORIGINS: "" },
  },
  {
    feature: "reports",
    rules: [
      "reports.accepted",
      "reports.bad-body",
      "reports.too-large",
      "reports.token",
      "reports.kill-switch",
      "reports.at-limit",
      "reports.no-slot",
    ],
    offEnv: { REPORTS: "off" },
  },
  {
    feature: "actionsOff",
    rules: [
      "actions-off.list",
      "actions-off.token",
      "actions-off.kill-switch",
      "actions-off.not-admitted",
      "actions-off.at-limit",
      "actions-off.no-slot",
    ],
    offEnv: { ALLOWANCES: "off" },
  },
  {
    feature: "requestId",
    rules: ["records.request-id"],
    offEnv: { REQUEST_ID: "off" },
  },
];

for (const group of OPTIONAL_GROUPS) {
  test(`optional ${group.feature} declared absent and not offered gives not_offered`, async () => {
    const result = await runConformance({
      optional: { [group.feature]: false },
      relayEnv: group.offEnv,
      declared: { keyWaitSeconds: 1, turnGraceSeconds: 1 },
    });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    const report = result.report;
    for (const id of group.rules) {
      const item = report.results.find((entry) => entry.id === id);
      assert.equal(item?.result, "not_offered", `${id}; screen:\n${result.screen}`);
    }
  });

  test(`optional ${group.feature} declared absent but answering fails its rules`, async () => {
    const result = await runConformance({
      optional: { [group.feature]: false },
      declared: { keyWaitSeconds: 1, turnGraceSeconds: 1 },
    });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    const report = result.report;
    for (const id of group.rules) {
      const item = report.results.find((entry) => entry.id === id);
      assert.equal(item?.result, "failed", `${id}; screen:\n${result.screen}`);
    }
  });

  test(`optional ${group.feature} left out gives not_checked`, async () => {
    const optional: Record<string, boolean | undefined> = { ...PLAN_OPTIONAL };
    delete optional[group.feature];
    const result = await runConformance({
      setupOverrides: { optional },
      declared: { keyWaitSeconds: 1, turnGraceSeconds: 1 },
    });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    const report = result.report;
    for (const id of group.rules) {
      const item = report.results.find((entry) => entry.id === id);
      assert.equal(item?.result, "not_checked", `${id}; screen:\n${result.screen}`);
    }
  });
}
