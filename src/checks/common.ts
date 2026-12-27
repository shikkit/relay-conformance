import type { CheckContext } from "./list.ts";
import { RelayFailure } from "./list.ts";
import type { HttpResult } from "../http/client.ts";
import type { TokenOptions } from "../keys/tokens.ts";
import type { RegisteredBehavior } from "../provider/fake.ts";

export function makeToken(ctx: CheckContext, options: TokenOptions = {}): string {
  const token = ctx.tokens.create({ user: ctx.user, ...options });
  if (token === undefined) throw new Error("the token factory returned no token");
  return token;
}

export function chatBody(
  marker: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    model: "relay-conformance",
    messages: [{ role: "user", content: marker }],
    max_tokens: 1,
    ...extra,
  };
}

export function registerReply(ctx: CheckContext, text = "ok"): RegisteredBehavior {
  return ctx.fake.register({ kind: "reply", text });
}

export function errorCodeOf(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const error = (parsed as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function describeResponse(res: HttpResult): string {
  if (res.timedOut) return "no answer before the deadline";
  if (res.status === undefined) {
    return res.error ? `no answer (${res.error})` : "no answer";
  }
  const code = errorCodeOf(res.body);
  return code === undefined ? `status ${res.status} without error.code` : `${res.status} ${code}`;
}

export function checkRefusal(
  ctx: CheckContext,
  res: HttpResult,
  status: number,
  code: string,
  marker?: string,
): void {
  if (res.status !== status || errorCodeOf(res.body) !== code) {
    throw new RelayFailure(`${status} ${code}`, describeResponse(res));
  }
  if (marker !== undefined && ctx.fake.getCall(marker) !== undefined) {
    throw new RelayFailure("no provider call", "the provider was called");
  }
}

export function checkNoCall(ctx: CheckContext, marker: string): void {
  if (ctx.fake.getCall(marker) !== undefined) {
    throw new RelayFailure("no provider call", "the provider was called");
  }
}

export function isChatPath(path: string): boolean {
  return path === "/chat/completions" || path.endsWith("/chat/completions");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function headerValue(
  headers: Record<string, string | string[]> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return Array.isArray(value) ? value.join(", ") : value;
    }
  }
  return undefined;
}

export function headerHasToken(
  value: string | undefined,
  token: string,
): boolean {
  if (value === undefined) return false;
  const wanted = token.toLowerCase();
  return value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .some((item) => item === wanted);
}

