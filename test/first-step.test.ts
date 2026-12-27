import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { runConformance } from "./helpers.ts";

async function startOtherProvider(): Promise<{
  url: string;
  requests: number;
  close(): Promise<void>;
}> {
  let requests = 0;
  const server = http.createServer((req, res) => {
    if ((req.method ?? "GET") === "POST" && (req.url ?? "").endsWith("/chat/completions")) {
      requests++;
    }
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-other",
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    get requests() {
      return requests;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

test("a relay pointed at another provider sends one request and stops with exit 2", async () => {
  const other = await startOtherProvider();
  try {
    const result = await runConformance({
      declared: { keyWaitSeconds: 1 },
      relayEnv: { UPSTREAM_BASE_URL: other.url },
    });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    assert.equal(other.requests, 1);
    assert.equal(result.exitCode, 2);
    assert.match(result.screen, /real, paid model/i);
    const endpoint = result.report.results.find((item) => item.id === "endpoint.chat");
    assert.equal(endpoint?.result, "failed");
    for (const item of result.report.results) {
      if (item.id === "endpoint.chat") continue;
      assert.equal(item.result, "not_checked", `${item.id} should be not_checked`);
    }
  } finally {
    await other.close();
  }
});

test("a no-switch run is conformant with exit 0", async () => {
  const result = await runConformance({ declared: { keyWaitSeconds: 1 } });
  assert.ok(result.report, `no report; screen:\n${result.screen}`);
  assert.equal(result.report.verdict, "conformant", `screen:\n${result.screen}`);
  assert.equal(result.exitCode, 0);
  for (const item of result.report.results) {
    assert.equal(item.result, "passed", `${item.id} should pass`);
  }
});
