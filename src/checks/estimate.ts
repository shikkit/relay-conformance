import { RelayFailure, type CheckDefinition, type CheckContext } from "./list.ts";
import {
  chatBody,
  checkRefusal,
  makeToken,
  registerReply,
} from "./common.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function waitForRecord(
  ctx: CheckContext,
  predicate: (data: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown> | undefined> {
  const timeout = ctx.limits.recordSeconds * 1000;
  const ok = await ctx.records.waitFor(
    (records) => records.some((line) => predicate(line.data)),
    timeout,
  );
  if (!ok) return undefined;
  const line = ctx.records.records.find((item) => predicate(item.data));
  return line?.data;
}

function receivedContentBytes(
  frames: { data: string }[],
  chars: boolean,
): number {
  let total = 0;
  for (const frame of frames) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(frame.data);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.choices)) continue;
    for (const choice of parsed.choices) {
      if (!isRecord(choice) || !isRecord(choice.delta)) continue;
      const content = choice.delta.content;
      if (typeof content === "string") {
        total += chars ? content.length : Buffer.byteLength(content, "utf8");
      }
      if (Array.isArray(choice.delta.tool_calls)) {
        for (const rawCall of choice.delta.tool_calls) {
          if (!isRecord(rawCall) || !isRecord(rawCall.function)) continue;
          for (const value of [rawCall.function.name, rawCall.function.arguments]) {
            if (typeof value === "string") {
              total += chars ? value.length : Buffer.byteLength(value, "utf8");
            }
          }
        }
      }
    }
  }
  return total;
}

export const estimateBrokenReply: CheckDefinition = {
  id: "estimate.broken-reply",
  title: "A broken reply without provider usage records the exact UTF-8 token estimate and estimated true",
  contract: "wire.relay",
  version: "1.11.1",
  section: "7",
  levels: ["full"],
  stage: "parallel",
  needs: ["records"],
  async run(ctx) {
    const behavior = ctx.fake.register({
      kind: "break",
      pieces: ["مرحبا ", "بالعالم"],
      toolCalls: [
        {
          name: "إجراء",
          arguments: { "مفتاح": "قيمة" },
        },
      ],
    });
    const token = makeToken(ctx);
    await ctx.client.chat(chatBody(behavior.marker, { max_tokens: 46, stream: true }), {
      token,
      user: ctx.user,
    });
    const record = await waitForRecord(
      ctx,
      (data) =>
        data.userId === ctx.user &&
        data.request !== "other",
    );
    if (!record) {
      throw new RelayFailure(
        "a record for the broken reply without usage",
        "no record with the user id arrived",
      );
    }
    let call = ctx.fake.getCall(behavior.marker);
    const deadline = Date.now() + 1000;
    while ((!call || !call.finished) && Date.now() < deadline) {
      await sleep(10);
      call = ctx.fake.getCall(behavior.marker);
    }
    if (!call) {
      throw new RelayFailure("the provider call reaches the fake provider", "no provider call was recorded");
    }
    const bytes = call.contentBytesSent + call.actionBytesSent;
    const expected = Math.ceil(bytes / 4);
    if (record.completionTokens !== expected || record.estimated !== true) {
      throw new RelayFailure(
        `completionTokens ${expected} and estimated true for the broken reply without usage`,
        `completionTokens was ${String(record.completionTokens)} and estimated was ${String(record.estimated)}`,
      );
    }
    return { result: "passed" };
  },
};

export const estimateCountsTowardLimit: CheckDefinition = {
  id: "estimate.counts-toward-limit",
  title: "The estimated tokens of a broken reply count toward the per-user limit",
  contract: "wire.relay",
  version: "1.11.1",
  section: "7",
  levels: ["full"],
  stage: "parallel",
  needs: ["tokensPerUser"],
  async run(ctx) {
    const limit = ctx.declared.tokensPerUser ?? 0;
    const targetBytes = Math.max(1, Math.ceil(limit * 8));
    const unit = "مرحبا ";
    const repeats = Math.max(1, Math.ceil(targetBytes / Buffer.byteLength(unit, "utf8")));
    const text = unit.repeat(repeats);
    const behavior = ctx.fake.register({
      kind: "break",
      pieces: [text],
    });
    const token = makeToken(ctx);
    await ctx.client.chat(chatBody(behavior.marker, { max_tokens: 48, stream: true }), {
      token,
      user: ctx.user,
    });

    const nextBehavior = registerReply(ctx);
    const next = await ctx.client.chat(
      chatBody(nextBehavior.marker, { max_tokens: 48 }),
      { token, user: ctx.user },
    );
    checkRefusal(ctx, next, 429, "usage_limit_reached", nextBehavior.marker);
    return { result: "passed" };
  },
};

export const estimateStoppedReply: CheckDefinition = {
  id: "estimate.stopped-reply",
  title: "A stopped stream without usage records estimated true and completionTokens within the received and sent bounds",
  contract: "wire.relay",
  version: "1.11.1",
  section: "7",
  levels: ["full"],
  stage: "parallel",
  needs: ["records"],
  async run(ctx) {
    const behavior = ctx.fake.register({
      kind: "hold",
      text: "مرحبا",
    });
    const token = makeToken(ctx);
    const res = await ctx.client.chat(
      chatBody(behavior.marker, { max_tokens: 47, stream: true }),
      {
        token,
        user: ctx.user,
        abortAfterMs: 750,
      },
    );
    let record: Record<string, unknown> | undefined;
    try {
      record = await waitForRecord(
        ctx,
        (data) =>
          data.userId === ctx.user &&
          data.request !== "other" &&
          data.outcome === "stopped",
      );
    } finally {
      ctx.fake.release(behavior.marker);
    }
    if (!record) {
      throw new RelayFailure(
        "a stopped record for the held stream without usage",
        "no stopped record with the user id arrived",
      );
    }
    const call = ctx.fake.getCall(behavior.marker);
    if (!call) {
      throw new RelayFailure(
        "the provider call reaches the fake provider",
        "no provider call carried the marker",
      );
    }
    const receivedBytes = receivedContentBytes(res.frames, false);
    const lower = Math.ceil(receivedBytes / 4);
    const tolerance = ctx.limits.toleranceSeconds;
    const upper = Math.ceil(call.contentBytesSent / 4 + tolerance / 4);
    const completion = record.completionTokens;
    if (
      record.estimated !== true ||
      typeof completion !== "number" ||
      completion < lower ||
      completion > upper
    ) {
      throw new RelayFailure(
        `estimated true and completionTokens between ${lower} and ${upper} for the stopped reply`,
        `estimated was ${String(record.estimated)} and completionTokens was ${String(completion)} (received ${receivedBytes} bytes, provider sent ${call.contentBytesSent} bytes)`,
      );
    }
    return { result: "passed" };
  },
};

export const estimateChecks: CheckDefinition[] = [
  estimateBrokenReply,
  estimateStoppedReply,
  estimateCountsTowardLimit,
];
