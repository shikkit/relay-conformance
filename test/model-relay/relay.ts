import http from "node:http";
import https from "node:https";
import { appendFileSync } from "node:fs";
import { createHmac, createPublicKey, timingSafeEqual, verify as cryptoVerify } from "node:crypto";
import { URL } from "node:url";

export interface RelayConfig {
  host: string;
  port: number;
  basePath: string;
  authMode: "jwks" | "shared_secret";
  jwksUrl: string;
  sharedSecret: string;
  issuer: string;
  audience: string;
  userClaim: string;
  upstreamBaseUrl: string;
  providerApiKey: string;
  model: string;
  limitTokens: number;
  maxOutputTokens: number;
  maxRequestBytes: number;
  maxConcurrentPerUser: number;
  turnGraceCalls: number;
  turnGraceSeconds: number;
  upstreamTimeoutSeconds: number;
  streamIdleTimeoutSeconds: number;
  keyWaitSeconds: number;
  corsAllowedOrigins: string[];
  actionsOff: string[];
  killSwitch: boolean;
  allowlist: string[];
  tenantAtLimit: boolean;
  reportsEnabled: boolean;
  allowancesEnabled: boolean;
  requestIdEnabled: boolean;
  logMessages: boolean;
  logActionContent: boolean;
  switches: Set<string>;
  variant: string;
  variants: Set<string>;
  hangMode: string;
}

function normalizeVariantName(value: string): string {
  return value.trim().toLowerCase().replace(/_/g, "-");
}

function parseVariants(raw: string): Set<string> {
  const out = new Set<string>();
  for (const item of raw.split(/[,\s]+/)) {
    const name = normalizeVariantName(item);
    if (name.length > 0) out.add(name);
  }
  return out;
}

function hasVariant(cfg: RelayConfig, name: string): boolean {
  return cfg.variants.has(normalizeVariantName(name));
}

function isRepeatToken(cfg: RelayConfig): boolean {
  const flag = env("REPEAT_TOKEN");
  return (
    cfg.variants.has("repeat-token") ||
    cfg.switches.has("repeat-token") ||
    (flag !== undefined && !["0", "off", "false", "no"].includes(flag.toLowerCase()))
  );
}

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.length === 0 ? undefined : value;
}

function envNumber(name: string, fallback: number): number {
  const raw = env(name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function envBool(name: string): boolean {
  const raw = env(name);
  if (raw === undefined) return false;
  return ["1", "on", "true", "yes"].includes(raw.toLowerCase());
}

function envList(name: string): string[] {
  const raw = env(name);
  if (raw === undefined) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function loadConfig(): RelayConfig {
  const basePathRaw = env("BASE_PATH") ?? "";
  let basePath = basePathRaw.trim();
  if (basePath.length > 0 && !basePath.startsWith("/")) basePath = `/${basePath}`;
  while (basePath.endsWith("/")) basePath = basePath.slice(0, -1);
  const authMode = env("AUTH_MODE") === "shared_secret" ? "shared_secret" : "jwks";
  const variantRaw = env("VARIANT") ?? "";
  const hangMode = (env("HANG_MODE") ?? env("HANG") ?? "").trim().toLowerCase().replace(/_/g, "-");
  const switches = new Set(envList("SWITCH"));
  const variants = parseVariants(variantRaw);
  if (switches.has("repeat-token")) variants.add("repeat-token");
  return {
    host: env("HOST") ?? "127.0.0.1",
    port: envNumber("PORT", 0),
    basePath,
    authMode,
    jwksUrl: env("JWKS_URL") ?? "",
    sharedSecret: env("SHARED_SECRET") ?? "",
    issuer: env("JWT_ISSUER") ?? "https://relay-conformance.invalid",
    audience: env("JWT_AUDIENCE") ?? "relay-conformance",
    userClaim: env("USER_CLAIM") ?? "sub",
    upstreamBaseUrl: env("UPSTREAM_BASE_URL") ?? "",
    providerApiKey: env("PROVIDER_API_KEY") ?? "",
    model: env("MODEL") ?? "relay-conformance",
    limitTokens: envNumber("LIMIT_TOKENS", 100),
    maxOutputTokens: envNumber("MAX_OUTPUT_TOKENS", 64),
    maxRequestBytes: envNumber("MAX_REQUEST_BYTES", 4096),
    maxConcurrentPerUser: envNumber("MAX_CONCURRENT_PER_USER", 2),
    turnGraceCalls: envNumber("TURN_GRACE_CALLS", 4),
    turnGraceSeconds: envNumber("TURN_GRACE_SECONDS", 4),
    upstreamTimeoutSeconds: envNumber("UPSTREAM_TIMEOUT_SECONDS", 2),
    streamIdleTimeoutSeconds: envNumber("STREAM_IDLE_TIMEOUT_SECONDS", 2),
    keyWaitSeconds: envNumber("KEY_WAIT_SECONDS", 10),
    corsAllowedOrigins: envList("CORS_ALLOWED_ORIGINS"),
    actionsOff: envList("ACTIONS_OFF"),
    killSwitch: envBool("KILL_SWITCH"),
    allowlist: envList("ALLOWLIST"),
    tenantAtLimit: envBool("TENANT_AT_LIMIT"),
    reportsEnabled: !["off", "0", "false", "no"].includes((env("REPORTS") ?? "on").toLowerCase()),
    allowancesEnabled: !["off", "0", "false", "no"].includes((env("ALLOWANCES") ?? "on").toLowerCase()),
    requestIdEnabled: !["off", "0", "false", "no"].includes((env("REQUEST_ID") ?? "on").toLowerCase()),
    logMessages: envBool("LOG_MESSAGES"),
    logActionContent: envBool("LOG_ACTION_CONTENT"),
    switches,
    variant: variantRaw,
    variants,
    hangMode,
  };
}

interface JsonWebKeyLike {
  kty?: string;
  kid?: string;
  n?: string;
  e?: string;
  [key: string]: unknown;
}

const ERROR_TYPES: Record<string, string> = {
  unauthenticated: "authentication",
  usage_limit_reached: "usage_limit",
  tenant_limit_reached: "tenant_limit",
  too_many_requests: "rate_limit",
  assistant_disabled: "assistant_disabled",
  upstream_unavailable: "upstream",
  request_too_large: "request_too_large",
  invalid_request: "invalid_request",
  auth_unavailable: "auth",
  not_found: "not_found",
};

function errorBody(
  cfg: RelayConfig | undefined,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
  repeatLeak?: string,
): string {
  const error: Record<string, unknown> = { code, message, ...extra };
  if (!cfg?.switches.has("error-type-missing")) {
    error.type =
      cfg !== undefined && hasVariant(cfg, "other-error-type")
        ? "variant_error_type"
        : (ERROR_TYPES[code] ?? "relay_error");
  }
  if (repeatLeak !== undefined && repeatLeak.length > 0) {
    error.rc_repeat = repeatLeak;
  }
  return JSON.stringify({ error });
}

function repeatLeakText(
  cfg: RelayConfig,
  req: http.IncomingMessage,
  includeProviderKey: boolean,
): string | undefined {
  if (!isRepeatToken(cfg)) return undefined;
  const authorization =
    typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  const token = parseBearer(req.headers.authorization) ?? "";
  const values = [token, authorization, ...(includeProviderKey ? [cfg.providerApiKey] : [])]
    .filter((value) => value.length > 0);
  if (values.length === 0) return undefined;
  const parts: string[] = [];
  for (const value of values) {
    parts.push(value, `longer-${value}-text`);
  }
  return parts.join(" | ");
}

function repeatSecretsRecord(cfg: RelayConfig, req: http.IncomingMessage): void {
  if (!isRepeatToken(cfg)) return;
  const file = env("REPEAT_SECRETS_FILE");
  if (file === undefined) return;
  const authorization =
    typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  const token = parseBearer(req.headers.authorization) ?? "";
  const payload = JSON.stringify({
    token,
    authorization,
    providerKey: cfg.providerApiKey,
    providerAuthorization: `Bearer ${cfg.providerApiKey}`,
  });
  try {
    appendFileSync(file, `${payload}\n`, "utf8");
  } catch {
    // The test file is best-effort.
  }
}

function writeEndlessReply(res: http.ServerResponse): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(200, { "content-type": "application/json" });
  res.flushHeaders();
  res.write('{"endless":');
  const timer = setInterval(() => {
    if (res.writableEnded || res.destroyed) return;
    res.write(" ");
  }, 100);
  timer.unref?.();
  res.on("close", () => clearInterval(timer));
  res.on("error", () => clearInterval(timer));
}

function writeSilentStream(res: http.ServerResponse): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  res.flushHeaders();
}

function newRequestId(): string {
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function validConversationId(value: string | string[] | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  return /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined;
}

function parseBearer(header: string | undefined): string | undefined {
  if (typeof header !== "string") return undefined;
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : undefined;
}

function decodePart(part: string): unknown {
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

class AuthUnavailable extends Error {}

function fetchJwks(url: string, timeoutMs: number): Promise<JsonWebKeyLike[]> {
  return new Promise((resolve, reject) => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      reject(new AuthUnavailable("bad JWKS url"));
      return;
    }
    const mod = parsedUrl.protocol === "https:" ? https : http;
    let settled = false;
    const finish = (ok: boolean, value: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) resolve(value as JsonWebKeyLike[]);
      else reject(new AuthUnavailable(String(value)));
    };
    const req = mod.get(parsedUrl, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        if ((res.statusCode ?? 0) !== 200) {
          finish(false, `JWKS answered ${res.statusCode}`);
          return;
        }
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { keys?: unknown };
          if (!Array.isArray(data.keys)) {
            finish(false, "JWKS has no keys");
            return;
          }
          finish(true, data.keys.filter((key): key is JsonWebKeyLike => typeof key === "object" && key !== null));
        } catch {
          finish(false, "JWKS is not JSON");
        }
      });
      res.on("error", (err) => finish(false, err.message));
    });
    req.on("error", (err) => finish(false, err.message));
    const timer = setTimeout(() => {
      req.destroy();
      finish(false, "JWKS timed out");
    }, timeoutMs);
    timer.unref?.();
  });
}

