import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface PortLease {
  host: string;
  port: number;
  release(): void;
}

const lockDir = join(
  tmpdir(),
  `relay-conformance-ports-${typeof process.getuid === "function" ? process.getuid() : "user"}`,
);
const owned = new Set<string>();
let cleanupInstalled = false;

function installCleanup(): void {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.once("exit", () => {
    for (const file of owned) {
      try {
        unlinkSync(file);
      } catch {
        // Already gone.
      }
    }
    owned.clear();
  });
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function lockIsStale(file: string): boolean {
  try {
    const raw = readFileSync(file, "utf8");
    let pid: number | undefined;
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed.pid === "number") pid = parsed.pid;
    } catch {
      const plain = Number(raw.trim());
      if (Number.isInteger(plain)) pid = plain;
    }
    if (pid !== undefined) return !pidAlive(pid);
    const age = Date.now() - statSync(file).mtimeMs;
    return age > 2000;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return true;
    return false;
  }
}

function tryClaim(port: number): string | undefined {
  const file = join(lockDir, `port-${port}.lock`);
  for (let tries = 0; tries < 3; tries++) {
    try {
      const fd = openSync(file, "wx", 0o600);
      try {
        writeSync(fd, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`);
      } finally {
        closeSync(fd);
      }
      owned.add(file);
      return file;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return undefined;
      if (!lockIsStale(file)) return undefined;
      try {
        unlinkSync(file);
      } catch {
        // Another process removed or claimed it.
      }
    }
  }
  return undefined;
}

function ephemeralPort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export async function reservePort(host = "127.0.0.1"): Promise<PortLease> {
  installCleanup();
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 50; attempt++) {
    const port = await ephemeralPort(host);
    if (port === 0) continue;
    const file = tryClaim(port);
    if (file === undefined) continue;
    let released = false;
    return {
      host,
      port,
      release(): void {
        if (released) return;
        released = true;
        owned.delete(file);
        try {
          unlinkSync(file);
        } catch {
          // Already gone.
        }
      },
    };
  }
  throw new Error("could not reserve a free port");
}
