import { writeFileSync } from "node:fs";

const secrets: string[] = [];
const windows = new Set<string>();
const WINDOW = 16;

export function resetSecrets(): void {
  secrets.length = 0;
  windows.clear();
}

export function registerSecret(value: string | null | undefined): void {
  if (typeof value !== "string" || value.length === 0) return;
  if (secrets.includes(value)) return;
  secrets.push(value);
  if (value.length >= WINDOW) {
    for (let i = 0; i + WINDOW <= value.length; i++) {
      windows.add(value.slice(i, i + WINDOW));
    }
  }
}

function markRange(marked: Uint8Array, text: string, needle: string): void {
  if (needle.length === 0) return;
  let from = 0;
  for (;;) {
    const at = text.indexOf(needle, from);
    if (at < 0) break;
    for (let i = at; i < at + needle.length; i++) marked[i] = 1;
    from = at + 1;
  }
}

export function redact(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text;
  if (secrets.length === 0) return text;
  const marked = new Uint8Array(text.length);
  for (let i = 0; i + WINDOW <= text.length; i++) {
    if (windows.has(text.slice(i, i + WINDOW))) {
      for (let j = i; j < i + WINDOW; j++) marked[j] = 1;
    }
  }
  for (const secret of secrets) {
    if (secret.length < WINDOW) markRange(marked, text, secret);
  }
  let out = "";
  let i = 0;
  while (i < text.length) {
    if (marked[i] === 1) {
      let j = i;
      while (j < text.length && marked[j] === 1) j++;
      out += "[hidden]";
      i = j;
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}

export function redactValue<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((item) => redactValue(item)) as T;
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(item);
    }
    return out as T;
  }
  return value;
}

export function serialize(value: unknown): string {
  const text = JSON.stringify(redactValue(value), null, 2) ?? "";
  return redact(text);
}

export function cleanRelayText(text: string, limit = 200): string {
  const cleaned = String(text).replace(/[\u0000-\u001f\u007f]/g, "");
  return cleaned.slice(0, limit);
}

export function formatUncaught(err: unknown): string {
  const raw = err instanceof Error ? (err.stack ?? err.message) : String(err);
  return redact(raw);
}

export function writeOut(text: string): void {
  process.stdout.write(redact(text));
}

export function writeErr(text: string): void {
  process.stderr.write(redact(text));
}

export function writeFileText(path: string, text: string): void {
  writeFileSync(path, redact(text), "utf8");
}

export function writeText(path: string, text: string): void {
  writeFileSync(path, redact(text), "utf8");
}

let installed = false;

export function installUncaughtHandlers(onFatal?: () => void): void {
  if (installed) return;
  installed = true;
  const fail = (err: unknown): void => {
    writeErr(formatUncaught(err) + "\n");
    try {
      onFatal?.();
    } finally {
      process.exitCode = 1;
    }
  };
  process.on("uncaughtException", (err) => {
    fail(err);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    fail(reason);
    process.exit(1);
  });
}