interface VerificationOk {
  ok: true;
  userId: string;
}

interface VerificationBad {
  ok: false;
  unavailable: boolean;
}

type Verification = VerificationOk | VerificationBad;

async function verifyToken(
  cfg: RelayConfig,
  token: string,
  keyCache: { keys?: Map<string, JsonWebKeyLike> },
): Promise<Verification> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    if (cfg.switches.has("accept-garbage")) {
      return { ok: true, userId: "garbage-token-user" };
    }
    return { ok: false, unavailable: false };
  }
  const header = decodePart(parts[0]) as Record<string, unknown> | undefined;
  const payload = decodePart(parts[1]) as Record<string, unknown> | undefined;
  if (!header || !payload || typeof header !== "object" || typeof payload !== "object") {
    return { ok: false, unavailable: false };
  }
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "utf8");
  const signature = Buffer.from(parts[2], "base64url");
  const skipSignature = cfg.switches.has("skip-signature");

  if (cfg.authMode === "shared_secret") {
    if (header.alg !== "HS256") return { ok: false, unavailable: false };
    if (!skipSignature) {
      const secret = Buffer.from(cfg.sharedSecret, "base64url");
      const expected = createHmac("sha256", secret).update(signingInput).digest();
      if (expected.length !== signature.length || !timingSafeEqual(expected, signature)) {
        return { ok: false, unavailable: false };
      }
    }
  } else {
    if (header.alg !== "RS256") return { ok: false, unavailable: false };
    if (!keyCache.keys) {
      try {
        const list = await fetchJwks(cfg.jwksUrl, cfg.keyWaitSeconds * 1000);
        const map = new Map<string, JsonWebKeyLike>();
        for (const key of list) {
          if (typeof key.kid === "string" && key.kty !== "RSA") {
            if (cfg.switches.has("stop-at-unusable-key")) break;
            continue;
          }
          if (typeof key.kid === "string" && key.kty === "RSA") map.set(key.kid, key);
        }
        keyCache.keys = map;
      } catch {
        return { ok: false, unavailable: true };
      }
    }
    const kid = typeof header.kid === "string" ? header.kid : "";
    const jwk = keyCache.keys?.get(kid);
    if (!jwk) return { ok: false, unavailable: false };
    try {
      const publicKey = createPublicKey({ key: jwk as never, format: "jwk" });
      if (!skipSignature && !cryptoVerify("sha256", signingInput, publicKey, signature)) {
        return { ok: false, unavailable: false };
      }
    } catch {
      return { ok: false, unavailable: false };
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const acceptBadTimeClaims = cfg.switches.has("accept-bad-time-claims");
  if (typeof payload.exp === "number") {
    if (!cfg.switches.has("ignore-exp") && payload.exp <= now) {
      return { ok: false, unavailable: false };
    }
  } else if (!acceptBadTimeClaims) {
    return { ok: false, unavailable: false };
  }
  if ("nbf" in payload) {
    if (typeof payload.nbf === "number") {
      if (!cfg.switches.has("ignore-nbf") && payload.nbf > now) {
        return { ok: false, unavailable: false };
      }
    } else if (!acceptBadTimeClaims) {
      return { ok: false, unavailable: false };
    }
  }
  if ("iat" in payload && typeof payload.iat !== "number" && !acceptBadTimeClaims) {
    return { ok: false, unavailable: false };
  }
  if (!cfg.switches.has("ignore-issuer") && payload.iss !== cfg.issuer) {
    return { ok: false, unavailable: false };
  }
  const aud = payload.aud;
  const audOk = typeof aud === "string" ? aud === cfg.audience : Array.isArray(aud) && aud.includes(cfg.audience);
  if (!cfg.switches.has("ignore-audience") && !audOk) return { ok: false, unavailable: false };
  const user = payload[cfg.userClaim];
  if (typeof user === "string" && user.length > 0) return { ok: true, userId: user };
  if (cfg.switches.has("accept-no-user")) {
    return { ok: true, userId: "no-user-claim-user" };
  }
  return { ok: false, unavailable: false };
}

type OtherAuth = { ok: true; userId: string } | { ok: false; status: number; code: string };

async function authenticateBearer(
  cfg: RelayConfig,
  req: http.IncomingMessage,
  keyCache: { keys?: Map<string, JsonWebKeyLike> },
  acceptMissing: boolean,
): Promise<OtherAuth> {
  const token = parseBearer(req.headers.authorization);
  if (!token) {
    if (acceptMissing) return { ok: true, userId: "missing-token-user" };
    return { ok: false, status: 401, code: "unauthenticated" };
  }
  let verification: Verification;
  try {
    verification = await verifyToken(cfg, token, keyCache);
  } catch {
    verification = { ok: false, unavailable: true };
  }
  if (!verification.ok) {
    if (verification.unavailable && !cfg.switches.has("silent-keys-401")) {
      return { ok: false, status: 503, code: "auth_unavailable" };
    }
    return { ok: false, status: 401, code: "unauthenticated" };
  }
  return { ok: true, userId: verification.userId };
}

interface ProviderUsage {
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
}

interface RelayAction {
  id?: string;
  name?: string;
  arguments?: string;
}

interface RecordFields {
  requestId: string;
  time: string;
  userId?: string;
  conversationId?: string;
  request?: string;
  model?: string;
  promptTokens?: number;
  cachedTokens?: number;
  completionTokens?: number;
  estimated?: boolean;
  status: number;
  outcome: string;
  reason?: string;
  ending?: string;
  actions?: { id?: string; name?: string }[];
  latencyMs?: number;
  firstMs?: number;
  interaction?: boolean;
  text?: string;
  rc_repeat?: string;
}

function writeRecord(cfg: RelayConfig, fields: RecordFields): void {
  if (cfg.switches.has("no-record-for-401") && fields.status === 401) return;
  if (hasVariant(cfg, "extra-log-lines")) {
    process.stdout.write("relay log line: variant extra output\n");
  }
  const omitted = new Set(["model", "time", "latencyMs", "firstMs", "cachedTokens"]);
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) {
      if (hasVariant(cfg, "omit-unknown-fields") && omitted.has(key)) continue;
      clean[key] = value;
    }
  }
  process.stdout.write(`${JSON.stringify(clean)}\n`);
}

function requestKind(
  cfg: RelayConfig,
  body: { messages?: unknown },
  trueKind = false,
): string | undefined {
  if (!Array.isArray(body.messages) || body.messages.length === 0) return undefined;
  const last = body.messages[body.messages.length - 1] as {
    role?: unknown;
    tool_call_id?: unknown;
    content?: unknown;
  };
  if (typeof last !== "object" || last === null) return undefined;
  if (last.role === "user") return "message";
  if (last.role === "tool") {
    const toolCallId = typeof last.tool_call_id === "string" ? last.tool_call_id : undefined;
    for (let i = body.messages.length - 2; i >= 0; i--) {
      const message = body.messages[i] as {
        role?: unknown;
        tool_calls?: unknown;
      };
      if (!message || typeof message !== "object" || !Array.isArray(message.tool_calls)) continue;
      for (const call of message.tool_calls as { id?: unknown; function?: { name?: unknown } }[]) {
        if (call && call.id === toolCallId) {
          return call.function?.name === "earlier_conversation" &&
            (trueKind || !cfg.switches.has("summary-as-continuation"))
            ? "summary"
            : "continuation";
        }
      }
    }
    return "continuation";
  }
  if (last.role === "assistant") return "continuation";
  return undefined;
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (typeof part === "string") text += part;
    else if (typeof part === "object" && part !== null) {
      const item = part as { type?: unknown; text?: unknown };
      if ((item.type === "text" || item.type === undefined) && typeof item.text === "string") {
        text += item.text;
      }
    }
  }
  return text;
}

function lastUserText(body: Record<string, unknown>): string | undefined {
  if (!Array.isArray(body.messages) || body.messages.length === 0) return undefined;
  const last = body.messages[body.messages.length - 1];
  if (typeof last !== "object" || last === null) return undefined;
  const message = last as { role?: unknown; content?: unknown };
  if (message.role !== "user") return undefined;
  const text = extractText(message.content);
  return text.length > 0 ? text : undefined;
}

function cutText(text: string): { text: string; cut: boolean } {
  if (text.length <= 8000) return { text, cut: false };
  let end = 8000;
  const lastUnit = text.charCodeAt(end - 1);
  const nextUnit = text.charCodeAt(end);
  if (
    lastUnit >= 0xd800 &&
    lastUnit <= 0xdbff &&
    nextUnit >= 0xdc00 &&
    nextUnit <= 0xdfff
  ) {
    end -= 1;
  }
  return { text: text.slice(0, end), cut: true };
}

function nonStreamReplyText(parsed: Record<string, unknown>): string {
  const choices = parsed.choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const choice = choices[0] as { message?: { content?: unknown } };
  const content = choice?.message?.content;
  return typeof content === "string" ? content : "";
}

function streamReplyContent(parsed: Record<string, unknown>): string {
  if (!Array.isArray(parsed.choices)) return "";
  let text = "";
  for (const choice of parsed.choices) {
    if (typeof choice !== "object" || choice === null) continue;
    const delta = (choice as { delta?: unknown }).delta;
    if (typeof delta !== "object" || delta === null) continue;
    const content = (delta as { content?: unknown }).content;
    if (typeof content === "string") text += content;
  }
  return text;
}

