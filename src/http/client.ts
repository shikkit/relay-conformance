import http from "node:http";
import https from "node:https";
import { randomBytes } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { registerSecret } from "../report/output.ts";

export interface ReplyPiece {
  at: number;
  bytes: number;
  data: string;
}

export interface SseFrame {
  at: number;
  data: string;
}

export interface ExchangeSent {
  path: string;
  method: string;
  fullUrl: string;
  user: string | null;
  conversationId?: string;
  lastMessageKind?: string;
  token: string | null;
  canaries: string[];
  marker?: string;
  origin?: string | null;
  body?: string;
  stream?: boolean;
}

export interface ExchangeAnswered {
  status?: number;
  headers?: Record<string, string | string[]>;
  body: string;
  bodyBytes: number;
  pieces: ReplyPiece[];
  frames: SseFrame[];
  receivedAt?: number;
  completedAt: number;
  bytesReceived: number;
  abortedBySuite: boolean;
  timedOut: boolean;
  tooLarge: boolean;
  error?: string;
}

export interface ExpectedRecord {
  status?: number;
  outcome?: string;
  reasons?: string[];
  request?: string;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  ending?: string;
  actions?: { id: string; name?: string }[];
  [key: string]: unknown;
}

export interface Exchange {
  id: number;
  sentAt: number;
  sent: ExchangeSent;
  answered: ExchangeAnswered | null;
  expectedRecord?: ExpectedRecord;
}

export class Ledger {
  exchanges: Exchange[] = [];

  add(exchange: Exchange): void {
    this.exchanges.push(exchange);
  }
}

export interface ClientOptions {
  baseUrl: string;
  deadlineMs: number;
  maxReplyBytes?: number;
  ledger?: Ledger;
}

export interface RequestOptions {
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  token?: string | null;
  user?: string | null;
  chat?: boolean;
  conversationId?: string;
  origin?: string;
  deadlineMs?: number;
  maxReplyBytes?: number;
  probeBody?: boolean;
  chunked?: boolean;
  abortAfterMs?: number;
  abortAfterBytes?: number;
  signal?: AbortSignal;
  expectedRecord?: ExpectedRecord;
}

export interface HttpResult {
  status?: number;
  headers?: Record<string, string | string[]>;
  body: string;
  bodyBytes: number;
  pieces: ReplyPiece[];
  frames: SseFrame[];
  startedAt: number;
  endedAt: number;
  timedOut: boolean;
  tooLarge: boolean;
  abortedBySuite: boolean;
  error?: string;
  exchange: Exchange;
}

const MARKER_RE = /\[\[rc:[0-9a-f]{16}\]\]/;

const httpAgent = new http.Agent({ keepAlive: false });
const httpsAgent = new https.Agent({ keepAlive: false });

export function freshConversationId(): string {
  return `conv-${randomBytes(8).toString("hex")}`;
}

