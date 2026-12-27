import { spawn, type ChildProcess } from "node:child_process";
import net from "node:net";
import { URL } from "node:url";
import { writeErr } from "../report/output.ts";

export interface ChildAttempt {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  baseUrl: string;
}

export interface StartChildOptions extends ChildAttempt {
  name: string;
  startSeconds: number;
  signal?: AbortSignal;
  onStdout?: (chunk: Buffer | string) => void;
  restart?: (attempt: number) => Promise<ChildAttempt>;
  maxAttempts?: number;
}

export class ChildStartError extends Error {
  retryable: boolean;
  exitCode: number | null | undefined;
  showDetails: (() => void) | undefined;

  constructor(
    message: string,
    retryable: boolean,
    exitCode?: number | null,
  ) {
    super(message);
    this.name = "ChildStartError";
    this.retryable = retryable;
    this.exitCode = exitCode;
  }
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
  private exitState: number | null | undefined = undefined;
  private stderrPartial = "";
  private stopping: Promise<void> | undefined;

  constructor(name: string, child: ChildProcess) {
    this.name = name;
    this.child = child;
    this.exited = new Promise((resolve) => {
      child.once("exit", (code) => {
        this.exitState = code;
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

  get exitCode(): number | null | undefined {
    return this.exitState;
  }

  get running(): boolean {
    return this.exitState === undefined;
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

const PING_TIMEOUT_MS = 150;
const SETTLE_MS = 200;

async function startChildAttempt(
  name: string,
  startSeconds: number,
  signal: AbortSignal | undefined,
  onStdout: ((chunk: Buffer | string) => void) | undefined,
  attempt: ChildAttempt,
): Promise<ChildProcessHandle> {
  const url = new URL(attempt.baseUrl);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  const aborted = (): boolean => signal?.aborted === true;

  if (aborted()) {
    throw new ChildStartError(`${name}: could not start (interrupted before it was ready)`, false);
  }
  if (await tcpProbe(host, port, PING_TIMEOUT_MS)) {
    throw new ChildStartError(`${name}: could not start (port ${port} is already in use)`, true);
  }
  if (aborted()) {
    throw new ChildStartError(`${name}: could not start (interrupted before it was ready)`, false);
  }

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    ...attempt.env,
  };
  const child = spawn(attempt.command, attempt.args, {
    cwd: attempt.cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (onStdout) {
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", onStdout);
  } else {
    child.stdout?.resume();
  }
  const handle = new ChildProcessHandle(name, child);
  active.add(handle);

  let spawnError: Error | undefined;
  child.once("error", (err) => {
    spawnError = err;
  });

  const deadline = Date.now() + startSeconds * 1000;
  let ready = false;
  while (Date.now() < deadline) {
    if (aborted() || spawnError || !handle.running) break;
    const probeBudget = Math.min(200, Math.max(25, deadline - Date.now()));
    if (await tcpProbe(host, port, probeBudget)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const settleMs = Math.min(SETTLE_MS, remaining);
      const settled = await Promise.race([
        handle.exited.then((code) => ({ exited: true as const, code })),
        sleep(settleMs).then(() => ({ exited: false as const })),
      ]);
      if (settled.exited) break;
      if (aborted() || spawnError || !handle.running) break;
      const confirmBudget = Math.min(150, Math.max(25, deadline - Date.now()));
      if (await tcpProbe(host, port, confirmBudget)) {
        ready = true;
        break;
      }
    }
    if (aborted() || spawnError || !handle.running) break;
    await sleep(Math.min(50, Math.max(0, deadline - Date.now())));
  }

  if (!ready) {
    const exitCode = handle.exitCode;
    await handle.stop();
    const abortedNow = aborted();
    const reason = abortedNow
      ? "interrupted before it was ready"
      : (spawnError?.message ??
        (handle.running
          ? "did not listen in time"
          : `exited before it was ready${typeof exitCode === "number" ? ` with code ${exitCode}` : ""}`));
    const retryable = !abortedNow && spawnError === undefined && !handle.running;
    const error = new ChildStartError(
      `${name}: could not start (${reason})`,
      retryable,
      exitCode,
    );
    error.showDetails = () => {
      if (!abortedNow) handle.showStderr();
    };
    throw error;
  }
  return handle;
}

export async function startChildProcess(options: StartChildOptions): Promise<ChildProcessHandle> {
  installExitHook();
  const maxAttempts =
    options.restart === undefined
      ? 1
      : Math.max(1, Math.min(options.maxAttempts ?? 4, 10));
  let attempt = 0;
  let lastError: ChildStartError | undefined;
  for (;;) {
    let current: ChildAttempt;
    if (attempt === 0) {
      current = options;
    } else {
      try {
        current = await options.restart!(attempt);
      } catch (err) {
        lastError?.showDetails?.();
        throw err;
      }
    }
    try {
      return await startChildAttempt(
        options.name,
        options.startSeconds,
        options.signal,
        options.onStdout,
        current,
      );
    } catch (err) {
      const failure =
        err instanceof ChildStartError
          ? err
          : new ChildStartError(
              err instanceof Error ? err.message : String(err),
              false,
            );
      lastError = failure;
      attempt++;
      if (
        !failure.retryable ||
        options.restart === undefined ||
        attempt >= maxAttempts ||
        options.signal?.aborted === true
      ) {
        failure.showDetails?.();
        throw failure;
      }
    }
  }
}

export async function stopAllChildren(): Promise<void> {
  await Promise.all([...active].map((handle) => handle.stop()));
}
