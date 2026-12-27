import test from "node:test";
import assert from "node:assert/strict";
import { CHECKS } from "../src/checks/list.ts";
import { SWITCHES } from "./model-relay/switches.ts";

test("every full-level rule has a row in the model relay switches", () => {
  const covered = new Set(SWITCHES.map((row) => row.check));
  for (const check of CHECKS) {
    if (!check.levels.includes("full")) continue;
    assert.ok(covered.has(check.id), `missing switch row for rule ${check.id}`);
  }
});

test("every alsoFails entry names a rule and gives a reason", () => {
  for (const row of SWITCHES) {
    for (const extra of row.alsoFails) {
      assert.ok(extra.check.length > 0, `${row.switch}: alsoFails entry has no rule`);
      assert.ok(
        typeof extra.reason === "string" && extra.reason.trim().length > 0,
        `${row.switch}: alsoFails entry for ${extra.check} has no reason`,
      );
    }
  }
});
