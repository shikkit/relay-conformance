import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runConformance } from "./helpers.ts";

const MESSAGE_CONTENT_RULES = [
  "content.message-text",
  "content.message-permission",
  "content.message-scope",
  "content.message-cut",
  "content.message-called",
  "content.message-only",
];

const ACTION_CONTENT_RULES = ["content.action-record", "content.action-only"];

const OPTIONAL_CONTENT_RULES = [...MESSAGE_CONTENT_RULES, ...ACTION_CONTENT_RULES];

const ALL_CONTENT_RULES = [...OPTIONAL_CONTENT_RULES, "content.no-secrets"];

const CONTENT_SWITCHES = [
  "record-message-text",
  "record-action-content-off",
  "no-message-record",
  "ignore-message-permission",
  "record-earlier-messages",
  "no-text-cut",
  "record-refused-text",
  "record-summary-text",
  "message-setting-records-actions",
  "drop-action-content",
  "drop-action-result",
  "action-setting-records-messages",
  "record-token-in-content",
];

const FAST = {
  declared: { keyWaitSeconds: 1, turnGraceSeconds: 1 },
  limits: { recordSeconds: 2 },
};

function resultFor(
  report: NonNullable<Awaited<ReturnType<typeof runConformance>>["report"]>,
  id: string,
): string | undefined {
  return report.results.find((entry) => entry.id === id)?.result;
}

test("record-message-text fails records.no-content", async () => {
  const result = await runConformance({ switch: "record-message-text" });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  const failed = result.report.results
    .filter((entry) => entry.result === "failed")
    .map((entry) => entry.id);
  assert.deepEqual(failed, ["records.no-content"], `screen:\n${result.screen}`);
});

