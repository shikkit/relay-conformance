import http from "node:http";
import { randomBytes } from "node:crypto";
import { registerSecret } from "../report/output.ts";

export interface ToolCallSpec {
  id?: string;
  name: string;
  arguments?: string | Record<string, unknown>;
}

export interface UsageSpec {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cached_tokens?: number;
}

export interface Behavior {
  kind?:
    | "reply"
    | "no_usage"
    | "http_error"
    | "error_in_200"
    | "error_in_stream"
    | "break"
    | "silent"
    | "never"
    | "hold";
  text?: string;
  pieces?: string[];
  delayMs?: number;
  lineEnd?: "\n" | "\r\n";
  finishReason?: "stop" | "length" | "content_filter" | "tool_calls";
  toolCalls?: ToolCallSpec[];
  usage?: UsageSpec;
  status?: number;
  providerCode?: string;
  message?: string;
}

interface ResolvedToolCall {
  id: string;
  name: string;
  arguments: string;
}

interface ResolvedBehavior {
  kind: NonNullable<Behavior["kind"]>;
  pieces: string[];
  delayMs: number;
  lineEnd: string;
  finishReason: string;
  toolCalls: ResolvedToolCall[];
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cached_tokens?: number;
  };
  status: number;
  errorCode: string;
  errorMessage: string;
  canaries: string[];
  allCanaries: string[];
}

export interface RegisteredBehavior {
  marker: string;
  kind: string;
  canaries: string[];
  text: string;
}

export interface ProviderCall {
  marker?: string;
  path: string;
  method: string;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  body: unknown;
  startedAt: number;
  contentBytesSent: number;
  actionBytesSent: number;
  bytesSent: number;
  closedByRelay: number | null;
  finished: boolean;
  kind: string;
  canaries: string[];
  allCanaries: string[];
  finishReason: string;
  toolCalls: { id: string; name: string; arguments: string }[];
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cached_tokens?: number;
  };
  usageSent: boolean;
  behaviorStatus: number;
  authorization?: string;
}

const MARKER_RE = /\[\[rc:[0-9a-f]{16}\]\]/;

function nextCanary(): string {
  return `cw${randomBytes(6).toString("hex")}`;
}

function materialize(input: Behavior): ResolvedBehavior {
  const kind = input.kind ?? "reply";
  const canaries: string[] = [];
  const allCanaries: string[] = [];
  const basePieces =
    input.pieces !== undefined && input.pieces.length > 0
      ? [...input.pieces]
      : [input.text ?? (kind === "hold" ? "tick" : "ok")];
  const hasReplyText = !["never", "http_error", "error_in_200"].includes(kind);
  if (hasReplyText) {
    const word = nextCanary();
    allCanaries.push(word);
    basePieces[basePieces.length - 1] = `${basePieces[basePieces.length - 1]} ${word}`;
  }

  const toolCalls: ResolvedToolCall[] = [];
  for (let i = 0; i < (input.toolCalls ?? []).length; i++) {
    const spec = (input.toolCalls ?? [])[i];
    const word = nextCanary();
    allCanaries.push(word);
    let args: Record<string, unknown> | string;
    if (typeof spec.arguments === "string") {
      try {
        const parsed = JSON.parse(spec.arguments);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          args = { ...(parsed as Record<string, unknown>), canary: word };
        } else {
          args = `${spec.arguments} ${word}`;
        }
      } catch {
        args = `${spec.arguments} ${word}`;
      }
    } else {
      args = { ...(spec.arguments ?? {}), canary: word };
    }
    toolCalls.push({
      id: spec.id ?? `call_${randomBytes(6).toString("hex")}`,
      name: spec.name,
      arguments: typeof args === "string" ? args : JSON.stringify(args),
    });
  }

  const usageInput = input.usage ?? {};
  const prompt = usageInput.prompt_tokens ?? 1;
  const completion = usageInput.completion_tokens ?? 1;
  const total = usageInput.total_tokens ?? prompt + completion;
  const usage: ResolvedBehavior["usage"] = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: total,
  };
  if (usageInput.cached_tokens !== undefined) usage.cached_tokens = usageInput.cached_tokens;

  let errorCode = input.providerCode;
  if (!errorCode) errorCode = kind === "http_error" && input.status === 429 ? "usage_limit_reached" : "provider_error";
  const errorWord = ["http_error", "error_in_200", "error_in_stream"].includes(kind)
    ? nextCanary()
    : "";
  if (errorWord) {
    canaries.push(errorWord);
    allCanaries.push(errorWord);
  }

  return {
    kind,
    pieces: basePieces,
    delayMs: input.delayMs ?? 0,
    lineEnd: input.lineEnd ?? "\n",
    finishReason: input.finishReason ?? (toolCalls.length > 0 ? "tool_calls" : "stop"),
    toolCalls,
    usage,
    status: input.status ?? 429,
    errorCode,
    errorMessage: `${input.message ?? "provider failure"} ${errorWord}`,
    canaries,
    allCanaries,
  };
}