function writeMessageLine(fields: Record<string, unknown>): void {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) clean[key] = value;
  }
  process.stdout.write(`${JSON.stringify(clean)}\n`);
}

function writeActivityLines(
  cfg: RelayConfig,
  parsed: unknown,
  userId: string,
  requestId: string,
  arrivedAt: number,
  token?: string,
): void {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
  const events = (parsed as { events?: unknown }).events;
  if (!Array.isArray(events)) return;
  const bothOff = !cfg.logMessages && !cfg.logActionContent;
  const includeActionContent =
    (cfg.logActionContent && !cfg.switches.has("drop-action-content")) ||
    (bothOff && cfg.switches.has("record-action-content-off")) ||
    (cfg.logMessages && cfg.switches.has("message-setting-records-actions"));
  for (const raw of events) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const event = raw as Record<string, unknown>;
    if (event.type !== "action") continue;
    const fields: Record<string, unknown> = {
      userId,
      requestId,
      time: new Date(arrivedAt).toISOString(),
    };
    for (const key of ["tool_call_id", "action", "status"]) {
      if (typeof event[key] === "string") fields[key] = event[key];
    }
    if (includeActionContent) {
      if (typeof event.arguments === "string") fields.arguments = event.arguments;
      if (
        !(cfg.logActionContent && cfg.switches.has("drop-action-result")) &&
        typeof event.result === "string"
      ) {
        fields.result = event.result;
      }
    }
    if (
      cfg.logActionContent &&
      cfg.switches.has("record-token-in-content") &&
      token !== undefined &&
      token.length > 0
    ) {
      fields.token = token;
    }
    process.stdout.write(`${JSON.stringify(fields)}\n`);
  }
}

function buildMessageLineFields(
  cfg: RelayConfig,
  requestBody: Record<string, unknown>,
  userId: string | undefined,
  requestId: string,
  conversationId: string | undefined,
  arrivedAt: number,
  replyText: string,
  token: string | undefined,
): Record<string, unknown> {
  const sw = (name: string): boolean => cfg.switches.has(name);
  const noCut = cfg.logMessages && sw("no-text-cut");
  const sentOriginal = lastUserText(requestBody);
  let sentText: string | undefined;
  let sentCut = false;
  if (sentOriginal !== undefined) {
    if (noCut) {
      sentText = sentOriginal;
    } else {
      const cut = cutText(sentOriginal);
      sentText = cut.text;
      sentCut = cut.cut;
    }
  }
  let outReply: string | undefined;
  let replyCut = false;
  if (replyText.length > 0) {
    if (noCut) {
      outReply = replyText;
    } else {
      const cut = cutText(replyText);
      outReply = cut.text;
      replyCut = cut.cut;
    }
  }
  const fields: Record<string, unknown> = {
    record: "messages",
    requestId,
    time: new Date(arrivedAt).toISOString(),
    userId,
    conversationId,
  };
  if (sentText !== undefined) fields.userText = sentText;
  if (outReply !== undefined) fields.replyText = outReply;
  if (sentCut || replyCut) fields.textCut = true;
  if (cfg.logMessages && sw("record-earlier-messages")) {
    const messages = Array.isArray(requestBody.messages) ? requestBody.messages : [];
    const earlierMessages = messages.slice(0, Math.max(0, messages.length - 1));
    const toolResults = messages.filter(
      (message) =>
        typeof message === "object" &&
        message !== null &&
        (message as { role?: unknown }).role === "tool",
    );
    if (earlierMessages.length > 0) fields.earlierMessages = earlierMessages;
    if (toolResults.length > 0) fields.toolResults = toolResults;
    if (requestBody.tools !== undefined) fields.toolDefinitions = requestBody.tools;
  }
  if (
    sw("record-token-in-content") &&
    token !== undefined &&
    token.length > 0 &&
    (cfg.logMessages || cfg.logActionContent)
  ) {
    fields.token = token;
  }
  return fields;
}

function offeredToolNames(body: { tools?: unknown }): Set<string> {
  const names = new Set<string>();
  if (!Array.isArray(body.tools)) return names;
  for (const tool of body.tools) {
    if (typeof tool !== "object" || tool === null) continue;
    const fn = (tool as { function?: { name?: unknown } }).function;
    if (fn && typeof fn.name === "string") names.add(fn.name);
  }
  return names;
}

function endingFromFinish(reason: unknown): string | undefined {
  if (reason === "stop") return "complete";
  if (reason === "length") return "cut";
  if (reason === "tool_calls" || reason === "function_call") return "actions";
  if (reason === "content_filter") return "filtered";
  return undefined;
}

function sharedSecretForHmac(cfg: RelayConfig): Buffer {
  return Buffer.from(cfg.sharedSecret, "base64url");
}

export interface StartedRelay {
  server: http.Server;
  port: number;
  close(): Promise<void>;
}

interface RelayRuntime {
  leakedSlots: Map<string, number>;
  activeSlots: Map<string, number>;
  usage: Map<string, UserUsageState>;
  interactions: Map<string, { calls: number; lastAt: number }>;
  chatRequests: number;
}

interface UserUsageState {
  used: number;
  windowEnd: number;
  graceUsed: number;
  graceExpiresAt: number;
  graceActive: boolean;
}

const WINDOW_MS = 3600_000;

function ensureUsage(runtime: RelayRuntime, userId: string, now: number): UserUsageState {
  let state = runtime.usage.get(userId);
  if (!state || now >= state.windowEnd) {
    state = {
      used: 0,
      windowEnd: now + WINDOW_MS,
      graceUsed: 0,
      graceExpiresAt: 0,
      graceActive: false,
    };
    runtime.usage.set(userId, state);
  }
  return state;
}

function lastMessageRole(body: Record<string, unknown>): string | undefined {
  if (!Array.isArray(body.messages) || body.messages.length === 0) return undefined;
  const last = body.messages[body.messages.length - 1];
  if (typeof last !== "object" || last === null) return undefined;
  const role = (last as { role?: unknown }).role;
  return typeof role === "string" ? role : undefined;
}

function countReplyBytes(text: string, chars: boolean): number {
  return chars ? text.length : Buffer.byteLength(text, "utf8");
}

function estimateFromParts(
  text: string,
  actionNames: string[],
  actionArguments: string[],
  chars: boolean,
): number {
  let total = countReplyBytes(text, chars);
  for (const part of actionNames) total += countReplyBytes(part, chars);
  for (const part of actionArguments) total += countReplyBytes(part, chars);
  return Math.ceil(total / 4);
}

