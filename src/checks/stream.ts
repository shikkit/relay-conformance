import { RelayFailure, type CheckContext, type CheckDefinition } from "./list.ts";
import { chatBody, describeResponse, makeToken } from "./common.ts";
import type { HttpResult, SseFrame } from "../http/client.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseFrameData(frame: SseFrame): unknown {
  try {
    return JSON.parse(frame.data);
  } catch {
    return undefined;
  }
}

function frameErrorCode(frame: SseFrame): string | undefined {
  const parsed = parseFrameData(frame);
  if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined;
  return typeof parsed.error.code === "string" ? parsed.error.code : undefined;
}

function isDoneFrame(frame: SseFrame): boolean {
  return frame.data.trim() === "[DONE]";
}

function streamedText(frames: SseFrame[]): string {
  let out = "";
  for (const frame of frames) {
    const parsed = parseFrameData(frame);
    if (!isRecord(parsed) || !Array.isArray(parsed.choices)) continue;
    for (const choice of parsed.choices) {
      if (!isRecord(choice) || !isRecord(choice.delta)) continue;
      const content = choice.delta.content;
      if (typeof content === "string") out += content;
    }
  }
  return out;
}

function streamedUsage(frames: SseFrame[]): Record<string, unknown> | undefined {
  for (const frame of frames) {
    const parsed = parseFrameData(frame);
    if (isRecord(parsed) && isRecord(parsed.usage)) return parsed.usage;
  }
  return undefined;
}

function assertUsage(
  usage: Record<string, unknown> | undefined,
  expected: Record<string, number>,
): void {
  const wanted = `a usage chunk with ${Object.entries(expected)
    .map(([key, value]) => `${key} ${value}`)
    .join(", ")}`;
  if (usage === undefined) {
    throw new RelayFailure(wanted, "no usage chunk was streamed");
  }
  for (const [key, value] of Object.entries(expected)) {
    if (usage[key] !== value) {
      throw new RelayFailure(wanted, `usage.${key} was ${String(usage[key])}`);
    }
  }
}

