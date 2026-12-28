import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

export interface RecordLine {
  raw: string;
  data: Record<string, unknown>;
  arrangement: string;
  at: number;
}

export interface StoredLine {
  raw: string;
  arrangement: string;
  at: number;
  decoded: string[];
}

export interface RecordStoreOptions {
  maxLineBytes?: number;
  maxTotalBytes?: number;
}

const REQUIRED_ANY = ["status", "outcome", "userId", "requestId", "request"];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      collectStrings(item, out);
    }
  }
}

export function present(value: string, lines: StoredLine[]): boolean {
  if (value.length === 0) return false;
  return lines.some(
    (line) =>
      line.raw.includes(value) || line.decoded.some((text) => text.includes(value)),
  );
}

export class RecordStore {
  records: RecordLine[] = [];
  messages: RecordLine[] = [];
  lines: StoredLine[] = [];
  truncated = false;
  totalBytes = 0;
  maxLineBytes: number;
  maxTotalBytes: number;
  private otherBytes = 0;
  private partials = new Map<string, string>();
  private dropping = new Set<string>();
  private waiters = new Set<() => void>();

  constructor(options: RecordStoreOptions = {}) {
    this.maxLineBytes = options.maxLineBytes ?? 64 * 1024;
    this.maxTotalBytes = options.maxTotalBytes ?? 4 * 1024 * 1024;
  }

  ingestLine(arrangement: string, line: string): void {
    const raw = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (raw.trim().length === 0) return;
    if (Buffer.byteLength(raw, "utf8") > this.maxLineBytes) {
      this.truncated = true;
      return;
    }
    let parsed: unknown;
    let isJson = true;
    try {
      parsed = JSON.parse(raw);
    } catch {
      isJson = false;
    }
    const decoded: string[] = [];
    if (isJson) collectStrings(parsed, decoded);
    const data =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined;
    const isMessage = data?.record === "messages";
    const hasAny =
      data !== undefined &&
      REQUIRED_ANY.some((key) => Object.prototype.hasOwnProperty.call(data, key));
    const isRecord = isMessage || hasAny;
    if (isRecord) {
      if (this.totalBytes + raw.length > this.maxTotalBytes) {
        this.truncated = true;
        return;
      }
      this.totalBytes += raw.length;
    } else {
      if (this.otherBytes + raw.length > this.maxTotalBytes) {
        this.truncated = true;
        return;
      }
      this.otherBytes += raw.length;
    }
    const at = Date.now();
    this.lines.push({ raw, arrangement, at, decoded });
    if (isMessage && data !== undefined) {
      this.messages.push({ raw, data, arrangement, at });
    } else if (hasAny && data !== undefined) {
      this.records.push({ raw, data, arrangement, at });
    }
    this.notify();
  }

  ingestChunk(arrangement: string, chunk: Buffer | string): void {
    let text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    while (text.length > 0) {
      const newline = text.indexOf("\n");
      if (this.dropping.has(arrangement)) {
        if (newline < 0) return;
        this.dropping.delete(arrangement);
        text = text.slice(newline + 1);
        continue;
      }
      const piece = newline >= 0 ? text.slice(0, newline) : text;
      let partial = (this.partials.get(arrangement) ?? "") + piece;
      if (newline >= 0) {
        text = text.slice(newline + 1);
        this.partials.set(arrangement, "");
        this.ingestLine(arrangement, partial);
        partial = "";
      } else {
        if (Buffer.byteLength(partial, "utf8") > this.maxLineBytes) {
          this.truncated = true;
          this.dropping.add(arrangement);
          this.partials.set(arrangement, "");
        } else {
          this.partials.set(arrangement, partial);
        }
        return;
      }
    }
  }

  attachStream(arrangement: string, stream: Readable | null): void {
    if (!stream) return;
    stream.setEncoding("utf8");
    stream.on("data", (chunk: Buffer | string) => this.ingestChunk(arrangement, chunk));
  }

  private notify(): void {
    for (const notify of [...this.waiters]) notify();
  }

  private satisfied(count: number | ((records: RecordLine[]) => boolean)): boolean {
    return typeof count === "number" ? this.records.length >= count : count(this.records);
  }

  async waitFor(
    count: number | ((records: RecordLine[]) => boolean),
    timeoutMs: number,
  ): Promise<boolean> {
    if (this.satisfied(count)) return true;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const got = await new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (value: boolean): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.waiters.delete(onNotify);
          resolve(value);
        };
        const onNotify = (): void => {
          if (this.satisfied(count)) finish(true);
        };
        const timer = setTimeout(() => finish(false), Math.min(remaining, 100));
        this.waiters.add(onNotify);
        if (this.satisfied(count)) finish(true);
      });
      if (got) return true;
      if (this.satisfied(count)) return true;
      await sleep(Math.min(20, Math.max(0, deadline - Date.now())));
    }
    return this.satisfied(count);
  }
}

export class FileRecordSource {
  store: RecordStore;
  arrangement: string;
  path: string;
  intervalMs: number;
  private offset = 0;
  private partial = "";
  private decoder = new StringDecoder("utf8");
  private timer: NodeJS.Timeout | undefined;

  constructor(
    store: RecordStore,
    arrangement: string,
    path: string,
    intervalMs = 50,
  ) {
    this.store = store;
    this.arrangement = arrangement;
    this.path = path;
    this.intervalMs = intervalMs;
  }

  start(): void {
    try {
      this.offset = statSync(this.path).size;
    } catch {
      this.offset = 0;
    }
    this.poll();
    this.timer = setInterval(() => this.poll(), this.intervalMs);
    this.timer.unref?.();
  }

  poll(): void {
    let size: number;
    try {
      size = statSync(this.path).size;
    } catch {
      return;
    }
    if (size <= this.offset) return;
    const fd = openSync(this.path, "r");
    try {
      const length = size - this.offset;
      const buffer = Buffer.alloc(length);
      const read = readSync(fd, buffer, 0, length, this.offset);
      this.offset += read;
      if (read > 0) {
        let text = this.partial + this.decoder.write(buffer.subarray(0, read));
        let newline = text.indexOf("\n");
        while (newline >= 0) {
          this.store.ingestLine(this.arrangement, text.slice(0, newline));
          text = text.slice(newline + 1);
          newline = text.indexOf("\n");
        }
        this.partial = text;
      }
    } finally {
      closeSync(fd);
    }
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.poll();
  }
}
