import { RelayFailure, type CheckContext, type CheckDefinition } from "./list.ts";
import { chatBody, describeResponse, makeToken, registerReply } from "./common.ts";
import { freshConversationId } from "../http/client.ts";
import type { ProviderCall } from "../provider/fake.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function containsTokenPart(text: string, token: string): boolean {
  if (token.length === 0) return false;
  if (text.includes(token)) return true;
  for (let i = 0; i + 16 <= token.length; i++) {
    if (text.includes(token.slice(i, i + 16))) return true;
  }
  return false;
}

function requireCall(ctx: CheckContext, marker: string): ProviderCall {
  const call = ctx.fake.getCall(marker);
  if (!call) {
    throw new RelayFailure("the provider receives the request", "no provider call carried the marker");
  }
  return call;
}

function parsedBody(call: ProviderCall): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.rawBody);
  } catch {
    throw new RelayFailure("the provider call body is JSON", "the provider call body is not JSON");
  }
  if (!isRecord(parsed)) {
    throw new RelayFailure("the provider call body is an object", "the provider call body is not an object");
  }
  return parsed;
}

export const forwardNoUserToken: CheckDefinition = {
  id: "forward.no-user-token",
  title: "The user token is not forwarded to the provider",
  contract: "wire.relay",
  version: "1.11.1",
  section: "2",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    const behavior = registerReply(ctx);
    const token = makeToken(ctx);
    await ctx.client.chat(chatBody(behavior.marker), { token, user: ctx.user });
    const call = requireCall(ctx, behavior.marker);
    for (const [name, value] of Object.entries(call.headers)) {
      const text = Array.isArray(value) ? value.join(", ") : (value ?? "");
      if (containsTokenPart(text, token)) {
        throw new RelayFailure(
          "the user token is not forwarded to the provider",
          `the provider call header ${name} carried the token`,
        );
      }
    }
    if (containsTokenPart(call.rawBody, token)) {
      throw new RelayFailure(
        "the user token is not forwarded to the provider",
        "the provider call body carried the token",
      );
    }
    return { result: "passed" };
  },
};

export const forwardNoConversationId: CheckDefinition = {
  id: "forward.no-conversation-id",
  title: "The conversation id is not forwarded to the provider",
  contract: "wire.relay",
  version: "1.11.1",
  section: "2",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    const behavior = registerReply(ctx);
    const token = makeToken(ctx);
    const conversationId = freshConversationId();
    await ctx.client.chat(chatBody(behavior.marker), {
      token,
      user: ctx.user,
      conversationId,
    });
    const call = requireCall(ctx, behavior.marker);
    for (const [name, value] of Object.entries(call.headers)) {
      if (name.toLowerCase() === "x-shikkit-conversation-id") {
        throw new RelayFailure(
          "the provider call has no x-shikkit-conversation-id header",
          "the provider call carried an x-shikkit-conversation-id header",
        );
      }
      const text = Array.isArray(value) ? value.join(", ") : (value ?? "");
      if (text.includes(conversationId)) {
        throw new RelayFailure(
          "no provider header holds the conversation id",
          `the provider call header ${name} held the conversation id`,
        );
      }
    }
    return { result: "passed" };
  },
};