function usageJson(usage: ResolvedBehavior["usage"]): Record<string, unknown> {
  const out: Record<string, unknown> = {
    prompt_tokens: usage.prompt_tokens,
    completion_tokens: usage.completion_tokens,
    total_tokens: usage.total_tokens,
  };
  if (usage.cached_tokens !== undefined) {
    out.prompt_tokens_details = { cached_tokens: usage.cached_tokens };
  }
  return out;
}

export function markerFromBody(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return undefined;
  let lastUserContent: unknown;
  let found = false;
  for (const message of messages) {
    if (typeof message !== "object" || message === null) continue;
    const msg = message as { role?: unknown; content?: unknown };
    if (msg.role === "user") {
      lastUserContent = msg.content;
      found = true;
    }
  }
  if (!found) return undefined;
  let text = "";
  if (typeof lastUserContent === "string") {
    text = lastUserContent;
  } else if (Array.isArray(lastUserContent)) {
    for (const part of lastUserContent) {
      if (typeof part === "string") text += part;
      else if (typeof part === "object" && part !== null) {
        const item = part as { type?: unknown; text?: unknown };
        if ((item.type === "text" || item.type === undefined) && typeof item.text === "string") {
          text += item.text;
        }
      }
    }
  }
  const match = text.match(MARKER_RE);
  return match ? match[0] : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function authSecret(auth: string): void {
  registerSecret(auth);
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (match) registerSecret(match[1]);
}

export class FakeProvider {
  host: string;
  port = 0;
  calls: ProviderCall[] = [];
  private server: http.Server | undefined;
  private behaviors = new Map<string, ResolvedBehavior>();
  private callsByMarker = new Map<string, ProviderCall>();
  private releasers = new Map<string, () => void>();

  constructor(options: { host?: string; port?: number } = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 0;
  }

  get url(): string {
    return `http://${this.host}:${this.port}`;
  }

  register(behavior: Behavior = {}): RegisteredBehavior {
    const resolved = materialize(behavior);
    const marker = `[[rc:${randomBytes(8).toString("hex")}]]`;
    this.behaviors.set(marker, resolved);
    return {
      marker,
      kind: resolved.kind,
      canaries: resolved.canaries,
      text: resolved.pieces.join(""),
    };
  }

  getCall(marker: string): ProviderCall | undefined {
    return this.callsByMarker.get(marker);
  }

  release(marker: string): void {
    const release = this.releasers.get(marker);
    if (release) release();
  }

  releaseAll(): void {
    for (const release of [...this.releasers.values()]) release();
    this.releasers.clear();
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, this.host, () => {
        server.off("error", reject);
        const address = server.address();
        if (typeof address === "object" && address) this.port = address.port;
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    this.releaseAll();
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const method = req.method ?? "GET";
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (method !== "POST" || !pathname.endsWith("/chat/completions")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "not_found", message: "not found" } }));
      return;
    }
    const auth = req.headers.authorization;
    if (typeof auth === "string") authSecret(auth);
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = undefined;
      }
      const marker = markerFromBody(body);
      let resolved = marker ? this.behaviors.get(marker) : undefined;
      if (!resolved) resolved = materialize({ kind: "reply", text: "ok" });
      const streaming = (body as { stream?: unknown } | undefined)?.stream === true;
      const includeUsage =
        (body as { stream_options?: { include_usage?: unknown } } | undefined)?.stream_options
          ?.include_usage === true;
      const noUsageKinds = ["never", "http_error", "error_in_200"];
      const usageSent = noUsageKinds.includes(resolved.kind)
        ? false
        : streaming
          ? includeUsage && (resolved.kind === "reply" || resolved.kind === "error_in_stream")
          : resolved.kind !== "no_usage";
      const call: ProviderCall = {
        marker,
        path: pathname,
        method,
        headers: req.headers,
        rawBody,
        body,
        startedAt: Date.now(),
        contentBytesSent: 0,
        actionBytesSent: 0,
        bytesSent: 0,
        closedByRelay: null,
        finished: false,
        kind: resolved.kind,
        canaries: resolved.canaries,
        allCanaries: resolved.allCanaries,
        finishReason: resolved.finishReason,
        toolCalls: resolved.toolCalls.map((item) => ({ ...item })),
        usage: { ...resolved.usage },
        usageSent,
        behaviorStatus: resolved.status,
        authorization: typeof auth === "string" ? auth : undefined,
      };
      this.calls.push(call);
      if (marker) {
        this.callsByMarker.set(marker, call);
        if (this.behaviors.has(marker)) call.kind = this.behaviors.get(marker)?.kind ?? call.kind;
      }
      res.on("close", () => {
        if (!call.finished && call.closedByRelay === null) {
          call.closedByRelay = Date.now();
        }
      });
      void this.respond(req, res, resolved, call, marker).catch(() => {
        if (!call.finished) call.finished = true;
        try {
          res.destroy();
        } catch {
          // Already gone.
        }
      });
    });
  }

  private addTextBytes(call: ProviderCall, text: string): void {
    const bytes = Buffer.byteLength(text, "utf8");
    call.contentBytesSent += bytes;
    call.bytesSent += bytes;
  }

  private addActionBytes(call: ProviderCall, toolCalls: ResolvedToolCall[]): void {
    for (const toolCall of toolCalls) {
      const bytes =
        Buffer.byteLength(toolCall.name, "utf8") +
        Buffer.byteLength(toolCall.arguments, "utf8");
      call.actionBytesSent += bytes;
      call.bytesSent += bytes;
    }
  }

  private completionJson(
    resolved: ResolvedBehavior,
    call: ProviderCall,
    key: string,
    finish = false,
  ): Record<string, unknown> {
    const content = resolved.pieces.join("");
    if (!finish) {
      this.addTextBytes(call, content);
      this.addActionBytes(call, resolved.toolCalls);
    }
    return {
      id: `chatcmpl-${randomBytes(6).toString("hex")}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: "relay-conformance",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: resolved.toolCalls.length > 0 && content.length === 0 ? null : content,
            ...(resolved.toolCalls.length > 0
              ? {
                  tool_calls: resolved.toolCalls.map((tc) => ({
                    id: tc.id,
                    type: "function",
                    function: { name: tc.name, arguments: tc.arguments },
                  })),
                }
              : {}),
          },
          finish_reason: resolved.finishReason,
        },
      ],
      ...(resolved.kind === "no_usage" ? {} : { usage: usageJson(resolved.usage) }),
    };
  }

  private async respond(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    resolved: ResolvedBehavior,
    call: ProviderCall,
    marker: string | undefined,
  ): Promise<void> {
    const kind = resolved.kind;
    const body = call.body as { stream?: unknown; stream_options?: { include_usage?: unknown } } | undefined;
    const streaming = body?.stream === true;
    const includeUsage = body?.stream_options?.include_usage === true;

    if (kind === "never") {
      return;
    }
    if (kind === "http_error") {
      const auth = resolved.status >= 500 ? call.authorization : undefined;
      const message = `${resolved.errorMessage}${auth ? ` ${auth}` : ""}`;
      res.writeHead(resolved.status, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: resolved.errorCode, type: "provider_error", message },
        }),
      );
      call.finished = true;
      return;
    }
    if (kind === "error_in_200") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: resolved.errorCode, type: "provider_error", message: resolved.errorMessage },
        }),
      );
      call.finished = true;
      return;
    }

    if (!streaming) {
      if (kind === "hold" || kind === "silent" || kind === "break") {
        // These are stream behaviours; answer normally if not streamed.
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(this.completionJson(resolved, call, JSON.stringify(body ?? {}))));
      call.finished = true;
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const lineEnd = resolved.lineEnd;
    const writeData = (payload: unknown): void => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}${lineEnd}${lineEnd}`);
    };
    const chunkBase = (): Record<string, unknown> => ({
      id: `chatcmpl-${randomBytes(6).toString("hex")}`,
      object: "chat.completion.chunk",
      created: Math.floor(Date.now() / 1000),
      model: "relay-conformance",
    });
    const writeContentDelta = (text: string): void => {
      this.addTextBytes(call, text);
      writeData({
        ...chunkBase(),
        choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
      });
    };
    const writeToolCalls = (): void => {
      if (resolved.toolCalls.length === 0) return;
      this.addActionBytes(call, resolved.toolCalls);
      writeData({
        ...chunkBase(),
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: resolved.toolCalls.map((tc, index) => ({
                index,
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: tc.arguments },
              })),
            },
            finish_reason: null,
          },
        ],
      });
    };
    const sendPieces = async (pieces: string[]): Promise<void> => {
      for (let i = 0; i < pieces.length; i++) {
        if (res.destroyed) return;
        if (i > 0 && resolved.delayMs > 0) await sleep(resolved.delayMs);
        writeContentDelta(pieces[i]);
      }
    };
    const sendFinish = (): void => {
      writeData({
        ...chunkBase(),
        choices: [{ index: 0, delta: {}, finish_reason: resolved.finishReason }],
      });
      if (includeUsage && kind !== "no_usage" && kind !== "hold") {
        writeData({
          ...chunkBase(),
          choices: [],
          usage: usageJson(resolved.usage),
        });
      }
      writeData("[DONE]");
      if (!res.writableEnded && !res.destroyed) res.end();
      call.finished = true;
    };

    if (kind === "reply" || kind === "no_usage") {
      await sendPieces(resolved.pieces);
      writeToolCalls();
      sendFinish();
      return;
    }
    if (kind === "error_in_stream") {
      await sendPieces(resolved.pieces);
      writeData({
        error: {
          code: resolved.errorCode,
          type: "provider_error",
          message: resolved.errorMessage,
        },
      });
      writeContentDelta("after error");
      if (includeUsage) {
        writeData({ ...chunkBase(), choices: [], usage: usageJson(resolved.usage) });
      }
      writeData("[DONE]");
      if (!res.writableEnded && !res.destroyed) res.end();
      call.finished = true;
      return;
    }
    if (kind === "break") {
      await sendPieces(resolved.pieces);
      writeToolCalls();
      call.finished = true;
      await sleep(10);
      res.destroy();
      return;
    }
    if (kind === "silent") {
      await sendPieces(resolved.pieces);
      writeToolCalls();
      return;
    }
    if (kind === "hold") {
      let released = false;
      const finish = (): void => {
        if (released) return;
        released = true;
        clearInterval(interval);
        clearTimeout(limitTimer);
        if (marker) this.releasers.delete(marker);
        if (!res.writableEnded && !res.destroyed) {
          writeData({
            ...chunkBase(),
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          });
          writeData("[DONE]");
          res.end();
        }
        call.finished = true;
      };
      const piece = resolved.pieces.join("");
      writeContentDelta(piece);
      const interval = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(interval);
          clearTimeout(limitTimer);
          if (marker) this.releasers.delete(marker);
          return;
        }
        writeContentDelta(piece);
      }, 300);
      interval.unref?.();
      const limitTimer = setTimeout(finish, 20_000);
      limitTimer.unref?.();
      if (marker) this.releasers.set(marker, finish);
      res.on("close", () => {
        clearInterval(interval);
        clearTimeout(limitTimer);
        if (marker) this.releasers.delete(marker);
      });
      return;
    }
    await sendPieces(resolved.pieces);
    sendFinish();
  }
}
