import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  cleanRelayText,
  formatUncaught,
  redact,
  redactValue,
  registerSecret,
  resetSecrets,
  serialize,
} from "../src/report/output.ts";

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}

test("long secrets and every 16-character part are hidden", () => {
  resetSecrets();
  const secret = "abcdefghijklmnopqrstuvwxyz0123456789";
  registerSecret(secret);
  assert.equal(redact(`before ${secret} after`), "before [hidden] after");
  const part = secret.slice(4, 30);
  assert.equal(redact(`x${part}y`), "x[hidden]y");
  const hidden = redact(`inside ${secret.slice(9, 9 + 16)} end`);
  assert.ok(hidden.includes("[hidden]"));
  assert.ok(!hidden.includes(secret.slice(9, 9 + 16)));
});

test("short secrets are replaced whole", () => {
  resetSecrets();
  registerSecret("short");
  assert.equal(redact("a short value"), "a [hidden] value");
});

test("nested report values are redacted before serialising", () => {
  resetSecrets();
  const secret = "tok_abcdefghijklmnopqrstuvwxyz";
  registerSecret(secret);
  const report = {
    verdict: "failed",
    results: [{ id: "x", observed: `relay echoed Bearer ${secret} here` }],
    notes: [secret, { deep: ["plain", secret.slice(0, 20)] }],
  };
  const text = serialize(report);
  assert.ok(text.includes("[hidden]"));
  assert.ok(!text.includes(secret.slice(0, 16)));
  const value = redactValue(report) as typeof report;
  assert.ok(!JSON.stringify(value).includes(secret.slice(0, 16)));
});

test("uncaught errors are formatted through the redacting module", () => {
  resetSecrets();
  const secret = "party_abcdefghijklmnopqrstuvwxyz";
  registerSecret(secret);
  const text = formatUncaught(new Error(`boom ${secret}`));
  assert.ok(text.includes("boom"));
  assert.ok(text.includes("[hidden]"));
  assert.ok(!text.includes(secret.slice(0, 16)));
});

test("relay text is cleaned and cut to 200 characters", () => {
  const input = "a\u0000b\u0007c\u001bd\n\t" + "x".repeat(400);
  const cleaned = cleanRelayText(input);
  assert.equal(cleaned.length, 200);
  assert.ok(!/[\u0000-\u001f\u007f]/.test(cleaned));
  assert.ok(cleaned.startsWith("abcd"));
  assert.equal(cleanRelayText("short"), "short");
});

test("only src/report/output.ts writes to the screen or files", () => {
  const root = join(import.meta.dirname, "..", "src");
  const forbidden =
    /console\.|process\.stdout|process\.stderr|\bwriteFile|\bappendFile|\bcreateWriteStream/;
  const offenders: string[] = [];
  for (const file of sourceFiles(root)) {
    if (file.endsWith(join("report", "output.ts"))) continue;
    const text = readFileSync(file, "utf8");
    if (forbidden.test(text)) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});