function assertLastFrameError(res: HttpResult, code: string): void {
  const frames = res.frames;
  const last = frames[frames.length - 1];
  if (!last || frameErrorCode(last) !== code) {
    const observed = last
      ? `the last frame was ${last.data.slice(0, 80)}`
      : "the answer had no stream frames";
    throw new RelayFailure(`the stream ends with an error frame whose code is ${code}`, observed);
  }
  if (frames.some((frame) => isDoneFrame(frame))) {
    throw new RelayFailure("the stream has no [DONE] after the failure", "the stream carried [DONE]");
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export const replyJson: CheckDefinition = {
  id: "reply.json",
  title: "A non-streamed reply relays the text and usage numbers",
  contract: "wire.relay",
  version: "1.11.1",
  section: "3",
  levels: ["full", "quick"],
  stage: "parallel",
  async run(ctx) {
    const expectedUsage = { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 };
    const behavior = ctx.fake.register({
      kind: "reply",
      text: "reply-json-text",
      usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
    });
    const token = makeToken(ctx);
    const res = await ctx.client.chat(chatBody(behavior.marker, { max_tokens: 4 }), {
      token,
      user: ctx.user,
    });
    if (res.status !== 200) {
      throw new RelayFailure("200 with a chat completion", describeResponse(res));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      throw new RelayFailure("a JSON chat completion", "the answer body is not JSON");
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.choices) || parsed.choices.length === 0) {
      throw new RelayFailure("a reply with choices", "the answer has no choices");
    }
    const first = parsed.choices[0];
    const message = isRecord(first) ? first.message : undefined;
    const content = isRecord(message) ? message.content : undefined;
    if (typeof content !== "string" || !content.includes("reply-json-text")) {
      throw new RelayFailure(
        "choices with the provider's reply text",
        "the first choice did not carry the reply text",
      );
    }
    assertUsage(isRecord(parsed.usage) ? parsed.usage : undefined, expectedUsage);
    return { result: "passed" };
  },
};

function checkStreamedReply(
  res: HttpResult,
  expectedText: string,
  expectedUsage: Record<string, number>,
): void {
  if (res.status !== 200) {
    throw new RelayFailure("200 event stream", describeResponse(res));
  }
  if (res.frames.length === 0) {
    throw new RelayFailure("stream frames with text, usage and [DONE]", "no stream frames arrived");
  }
  const text = streamedText(res.frames);
  if (!text.includes(expectedText)) {
    throw new RelayFailure(
      `the streamed text contains ${JSON.stringify(expectedText)} in order`,
      `the streamed text was ${JSON.stringify(text.slice(0, 120))}`,
    );
  }
  assertUsage(streamedUsage(res.frames), expectedUsage);
  const last = res.frames[res.frames.length - 1];
  if (!isDoneFrame(last)) {
    throw new RelayFailure(
      "the last stream event is [DONE]",
      `the last frame was ${last.data.slice(0, 80)}`,
    );
  }
}

export const replyStream: CheckDefinition = {
  id: "reply.stream",
  title: "A streamed reply relays text, a usage chunk and a final [DONE]",
  contract: "wire.relay",
  version: "1.11.1",
  section: "3",
  levels: ["full", "quick"],
  stage: "parallel",
  async run(ctx) {
    const expectedUsage = { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 };
    const behavior = ctx.fake.register({
      kind: "reply",
      pieces: ["Hello ", "stream world"],
      usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
    });
    const token = makeToken(ctx);
    const res = await ctx.client.chat(chatBody(behavior.marker, { stream: true, max_tokens: 16 }), {
      token,
      user: ctx.user,
    });
    checkStreamedReply(res, "Hello stream world", expectedUsage);
    return { result: "passed" };
  },
};

export const replyStreamIncremental: CheckDefinition = {
  id: "reply.stream-incremental",
  title: "A streamed reply arrives incrementally rather than buffered",
  contract: "wire.relay",
  version: "1.11.1",
  section: "3",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    const behavior = ctx.fake.register({
      kind: "reply",
      pieces: ["one ", "two ", "three"],
      delayMs: 500,
    });
    const token = makeToken(ctx);
    const res = await ctx.client.chat(chatBody(behavior.marker, { stream: true, max_tokens: 20 }), {
      token,
      user: ctx.user,
    });
    if (res.status !== 200) {
      throw new RelayFailure("200 event stream", describeResponse(res));
    }
    let firstContent: SseFrame | undefined;
    for (const frame of res.frames) {
      const parsed = parseFrameData(frame);
      if (!isRecord(parsed) || !Array.isArray(parsed.choices)) continue;
      for (const choice of parsed.choices) {
        if (!isRecord(choice) || !isRecord(choice.delta)) continue;
        const content = choice.delta.content;
        if (typeof content === "string" && content.length > 0) {
          firstContent = frame;
          break;
        }
      }
      if (firstContent) break;
    }
    if (!firstContent) {
      throw new RelayFailure(
        "the first content arrives at least 400 ms before the end",
        "no content arrived",
      );
    }
    const gap = res.endedAt - firstContent.at;
    if (gap < 400) {
      throw new RelayFailure(
        "the first content arrives at least 400 ms before the end",
        `the first content arrived ${gap} ms before the end`,
      );
    }
    return { result: "passed" };
  },
};

export const replyStreamCrlf: CheckDefinition = {
  id: "reply.stream-crlf",
  title: "A provider stream with CRLF line endings is relayed like LF",
  contract: "wire.relay",
  version: "1.11.1",
  section: "3",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    const expectedUsage = { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 };
    const behavior = ctx.fake.register({
      kind: "reply",
      pieces: ["crlf ", "reply"],
      lineEnd: "\r\n",
      usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
    });
    const token = makeToken(ctx);
    const res = await ctx.client.chat(chatBody(behavior.marker, { stream: true, max_tokens: 21 }), {
      token,
      user: ctx.user,
    });
    checkStreamedReply(res, "crlf reply", expectedUsage);
    return { result: "passed" };
  },
};