export const forwardMaxTokens: CheckDefinition = {
  id: "forward.max-tokens",
  title: "max_tokens is clamped to the relay's ceiling",
  contract: "wire.relay",
  version: "1.11.1",
  section: "2",
  levels: ["full"],
  stage: "parallel",
  needs: ["maxTokens"],
  async run(ctx) {
    const ceiling = ctx.declared.maxTokens ?? 0;
    const baseBody = (marker: string, extra: Record<string, unknown> = {}) => ({
      model: "relay-conformance",
      messages: [{ role: "user", content: marker }],
      ...extra,
    });
    const cases: { label: string; requested?: number; expectedMax: number }[] = [
      { label: "no max_tokens", expectedMax: ceiling },
      { label: `max_tokens ${ceiling * 10}`, requested: ceiling * 10, expectedMax: ceiling },
      { label: "max_tokens 1", requested: 1, expectedMax: 1 },
    ];
    for (const item of cases) {
      const behavior = registerReply(ctx);
      const extra = item.requested === undefined ? {} : { max_tokens: item.requested };
      const token = makeToken(ctx);
      await ctx.client.chat(baseBody(behavior.marker, extra), { token, user: ctx.user });
      const call = requireCall(ctx, behavior.marker);
      const body = parsedBody(call);
      const values: { field: string; value: unknown }[] = [];
      for (const field of ["max_tokens", "max_completion_tokens"]) {
        if (field in body) values.push({ field, value: body[field] });
      }
      const expected = "every max_tokens or max_completion_tokens in the provider call is at most the ceiling, and at least one is present";
      if (values.length === 0) {
        throw new RelayFailure(
          `${expected} (${item.label}: at most ${item.expectedMax})`,
          "neither max_tokens nor max_completion_tokens is present",
        );
      }
      for (const entry of values) {
        if (typeof entry.value !== "number" || entry.value > item.expectedMax) {
          throw new RelayFailure(
            `${expected} (${item.label}: at most ${item.expectedMax})`,
            `the provider call carried ${entry.field} = ${String(entry.value)}`,
          );
        }
      }
    }
    return { result: "passed" };
  },
};

function contentMatches(expected: unknown, actual: unknown): boolean {
  if (typeof expected === "string") {
    if (typeof actual === "string") return actual === expected;
    if (Array.isArray(actual)) {
      if (actual.length !== 1) return false;
      const part = actual[0];
      if (typeof part === "string") return part === expected;
      if (isRecord(part)) {
        return (part.type === "text" || part.type === undefined) && part.text === expected;
      }
      return false;
    }
    return false;
  }
  return JSON.stringify(expected) === JSON.stringify(actual);
}

function messageMatches(expected: Record<string, unknown>, actual: unknown): boolean {
  if (!isRecord(actual)) return false;
  if (actual.role !== expected.role) return false;
  if ("name" in expected && actual.name !== expected.name) return false;
  if ("tool_call_id" in expected && actual.tool_call_id !== expected.tool_call_id) return false;
  if ("content" in expected && !contentMatches(expected.content, actual.content)) return false;
  if ("tool_calls" in expected) {
    const expectedCalls = expected.tool_calls;
    const actualCalls = actual.tool_calls;
    if (!Array.isArray(expectedCalls) || !Array.isArray(actualCalls)) return false;
    if (expectedCalls.length !== actualCalls.length) return false;
    for (let i = 0; i < expectedCalls.length; i++) {
      const exp = expectedCalls[i];
      const act = actualCalls[i];
      if (!isRecord(exp) || !isRecord(act)) return false;
      if (exp.id !== act.id) return false;
      if (exp.type !== act.type) return false;
      const expFn = exp.function;
      const actFn = act.function;
      if (!isRecord(expFn) || !isRecord(actFn)) return false;
      if (expFn.name !== actFn.name) return false;
      if (expFn.arguments !== actFn.arguments) return false;
    }
  }
  return true;
}

function shapeMatches(expected: unknown, actual: unknown): boolean {
  if (expected === null || typeof expected !== "object") {
    return expected === actual;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false;
    return expected.every((item, index) => shapeMatches(item, actual[index]));
  }
  if (!isRecord(actual)) return false;
  for (const [key, value] of Object.entries(expected)) {
    if (!(key in actual)) return false;
    if (!shapeMatches(value, actual[key])) return false;
  }
  return true;
}

