import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runConformance } from "./helpers.ts";

const FAST = {
  declared: {
    maxTokens: 64,
    tokensPerUser: 100,
    requestsAtOnce: 2,
    maxRequestBytes: 4096,
    turnGraceCalls: 2,
    turnGraceSeconds: 1,
    providerTimeoutSeconds: 1,
    streamSilenceSeconds: 1,
    keyWaitSeconds: 1,
  },
  limits: {
    runSeconds: 40,
    requestSeconds: 4,
    startSeconds: 8,
    recordSeconds: 2,
    toleranceSeconds: 1,
  },
};

function windowsOf(secret: string): string[] {
  const out: string[] = [];
  if (secret.length < 16) return out;
  for (let i = 0; i + 16 <= secret.length; i++) out.push(secret.slice(i, i + 16));
  return out;
}

test("a relay that repeats tokens in errors and records fails only those two rules and leaks nothing to output", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rc-secrets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const secretsPath = join(dir, "secrets.jsonl");
  const result = await runConformance({
    ...FAST,
    variant: "repeat-token",
    relayEnv: { REPEAT_SECRETS_FILE: secretsPath },
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  const failed = result.report.results
    .filter((entry) => entry.result === "failed")
    .map((entry) => entry.id)
    .sort();
  assert.deepEqual(
    failed,
    ["content.no-secrets", "errors.no-secrets", "records.no-content"],
    `screen:\n${result.screen}`,
  );
  assert.equal(result.exitCode, 1);

  assert.ok(existsSync(secretsPath), "the model relay recorded the repeated values");
  const secrets: string[] = [];
  for (const line of readFileSync(secretsPath, "utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    const item = JSON.parse(line) as {
      token?: string;
      authorization?: string;
      providerKey?: string;
      providerAuthorization?: string;
    };
    for (const value of [
      item.token,
      item.authorization,
      item.providerKey,
      item.providerAuthorization,
    ]) {
      if (typeof value === "string" && value.length >= 16) secrets.push(value);
    }
  }
  assert.ok(secrets.length > 0, "at least one 16-character secret was repeated");
  const reportText = result.reportText ?? JSON.stringify(result.report);
  for (const text of [result.screen, reportText]) {
    assert.ok(text.includes("[hidden]"), "repeated secrets are replaced by [hidden]");
    for (const secret of new Set(secrets)) {
      for (const part of windowsOf(secret)) {
        assert.ok(!text.includes(part), `output held a 16-character part of a secret`);
      }
    }
  }
});
