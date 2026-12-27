import { appendFileSync } from "node:fs";
import { loadConfig, startRelay } from "./relay.ts";

try {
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
