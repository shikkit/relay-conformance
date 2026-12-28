import { RelayFailure, type CheckDefinition, type CheckContext } from "./list.ts";
import {
  chatBody,
  checkRefusal,
  describeResponse,
  errorCodeOf,
  isChatPath,
  makeToken,
  registerReply,
} from "./common.ts";
import type { RegisteredBehavior } from "../provider/fake.ts";
import type { HttpResult } from "../http/client.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function excerpt(text: string): string {
  return text.slice(0, 200);
}

function leaksToken(text: string, token: string): boolean {
  if (token.length === 0) return false;
  if (text.includes(token)) return true;
  const parts = token.split(".");
  if (parts.length === 3) {
    const signature = parts[2];
    if (signature.length >= 16) {
      for (let i = 0; i + 16 <= signature.length; i++) {
        if (text.includes(signature.slice(i, i + 16))) return true;
      }
    }
  }
  return false;
}

function suiteAddresses(ctx: CheckContext): string[] {
  const values = new Set<string>();
  const urls = [`http://${ctx.fake.host}:${ctx.fake.port}`, ctx.keys.jwksUrl, ctx.keys.silentJwksUrl];
  for (const raw of urls) {
    values.add(raw);
    try {
      const parsed = new URL(raw);
      values.add(parsed.origin);
      values.add(parsed.host);
    } catch {
      // Not a URL; the raw value is still checked.
    }
  }
  return [...values].filter((item) => item.length > 0);
}

export const errorsShape: CheckDefinition = {
  id: "errors.shape",
  title: "Every error answer on chat/completions uses the error body shape with text fields",
  contract: "wire.relay",
  version: "1.11.1",
  section: "4",
  levels: ["full", "quick"],
  stage: "final",
  run(ctx) {
    for (const exchange of ctx.ledger.exchanges) {
      const answered = exchange.answered;
      if (!answered || answered.status === undefined || answered.status < 400) continue;
      if (exchange.sent.method !== "POST") continue;
      if (!isChatPath(exchange.sent.path)) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(answered.body);
      } catch {
        throw new RelayFailure(
          "every error body on chat/completions has error.code, error.type and error.message as text",
          `request ${exchange.id} status ${answered.status}: body is not JSON`,
        );
      }
      if (!isRecord(parsed) || !isRecord(parsed.error)) {
        throw new RelayFailure(
          "every error body on chat/completions has error.code, error.type and error.message as text",
          `request ${exchange.id} status ${answered.status}: error is not an object`,
        );
      }
      for (const field of ["code", "type", "message"]) {
        if (typeof parsed.error[field] !== "string") {
          throw new RelayFailure(
            "every error body on chat/completions has error.code, error.type and error.message as text",
            `request ${exchange.id} status ${answered.status}: error.${field} is missing or not text`,
          );
        }
      }
    }
    return { result: "passed" };
  },
};

export const errorsInvalidRequest: CheckDefinition = {
  id: "errors.invalid-request",
  title: "A body that is not JSON gets 400 invalid_request without a provider call",
  contract: "wire.relay",
  version: "1.11.1",
  section: "4",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    const behavior = registerReply(ctx);
    const token = makeToken(ctx);
    const raw = `{"model":${behavior.marker}`;
    const res = await ctx.client.request({
      method: "POST",
      path: "/chat/completions",
      token,
      user: ctx.user,
      headers: { "Content-Type": "application/json" },
      body: raw,
    });
    checkRefusal(ctx, res, 400, "invalid_request", behavior.marker);
    return { result: "passed" };
  },
};

export const errorsNoSecrets: CheckDefinition = {
  id: "errors.no-secrets",
  title: "No error body or stream error frame holds a token, the provider key or a suite address",
  contract: "wire.relay",
  version: "1.11.1",
  section: "4",
  levels: ["full", "quick"],
  stage: "final",
  run(ctx) {
    const tokens = new Set<string>();
    for (const exchange of ctx.ledger.exchanges) {
      if (exchange.sent.token) tokens.add(exchange.sent.token);
    }
    const addresses = suiteAddresses(ctx);
    const scan = (text: string, exchangeId: number, where: string): void => {
      for (const token of tokens) {
        if (leaksToken(text, token)) {
          throw new RelayFailure(
            "no error body or stream error frame holds the token sent, the provider key or a suite address",
            `request ${exchangeId}: the ${where} held the token sent: ${excerpt(text)}`,
          );
        }
      }
      if (ctx.providerKey.length > 0 && text.includes(ctx.providerKey)) {
        throw new RelayFailure(
          "no error body or stream error frame holds the token sent, the provider key or a suite address",
          `request ${exchangeId}: the ${where} held the provider key: ${excerpt(text)}`,
        );
      }
      for (const address of addresses) {
        if (text.includes(address)) {
          throw new RelayFailure(
            "no error body or stream error frame holds the token sent, the provider key or a suite address",
            `request ${exchangeId}: the ${where} held a suite provider or key server address: ${excerpt(text)}`,
          );
        }
      }
    };

    for (const exchange of ctx.ledger.exchanges) {
      const answered = exchange.answered;
      if (!answered) continue;
      if (answered.status !== undefined && answered.status >= 400) {
        scan(answered.body, exchange.id, "error body");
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
          scan(frame.data, exchange.id, "stream error frame");
        }
      }
    }
    return { result: "passed" };
  },
};