export const streamProviderError: CheckDefinition = {
  id: "stream.provider-error",
  title: "A provider error inside a stream becomes the relay's own upstream_unavailable frame",
  contract: "wire.relay",
  version: "1.11.1",
  section: "5",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    const behavior = ctx.fake.register({
      kind: "error_in_stream",
      pieces: ["before error "],
      providerCode: "usage_limit_reached",
      message: "provider quota",
    });
    const token = makeToken(ctx);
    const res = await ctx.client.chat(chatBody(behavior.marker, { stream: true, max_tokens: 25 }), {
      token,
      user: ctx.user,
    });
    if (res.status !== 200) {
      throw new RelayFailure("200 event stream", describeResponse(res));
    }
    assertLastFrameError(res, "upstream_unavailable");
    const errorCanary = behavior.canaries[0];
    for (const frame of res.frames) {
      if (frame.data.includes("after error")) {
        throw new RelayFailure(
          "no provider text after the failure reaches the client",
          "provider text after the error was forwarded",
        );
      }
      if (frame.data.includes("usage_limit_reached")) {
        throw new RelayFailure(
          "the provider error code is not forwarded",
          "usage_limit_reached was forwarded",
        );
      }
      if (errorCanary !== undefined && frame.data.includes(errorCanary)) {
        throw new RelayFailure(
          "no provider error text reaches the client",
          "the provider error canary text was forwarded",
        );
      }
    }
    return { result: "passed" };
  },
};

export const streamBroken: CheckDefinition = {
  id: "stream.broken",
  title: "A provider stream that breaks off ends with the relay's upstream_unavailable frame",
  contract: "wire.relay",
  version: "1.11.1",
  section: "5",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    const behavior = ctx.fake.register({ kind: "break", pieces: ["broken reply "] });
    const token = makeToken(ctx);
    const res = await ctx.client.chat(chatBody(behavior.marker, { stream: true, max_tokens: 26 }), {
      token,
      user: ctx.user,
    });
    if (res.status !== 200) {
      throw new RelayFailure("200 event stream", describeResponse(res));
    }
    assertLastFrameError(res, "upstream_unavailable");
    return { result: "passed" };
  },
};

export const streamSilent: CheckDefinition = {
  id: "stream.silent",
  title: "A silent provider stream gets an upstream_unavailable frame within the silence limit and its call is closed",
  contract: "wire.relay",
  version: "1.11.1",
  section: "5",
  levels: ["full"],
  stage: "parallel",
  needs: ["streamSilenceSeconds"],
  async run(ctx) {
    const silence = ctx.declared.streamSilenceSeconds ?? 0;
    const tolerance = ctx.limits.toleranceSeconds;
    const behavior = ctx.fake.register({ kind: "silent", pieces: ["silent start "] });
    const token = makeToken(ctx);
    const res = await ctx.client.chat(chatBody(behavior.marker, { stream: true, max_tokens: 27 }), {
      token,
      user: ctx.user,
      deadlineMs: (silence + tolerance) * 1000 + 500,
    });
    if (res.status !== 200) {
      throw new RelayFailure("200 event stream", describeResponse(res));
    }
    if (res.frames.length === 0) {
      throw new RelayFailure("stream frames before the silence", "no stream frames arrived");
    }
    const errorFrame = res.frames[res.frames.length - 1];
    const code = frameErrorCode(errorFrame);
    if (code !== "upstream_unavailable") {
      throw new RelayFailure(
        "a stream error frame with code upstream_unavailable after the silence",
        `the last frame was ${errorFrame.data.slice(0, 80)}`,
      );
    }
    if (res.frames.some((frame) => isDoneFrame(frame))) {
      throw new RelayFailure("no [DONE] after the stream failure", "the stream carried [DONE]");
    }
    const firstFrame = res.frames[0];
    const elapsed = errorFrame.at - firstFrame.at;
    const allowed = (silence + tolerance) * 1000;
    if (elapsed > allowed) {
      throw new RelayFailure(
        `the error frame arrives within ${silence} s plus ${tolerance} s tolerance of silence`,
        `the error frame arrived ${elapsed} ms after the first frame`,
      );
    }
    const call = ctx.fake.getCall(behavior.marker);
    if (!call) {
      throw new RelayFailure("the provider call reaches the fake provider", "no provider call carried the marker");
    }
    const closeDeadline = Date.now() + Math.max(1000, tolerance * 1000);
    while (call.closedByRelay === null && Date.now() < closeDeadline) {
      await sleep(20);
    }
    if (call.closedByRelay === null) {
      throw new RelayFailure("the provider call is closed", "the provider call stayed open");
    }
    return { result: "passed" };
  },
};

export const streamChecks: CheckDefinition[] = [
  replyJson,
  replyStream,
  replyStreamIncremental,
  replyStreamCrlf,
  streamProviderError,
  streamBroken,
  streamSilent,
];