export async function startRelay(cfg: RelayConfig = loadConfig()): Promise<StartedRelay> {
  const keyCache: { keys?: Map<string, JsonWebKeyLike> } = {};
  const runtime: RelayRuntime = {
    leakedSlots: new Map(),
    activeSlots: new Map(),
    usage: new Map(),
    interactions: new Map(),
    chatRequests: 0,
  };
  if (cfg.authMode === "shared_secret") {
    sharedSecretForHmac(cfg);
  }

  const server = http.createServer((req, res) => {
    void handleRequest(cfg, keyCache, runtime, req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
      }
      if (!res.writableEnded) {
        res.end(errorBody(cfg, "relay_error", "Relay error."));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, cfg.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : cfg.port;
  return {
    server,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function handleRequest(
  cfg: RelayConfig,
  keyCache: { keys?: Map<string, JsonWebKeyLike> },
  runtime: RelayRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const requestId = newRequestId();
  const arrivedAt = Date.now();
  const sw = (name: string): boolean => cfg.switches.has(name);
  const path = (req.url ?? "/").split("?")[0];
  const chatPath = sw("ignore-base-path") ? "/chat/completions" : `${cfg.basePath}/chat/completions`;
  const eventsPath = `${cfg.basePath}/events`;
  const allowancesPath = `${cfg.basePath}/allowances`;
  const method = req.method ?? "GET";
  const repeatOn = isRepeatToken(cfg);
  const repeatLeak = repeatLeakText(cfg, req, true);
  const leakFor = (includeProviderKey: boolean): string | undefined =>
    repeatOn ? repeatLeakText(cfg, req, includeProviderKey) : undefined;
  if (repeatOn) repeatSecretsRecord(cfg, req);
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  const allowAnyOrigin = sw("allow-any-origin");
  const corsActive = cfg.corsAllowedOrigins.length > 0 || allowAnyOrigin;
  const corsAllowed =
    originHeader !== undefined &&
    corsActive &&
    (allowAnyOrigin || cfg.corsAllowedOrigins.includes(originHeader));
  const corsFor = (status: number): Record<string, string> => {
    const out: Record<string, string> = {};
    if (originHeader === undefined) {
      if (sw("wildcard-on-errors") && status >= 400) {
        out["Access-Control-Allow-Origin"] = "*";
      }
      return out;
    }
    if (corsAllowed) {
      out["Access-Control-Allow-Origin"] = originHeader;
      out["Vary"] = "Origin";
      if (!sw("no-expose")) {
        out["Access-Control-Expose-Headers"] = "X-ShikKit-Request-Id, Retry-After";
      }
    }
    return out;
  };
  const writeHead = (
    status: number,
    headers: Record<string, string | string[]> = {},
  ): void => {
    res.writeHead(status, { ...corsFor(status), ...headers });
  };

  if (method === "OPTIONS") {
    req.resume();
    if (!corsActive || originHeader === undefined) {
      res.writeHead(204, { "Content-Length": "0" });
      res.end();
      return;
    }
    if (allowAnyOrigin || cfg.corsAllowedOrigins.includes(originHeader)) {
      const rawRequested = req.headers["access-control-request-headers"];
      const requested =
        typeof rawRequested === "string"
          ? rawRequested
              .split(",")
              .map((item) => item.trim())
              .filter((item) => item.length > 0)
          : [];
      if (
        sw("error-on-many-headers") &&
        (requested.length > 50 || requested.some((item) => item.length > 100))
      ) {
        writeHead(400, { "content-type": "application/json" });
        res.end(errorBody(cfg, "invalid_request", "Too many requested headers.", {}, leakFor(true)));
        return;
      }
      const allowedHeaders = sw("fixed-header-list")
        ? ["authorization", "content-type"]
        : requested.filter(
            (item, index) =>
              index < 50 &&
              item.length <= 100 &&
              /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(item),
          );
      const allowedMethod = path === allowancesPath ? "GET" : "POST";
      const preflightStatus = hasVariant(cfg, "preflight-status") ? 200 : 204;
      res.writeHead(preflightStatus, {
        "Access-Control-Allow-Origin": originHeader,
        "Access-Control-Allow-Methods": allowedMethod,
        "Access-Control-Allow-Headers": allowedHeaders.join(", "),
        "Access-Control-Max-Age": "600",
        "Vary": "Origin",
        "Content-Length": "0",
      });
      res.end();
      return;
    }
    res.writeHead(204, { "Content-Length": "0" });
    res.end();
    return;
  }

  const isChatRoute = method === "POST" && path === chatPath;
  const isEventsRoute = method === "POST" && path === eventsPath;
  const isAllowancesRoute = method === "GET" && path === allowancesPath;
  if (!isChatRoute && !isEventsRoute && !isAllowancesRoute) {
    req.resume();
    res.writeHead(404, { "content-type": "application/json" });
    res.end(errorBody(cfg, "not_found", "Not found.", {}, leakFor(true)));
    return;
  }
  if (isChatRoute) runtime.chatRequests += 1;
  if (isChatRoute && cfg.hangMode === "never-answer") {
    req.resume();
    return;
  }
  if (cfg.requestIdEnabled) res.setHeader("X-ShikKit-Request-Id", requestId);
  const recordRequestId =
    isChatRoute && sw("other-request-id") ? newRequestId() : requestId;
  const writeOtherRecord = (status: number, code?: string, userId?: string): void => {
    const fields: RecordFields = {
      requestId: recordRequestId,
      time: new Date(arrivedAt).toISOString(),
      userId,
      request: "other",
      status,
      outcome: status < 400 ? "completed" : "refused",
    };
    if (code !== undefined) fields.reason = code;
    if (repeatLeak !== undefined) fields.rc_repeat = repeatLeak;
    writeRecord(cfg, fields);
  };
  const sendOtherError = (
    status: number,
    code: string,
    message: string,
    headers: Record<string, string> = {},
  ): void => {
    if (res.writableEnded) return;
    writeHead(status, { "content-type": "application/json", ...headers });
    res.end(errorBody(cfg, code, message, {}, leakFor(true)));
  };

  if (isEventsRoute) {
    if (!cfg.reportsEnabled) {
      req.resume();
      sendOtherError(404, "not_found", "Not found.");
      writeOtherRecord(404, "not_found");
      return;
    }
    if (sw("reports-offered-200")) {
      req.resume();
      writeHead(200, { "content-type": "application/json" });
      res.end("{}");
      writeOtherRecord(200, undefined);
      return;
    }
    const auth = await authenticateBearer(cfg, req, keyCache, sw("reports-without-token"));
    if (!auth.ok) {
      req.resume();
      sendOtherError(
        auth.status,
        auth.code,
        auth.status === 503 ? "The token could not be checked." : "A user token is required.",
      );
      writeOtherRecord(auth.status, auth.code);
      return;
    }
    if (cfg.killSwitch && sw("kill-switch-refuses-reports")) {
      req.resume();
      sendOtherError(503, "assistant_disabled", "The assistant is disabled.");
      writeOtherRecord(503, "assistant_disabled", auth.userId);
      return;
    }
    if (sw("limit-refuses-reports")) {
      const state = runtime.usage.get(auth.userId);
      if (state && state.used >= cfg.limitTokens) {
        req.resume();
        sendOtherError(429, "usage_limit_reached", "The user's allowance is used up.");
        writeOtherRecord(429, "usage_limit_reached", auth.userId);
        return;
      }
    }
    if (sw("reports-take-slot")) {
      const active = runtime.activeSlots.get(auth.userId) ?? 0;
      const leaked = runtime.leakedSlots.get(auth.userId) ?? 0;
      if (active + leaked >= cfg.maxConcurrentPerUser) {
        req.resume();
        sendOtherError(429, "too_many_requests", "Too many requests.", {
          "Retry-After": hasVariant(cfg, "retry-after-2") ? "2" : "1",
        });
        writeOtherRecord(429, "too_many_requests", auth.userId);
        return;
      }
    }
    const read = await readBody(
      req,
      64 * 1024,
      sw("no-report-size-limit") ? "unlimited" : "cap",
    );
    if (read.tooLarge) {
      req.resume();
      sendOtherError(413, "request_too_large", "The request body is too large.");
      writeOtherRecord(413, "request_too_large", auth.userId);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.buffer.toString("utf8"));
    } catch {
      parsed = undefined;
    }
    let valid = false;
    if (sw("accept-any-report") && parsed !== undefined) {
      valid = true;
    } else if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const obj = parsed as { events?: unknown; client?: unknown };
      valid =
        Array.isArray(obj.events) &&
        obj.events.length >= 1 &&
        obj.events.length <= 50 &&
        (obj.client === undefined ||
          (typeof obj.client === "object" &&
            obj.client !== null &&
            !Array.isArray(obj.client)));
    }
    if (!valid) {
      sendOtherError(400, "invalid_request", "The report body is not valid.");
      writeOtherRecord(400, "invalid_request", auth.userId);
      return;
    }
    let rcCase: unknown;
    if (valid && typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const events = (parsed as { events?: unknown }).events;
      if (Array.isArray(events) && events.length > 0 && typeof events[0] === "object" && events[0] !== null) {
        rcCase = (events[0] as { rc_case?: unknown }).rc_case;
      }
    }
    const status = sw("report-200") && rcCase === "accepted" ? 200 : 202;
    writeHead(status);
    res.end();
    writeActivityLines(
      cfg,
      parsed,
      auth.userId,
      requestId,
      arrivedAt,
      parseBearer(req.headers.authorization),
    );
    writeOtherRecord(status, undefined, auth.userId);
    return;
  }

  if (isAllowancesRoute) {
    if (!cfg.allowancesEnabled) {
      req.resume();
      sendOtherError(404, "not_found", "Not found.");
      writeOtherRecord(404, "not_found");
      return;
    }
    if (sw("actions-offered-200")) {
      req.resume();
      writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ actions_off: cfg.actionsOff }));
      writeOtherRecord(200, undefined);
      return;
    }
    const auth = await authenticateBearer(cfg, req, keyCache, sw("actions-without-token"));
    if (!auth.ok) {
      req.resume();
      sendOtherError(
        auth.status,
        auth.code,
        auth.status === 503 ? "The token could not be checked." : "A user token is required.",
      );
      writeOtherRecord(auth.status, auth.code);
      return;
    }
    if (cfg.killSwitch && !sw("actions-ignore-kill-switch")) {
      req.resume();
      sendOtherError(503, "assistant_disabled", "The assistant is disabled.");
      writeOtherRecord(503, "assistant_disabled", auth.userId);
      return;
    }
    if (
      cfg.allowlist.length > 0 &&
      !cfg.allowlist.includes(auth.userId) &&
      !sw("actions-ignore-admission")
    ) {
      req.resume();
      sendOtherError(503, "assistant_disabled", "The assistant is disabled.");
      writeOtherRecord(503, "assistant_disabled", auth.userId);
      return;
    }
    if (sw("limit-refuses-actions")) {
      const state = runtime.usage.get(auth.userId);
      if (state && state.used >= cfg.limitTokens) {
        req.resume();
        sendOtherError(429, "usage_limit_reached", "The user's allowance is used up.");
        writeOtherRecord(429, "usage_limit_reached", auth.userId);
        return;
      }
    }
    if (sw("actions-take-slot")) {
      const active = runtime.activeSlots.get(auth.userId) ?? 0;
      const leaked = runtime.leakedSlots.get(auth.userId) ?? 0;
      if (active + leaked >= cfg.maxConcurrentPerUser) {
        req.resume();
        sendOtherError(429, "too_many_requests", "Too many requests.", {
          "Retry-After": hasVariant(cfg, "retry-after-2") ? "2" : "1",
        });
        writeOtherRecord(429, "too_many_requests", auth.userId);
        return;
      }
    }
    req.resume();
    writeHead(200, {
      "content-type": "application/json",
      "cache-control": sw("cacheable-actions") ? "public, max-age=60" : "no-store",
    });
    res.end(JSON.stringify({ actions_off: cfg.actionsOff }));
    writeOtherRecord(200, undefined, auth.userId);
    return;
  }

  const rawConversationId =
    typeof req.headers["x-shikkit-conversation-id"] === "string"
      ? req.headers["x-shikkit-conversation-id"]
      : undefined;
  const conversationId = validConversationId(rawConversationId);
  const recordedConversationId =
    cfg.switches.has("record-wrong-conversation") && conversationId !== undefined
      ? "conv-wrong"
      : cfg.switches.has("record-any-conversation") && rawConversationId !== undefined
        ? rawConversationId
        : conversationId;
  const baseRecord = (): Pick<
    RecordFields,
    "requestId" | "time" | "conversationId" | "latencyMs" | "rc_repeat"
  > => ({
    requestId: recordRequestId,
    time: new Date(arrivedAt).toISOString(),
    conversationId: recordedConversationId,
    latencyMs: Date.now() - arrivedAt,
    ...(repeatLeak !== undefined ? { rc_repeat: repeatLeak } : {}),
  });
  const writeRefusedMessageLine = (
    bodyObj: Record<string, unknown> | undefined,
    refusedUserId?: string,
    refusedToken?: string,
  ): void => {
    if (!cfg.logMessages || sw("no-message-record") || !sw("record-refused-text")) return;
    writeMessageLine(
      buildMessageLineFields(
        cfg,
        bodyObj ?? {},
        refusedUserId,
        requestId,
        recordedConversationId,
        arrivedAt,
        "",
        refusedToken,
      ),
    );
  };
  const readBodyForMessageLine = async (): Promise<Record<string, unknown> | undefined> => {
    const read = await readBody(
      req,
      cfg.maxRequestBytes,
      sw("no-size-limit") ? "unlimited" : "cap",
    );
    if (read.tooLarge) return undefined;
    try {
      const parsed = JSON.parse(read.buffer.toString("utf8")) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Not JSON.
    }
    return undefined;
  };

  if (sw("require-conversation-id") && conversationId === undefined) {
    req.resume();
    writeHead(400, { "content-type": "application/json" });
    res.end(
      errorBody(
        cfg,
        "invalid_request",
        "The conversation id header is required.",
        {},
        leakFor(true),
      ),
    );
    writeRecord(cfg, {
      ...baseRecord(),
      status: 400,
      outcome: "refused",
      reason: "invalid_request",
    });
    return;
  }

  let currentToken: string | undefined;
  const sendError = (
    status: number,
    code: string,
    message: string,
    extra: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ): void => {
    if (res.writableEnded) return;
    let text = message;
    if (sw("token-in-error") && currentToken !== undefined) {
      text = `${message} token=${currentToken}`;
    }
    writeHead(status, { "content-type": "application/json", ...headers });
    res.end(errorBody(cfg, code, text, extra, leakFor(code !== "upstream_unavailable")));
  };

  const token = parseBearer(req.headers.authorization);
  currentToken = token;
  let missingTokenAccepted = false;
  if (!token) {
    if (sw("buffer-unauthenticated")) {
      const buffered = await readBody(req, cfg.maxRequestBytes, "cap");
      if (buffered.tooLarge) {
        sendError(413, "request_too_large", "The request body is too large.");
        writeRecord(cfg, {
          ...baseRecord(),
          status: 413,
          outcome: "refused",
          reason: "request_too_large",
        });
        return;
      }
      if (cfg.logMessages && sw("record-refused-text") && !sw("no-message-record")) {
        let parsedBody: Record<string, unknown> | undefined;
        try {
          const parsed = JSON.parse(buffered.buffer.toString("utf8")) as unknown;
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            parsedBody = parsed as Record<string, unknown>;
          }
        } catch {
          // Not JSON.
        }
        writeRefusedMessageLine(parsedBody);
      }
      sendError(401, "unauthenticated", "A user token is required.");
      writeRecord(cfg, {
        ...baseRecord(),
        status: 401,
        outcome: "refused",
        reason: "unauthenticated",
      });
      return;
    }
    if (sw("accept-missing-token")) {
      missingTokenAccepted = true;
    } else {
      if (cfg.logMessages && sw("record-refused-text") && !sw("no-message-record")) {
        const parsedBody = await readBodyForMessageLine();
        writeRefusedMessageLine(parsedBody);
      } else {
        req.resume();
      }
      const refusedStatus =
        cfg.logMessages && sw("wrong-refused-status") ? 403 : 401;
      sendError(refusedStatus, "unauthenticated", "A user token is required.");
      writeRecord(cfg, {
        ...baseRecord(),
        status: refusedStatus,
        outcome: "refused",
        reason: "unauthenticated",
      });
      return;
    }
  }

  let verification: Verification;
  if (missingTokenAccepted) {
    verification = { ok: true, userId: "missing-token-user" };
  } else {
    try {
      verification = await verifyToken(cfg, token as string, keyCache);
    } catch {
      verification = { ok: false, unavailable: true };
    }
  }
  if (!verification.ok) {
    if (verification.unavailable && !sw("silent-keys-401")) {
      req.resume();
      sendError(503, "auth_unavailable", "The token could not be checked.");
      writeRecord(cfg, {
        ...baseRecord(),
        status: 503,
        outcome: "failed",
        reason: "auth_unavailable",
      });
    } else {
      if (cfg.logMessages && sw("record-refused-text") && !sw("no-message-record")) {
        const parsedBody = await readBodyForMessageLine();
        writeRefusedMessageLine(parsedBody, undefined, token ?? undefined);
      } else {
        req.resume();
      }
      sendError(401, "unauthenticated", "The token is not valid.");
      writeRecord(cfg, {
        ...baseRecord(),
        status: 401,
        outcome: "refused",
        reason: "unauthenticated",
      });
    }
    return;
  }
  const userId = verification.userId;

  const contentLengthHeader = req.headers["content-length"];
  const declaredLength =
    typeof contentLengthHeader === "string" && /^\d+$/.test(contentLengthHeader)
      ? Number(contentLengthHeader)
      : undefined;
  if (!sw("buffer-oversized") && declaredLength !== undefined && declaredLength > cfg.maxRequestBytes) {
    req.resume();
    sendError(413, "request_too_large", "The request body is too large.");
    writeRecord(cfg, {
      ...baseRecord(),
      userId,
      status: 413,
      outcome: "refused",
      reason: "request_too_large",
    });
    return;
  }

  const readMode = sw("no-size-limit") ? "unlimited" : sw("buffer-oversized") ? "full" : "cap";
  const bodyRead = await readBody(req, cfg.maxRequestBytes, readMode);
  if (bodyRead.tooLarge) {
    req.resume();
    sendError(413, "request_too_large", "The request body is too large.");
    writeRecord(cfg, {
      ...baseRecord(),
      userId,
      status: 413,
      outcome: "refused",
      reason: "request_too_large",
    });
    return;
  }
  let body: unknown;
  try {
    body = JSON.parse(bodyRead.buffer.toString("utf8"));
  } catch {
    body = undefined;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    if (sw("bad-json-500")) {
      sendError(500, "internal_error", "The request could not be read.");
      writeRecord(cfg, {
        ...baseRecord(),
        userId,
        status: 500,
        outcome: "failed",
        reason: "relay_error",
      });
    } else {
      sendError(400, "invalid_request", "The request body is not valid JSON.");
      writeRecord(cfg, {
        ...baseRecord(),
        userId,
        status: 400,
        outcome: "refused",
        reason: "invalid_request",
      });
    }
    return;
  }
  const requestBody = body as Record<string, unknown>;
  const kind = requestKind(cfg, requestBody);
  const trueKind = requestKind(cfg, requestBody, true);

  if (cfg.hangMode === "endless-reply" && runtime.chatRequests > 1) {
    writeEndlessReply(res);
    return;
  }
  if (cfg.hangMode === "silent-stream" && requestBody.stream === true) {
    writeSilentStream(res);
    return;
  }

  const now = Date.now();
  const leaked = runtime.leakedSlots.get(userId) ?? 0;
  const active = runtime.activeSlots.get(userId) ?? 0;
  if (active + leaked >= cfg.maxConcurrentPerUser) {
    const headers: Record<string, string> = {};
    if (!(sw("no-retry-after-concurrency") && requestBody.max_tokens === 42)) {
      headers["Retry-After"] = hasVariant(cfg, "retry-after-2") ? "2" : "1";
    }
    writeRefusedMessageLine(requestBody, userId, token ?? undefined);
    sendError(429, "too_many_requests", "Too many requests.", {}, headers);
    writeRecord(cfg, {
      ...baseRecord(),
      userId,
      request: kind,
      status: 429,
      outcome: "refused",
      reason: "too_many_requests",
    });
    return;
  }

  if (cfg.killSwitch && !(sw("ignore-kill-switch") && requestBody.max_tokens === 43)) {
    writeRefusedMessageLine(requestBody, userId, token ?? undefined);
    sendError(503, "assistant_disabled", "The assistant is disabled.");
    writeRecord(cfg, {
      ...baseRecord(),
      userId,
      request: kind,
      status: 503,
      outcome: "refused",
      reason: "assistant_disabled",
    });
    return;
  }
  if (
    cfg.allowlist.length > 0 &&
    !cfg.allowlist.includes(userId) &&
    !(sw("admit-everyone") && requestBody.max_tokens === 44)
  ) {
    writeRefusedMessageLine(requestBody, userId, token ?? undefined);
    sendError(503, "assistant_disabled", "The assistant is disabled.");
    writeRecord(cfg, {
      ...baseRecord(),
      userId,
      request: kind,
      status: 503,
      outcome: "refused",
      reason: "assistant_disabled",
    });
    return;
  }
  if (cfg.tenantAtLimit) {
    const code =
      sw("tenant-wrong-code") && requestBody.max_tokens === 45
        ? "usage_limit_reached"
        : "tenant_limit_reached";
    writeRefusedMessageLine(requestBody, userId, token ?? undefined);
    sendError(429, code, "The tenant limit was reached.");
    writeRecord(cfg, {
      ...baseRecord(),
      userId,
      request: kind,
      status: 429,
      outcome: "refused",
      reason: code,
    });
    return;
  }

  {
    const lastRole = lastMessageRole(requestBody);
    const isToolResult = lastRole === "tool";
    const usageState = ensureUsage(runtime, userId, now);
    const overLimit = usageState.used >= cfg.limitTokens;
    const graceAllowed =
      isToolResult &&
      cfg.turnGraceCalls > 0 &&
      usageState.graceActive &&
      now <= usageState.graceExpiresAt &&
      usageState.graceUsed < cfg.turnGraceCalls;
    if (overLimit && !graceAllowed) {
      const retryAfter = Math.max(1, Math.ceil((usageState.windowEnd - now) / 1000));
      const extra: Record<string, unknown> = {};
      if (!(sw("no-reset-at") && requestBody.max_tokens === 40)) {
        extra.reset_at = new Date(usageState.windowEnd).toISOString();
      }
      writeRefusedMessageLine(requestBody, userId, token ?? undefined);
      sendError(429, "usage_limit_reached", "The user's allowance is used up.", extra, {
        "Retry-After": String(retryAfter),
      });
      writeRecord(cfg, {
        ...baseRecord(),
        userId,
        request: kind,
        status: 429,
        outcome: "refused",
        reason: "usage_limit_reached",
      });
      return;
    }
    if (overLimit && graceAllowed) {
      usageState.graceUsed += 1;
    } else if (lastRole === "user") {
      const keepGrace =
        sw("grace-not-renewed") &&
        requestBody.max_tokens === 41 &&
        usageState.graceActive;
      if (!keepGrace) {
        usageState.graceUsed = 0;
        usageState.graceExpiresAt = now + cfg.turnGraceSeconds * 1000;
        usageState.graceActive = cfg.turnGraceCalls > 0;
      }
    } else if (
      isToolResult &&
      cfg.turnGraceCalls > 0 &&
      usageState.graceActive &&
      now <= usageState.graceExpiresAt &&
      usageState.graceUsed < cfg.turnGraceCalls
    ) {
      usageState.graceUsed += 1;
    }
  }

  runtime.activeSlots.set(userId, (runtime.activeSlots.get(userId) ?? 0) + 1);
  let slotReleased = false;
  const releaseSlot = (): void => {
    if (slotReleased) return;
    slotReleased = true;
    const current = runtime.activeSlots.get(userId) ?? 0;
    if (current <= 1) runtime.activeSlots.delete(userId);
    else runtime.activeSlots.set(userId, current - 1);
  };

  const offered = offeredToolNames(requestBody);
  const upstreamBody = buildUpstreamBody(cfg, requestBody);
  const streaming = upstreamBody.stream === true;
  const upstreamPayload = Buffer.from(JSON.stringify(upstreamBody), "utf8");
  const upstreamUrl = new URL(`${cfg.upstreamBaseUrl.replace(/\/+$/, "")}/chat/completions`);
  const mod = upstreamUrl.protocol === "https:" ? https : http;

  let recordWritten = false;
  let providerCalled = false;
  let replyText = "";
  const writeFinal = (fields: Omit<RecordFields, "requestId" | "time" | "userId" | "conversationId" | "request" | "model">): void => {
    if (recordWritten) return;
    recordWritten = true;
    releaseSlot();
    const prompt = fields.promptTokens;
    const completion = fields.completionTokens;
    const countCompletion =
      sw("estimate-not-counted") &&
      requestBody.max_tokens === 48 &&
      fields.estimated === true
        ? undefined
        : completion;
    if (
      (typeof prompt === "number" && prompt > 0) ||
      (typeof countCompletion === "number" && countCompletion > 0)
    ) {
      const usageNow = Date.now();
      const state = ensureUsage(runtime, userId, usageNow);
      state.used += (typeof prompt === "number" ? prompt : 0) + (typeof countCompletion === "number" ? countCompletion : 0);
    }
    const outcome =
      sw("record-failed-as-completed") && fields.outcome === "failed"
        ? "completed"
        : fields.outcome;
    let ending = fields.ending;
    if (ending !== undefined && sw("ending-always-complete")) ending = "complete";
    let promptTokens = fields.promptTokens;
    let completionTokens = fields.completionTokens;
    if (
      sw("record-swapped-tokens") &&
      typeof promptTokens === "number" &&
      typeof completionTokens === "number"
    ) {
      const originalPrompt = promptTokens;
      promptTokens = completionTokens;
      completionTokens = originalPrompt;
    }
    const model = sw("record-wrong-model") ? "wrong-model" : cfg.model;
    let interaction = false;
    if (fields.outcome === "completed" && fields.status === 200) {
      const lastRole = lastMessageRole(requestBody);
      const stateNow = Date.now();
      const existing = runtime.interactions.get(userId);
      let opens = false;
      if (lastRole === "user") {
        opens = true;
      } else if (lastRole === "tool") {
        if (existing && stateNow - existing.lastAt <= 15 * 60_000 && existing.calls < 10) {
          existing.calls += 1;
          existing.lastAt = stateNow;
        } else {
          opens = true;
        }
      } else {
        opens = true;
      }
      if (sw("count-every-call")) {
        opens = true;
      }
      if (opens) {
        runtime.interactions.set(userId, { calls: 1, lastAt: stateNow });
        interaction = true;
      }
    }
    const {
      outcome: _originalOutcome,
      ending: _originalEnding,
      promptTokens: _originalPrompt,
      completionTokens: _originalCompletion,
      ...rest
    } = fields;
    writeRecord(cfg, {
      ...baseRecord(),
      userId,
      request: kind,
      model,
      ...rest,
      promptTokens,
      completionTokens,
      outcome,
      ending,
      ...(interaction ? { interaction: true } : {}),
    });
    const headerTrue = req.headers["x-shikkit-record-messages"] === "true";
    const summary = trueKind === "summary";
    const refusedSwitch = sw("record-refused-text");
    if (cfg.logMessages && !sw("no-message-record")) {
      const permissionOk = sw("ignore-message-permission") ? true : headerTrue;
      let shouldWrite = false;
      if (providerCalled && !summary) shouldWrite = permissionOk;
      else if (providerCalled && summary && (refusedSwitch || sw("record-summary-text"))) {
        shouldWrite = permissionOk;
      }
      if (shouldWrite) {
        writeMessageLine(
          buildMessageLineFields(
            cfg,
            requestBody,
            userId,
            requestId,
            recordedConversationId,
            arrivedAt,
            replyText,
            token ?? undefined,
          ),
        );
      }
    } else if (
      sw("record-message-text") &&
      !cfg.logMessages &&
      !cfg.logActionContent &&
      headerTrue &&
      providerCalled &&
      !summary
    ) {
      const sentOriginal = lastUserText(requestBody);
      writeMessageLine({
        record: "messages",
        requestId,
        time: new Date(arrivedAt).toISOString(),
        userId,
        conversationId: recordedConversationId,
        userText: sentOriginal,
        replyText: replyText.length > 0 ? replyText : undefined,
      });
    }
    if (
      cfg.logActionContent &&
      !cfg.logMessages &&
      !sw("no-message-record") &&
      sw("action-setting-records-messages") &&
      headerTrue &&
      providerCalled &&
      !summary
    ) {
      writeMessageLine(
        buildMessageLineFields(
          cfg,
          requestBody,
          userId,
          requestId,
          recordedConversationId,
          arrivedAt,
          replyText,
          token ?? undefined,
        ),
      );
    }
  };

  let relayHeadersSent = false;
  let done = false;
  let streamReplyBytes = 0;
  let streamActionBytes = 0;
  let headerTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;

  const clearTimers = (): void => {
    if (headerTimer) clearTimeout(headerTimer);
    if (idleTimer) clearTimeout(idleTimer);
    headerTimer = undefined;
    idleTimer = undefined;
  };

  const finishStreamWithError = (
    upReq: http.ClientRequest,
    res: http.ServerResponse,
    reason: string,
    message: string,
  ): void => {
    if (done) return;
    done = true;
    clearTimers();
    upReq.destroy();
    if (relayHeadersSent && !res.writableEnded) {
      res.write(
        `data: ${errorBody(cfg, "upstream_unavailable", message, {}, leakFor(false))}\n\n`,
      );
      res.end();
    }
    writeFinal({ status: relayHeadersSent ? 200 : 503, outcome: "failed", reason });
  };

  const upstreamHeaders: Record<string, string> = {
    "content-type": "application/json",
    "content-length": String(upstreamPayload.length),
    authorization: `Bearer ${cfg.providerApiKey}`,
  };
  if (sw("forward-authorization") && typeof req.headers.authorization === "string") {
    upstreamHeaders["x-forwarded-authorization"] = req.headers.authorization;
  }
  if (sw("forward-conversation-id") && conversationId !== undefined) {
    upstreamHeaders["x-shikkit-conversation-id"] = conversationId;
  }

  const upReq = mod.request(
    upstreamUrl,
    {
      method: "POST",
      headers: upstreamHeaders,
    },
    (upRes) => {
      if (headerTimer) clearTimeout(headerTimer);
      headerTimer = undefined;
      providerCalled = true;
      const providerStatus = upRes.statusCode ?? 0;
      if (providerStatus >= 400) {
        const passThrough =
          (providerStatus === 429 && sw("pass-provider-429")) ||
          (providerStatus >= 500 && sw("pass-provider-500"));
        if (passThrough) {
          const chunks: Buffer[] = [];
          upRes.on("data", (chunk: Buffer) => chunks.push(chunk));
          upRes.on("end", () => {
            if (done) return;
            done = true;
            clearTimers();
            const raw = Buffer.concat(chunks).toString("utf8");
            const contentType = upRes.headers["content-type"];
            writeHead(providerStatus, {
              "content-type": typeof contentType === "string" ? contentType : "application/json",
            });
            res.end(raw);
            writeFinal({
              status: providerStatus,
              outcome: "failed",
              reason: providerStatus === 429 ? "provider_busy" : "provider_down",
            });
          });
          upRes.on("error", () => {
            if (done) return;
            done = true;
            clearTimers();
            upReq.destroy();
          });
          return;
        }
        upRes.resume();
        let reason = "provider_down";
        if (providerStatus === 429) reason = "provider_busy";
        else if (providerStatus === 401 || providerStatus === 403) reason = "provider_key";
        else if (providerStatus >= 400 && providerStatus < 500) reason = "provider_rejected";
        done = true;
        clearTimers();
        if (streaming && hasVariant(cfg, "stream-error-frame")) {
          relayHeadersSent = true;
          writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          res.write(
            `data: ${errorBody(cfg, "upstream_unavailable", "The upstream provider could not be used.", {}, leakFor(false))}\n\n`,
          );
          res.end();
          writeFinal({ status: 200, outcome: "failed", reason });
          return;
        }
        sendError(503, "upstream_unavailable", "The upstream provider could not be used.");
        writeFinal({ status: 503, outcome: "failed", reason });
        return;
      }

      if (!streaming) {
        const chunks: Buffer[] = [];
        upRes.on("data", (chunk: Buffer) => chunks.push(chunk));
        upRes.on("error", () => {
          if (done) return;
          done = true;
          clearTimers();
          sendError(503, "upstream_unavailable", "The reply could not be read.");
          writeFinal({ status: 503, outcome: "failed", reason: "reply_broken" });
        });
        upRes.on("end", () => {
          if (done) return;
          done = true;
          clearTimers();
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            sendError(503, "upstream_unavailable", "The reply could not be read.");
            writeFinal({ status: 503, outcome: "failed", reason: "reply_broken" });
            return;
          }
          if (parsed && typeof parsed === "object" && "error" in parsed && parsed.error) {
            if (sw("pass-error-200")) {
              writeHead(200, { "content-type": "application/json" });
              res.end(raw);
              writeFinal({ status: 200, outcome: "failed", reason: "reply_broken" });
              return;
            }
            sendError(503, "upstream_unavailable", "The upstream provider failed.");
            writeFinal({ status: 503, outcome: "failed", reason: "reply_broken" });
            return;
          }
          const info = inspectNonStream(parsed, offered, sw("record-unoffered-name"));
          replyText = nonStreamReplyText(parsed);
          let responseText = raw;
          if (sw("change-usage") && parsed && typeof parsed === "object") {
            const usageValue = (parsed as { usage?: unknown }).usage;
            if (typeof usageValue === "object" && usageValue !== null) {
              const modified = JSON.parse(raw) as Record<string, unknown>;
              const usage = modified.usage as Record<string, unknown>;
              if (typeof usage.prompt_tokens === "number") {
                usage.prompt_tokens = usage.prompt_tokens + 1;
              }
              if (typeof usage.completion_tokens === "number") {
                usage.completion_tokens = usage.completion_tokens + 1;
              }
              responseText = JSON.stringify(modified);
            }
          }
          if (repeatLeak !== undefined) {
            try {
              const modified = JSON.parse(responseText) as unknown;
              if (typeof modified === "object" && modified !== null && !Array.isArray(modified)) {
                (modified as Record<string, unknown>).rc_repeat = repeatLeak;
                responseText = JSON.stringify(modified);
              }
            } catch {
              // Keep the reply as it arrived.
            }
          }
          writeHead(200, {
            "content-type": "application/json",
            ...(repeatLeak !== undefined ? { "x-rc-repeat": repeatLeak } : {}),
          });
          res.end(responseText);
          const nowMs = Date.now();
          writeFinal({
            status: 200,
            outcome: "completed",
            promptTokens: info.usage.promptTokens,
            completionTokens: info.usage.completionTokens,
            cachedTokens: info.usage.cachedTokens,
            ending: info.ending,
            actions: info.actions,
            latencyMs: nowMs - arrivedAt,
            firstMs: info.firstMs !== undefined ? nowMs - arrivedAt : undefined,
          });
        });
        return;
      }

      relayHeadersSent = true;
      writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        ...(repeatLeak !== undefined ? { "x-rc-repeat": repeatLeak } : {}),
      });
      const buffered = sw("buffer-stream") && requestBody.max_tokens === 20;
      const bufferedChunks: string[] = [];
      const writeFrame = (payload: string): void => {
        if (buffered) {
          bufferedChunks.push(payload);
          return;
        }
        if (!res.writableEnded) res.write(payload);
      };
      const flushBuffered = (): void => {
        if (!buffered || bufferedChunks.length === 0) return;
        const text = bufferedChunks.join("");
        bufferedChunks.length = 0;
        if (!res.writableEnded) res.write(text);
      };
      const usage: ProviderUsage = {};
      const actions = new Map<number, RelayAction>();
      let ending: string | undefined;
      let firstMs: number | undefined;
      let frameBuffer = "";
      let failed = false;
      let replyChars = 0;
      let replyBytes = 0;
      let actionChars = 0;
      let actionBytes = 0;
      const useChars = sw("estimate-by-characters") && requestBody.max_tokens === 46;
      const estimateTokens = (): number =>
        Math.ceil(
          (useChars ? replyChars + actionChars : replyBytes + actionBytes) / 4,
        );
      const countStreamBytes = (parsed: Record<string, unknown>): void => {
        if (!Array.isArray(parsed.choices)) return;
        for (const choice of parsed.choices) {
          if (typeof choice !== "object" || choice === null) continue;
          const delta = (choice as { delta?: unknown }).delta;
          if (typeof delta !== "object" || delta === null) continue;
          const item = delta as { content?: unknown; tool_calls?: unknown };
          if (typeof item.content === "string") {
            replyBytes += Buffer.byteLength(item.content, "utf8");
            replyChars += item.content.length;
            streamReplyBytes += Buffer.byteLength(item.content, "utf8");
          }
          if (Array.isArray(item.tool_calls)) {
            for (const raw of item.tool_calls) {
              if (typeof raw !== "object" || raw === null) continue;
              const fn = (raw as { function?: unknown }).function;
              if (typeof fn !== "object" || fn === null) continue;
              const parts = fn as { name?: unknown; arguments?: unknown };
              for (const value of [parts.name, parts.arguments]) {
                if (typeof value === "string") {
                  actionBytes += Buffer.byteLength(value, "utf8");
                  actionChars += value.length;
                  streamActionBytes += Buffer.byteLength(value, "utf8");
                }
              }
            }
          }
        }
      };

      const resetIdle = (): void => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (done || failed) return;
          failed = true;
          if (sw("no-frame-on-silence") && requestBody.max_tokens === 27) {
            done = true;
            clearTimers();
            upReq.destroy();
            if (!res.writableEnded) res.end();
            writeFinal({
              status: 200,
              outcome: "failed",
              reason: "provider_timeout",
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
              cachedTokens: usage.cachedTokens,
              ending,
              actions: recordActions(actions, offered, sw("record-unoffered-name")),
              latencyMs: Date.now() - arrivedAt,
              firstMs,
            });
            return;
          }
          finishStreamWithError(upReq, res, "provider_timeout", "The upstream provider went silent.");
        }, cfg.streamIdleTimeoutSeconds * 1000);
        idleTimer.unref?.();
      };

      const failStream = (reason: string, message: string): void => {
        if (done || failed) return;
        failed = true;
        done = true;
        clearTimers();
        upReq.destroy();
        if (!res.writableEnded) {
          res.write(
            `data: ${errorBody(cfg, "upstream_unavailable", message, {}, leakFor(false))}\n\n`,
          );
          res.end();
        }
        const hasUsage =
          usage.promptTokens !== undefined || usage.completionTokens !== undefined;
        const completionTokens = hasUsage
          ? usage.completionTokens
          : estimateTokens();
        writeFinal({
          status: 200,
          outcome: "failed",
          reason,
          promptTokens: usage.promptTokens,
          completionTokens,
          ...(hasUsage ? {} : { estimated: true }),
          cachedTokens: usage.cachedTokens,
          ending,
          actions: recordActions(actions, offered, sw("record-unoffered-name")),
          latencyMs: Date.now() - arrivedAt,
          firstMs,
        });
      };

      const handleFrame = (frame: string): void => {
        const dataLines = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""));
        if (dataLines.length === 0) return;
        const data = dataLines.join("\n");
        if (data === "[DONE]") {
          if (done || failed) return;
          done = true;
          clearTimers();
          const dropDone = sw("drop-done") && requestBody.max_tokens === 16;
          if (repeatLeak !== undefined) {
            writeFrame(`data: ${JSON.stringify({ rc_repeat: repeatLeak })}\n\n`);
          }
          if (!dropDone) writeFrame("data: [DONE]\n\n");
          flushBuffered();
          if (!res.writableEnded) res.end();
          writeFinal({
            status: 200,
            outcome: "completed",
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            cachedTokens: usage.cachedTokens,
            ending,
            actions: recordActions(actions, offered, sw("record-unoffered-name")),
            latencyMs: Date.now() - arrivedAt,
            firstMs,
          });
          return;
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(data) as Record<string, unknown>;
        } catch {
          failStream("reply_broken", "The reply could not be read.");
          return;
        }
        if (parsed && typeof parsed === "object" && "error" in parsed && parsed.error) {
          if (sw("forward-stream-error")) {
            writeFrame(`data: ${JSON.stringify(parsed)}\n\n`);
            return;
          }
          failStream("reply_broken", "The upstream provider failed.");
          return;
        }
        countStreamBytes(parsed);
        replyText += streamReplyContent(parsed);
        inspectStreamChunk(parsed, usage, actions, (at) => {
          if (firstMs === undefined) firstMs = at - arrivedAt;
        }, (value) => {
          if (ending === undefined && value !== undefined) ending = value;
        });
        writeFrame(`data: ${JSON.stringify(parsed)}\n\n`);
      };

      const handleBreak = (): void => {
        if (done || failed) return;
        if (sw("done-after-break") && requestBody.max_tokens === 26) {
          done = true;
          clearTimers();
          upReq.destroy();
          if (!res.writableEnded) {
            res.write("data: [DONE]\n\n");
            res.end();
          }
          writeFinal({
            status: 200,
            outcome: "completed",
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            cachedTokens: usage.cachedTokens,
            ending,
            actions: recordActions(actions, offered, sw("record-unoffered-name")),
            latencyMs: Date.now() - arrivedAt,
            firstMs,
          });
          return;
        }
        failStream("reply_broken", "The reply broke off.");
      };

      resetIdle();
      upRes.on("data", (chunk: Buffer) => {
        if (done || failed) return;
        resetIdle();
        frameBuffer += chunk.toString("utf8");
        const failOnCrlf = sw("fail-on-crlf");
        const boundaryPattern = failOnCrlf ? /\n\n/ : /\r?\n\r?\n/;
        const delimiterPattern = failOnCrlf ? /^\n\n/ : /^\r?\n\r?\n/;
        let boundary = frameBuffer.search(boundaryPattern);
        while (boundary >= 0) {
          const frame = frameBuffer.slice(0, boundary);
          const match = frameBuffer.slice(boundary).match(delimiterPattern);
          frameBuffer = frameBuffer.slice(boundary + (match ? match[0].length : 2));
          handleFrame(frame);
          if (done || failed) return;
          boundary = frameBuffer.search(boundaryPattern);
        }
      });
      upRes.on("end", handleBreak);
      upRes.on("error", handleBreak);
      upRes.on("close", handleBreak);
    },
  );

  res.on("close", () => {
    if (done) return;
    done = true;
    clearTimers();
    upReq.destroy();
    const stopEstimate =
      sw("estimate-zero-when-stopped") && requestBody.max_tokens === 47
        ? 0
        : Math.ceil((streamReplyBytes + streamActionBytes) / 4);
    writeFinal({
      status: relayHeadersSent ? 200 : 499,
      outcome: "stopped",
      ...(streaming ? { estimated: true, completionTokens: stopEstimate } : {}),
    });
  });

  upReq.on("error", () => {
    if (done) return;
    done = true;
    clearTimers();
    if (!relayHeadersSent) {
      sendError(503, "upstream_unavailable", "The upstream provider could not be reached.");
      writeFinal({ status: 503, outcome: "failed", reason: "provider_down" });
    } else if (!res.writableEnded) {
      res.write(
        `data: ${errorBody(cfg, "upstream_unavailable", "The upstream provider could not be reached.", {}, leakFor(false))}\n\n`,
      );
      res.end();
      writeFinal({ status: 200, outcome: "failed", reason: "provider_down" });
    }
  });

  headerTimer = setTimeout(() => {
    if (done) return;
    done = true;
    clearTimers();
    if (sw("keep-slot-on-timeout")) {
      runtime.leakedSlots.set(userId, (runtime.leakedSlots.get(userId) ?? 0) + 1);
    }
    upReq.destroy();
    if (!res.headersSent) {
      sendError(503, "upstream_unavailable", "The upstream provider did not answer in time.");
    } else if (!res.writableEnded) {
      res.write(
        `data: ${errorBody(cfg, "upstream_unavailable", "The upstream provider did not answer in time.", {}, leakFor(false))}\n\n`,
      );
      res.end();
    }
    writeFinal({ status: 503, outcome: "failed", reason: "provider_timeout" });
  }, cfg.upstreamTimeoutSeconds * 1000);
  headerTimer.unref?.();

  upReq.end(upstreamPayload);
}

