import { randomBytes } from "node:crypto";
import type { CheckDefinition, Outcome } from "./list.ts";
import { describeResponse, errorCodeOf, headerValue, isChatPath, isRecord } from "./common.ts";
import type { HttpResult, Ledger } from "../http/client.ts";
import { registerSecret } from "../report/output.ts";

export const QUICK_MODEL = "relay-conformance";
export const QUICK_MAX_TOKENS = 16;
export const QUICK_REQUEST_TIMEOUT_MS = 15_000;
export const QUICK_RUN_LIMIT_MS = 60_000;
export const QUICK_COST_NOTICE =
  "Quick level: requests may reach a real model and cost money. " +
  "At most 2 requests can reach the model, with very short replies (max_tokens 16).";

export const QUICK_SAVED_REASON = "needs the full level";
export const QUICK_BUDGET_REASON =
  "no further chat request was sent after 2 requests may have reached the model";

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "::1" || host === "[::1]") return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  return match.slice(1).every((part) => Number(part) <= 255);
}

function hasUserInfo(raw: string): boolean {
  const afterScheme = raw.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, "");
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
  return authority.includes("@");
}

export function normalizeQuickBaseUrl(raw: string): string {
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error("quick address must start with https:// or http://");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("quick address is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("quick address must use https, or http to a loopback host");
  }
  if (hasUserInfo(raw) || url.username.length > 0 || url.password.length > 0) {
    throw new Error("quick address must not contain user info");
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    throw new Error("http is allowed only for a loopback host (localhost, 127.0.0.0/8 or ::1)");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

export function quickChatBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: QUICK_MODEL,
    messages: [{ role: "user", content: "Reply with one short word." }],
    max_tokens: QUICK_MAX_TOKENS,
    ...extra,
  };
}

export function notAToken(): string {
  const token = `not-a-token-${randomBytes(12).toString("hex")}`;
  registerSecret(token);
  return token;
}

export function unknownOrigin(): string {
  return `https://unknown-${randomBytes(8).toString("hex")}.invalid`;
}

export function alterTokenNotLast(token: string): string {
  if (token.length === 0) return "x";
  if (token.length === 1) return `${token}x`;
  const parts = token.split(".");
  let start = 0;
  let end = token.length;
  if (parts.length === 3) {
    start = parts[0].length + 1 + parts[1].length + 1;
    end = token.length;
  }
  let index = end - 2;
  if (index < start) index = token.length - 2;
  if (index < 0) index = 0;
  if (index === token.length - 1) index = Math.max(0, token.length - 2);
  const current = token[index];
  const replacement = current === "A" ? "B" : "A";
  return token.slice(0, index) + replacement + token.slice(index + 1);
}

const passedOutcome = (): Outcome => ({ result: "passed" });

function failedOutcome(expected: string, observed: string): Outcome {
  return { result: "failed", expected, observed };
}

export function authQuickOutcome(res: HttpResult): Outcome {
  const expected = "401 unauthenticated";
  if (res.status === 401 && errorCodeOf(res.body) === "unauthenticated") return passedOutcome();
  return failedOutcome(expected, describeResponse(res));
}

function jsonReplyProblem(res: HttpResult): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    return "the answer body is not JSON";
  }
  if (!isRecord(parsed)) return "the answer body is not an object";
  if (!Array.isArray(parsed.choices) || parsed.choices.length === 0) {
    return "the answer has no choices";
  }
  const first = parsed.choices[0];
  if (!isRecord(first) || !isRecord(first.message) || typeof first.message.content !== "string") {
    return "the first choice has no message text";
  }
  if (
    !isRecord(parsed.usage) ||
    typeof parsed.usage.prompt_tokens !== "number" ||
    !Number.isFinite(parsed.usage.prompt_tokens) ||
    typeof parsed.usage.completion_tokens !== "number" ||
    !Number.isFinite(parsed.usage.completion_tokens)
  ) {
    return "the answer has no numeric prompt and completion usage";
  }
  return undefined;
}

export function replyJsonQuickOutcome(res: HttpResult): Outcome {
  if (res.status === undefined) {
    return failedOutcome("200 with a JSON chat completion", describeResponse(res));
  }
  if (res.status !== 200) {
    return { result: "not_checked", reason: `the relay answered ${describeResponse(res)}` };
  }
  const problem = jsonReplyProblem(res);
  if (problem !== undefined) {
    return failedOutcome("a JSON chat completion with choices text and numeric usage", problem);
  }
  return passedOutcome();
}

function streamReplyProblem(res: HttpResult): string | undefined {
  if (res.frames.length === 0) return "no stream frames arrived";
  let hasContent = false;
  let hasUsage = false;
  for (const frame of res.frames) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame.data);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (Array.isArray(parsed.choices)) {
      for (const choice of parsed.choices) {
        if (!isRecord(choice) || !isRecord(choice.delta)) continue;
        if (typeof choice.delta.content === "string" && choice.delta.content.length > 0) {
          hasContent = true;
        }
      }
    }
    if (
      isRecord(parsed.usage) &&
      typeof parsed.usage.prompt_tokens === "number" &&
      typeof parsed.usage.completion_tokens === "number"
    ) {
      hasUsage = true;
    }
  }
  if (!hasContent) return "no streamed text arrived";
  if (!hasUsage) return "no usage chunk with prompt_tokens and completion_tokens arrived";
  const last = res.frames[res.frames.length - 1];
  if (last.data.trim() !== "[DONE]") {
    return `the last frame was ${last.data.slice(0, 80)} and not [DONE]`;
  }
  return undefined;
}

