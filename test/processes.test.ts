import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSetup } from "../src/setup/load.ts";
import { startChildProcess } from "../src/setup/processes.ts";
import { reservePort } from "../src/setup/ports.ts";
import { runFull } from "../src/run.ts";
import type { CheckDefinition } from "../src/checks/list.ts";

const repoRoot = join(import.meta.dirname, "..");
const modelRelayMain = join(import.meta.dirname, "model-relay", "main.ts");

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function holdPort(): Promise<{ port: number; close(): Promise<void> }> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

test("a port already held by another listener is not taken as the child ready", async () => {
  const holder = await holdPort();
  try {
    const started = Date.now();
    await assert.rejects(
      startChildProcess({
        name: "taken",
        command: process.execPath,
        args: [modelRelayMain],
        env: { PORT: String(holder.port) },
        cwd: repoRoot,
        baseUrl: `http://127.0.0.1:${holder.port}/v1`,
        startSeconds: 2,
      }),
      /could not start/,
    );
    assert.ok(Date.now() - started < 1500, "the taken port was refused without waiting");
  } finally {
    await holder.close();
  }
});

test("a child that exits early is retried with a fresh port", async () => {
  const first = await reservePort("127.0.0.1");
  const second = await reservePort("127.0.0.1");
  let restarts = 0;
  let handle: Awaited<ReturnType<typeof startChildProcess>> | undefined;
  try {
    handle = await startChildProcess({
      name: "retry",
      command: process.execPath,
      args: ["-e", "process.exit(3)"],
      env: {},
      cwd: repoRoot,
      baseUrl: `http://127.0.0.1:${first.port}/v1`,
      startSeconds: 3,
      restart: async (attempt) => {
        restarts = attempt;
        return {
          command: process.execPath,
          args: [modelRelayMain],
          env: { PORT: String(second.port) },
          cwd: repoRoot,
          baseUrl: `http://127.0.0.1:${second.port}/v1`,
        };
      },
    });
    assert.equal(restarts, 1);
    assert.equal(handle.running, true);
  } finally {
    await handle?.stop();
    first.release();
    second.release();
  }
});

test("a child that writes a large amount to stdout before listening starts with no stdout reader", async () => {
  const lease = await reservePort("127.0.0.1");
  let handle: Awaited<ReturnType<typeof startChildProcess>> | undefined;
  try {
    handle = await startChildProcess({
      name: "padded-stdout",
      command: process.execPath,
      args: [modelRelayMain],
      env: {
        PORT: String(lease.port),
        STARTUP_PADDING_BYTES: "262144",
      },
      cwd: repoRoot,
      baseUrl: `http://127.0.0.1:${lease.port}/v1`,
      startSeconds: 4,
    });
    assert.equal(handle.running, true);
  } finally {
    await handle?.stop();
    lease.release();
  }
});

test("a relay that exits during the run is reported as exited", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rc-process-exit-"));
  tempDirs.push(dir);
  const setupPath = join(dir, "setup.json");
  const script = [
    'import http from "node:http";',
    "const port = Number(process.env.PORT);",
    "const server = http.createServer((req, res) => {",
    '  res.writeHead(200, { "content-type": "application/json" });',
    "  res.end('{}');",
    "});",
    'server.listen(port, "127.0.0.1", () => {',
    "  setTimeout(() => server.close(() => process.exit(4)), 800);",
    "});",
  ].join("\n");
  writeFileSync(
    setupPath,
    JSON.stringify({
      arrangements: {
        main: {
          command: process.execPath,
          args: ["--input-type=module", "-e", script],
          env: { PORT: "{port}" },
          baseUrl: "http://127.0.0.1:{port}/v1",
        },
      },
      limits: {
        runSeconds: 5,
        requestSeconds: 0.4,
        startSeconds: 2,
        recordSeconds: 0.2,
        toleranceSeconds: 0.2,
      },
    }),
  );
  const setup = loadSetup(setupPath);
  const check: CheckDefinition = {
    id: "process.exit-during-run",
    title: "the relay exits during the run",
    contract: "wire.relay",
    version: "1.10.1",
    section: "1",
    levels: ["full"],
    stage: "first",
    async run(ctx) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2500);
        if (ctx.signal.aborted) {
          clearTimeout(timer);
          resolve();
          return;
        }
        ctx.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      return { result: "not_checked", reason: "the check did not finish" };
    },
  };
  const run = await runFull({ setup, checks: [check] });
  const reasons = run.report.reasons.join("\n");
  assert.match(reasons, /exited during the run/);
  assert.match(run.report.results[0].reason, /exited during the run/);
  assert.notEqual(run.report.verdict, "conformant");
  assert.equal(run.exitCode, 2);
});