export function canaryWord(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString("hex")}`;
}

function headerLookup(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function headerLookupAny(
  headers: Record<string, string | string[]>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return Array.isArray(value) ? value.join(", ") : value;
  }
  return undefined;
}

function parseBodyInfo(bodyText: string | undefined): {
  marker?: string;
  lastMessageKind?: string;
  stream?: boolean;
  parsed?: unknown;
} {
  if (!bodyText) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return {};
  }
  const info: { marker?: string; lastMessageKind?: string; stream?: boolean; parsed?: unknown } = {
    parsed,
  };
  if (typeof parsed !== "object" || parsed === null) return info;
  const obj = parsed as { messages?: unknown; stream?: unknown };
  if (obj.stream === true) info.stream = true;
  if (Array.isArray(obj.messages) && obj.messages.length > 0) {
    const last = obj.messages[obj.messages.length - 1] as { role?: unknown };
    if (last && typeof last === "object") {
      if (last.role === "user") info.lastMessageKind = "user";
      else if (last.role === "tool") info.lastMessageKind = "tool_result";
      else if (typeof last.role === "string") info.lastMessageKind = last.role;
    }
  }
  const markerMatch = bodyText.match(MARKER_RE);
  if (markerMatch) info.marker = markerMatch[0];
  return info;
}

export class HttpClient {
  baseUrl: string;
  deadlineMs: number;
  maxReplyBytes: number;
  ledger: Ledger;
  private counter = 0;

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl;
    this.deadlineMs = options.deadlineMs;
    this.maxReplyBytes = options.maxReplyBytes ?? 1024 * 1024;
    this.ledger = options.ledger ?? new Ledger();
  }

  chat(
    body: unknown,
    options: Omit<RequestOptions, "body" | "chat" | "path"> & { path?: string } = {},
  ): Promise<HttpResult> {
    return this.request({
      ...options,
      method: "POST",
      path: options.path ?? "/chat/completions",
      body: JSON.stringify(body),
      chat: true,
    });
  }

  probeBody(options: RequestOptions): Promise<HttpResult> {
    return this.request({ ...options, probeBody: true });
  }

  request(options: RequestOptions = {}): Promise<HttpResult> {
    const method = options.method ?? "POST";
    const rawPath = options.path ?? "/";
    const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    const fullUrl = new URL(this.baseUrl.replace(/\/+$/, "") + path);
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    const setDefault = (name: string, value: string): void => {
      if (headerLookup(headers, name) === undefined) headers[name] = value;
    };

    const canaries: string[] = [];
    let bodyText: string | undefined;
    if (options.body !== undefined) {
      bodyText = typeof options.body === "string" ? options.body : options.body.toString("utf8");
    }
    if (options.chat === true) {
      setDefault("Content-Type", "application/json");
      const conversationId = options.conversationId ?? freshConversationId();
      setDefault("X-ShikKit-Conversation-Id", conversationId);
      const ua = canaryWord("rc-ua");
      const lang = canaryWord("rc-al");
      canaries.push(ua, lang);
      setDefault("User-Agent", ua);
      setDefault("Accept-Language", lang);
      if (options.token !== undefined && options.token !== null) {
        setDefault("Authorization", `Bearer ${options.token}`);
      }
    } else if (options.token !== undefined && options.token !== null) {
      setDefault("Authorization", `Bearer ${options.token}`);
    }
    if (options.origin !== undefined) setDefault("Origin", options.origin);
    if (options.token !== undefined && options.token !== null) {
      registerSecret(options.token);
    }
    const authorization = headerLookup(headers, "Authorization");
    if (authorization !== undefined) registerSecret(authorization);
    const bodyBuffer = options.body === undefined ? undefined : Buffer.from(options.body);
    if (bodyBuffer !== undefined) {
      if (options.chunked === true) {
        setDefault("Transfer-Encoding", "chunked");
      } else if (headerLookup(headers, "Transfer-Encoding") === undefined) {
        setDefault("Content-Length", String(bodyBuffer.length));
      }
    }

    const info = parseBodyInfo(bodyText);
    this.counter++;
    const exchange: Exchange = {
      id: this.counter,
      sentAt: Date.now(),
      sent: {
        path,
        method,
        fullUrl: fullUrl.toString(),
        user: options.user ?? null,
        conversationId: headerLookup(headers, "X-ShikKit-Conversation-Id"),
        lastMessageKind: info.lastMessageKind,
        token: headerLookup(headers, "Authorization")?.replace(/^Bearer\s+/i, "") ?? null,
        canaries,
        marker: info.marker,
        origin: headerLookup(headers, "Origin") ?? null,
        body: bodyText,
        stream: info.stream,
      },
      answered: null,
      expectedRecord: options.expectedRecord,
    };
    this.ledger.add(exchange);

    const startedAt = Date.now();
    const deadlineMs = options.deadlineMs ?? this.deadlineMs;
    const replyCap = options.maxReplyBytes ?? this.maxReplyBytes;
    const chunks: Buffer[] = [];
    const pieces: ReplyPiece[] = [];
    const frames: SseFrame[] = [];
    let sseBuffer = "";
    let status: number | undefined;
    let responseHeaders: Record<string, string | string[]> | undefined;
    let receivedAt: number | undefined;
    let completedAt: number | undefined;
    let bytesReceived = 0;
    let abortedBySuite = false;
    let timedOut = false;
    let tooLarge = false;
    let errorText: string | undefined;
    let settled = false;
    let response: http.IncomingMessage | undefined;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let abortTimer: NodeJS.Timeout | undefined;
    let resolvePromise: ((result: HttpResult) => void) | undefined;

    const processSse = (chunkText: string): void => {
      sseBuffer += chunkText;
      let boundary = sseBuffer.search(/\r?\n\r?\n/);
      while (boundary >= 0) {
        const frame = sseBuffer.slice(0, boundary);
        const matched = sseBuffer.slice(boundary).match(/^\r?\n\r?\n/);
        sseBuffer = sseBuffer.slice(boundary + (matched ? matched[0].length : 2));
        const dataLines = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart());
        if (dataLines.length > 0) frames.push({ at: Date.now(), data: dataLines.join("\n") });
        boundary = sseBuffer.search(/\r?\n\r?\n/);
      }
    };

    const settle = (): void => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (abortTimer) clearTimeout(abortTimer);
      if (options.signal) options.signal.removeEventListener("abort", onSignalAbort);
      const endedAt = Date.now();
      const completed = completedAt ?? endedAt;
      const body = Buffer.concat(chunks).toString("utf8");
      const answered: ExchangeAnswered = {
        status,
        headers: responseHeaders,
        body,
        bodyBytes: Buffer.byteLength(body, "utf8"),
        pieces,
        frames,
        receivedAt,
        completedAt: completed,
        bytesReceived,
        abortedBySuite,
        timedOut,
        tooLarge,
      };
      if (errorText !== undefined) answered.error = errorText;
      exchange.answered = answered;
      const result: HttpResult = {
        status,
        headers: responseHeaders,
        body,
        bodyBytes: answered.bodyBytes,
        pieces,
        frames,
        startedAt,
        endedAt,
        timedOut,
        tooLarge,
        abortedBySuite,
        exchange,
      };
      if (errorText !== undefined) result.error = errorText;
      if (resolvePromise) resolvePromise(result);
    };

    const triggerAbort = (markAborted: boolean): void => {
      if (settled) return;
      if (markAborted) abortedBySuite = true;
      completedAt = Date.now();
      try {
        response?.destroy();
      } catch {
        // Already closed.
      }
      try {
        req.destroy();
      } catch {
        // Already closed.
      }
      settle();
    };

    const onSignalAbort = (): void => triggerAbort(true);

    const mod = fullUrl.protocol === "https:" ? https : http;
    const agent = fullUrl.protocol === "https:" ? httpsAgent : httpAgent;
    const req = mod.request(
      fullUrl,
      { method, headers, agent },
      (res) => {
        response = res;
        status = res.statusCode ?? 0;
        receivedAt = Date.now();
        const normalised: Record<string, string | string[]> = {};
        for (const [key, value] of Object.entries(res.headers)) {
          if (value !== undefined) normalised[key] = value;
        }
        responseHeaders = normalised;
        const contentType = headerLookupAny(normalised, "content-type") ?? "";
        const isSse = contentType.includes("text/event-stream");
        if (options.abortAfterMs !== undefined) {
          abortTimer = setTimeout(() => triggerAbort(true), options.abortAfterMs);
        }
        // Keeps a character split across two chunks whole.
        const decoder = new StringDecoder("utf8");
        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          const at = Date.now();
          bytesReceived += chunk.length;
          const text = decoder.write(chunk);
          pieces.push({ at, bytes: chunk.length, data: text });
          chunks.push(chunk);
          if (isSse) processSse(text);
          if (options.abortAfterBytes !== undefined && bytesReceived >= options.abortAfterBytes) {
            triggerAbort(true);
            return;
          }
          if (bytesReceived > replyCap) {
            tooLarge = true;
            completedAt = Date.now();
            try {
              res.destroy();
            } catch {
              // Already closed.
            }
            try {
              req.destroy();
            } catch {
              // Already closed.
            }
            settle();
          }
        });
        res.on("end", () => {
          if (settled) return;
          completedAt = Date.now();
          if (isSse && sseBuffer.length > 0) {
            const dataLines = sseBuffer
              .split(/\r?\n/)
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart());
            if (dataLines.length > 0) frames.push({ at: completedAt, data: dataLines.join("\n") });
            sseBuffer = "";
          }
          if (options.probeBody) {
            settle();
            try {
              req.destroy();
            } catch {
              // Already closed.
            }
            return;
          }
          settle();
        });
        res.on("error", (err: Error) => {
          if (settled) return;
          errorText = err.message;
          completedAt = Date.now();
          settle();
        });
        res.on("close", () => {
          if (settled) return;
          if (completedAt === undefined) completedAt = Date.now();
          settle();
        });
      },
    );

    req.on("error", (err: Error) => {
      if (settled) return;
      if (errorText === undefined) errorText = err.message;
      if (completedAt === undefined) completedAt = Date.now();
      settle();
    });

    if (options.signal) {
      if (options.signal.aborted) {
        triggerAbort(true);
        return Promise.resolve(this.lastResult(exchange));
      }
      options.signal.addEventListener("abort", onSignalAbort);
    }

    deadlineTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      completedAt = Date.now();
      try {
        response?.destroy();
      } catch {
        // Already closed.
      }
      try {
        req.destroy();
      } catch {
        // Already closed.
      }
      settle();
    }, deadlineMs);

    if (options.probeBody) {
      if (bodyBuffer !== undefined && bodyBuffer.length > 0) {
        req.write(bodyBuffer.subarray(0, 1));
      } else {
        req.flushHeaders();
      }
    } else if (bodyBuffer !== undefined) {
      req.end(bodyBuffer);
    } else {
      req.end();
    }

    return new Promise<HttpResult>((resolve) => {
      resolvePromise = resolve;
      if (settled) {
        resolve(this.lastResult(exchange));
      }
    });
  }

  private lastResult(exchange: Exchange): HttpResult {
    const answered = exchange.answered;
    return {
      status: answered?.status,
      headers: answered?.headers,
      body: answered?.body ?? "",
      bodyBytes: answered?.bodyBytes ?? 0,
      pieces: answered?.pieces ?? [],
      frames: answered?.frames ?? [],
      startedAt: exchange.sentAt,
      endedAt: answered?.completedAt ?? Date.now(),
      timedOut: answered?.timedOut ?? false,
      tooLarge: answered?.tooLarge ?? false,
      abortedBySuite: answered?.abortedBySuite ?? false,
      error: answered?.error,
      exchange,
    };
  }
}
