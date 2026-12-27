import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { URL } from "node:url";
import { writeErr } from "../report/output.ts";

export interface StartChildOptions {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  baseUrl: string;
  startSeconds: number;
  signal?: AbortSignal;
  onStdout?: (chunk: Buffer | string) => void;
}

const active = new Set<ChildProcessHandle>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const handle of active) {
      const pid = handle.child.pid;
      if (pid !== undefined) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // The group is already gone.
        }
      }
    }
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host, port });
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export class ChildProcessHandle {
  name: string;
  child: ChildProcess;
  stderrTail: string[] = [];
  exited: Promise<number | null>;
  private exitCode: number | null | undefined = undefined;
  private stderrPartial = "";
  private stopping: Promise<void> | undefined;

  constructor(name: string, child: ChildProcess) {
    this.name = name;
    this.child = child;
    this.exited = new Promise((resolve) => {
      child.once("exit", (code) => {
        this.exitCode = code;
        active.delete(this);
        resolve(code);
      });
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.stderrPartial += chunk;
      const lines = this.stderrPartial.split(/\r?\n/);
      this.stderrPartial = lines.pop() ?? "";
      for (const line of lines) {
        this.stderrTail.push(line);
        if (this.stderrTail.length > 20) this.stderrTail.shift();
      }
    });
  }

  get running(): boolean {
    return this.exitCode === undefined;
  }

  showStderr(): void {
    if (this.stderrPartial.length > 0) {
      this.stderrTail.push(this.stderrPartial);
      this.stderrPartial = "";
      while (this.stderrTail.length > 20) this.stderrTail.shift();
    }
    if (this.stderrTail.length === 0) return;
    writeErr(`--- ${this.name} stderr (last ${this.stderrTail.length} lines) ---\n`);
    writeErr(this.stderrTail.join("\n") + "\n");
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    if (this.stopping) return this.stopping;
    this.stopping = (async () => {
      const pid = this.child.pid;
      if (pid === undefined) return;
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        return;
      }
      const killed = await Promise.race([
        this.exited.then(() => true),
        sleep(2000).then(() => false),
      ]);
      if (!killed) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // Already gone.
        }
        await Promise.race([this.exited, sleep(1000)]);
      }
    })();
    return this.stopping;
  }
}

export async function startChildProcess(options: StartChildOptions): Promise<ChildProcessHandle> {
  installExitHook();
  const url = new URL(options.baseUrl);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    ...options.env,
  };
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (options.onStdout) {
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", options.onStdout);
  } else {
    child.stdout?.resume();
  }
  const handle = new ChildProcessHandle(options.name, child);
  active.add(handle);

  let spawnError: Error | undefined;
  child.once("error", (err) => {
    spawnError = err;
  });

  const deadline = Date.now() + options.startSeconds * 1000;
  let ready = false;
  while (Date.now() < deadline) {
    if (options.signal?.aborted) break;
    if (spawnError) break;
    if (!handle.running) break;
    if (await tcpProbe(host, port, Math.min(300, Math.max(50, deadline - Date.now())))) {
      ready = true;
      break;
    }
    if (options.signal?.aborted || spawnError || !handle.running) break;
    await sleep(50);
  }

  if (!ready) {
    await handle.stop();
    const aborted = options.signal?.aborted === true;
    if (!aborted) handle.showStderr();
    const reason = aborted
      ? "interrupted before it was ready"
      : (spawnError?.message ??
        (handle.running ? "did not listen in time" : "exited before it was ready"));
    throw new Error(`${options.name}: could not start (${reason})`);
  }
  return handle;
}

export async function stopAllChildren(): Promise<void> {
  await Promise.all([...active].map((handle) => handle.stop()));
}
