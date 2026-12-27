import { appendFileSync, writeSync } from "node:fs";
import { loadConfig, startRelay } from "./relay.ts";

try {
  const startupPadding = Number(process.env.STARTUP_PADDING_BYTES ?? "0");
  if (Number.isFinite(startupPadding) && startupPadding > 0) {
    const chunk = Buffer.alloc(4096, "x");
    chunk[chunk.length - 1] = 0x0a;
    let written = 0;
    while (written < startupPadding) {
      writeSync(1, chunk);
      written += chunk.length;
    }
  }
  const relay = await startRelay(loadConfig());
  const pidFile = process.env.PID_FILE;
  if (pidFile !== undefined && pidFile.length > 0) {
    try {
      appendFileSync(pidFile, `${process.pid}\n`, "utf8");
    } catch {
      // Best effort for tests that check cleanup.
    }
  }
  process.stderr.write(`model relay listening on ${relay.port}\n`);
  const stop = (): void => {
    relay.close().finally(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