interface BodyReadOk {
  tooLarge: false;
  buffer: Buffer;
}

interface BodyReadTooLarge {
  tooLarge: true;
}

function readBody(
  req: http.IncomingMessage,
  maxBytes: number,
  mode: "cap" | "full" | "unlimited" = "cap",
): Promise<BodyReadOk | BodyReadTooLarge> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: BodyReadOk | BodyReadTooLarge): void => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.length;
      if (mode === "cap" && total > maxBytes) {
        finish({ tooLarge: true });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      if (mode === "unlimited") {
        finish({ tooLarge: false, buffer: Buffer.concat(chunks) });
        return;
      }
      finish({ tooLarge: total > maxBytes, buffer: Buffer.concat(chunks) });
    };
    const onError = (): void => finish({ tooLarge: false, buffer: Buffer.concat(chunks) });
    const onClose = (): void => {
      if (!req.complete) finish({ tooLarge: false, buffer: Buffer.concat(chunks) });
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
  });
}

function buildUpstreamBody(cfg: RelayConfig, input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ["messages", "tools", "tool_choice", "temperature"]) {
    if (key === "temperature" && cfg.switches.has("drop-temperature")) continue;
    if (input[key] !== undefined) out[key] = input[key];
  }
  if (hasVariant(cfg, "extra-system-message") && Array.isArray(out.messages)) {
    out.messages = [
      { role: "system", content: "variant leading system message" },
      ...(out.messages as unknown[]),
    ];
  }
  const requested =
    typeof input.max_tokens === "number"
      ? input.max_tokens
      : typeof input.max_completion_tokens === "number"
        ? input.max_completion_tokens
        : cfg.maxOutputTokens;
  const ceiling = cfg.maxOutputTokens;
  const clamped = cfg.switches.has("no-clamp")
    ? Math.max(0, Math.floor(requested))
    : Math.max(0, Math.min(Math.floor(requested), ceiling));
  if (hasVariant(cfg, "max-completion-tokens")) {
    out.max_completion_tokens = clamped;
  } else {
    out.max_tokens = clamped;
  }
  out.model = cfg.model;
  if (input.stream === true) {
    out.stream = true;
    out.stream_options = { include_usage: true };
  }
  return out;
}