export function replyStreamQuickOutcome(res: HttpResult): Outcome {
  if (res.status === undefined) {
    return failedOutcome("200 event stream", describeResponse(res));
  }
  if (res.status !== 200) {
    return { result: "not_checked", reason: `the relay answered ${describeResponse(res)}` };
  }
  const problem = streamReplyProblem(res);
  if (problem !== undefined) {
    return failedOutcome("a streamed reply with text, usage and a final [DONE]", problem);
  }
  return passedOutcome();
}

export function offeredQuickOutcome(res: HttpResult, label: string): Outcome {
  if (res.status === 401) return passedOutcome();
  if (res.status === 404) return { result: "not_offered" };
  return failedOutcome(
    `401 (${label} is offered) or 404 (${label} is not offered)`,
    describeResponse(res),
  );
}

function leaksToken(text: string, token: string): boolean {
  if (token.length === 0) return false;
  if (text.includes(token)) return true;
  const parts = token.split(".");
  if (parts.length === 3 && parts[2].length >= 16) {
    for (let i = 0; i + 16 <= parts[2].length; i++) {
      if (text.includes(parts[2].slice(i, i + 16))) return true;
    }
  }
  return false;
}

function sawAnyAnswer(ledger: Ledger): boolean {
  return ledger.exchanges.some(
    (exchange) => exchange.answered !== null && exchange.answered.status !== undefined,
  );
}

export function errorsShapeQuickOutcome(ledger: Ledger): Outcome {
  if (!sawAnyAnswer(ledger)) {
    return { result: "not_checked", reason: "no request got an answer" };
  }
  for (const exchange of ledger.exchanges) {
    const answered = exchange.answered;
    if (!answered || answered.status === undefined || answered.status < 400) continue;
    if (exchange.sent.method !== "POST" || !isChatPath(exchange.sent.path)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(answered.body);
    } catch {
      return failedOutcome(
        "every error body on chat/completions has error.code, error.type and error.message as text",
        `request ${exchange.id} status ${answered.status}: body is not JSON`,
      );
    }
    if (!isRecord(parsed) || !isRecord(parsed.error)) {
      return failedOutcome(
        "every error body on chat/completions has error.code, error.type and error.message as text",
        `request ${exchange.id} status ${answered.status}: error is not an object`,
      );
    }
    for (const field of ["code", "type", "message"]) {
      if (typeof parsed.error[field] !== "string") {
        return failedOutcome(
          "every error body on chat/completions has error.code, error.type and error.message as text",
          `request ${exchange.id} status ${answered.status}: error.${field} is missing or not text`,
        );
      }
    }
  }
  return passedOutcome();
}

export function errorsNoSecretsQuickOutcome(ledger: Ledger): Outcome {
  if (!sawAnyAnswer(ledger)) {
    return { result: "not_checked", reason: "no request got an answer" };
  }
  const tokens = new Set<string>();
  for (const exchange of ledger.exchanges) {
    if (exchange.sent.token) tokens.add(exchange.sent.token);
  }
  const scan = (text: string, exchangeId: number, where: string): Outcome | undefined => {
    for (const token of tokens) {
      if (leaksToken(text, token)) {
        return failedOutcome(
          "no error body or stream error frame holds the token sent",
          `request ${exchangeId}: the ${where} held the token sent: ${text.slice(0, 200)}`,
        );
      }
    }
    return undefined;
  };
  for (const exchange of ledger.exchanges) {
    const answered = exchange.answered;
    if (!answered) continue;
    if (answered.status !== undefined && answered.status >= 400) {
      const failed = scan(answered.body, exchange.id, "error body");
      if (failed) return failed;
    }
    for (const frame of answered.frames) {
      if (frame.data === "[DONE]") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(frame.data);
      } catch {
        continue;
      }
      if (isRecord(parsed) && parsed.error) {
        const failed = scan(frame.data, exchange.id, "stream error frame");
        if (failed) return failed;
      }
    }
  }
  return passedOutcome();
}

export const reportsOfferedCheck: CheckDefinition = {
  id: "reports.offered",
  title: "POST /events without a token answers 401 when reports are offered and 404 when they are not",
  contract: "wire.relay",
  version: "1.11.1",
  section: "12",
  levels: ["quick"],
  stage: "parallel",
  run: () => ({ result: "not_checked", reason: "this rule runs only in the quick level" }),
};

export const actionsOffOfferedCheck: CheckDefinition = {
  id: "actions-off.offered",
  title: "GET /allowances without a token answers 401 when switched-off actions are offered and 404 when they are not",
  contract: "wire.relay",
  version: "1.11.1",
  section: "13",
  levels: ["quick"],
  stage: "parallel",
  run: () => ({ result: "not_checked", reason: "this rule runs only in the quick level" }),
};

export const quickOfferedChecks: CheckDefinition[] = [
  reportsOfferedCheck,
  actionsOffOfferedCheck,
];

export function quickHeaderAllowOrigin(res: HttpResult): string | undefined {
  return headerValue(res.headers, "Access-Control-Allow-Origin");
}
