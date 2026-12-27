import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { runConformance } from "./helpers.ts";

const repoRoot = join(import.meta.dirname, "..");
const modelRelayMain = join(import.meta.dirname, "model-relay", "main.ts");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function startSecondRelay(
  port: number,
  env: Record<string, string>,
): Promise<{ close(): Promise<void> }> {
  const child = spawn(process.execPath, [modelRelayMain], {
    cwd: repoRoot,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env, PORT: String(port) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr?.setEncoding("utf8");
  let stderr = "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`second model relay did not start: ${stderr}`)), 8_000);
    timer.unref?.();
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      if (/listening on \d+/.test(stderr)) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`second model relay exited ${code}: ${stderr}`));
    });
  });
  return {
    close: async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 2_000);
        timer.unref?.();
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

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

test("a non-main arrangement that answers from another provider stops the run after one request", async () => {
  const other = await startOtherProvider();
  const secondPort = await freePort();
  const providerPort = await freePort();
  const keysPort = await freePort();
  const silentKeysPort = await freePort();
  const second = await startSecondRelay(secondPort, {
    AUTH_MODE: "jwks",
    JWKS_URL: `http://127.0.0.1:${keysPort}/jwks.json`,
    JWT_ISSUER: "https://relay-conformance.invalid",
    JWT_AUDIENCE: "relay-conformance",
    USER_CLAIM: "sub",
    UPSTREAM_BASE_URL: other.url,
    PROVIDER_API_KEY: "pk-second-model-relay-0123456789",
    MODEL: "relay-conformance",
    BASE_PATH: "/x/v1",
    LIMIT_TOKENS: "100",
    MAX_OUTPUT_TOKENS: "64",
    MAX_REQUEST_BYTES: "4096",
    MAX_CONCURRENT_PER_USER: "2",
    TURN_GRACE_CALLS: "4",
    TURN_GRACE_SECONDS: "4",
    UPSTREAM_TIMEOUT_SECONDS: "2",
    STREAM_IDLE_TIMEOUT_SECONDS: "2",
    KEY_WAIT_SECONDS: "1",
    CORS_ALLOWED_ORIGINS: "https://app.example",
    ACTIONS_OFF: "pay",
    REPORTS: "on",
    ALLOWANCES: "on",
    REQUEST_ID: "on",
  });
  try {
    const result = await runConformance({
      declared: { keyWaitSeconds: 1 },
      arrangementOverrides: {
        admitted_users: { baseUrl: `http://127.0.0.1:${secondPort}/x/v1` },
      },
      setupOverrides: {
        listen: { providerPort, keysPort, silentKeysPort },
      },
    });
    assert.ok(result.report, `no report; screen:\n${result.screen}`);
    assert.equal(other.requests, 1, "only the first chat request may leave the suite's provider");
    assert.equal(result.exitCode, 2, result.screen);
    assert.match(result.screen, /may be connected to a real, paid model/i);
    assert.notEqual(result.report.verdict, "conformant");
    assert.equal(
      result.report.results.find((item) => item.id === "endpoint.chat")?.result,
      "passed",
    );
  } finally {
    await second.close();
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