test("record-message-text with both content features disabled still fails records.no-content", async () => {
  const result = await runConformance({
    switch: "record-message-text",
    optional: { recordedMessages: false, recordedActionContent: false },
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  const failed = result.report.results
    .filter((entry) => entry.result === "failed")
    .map((entry) => entry.id);
  assert.deepEqual(failed, ["records.no-content"], `screen:\n${result.screen}`);
});

test("record-action-content-off fails records.no-content", async () => {
  const result = await runConformance({ switch: "record-action-content-off" });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  const failed = result.report.results
    .filter((entry) => entry.result === "failed")
    .map((entry) => entry.id);
  assert.deepEqual(failed, ["records.no-content"], `screen:\n${result.screen}`);
});

test("drop-action-result fails content.action-record", async () => {
  const result = await runConformance({ switch: "drop-action-result" });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  const failed = result.report.results
    .filter((entry) => entry.result === "failed")
    .map((entry) => entry.id);
  assert.deepEqual(failed, ["content.action-record"], `screen:\n${result.screen}`);
});

test("record-summary-text fails content.message-called", async () => {
  const result = await runConformance({ switch: "record-summary-text" });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  const failed = result.report.results
    .filter((entry) => entry.result === "failed")
    .map((entry) => entry.id);
  assert.deepEqual(failed, ["content.message-called"], `screen:\n${result.screen}`);
});

test("record-refused-text with a 403 answer still fails content.message-called", async () => {
  const result = await runConformance({
    ...FAST,
    switch: ["record-refused-text", "wrong-refused-status"],
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(resultFor(result.report, "content.message-called"), "failed", result.screen);
});

test("accept-missing-token makes content.message-called not_checked", async () => {
  const result = await runConformance({ ...FAST, switch: "accept-missing-token" });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(resultFor(result.report, "content.message-called"), "not_checked", result.screen);
});

test("an unenforced user token limit makes content.message-called not_checked", async () => {
  const result = await runConformance({
    ...FAST,
    relayEnv: { LIMIT_TOKENS: "100000" },
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(resultFor(result.report, "content.message-called"), "not_checked", result.screen);
});

test("a message record whose requestId differs from its chat record fails content.message-text", async () => {
  const result = await runConformance({
    ...FAST,
    switch: "other-request-id",
    relayEnv: { REQUEST_ID: "off" },
    optional: { requestId: false },
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(resultFor(result.report, "content.message-text"), "failed", result.screen);
});

test("with the content features omitted the optional content rules are not_checked and the run is conformant", async () => {
  const result = await runConformance({
    ...FAST,
    omitArrangements: ["messages_on", "action_content_on"],
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(result.exitCode, 0, result.screen);
  assert.equal(result.report.verdict, "conformant", result.screen);
  for (const id of OPTIONAL_CONTENT_RULES) {
    assert.equal(resultFor(result.report, id), "not_checked", id);
  }
  assert.equal(resultFor(result.report, "content.no-secrets"), "passed");
});

test("with both content features false their rules are not_offered and the run is conformant", async () => {
  const result = await runConformance({
    ...FAST,
    optional: { recordedMessages: false, recordedActionContent: false },
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(result.exitCode, 0, result.screen);
  assert.equal(result.report.verdict, "conformant", result.screen);
  for (const id of OPTIONAL_CONTENT_RULES) {
    assert.equal(resultFor(result.report, id), "not_offered", id);
  }
  assert.equal(resultFor(result.report, "content.no-secrets"), "passed");
});

test("with one content feature true and the other false, the offered kind passes and the run is conformant", async (t) => {
  const cases = [
    {
      name: "message text offered, action content not",
      optional: { recordedMessages: true, recordedActionContent: false },
      passed: MESSAGE_CONTENT_RULES,
      notOffered: ACTION_CONTENT_RULES,
    },
    {
      name: "action content offered, message text not",
      optional: { recordedMessages: false, recordedActionContent: true },
      passed: ACTION_CONTENT_RULES,
      notOffered: MESSAGE_CONTENT_RULES,
    },
  ];
  for (const item of cases) {
    await t.test(item.name, async () => {
      const result = await runConformance({ ...FAST, optional: item.optional });
      assert.ok(result.report, `no report; screen:\n${result.screen}`);
      assert.equal(result.exitCode, 0, result.screen);
      assert.equal(result.report.verdict, "conformant", result.screen);
      for (const id of item.passed) {
        assert.equal(resultFor(result.report, id), "passed", `${id}\n${result.screen}`);
      }
      for (const id of item.notOffered) {
        assert.equal(resultFor(result.report, id), "not_offered", `${id}\n${result.screen}`);
      }
      assert.equal(resultFor(result.report, "content.no-secrets"), "passed");
    });
  }
});

test("a content feature set true without its arrangement exits 2 before sending a request", async () => {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(500, { "content-type": "application/json" });
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const urlOnlyMain = { baseUrl: `http://127.0.0.1:${port}/x/v1` };
  try {
    const missingMessages = await runConformance({
      ...FAST,
      omitArrangements: ["messages_on"],
      optional: { recordedMessages: true, recordedActionContent: false },
      arrangementOverrides: { main: urlOnlyMain },
    });
    assert.equal(missingMessages.exitCode, 2, missingMessages.screen);
    assert.match(missingMessages.screen, /setup error/i);
    assert.match(missingMessages.screen, /messages_on/);

    const missingActions = await runConformance({
      ...FAST,
      omitArrangements: ["action_content_on"],
      optional: { recordedMessages: false, recordedActionContent: true },
      arrangementOverrides: { main: urlOnlyMain },
    });
    assert.equal(missingActions.exitCode, 2, missingActions.screen);
    assert.match(missingActions.screen, /setup error/i);
    assert.match(missingActions.screen, /action_content_on/);

    assert.deepEqual(requests, []);
  } finally {
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }
});

test("an unswitched run with both content features passes every content and record rule", async () => {
  const result = await runConformance(FAST);
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(result.exitCode, 0, result.screen);
  assert.equal(result.report.verdict, "conformant", result.screen);
  for (const id of ALL_CONTENT_RULES) {
    assert.equal(resultFor(result.report, id), "passed", `${id}\n${result.screen}`);
  }
  assert.equal(resultFor(result.report, "records.request-id"), "passed");
  assert.equal(resultFor(result.report, "records.one-per-request"), "passed");
});

test("no content switch puts a token or key on screen or in the report", async (t) => {
  for (const switchName of CONTENT_SWITCHES) {
    await t.test(switchName, async () => {
      const dir = mkdtempSync(join(tmpdir(), "rc-content-secrets-"));
      try {
        const secretsPath = join(dir, "secrets.jsonl");
        const result = await runConformance({
          switch: [switchName, "repeat-token"],
          relayEnv: { REPEAT_SECRETS_FILE: secretsPath },
          declared: { keyWaitSeconds: 1, turnGraceSeconds: 1 },
          limits: { recordSeconds: 1 },
        });
        assert.ok(result.report, `no report; screen:\n${result.screen}`);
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
        const windows = new Set<string>();
        for (const secret of secrets) {
          for (let i = 0; i + 16 <= secret.length; i++) {
            windows.add(secret.slice(i, i + 16));
          }
        }
        const reportText = result.reportText ?? JSON.stringify(result.report);
        for (const text of [result.screen, reportText]) {
          let found: string | undefined;
          for (let i = 0; i + 16 <= text.length; i++) {
            const window = text.slice(i, i + 16);
            if (windows.has(window)) {
              found = window;
              break;
            }
          }
          assert.equal(found, undefined, `${switchName}: output held a 16-character part of a secret`);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