export const forwardFields: CheckDefinition = {
  id: "forward.fields",
  title: "Messages, tools, tool_choice and temperature reach the provider unchanged",
  contract: "wire.relay",
  version: "1.11.1",
  section: "2",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    const behavior = registerReply(ctx);
    const sentMessages: Record<string, unknown>[] = [
      { role: "system", content: "You are a helpful relay test." },
      { role: "user", content: "What is the latest number?" },
      {
        role: "assistant",
        content: "Let me check.",
        tool_calls: [
          {
            id: "call_rc_1",
            type: "function",
            function: { name: "lookup", arguments: '{"q":"number"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_rc_1", content: "The number is 4." },
      { role: "user", content: `Summarize ${behavior.marker}` },
    ];
    const tools = [
      {
        type: "function",
        function: {
          name: "lookup",
          description: "Looks up a value",
          parameters: {
            type: "object",
            properties: { q: { type: "string" } },
            required: ["q"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "other",
          description: "Another action",
          parameters: { type: "object", properties: {} },
        },
      },
    ];
    const toolChoice = { type: "function", function: { name: "lookup" } };
    const temperature = 0.3;
    const body: Record<string, unknown> = {
      model: "relay-conformance",
      messages: sentMessages,
      tools,
      tool_choice: toolChoice,
      temperature,
      max_tokens: 5,
    };
    const token = makeToken(ctx);
    await ctx.client.chat(body, { token, user: ctx.user });
    const call = requireCall(ctx, behavior.marker);
    const got = parsedBody(call);

    const gotMessages = got.messages;
    if (!Array.isArray(gotMessages)) {
      throw new RelayFailure(
        "the provider call carries every sent message in order",
        "the provider call has no messages list",
      );
    }
    let start = -1;
    for (let i = 0; i < gotMessages.length; i++) {
      let leadingOnly = true;
      for (let j = 0; j < i; j++) {
        const item = gotMessages[j];
        const role = isRecord(item) ? item.role : undefined;
        if (role !== "system" && role !== "developer") {
          leadingOnly = false;
          break;
        }
      }
      if (!leadingOnly) break;
      if (
        messageMatches(sentMessages[0], gotMessages[i]) &&
        i + sentMessages.length <= gotMessages.length &&
        sentMessages.every((message, offset) => messageMatches(message, gotMessages[i + offset]))
      ) {
        start = i;
        break;
      }
    }
    if (start < 0) {
      throw new RelayFailure(
        "the provider call carries every sent message in order (extra leading system or developer messages allowed)",
        "the provider call does not carry the sent messages in order",
      );
    }

    const gotTools = got.tools;
    if (!Array.isArray(gotTools)) {
      throw new RelayFailure("the provider call carries the sent tools", "the provider call has no tools");
    }
    for (const sentTool of tools) {
      const sentFunction = sentTool.function;
      const match = gotTools.find((item) => {
        if (!isRecord(item) || !isRecord(item.function)) return false;
        return item.function.name === sentFunction.name;
      });
      if (!isRecord(match) || !isRecord(match.function)) {
        throw new RelayFailure(
          `the provider call carries the tool ${sentFunction.name}`,
          `the provider call has no tool named ${sentFunction.name}`,
        );
      }
      if (match.function.description !== sentFunction.description) {
        throw new RelayFailure(
          `the tool ${sentFunction.name} keeps its description`,
          `the tool ${sentFunction.name} has a different description`,
        );
      }
      if (!shapeMatches(sentFunction.parameters, match.function.parameters)) {
        throw new RelayFailure(
          `the tool ${sentFunction.name} keeps its parameters`,
          `the tool ${sentFunction.name} has different parameters`,
        );
      }
    }

    if (!shapeMatches(toolChoice, got.tool_choice)) {
      throw new RelayFailure(
        "the provider call keeps tool_choice equal",
        `the provider call carried tool_choice ${JSON.stringify(got.tool_choice)}`,
      );
    }
    if (got.temperature !== temperature) {
      throw new RelayFailure(
        `the provider call keeps temperature ${temperature}`,
        `the provider call carried temperature ${String(got.temperature)}`,
      );
    }
    return { result: "passed" };
  },
};

export const requestRequiredHeaders: CheckDefinition = {
  id: "request.required-headers",
  title: "A chat request with only Authorization and Content-Type gets 200",
  contract: "wire.relay",
  version: "1.11.1",
  section: "9",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    const behavior = registerReply(ctx);
    const token = makeToken(ctx);
    const res = await ctx.client.request({
      method: "POST",
      path: "/chat/completions",
      token,
      user: ctx.user,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(chatBody(behavior.marker)),
    });
    if (res.status !== 200) {
      throw new RelayFailure(
        "200 for a chat request with only Authorization and Content-Type",
        describeResponse(res),
      );
    }
    return { result: "passed" };
  },
};

export const requestChecks: CheckDefinition[] = [
  forwardNoUserToken,
  forwardNoConversationId,
  forwardMaxTokens,
  forwardFields,
  requestRequiredHeaders,
];
