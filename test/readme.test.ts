import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CHECKS, NEVER_CHECKED } from "../src/checks/list.ts";

const readme = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");

function ruleTableRows(): { id: string; section: string }[] {
  const start = readme.indexOf("## Rule table");
  assert.ok(start >= 0, "README has a Rule table section");
  const rest = readme.slice(start + "## Rule table".length);
  const next = rest.indexOf("\n## ");
  const table = next >= 0 ? rest.slice(0, next) : rest;
  const rows: { id: string; section: string }[] = [];
  for (const line of table.split("\n")) {
    if (!line.startsWith("| `")) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    const id = cells[0].replace(/^`|`$/g, "");
    const section = cells[2].replace(/^§/, "");
    rows.push({ id, section });
  }
  return rows;
}

test("the README rule table equals the check list ids and sections", () => {
  assert.deepEqual(
    ruleTableRows(),
    CHECKS.map((check) => ({ id: check.id, section: check.section })),
  );
});

test("the README lists every never-checked sentence", () => {
  for (const sentence of NEVER_CHECKED) {
    assert.ok(readme.includes(sentence), `README does not list: ${sentence}`);
  }
});