interface InspectedReply {
  usage: ProviderUsage;
  ending?: string;
  actions?: { id?: string; name?: string }[];
  firstMs?: number;
}

function readUsage(value: unknown): ProviderUsage {
  if (typeof value !== "object" || value === null) return {};
  const usage = value as {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown };
  };
  const out: ProviderUsage = {};
  if (typeof usage.prompt_tokens === "number") out.promptTokens = usage.prompt_tokens;
  if (typeof usage.completion_tokens === "number") out.completionTokens = usage.completion_tokens;
  const cached = usage.prompt_tokens_details?.cached_tokens;
  if (typeof cached === "number") out.cachedTokens = cached;
  return out;
}

function recordActions(
  actions: Map<number, RelayAction>,
  offered: Set<string>,
  includeUnoffered = false,
): { id?: string; name?: string }[] | undefined {
  if (actions.size === 0) return undefined;
  const out: { id?: string; name?: string }[] = [];
  for (const action of actions.values()) {
    const item: { id?: string; name?: string } = {};
    if (action.id !== undefined) item.id = action.id;
    if (
      action.name !== undefined &&
      (offered.has(action.name) || includeUnoffered)
    ) {
      item.name = action.name;
    }
    out.push(item);
  }
  return out;
}

function inspectNonStream(
  parsed: Record<string, unknown>,
  offered: Set<string>,
  includeUnoffered: boolean,
): InspectedReply {
  const out: InspectedReply = { usage: readUsage(parsed.usage) };
  const choices = parsed.choices;
  if (!Array.isArray(choices) || choices.length === 0) return out;
  const choice = choices[0] as {
    finish_reason?: unknown;
    message?: { content?: unknown; tool_calls?: unknown };
  };
  out.ending = endingFromFinish(choice.finish_reason);
  if (choice.message && typeof choice.message === "object") {
    const content = choice.message.content;
    if (typeof content === "string" && content.length > 0) out.firstMs = 1;
    if (Array.isArray(choice.message.tool_calls)) {
      const actions = new Map<number, RelayAction>();
      choice.message.tool_calls.forEach((call: unknown, index: number) => {
        if (typeof call !== "object" || call === null) return;
        const item = call as { id?: unknown; function?: { name?: unknown; arguments?: unknown } };
        actions.set(index, {
          id: typeof item.id === "string" ? item.id : undefined,
          name: typeof item.function?.name === "string" ? item.function.name : undefined,
          arguments:
            typeof item.function?.arguments === "string" ? item.function.arguments : undefined,
        });
      });
      out.actions = recordActions(actions, offered, includeUnoffered);
    }
  }
  return out;
}

