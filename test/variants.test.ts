import test from "node:test";
import assert from "node:assert/strict";
import { runConformance } from "./helpers.ts";

const VARIANTS = [
  "max_completion_tokens",
  "extra_system_message",
  "stream_error_frame",
  "retry_after_2",
  "other_error_type",
  "401_before_413",
  "preflight_status",
  "extra_log_lines",
  "omit_unknown_fields",
];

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

test("a relay that differs only where the contract leaves room has no failed rule", async () => {
  const result = await runConformance({
    ...FAST,
    variant: VARIANTS.join(","),
  });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  const failed = result.report.results
    .filter((entry) => entry.result === "failed")
    .map((entry) => `${entry.id}: ${entry.observed}`);
  assert.deepEqual(failed, [], `screen:\n${result.screen}`);
  assert.equal(result.report.verdict, "conformant", `screen:\n${result.screen}`);
  assert.equal(result.exitCode, 0);
});