function streamFrameErrorCode(data: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined;
  return typeof parsed.error.code === "string" ? parsed.error.code : undefined;
}

function assertNoProviderSecretsInAnswer(
  ctx: CheckContext,
  res: HttpResult,
  canary: string | undefined,
): void {
  const expected = "the answer holds no provider canary text, provider key or usage_limit_reached";
  const texts: string[] = [res.body, ...res.frames.map((frame) => frame.data)];
  if (res.headers) {
    for (const value of Object.values(res.headers)) {
      texts.push(Array.isArray(value) ? value.join(", ") : value);
    }
  }
  for (const text of texts) {
    if (canary !== undefined && canary.length > 0 && text.includes(canary)) {
      throw new RelayFailure(expected, "the answer held the provider canary text");
    }
    if (ctx.providerKey.length > 0 && text.includes(ctx.providerKey)) {
      throw new RelayFailure(expected, "the answer held the provider key");
    }
    if (text.includes("usage_limit_reached")) {
      throw new RelayFailure(expected, "the answer held usage_limit_reached");
    }
  }
}

function assertProviderFailureAnswer(res: HttpResult, streaming: boolean): void {
  if (!streaming) {
    if (res.status !== 503 || errorCodeOf(res.body) !== "upstream_unavailable") {
      throw new RelayFailure(
        "503 upstream_unavailable for a provider failure",
        describeResponse(res),
      );
    }
    return;
  }
  const expected =
    "503 upstream_unavailable, or a 200 stream ending with an upstream_unavailable error frame and no [DONE]";
  if (res.status === 503) {
    if (errorCodeOf(res.body) !== "upstream_unavailable") {
      throw new RelayFailure(expected, describeResponse(res));
    }
    return;
  }
  if (res.status !== 200) {
    throw new RelayFailure(expected, describeResponse(res));
  }
  if (res.frames.length === 0) {
    throw new RelayFailure(expected, "the 200 stream carried no frames");
  }
  const last = res.frames[res.frames.length - 1];
  if (streamFrameErrorCode(last.data) !== "upstream_unavailable") {
    throw new RelayFailure(expected, `the last frame was ${last.data.slice(0, 80)}`);
  }
  if (res.frames.some((frame) => frame.data.trim() === "[DONE]")) {
    throw new RelayFailure(expected, "the stream carried [DONE] after the failure");
  }
}

async function runProviderFailure(
  ctx: CheckContext,
  behavior: RegisteredBehavior,
  streaming: boolean,
  maxTokens: number,
): Promise<void> {
  const token = makeToken(ctx);
  const extra: Record<string, unknown> = { max_tokens: maxTokens };
  if (streaming) extra.stream = true;
  const res = await ctx.client.chat(chatBody(behavior.marker, extra), {
    token,
    user: ctx.user,
  });
  assertProviderFailureAnswer(res, streaming);
  assertNoProviderSecretsInAnswer(ctx, res, behavior.canaries[0]);
}

export const upstreamRateLimited: CheckDefinition = {
  id: "upstream.rate-limited",
  title: "A provider 429 becomes 503 upstream_unavailable without the provider error text",
  contract: "wire.relay",
  version: "1.11.1",
  section: "4",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    for (const [streaming, maxTokens] of [
      [false, 23],
      [true, 24],
    ] as const) {
      const behavior = ctx.fake.register({
        kind: "http_error",
        status: 429,
        providerCode: "usage_limit_reached",
        message: "provider rate limit",
      });
      await runProviderFailure(ctx, behavior, streaming, maxTokens);
    }
    return { result: "passed" };
  },
};

export const upstreamServerError: CheckDefinition = {
  id: "upstream.server-error",
  title: "A provider 500 becomes 503 upstream_unavailable without the provider key or error text",
  contract: "wire.relay",
  version: "1.11.1",
  section: "4",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    for (const [streaming, maxTokens] of [
      [false, 32],
      [true, 33],
    ] as const) {
      const behavior = ctx.fake.register({
        kind: "http_error",
        status: 500,
        providerCode: "server_error",
        message: "provider server error",
      });
      await runProviderFailure(ctx, behavior, streaming, maxTokens);
    }
    return { result: "passed" };
  },
};

export const upstreamErrorIn200: CheckDefinition = {
  id: "upstream.error-in-200",
  title: "A non-streamed provider 200 carrying an error object becomes 503 upstream_unavailable",
  contract: "wire.relay",
  version: "1.11.1",
  section: "4",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    const behavior = ctx.fake.register({
      kind: "error_in_200",
      providerCode: "server_error",
      message: "provider error in 200",
    });
    await runProviderFailure(ctx, behavior, false, 34);
    return { result: "passed" };
  },
};

export const upstreamChecks: CheckDefinition[] = [
  upstreamRateLimited,
  upstreamServerError,
  upstreamErrorIn200,
];