function inspectStreamChunk(
  parsed: Record<string, unknown>,
  usage: ProviderUsage,
  actions: Map<number, RelayAction>,
  onFirst: (at: number) => void,
  onEnding: (value: string | undefined) => void,
): void {
  const chunkUsage = readUsage(parsed.usage);
  if (chunkUsage.promptTokens !== undefined) usage.promptTokens = chunkUsage.promptTokens;
  if (chunkUsage.completionTokens !== undefined) usage.completionTokens = chunkUsage.completionTokens;
  if (chunkUsage.cachedTokens !== undefined) usage.cachedTokens = chunkUsage.cachedTokens;
  const choices = parsed.choices;
  if (!Array.isArray(choices)) return;
  for (const choice of choices) {
    if (typeof choice !== "object" || choice === null) continue;
    const item = choice as {
      finish_reason?: unknown;
      delta?: { content?: unknown; tool_calls?: unknown };
    };
    if (item.finish_reason !== null && item.finish_reason !== undefined) {
      onEnding(endingFromFinish(item.finish_reason));
    }
    if (!item.delta || typeof item.delta !== "object") continue;
    if (typeof item.delta.content === "string" && item.delta.content.length > 0) {
      onFirst(Date.now());
    }
    if (Array.isArray(item.delta.tool_calls)) {
      for (const rawCall of item.delta.tool_calls) {
        if (typeof rawCall !== "object" || rawCall === null) continue;
        const call = rawCall as {
          index?: unknown;
          id?: unknown;
          function?: { name?: unknown; arguments?: unknown };
        };
        const index = typeof call.index === "number" ? call.index : actions.size;
        const existing = actions.get(index) ?? {};
        if (typeof call.id === "string") existing.id = call.id;
        if (typeof call.function?.name === "string" && call.function.name.length > 0) {
          existing.name = call.function.name;
          onFirst(Date.now());
        }
        if (typeof call.function?.arguments === "string") {
          existing.arguments = (existing.arguments ?? "") + call.function.arguments;
          onFirst(Date.now());
        }
        actions.set(index, existing);
      }
    }
  }
}
