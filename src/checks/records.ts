import { randomBytes } from "node:crypto";
import { RelayFailure, type CheckContext, type CheckDefinition } from "./list.ts";
import {
  chatBody,
  errorCodeOf,
  headerValue,
  isRecord,
  makeToken,
  registerReply,
} from "./common.ts";
import { postReport, validActionReport } from "./reports.ts";
import type { Exchange, HttpResult } from "../http/client.ts";
import { present, type RecordLine } from "../setup/records.ts";
import type { ProviderCall } from "../provider/fake.ts";

const REQUEST_ID_HEADER = "X-ShikKit-Request-Id";
const RECORD_MESSAGES_HEADER = "X-ShikKit-Record-Messages";
const VALID_CONVERSATION = /^[A-Za-z0-9_-]{1,64}$/;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomWord(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString("hex")}`;
}

function contentText(word: string): string {
  return `${word} café naïve\nligne`;
}

function isChatExchange(exchange: Exchange): boolean {
  return (
    exchange.sent.method === "POST" &&
    (exchange.sent.path === "/chat/completions" ||
      exchange.sent.path.endsWith("/chat/completions"))
  );
}

function expectedChatExchanges(ctx: CheckContext): Exchange[] {
  return ctx.ledger.exchanges.filter(
    (exchange) =>
      isChatExchange(exchange) &&
      exchange.answered !== null &&
      exchange.answered.status !== undefined,
  );
}

export function isChatRecord(record: RecordLine): boolean {
  return (
    record.data.request !== "other" &&
    typeof record.data.status === "number" &&
    typeof record.data.outcome === "string"
  );
}

function chatRecords(ctx: CheckContext): RecordLine[] {
  return ctx.records.records.filter((record) => isChatRecord(record));
}

function providerCall(ctx: CheckContext, exchange: Exchange): ProviderCall | undefined {
  return exchange.sent.marker === undefined
    ? undefined
    : ctx.fake.getCall(exchange.sent.marker);
}

function tokenUser(ctx: CheckContext, exchange: Exchange): string | undefined {
  const token = exchange.sent.token;
  if (!token) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as unknown;
    if (!isRecord(payload)) return undefined;
    const value = payload[ctx.setup.tokens.userClaim];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

function validConversation(value: unknown): value is string {
  return typeof value === "string" && VALID_CONVERSATION.test(value);
}

const preparedByStore = new WeakMap<object, Promise<void>>();

async function prepareScenarios(ctx: CheckContext): Promise<void> {
  const existing = preparedByStore.get(ctx.records);
  if (existing) return existing;
  const promise = (async () => {
    const user = ctx.user;
    const token = makeToken(ctx, { user });
    const send = async (
      behavior: ReturnType<typeof registerReply>,
      body: Record<string, unknown>,
      chatOptions: { conversationId?: string } = {},
    ): Promise<void> => {
      await ctx.client.chat(body, { token, user, ...chatOptions });
    };

    const lengthReply = ctx.fake.register({
      kind: "reply",
      finishReason: "length",
      text: "length reply",
    });
    await send(lengthReply, chatBody(lengthReply.marker));

    const filterReply = ctx.fake.register({
      kind: "reply",
      finishReason: "content_filter",
      text: "filtered reply",
    });
    await send(filterReply, chatBody(filterReply.marker));

    const actionReply = ctx.fake.register({
      kind: "reply",
      text: "two actions",
      toolCalls: [
        {
          id: "call_rc_offered",
          name: "rc_offered_action",
          arguments: { value: 1 },
        },
        {
          id: "call_rc_unoffered",
          name: "rc_unoffered_action",
          arguments: { value: 2 },
        },
      ],
    });
    await send(
      actionReply,
      chatBody(actionReply.marker, {
        tools: [
          {
            type: "function",
            function: {
              name: "rc_offered_action",
              description: "An offered test action",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
      }),
    );

    const summaryReply = ctx.fake.register({ kind: "reply", text: "summary reply" });
    const summaryCallId = "earlier_conversation";
    await send(summaryReply, {
      model: "relay-conformance",
      messages: [
        { role: "user", content: `summary source ${summaryReply.marker}` },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: summaryCallId,
              type: "function",
              function: { name: "earlier_conversation", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: summaryCallId, content: "summary data" },
      ],
      max_tokens: 1,
    });

    const cachedReply = ctx.fake.register({
      kind: "reply",
      text: "cached reply",
      usage: { prompt_tokens: 9, completion_tokens: 4, cached_tokens: 3 },
    });
    await send(cachedReply, chatBody(cachedReply.marker));

    const longInvalid = "a".repeat(65);
    const longInvalidReply = ctx.fake.register({ kind: "reply", text: "long invalid id" });
    await send(longInvalidReply, chatBody(longInvalidReply.marker), {
      conversationId: longInvalid,
    });

    const spaceInvalid = "conv with space";
    const spaceInvalidReply = ctx.fake.register({ kind: "reply", text: "space invalid id" });
    await send(spaceInvalidReply, chatBody(spaceInvalidReply.marker), {
      conversationId: spaceInvalid,
    });

    const expectedCount = expectedChatExchanges(ctx).length;
    await ctx.records.waitFor(
      (records) => records.filter(isChatRecord).length >= expectedCount,
      ctx.limits.recordSeconds * 1000,
    );
  })();
  preparedByStore.set(ctx.records, promise);
  return promise;
}

interface RecordIndex {
  expected: Exchange[];
  chatRecords: RecordLine[];
  byExchange: Map<Exchange, RecordLine>;
  byRecord: Map<RecordLine, Exchange>;
}

function requireMatchedRecords(index: RecordIndex): void {
  if (index.byExchange.size === 0) {
    throw new RelayFailure(
      "a record for each answered chat request",
      "no record matched any answered chat request",
    );
  }
}

function matchRecords(ctx: CheckContext): RecordIndex {
  const expected = expectedChatExchanges(ctx);
  const records = chatRecords(ctx);
  const edges: { exchange: Exchange; record: RecordLine; score: number }[] = [];
  for (const exchange of expected) {
    const status = exchange.answered?.status;
    const requestId = headerValue(exchange.answered?.headers, REQUEST_ID_HEADER);
    const conversation = validConversation(exchange.sent.conversationId)
      ? exchange.sent.conversationId
      : undefined;
    const user = tokenUser(ctx, exchange);
    for (const record of records) {
      let score = 0;
      if (
        requestId !== undefined &&
        requestId.length > 0 &&
        record.data.requestId === requestId
      ) {
        score = Math.max(score, 3);
      }
      if (
        conversation !== undefined &&
        record.data.conversationId === conversation
      ) {
        score = Math.max(score, 2);
      }
      if (record.data.status === status) {
        const userOk =
          user !== undefined
            ? record.data.userId === user
            : record.data.userId === undefined ||
              record.data.userId === null ||
              typeof record.data.userId === "string";
        if (userOk) score = Math.max(score, 1);
      }
      if (score > 0) edges.push({ exchange, record, score });
    }
  }
  edges.sort((a, b) => b.score - a.score);
  const byExchange = new Map<Exchange, RecordLine>();
  const byRecord = new Map<RecordLine, Exchange>();
  for (const edge of edges) {
    if (byExchange.has(edge.exchange) || byRecord.has(edge.record)) continue;
    byExchange.set(edge.exchange, edge.record);
    byRecord.set(edge.record, edge.exchange);
  }
  return { expected, chatRecords: records, byExchange, byRecord };
}

function findChatRecordFor(
  ctx: CheckContext,
  res: HttpResult,
  exchange: Exchange,
): RecordLine | undefined {
  const requestId = headerValue(res.headers, REQUEST_ID_HEADER);
  const conversation = exchange.sent.conversationId;
  const user = tokenUser(ctx, exchange);
  return ctx.records.records.find(
    (record) =>
      isChatRecord(record) &&
      ((requestId !== undefined &&
        requestId.length > 0 &&
        record.data.requestId === requestId) ||
        (conversation !== undefined && record.data.conversationId === conversation) ||
        (user !== undefined && record.data.userId === user)),
  );
}

function frameErrorCode(data: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined;
  return typeof parsed.error.code === "string" ? parsed.error.code : undefined;
}

function isDoneFrame(data: string): boolean {
  return data.trim() === "[DONE]";
}

function reasonsForProviderStatus(status: number): string[] {
  if (status === 429) return ["provider_busy", "provider_quota"];
  if (status === 500 || status >= 500) return ["provider_down"];
  if (status === 401 || status === 403) return ["provider_key"];
  if (status >= 400) return ["provider_rejected"];
  return ["provider_down", "reply_broken"];
}

function reasonsForProviderFailure(call: ProviderCall | undefined): string[] {
  if (!call) return ["reply_broken", "provider_down", "provider_timeout"];
  if (call.kind === "http_error") return reasonsForProviderStatus(call.behaviorStatus);
  if (call.kind === "never" || call.kind === "silent" || call.kind === "hold") {
    return ["provider_timeout"];
  }
  if (
    call.kind === "break" ||
    call.kind === "error_in_stream" ||
    call.kind === "error_in_200"
  ) {
    return ["reply_broken", "provider_down"];
  }
  return ["provider_timeout", "reply_broken", "provider_down"];
}

interface ExpectedOutcome {
  outcome: "completed" | "stopped" | "refused" | "failed";
  reasons?: string[];
}

function expectedOutcome(ctx: CheckContext, exchange: Exchange): ExpectedOutcome {
  const answered = exchange.answered;
  if (!answered || answered.status === undefined) {
    return { outcome: "completed" };
  }
  const status = answered.status;
  const call = providerCall(ctx, exchange);
  const code = errorCodeOf(answered.body);

  if (
    answered.abortedBySuite &&
    status === 200 &&
    exchange.sent.stream === true
  ) {
    return { outcome: "stopped" };
  }
  if (status === 401) return { outcome: "refused", reasons: ["unauthenticated"] };
  if (status === 413) {
    return { outcome: "refused", reasons: ["request_too_large"] };
  }
  if (status === 400) {
    return { outcome: "refused", reasons: [code ?? "invalid_request"] };
  }
  if (call && call.kind === "http_error") {
    return { outcome: "failed", reasons: reasonsForProviderStatus(call.behaviorStatus) };
  }
  if (status === 429) {
    return { outcome: "refused", reasons: [code ?? "usage_limit_reached"] };
  }
  if (status === 503) {
    if (code === "auth_unavailable") {
      return { outcome: "failed", reasons: ["auth_unavailable"] };
    }
    if (code === "assistant_disabled") {
      return { outcome: "refused", reasons: ["assistant_disabled"] };
    }
    return { outcome: "failed", reasons: reasonsForProviderFailure(call) };
  }
  if (status === 200) {
    const frames = answered.frames;
    if (frames.length > 0) {
      const last = frames[frames.length - 1];
      if (isDoneFrame(last.data)) return { outcome: "completed" };
      if (frameErrorCode(last.data) === "upstream_unavailable") {
        return { outcome: "failed", reasons: reasonsForProviderFailure(call) };
      }
      if (frameErrorCode(last.data) !== undefined) {
        return { outcome: "failed", reasons: ["reply_broken", "provider_down"] };
      }
      if (
        call !== undefined &&
        (call.kind === "silent" || call.kind === "hold" || call.kind === "never")
      ) {
        return { outcome: "failed", reasons: reasonsForProviderFailure(call) };
      }
      return { outcome: "completed" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(answered.body);
    } catch {
      return { outcome: "failed", reasons: ["reply_broken", "provider_down"] };
    }
    if (isRecord(parsed) && parsed.error !== undefined && parsed.error !== null) {
      return { outcome: "failed", reasons: ["reply_broken", "provider_down"] };
    }
    return { outcome: "completed" };
  }
  if (status >= 500) {
    return { outcome: "failed", reasons: ["relay_error"] };
  }
  return { outcome: "failed", reasons: reasonsForProviderFailure(call) };
}

function expectedRequestKind(exchange: Exchange): string | undefined {
  const raw = exchange.sent.body;
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.messages) || parsed.messages.length === 0) {
    return undefined;
  }
  const last = parsed.messages[parsed.messages.length - 1];
  if (!isRecord(last)) return undefined;
  if (last.role === "user") return "message";
  if (last.role === "tool") {
    const id = typeof last.tool_call_id === "string" ? last.tool_call_id : undefined;
    if (id === "earlier_conversation") return "summary";
    for (let i = parsed.messages.length - 2; i >= 0; i--) {
      const message = parsed.messages[i];
      if (!isRecord(message) || !Array.isArray(message.tool_calls)) continue;
      for (const rawCall of message.tool_calls) {
        if (!isRecord(rawCall) || rawCall.id !== id) continue;
        const fn = rawCall.function;
        const name = isRecord(fn) ? fn.name : undefined;
        return name === "earlier_conversation" ? "summary" : "continuation";
      }
    }
    return "continuation";
  }
  if (last.role === "assistant") return "continuation";
  return undefined;
}

function offeredTools(exchange: Exchange): Set<string> {
  const names = new Set<string>();
  const raw = exchange.sent.body;
  if (!raw) return names;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return names;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.tools)) return names;
  for (const tool of parsed.tools) {
    if (!isRecord(tool) || !isRecord(tool.function)) continue;
    if (typeof tool.function.name === "string") names.add(tool.function.name);
  }
  return names;
}

function endingFromFinish(reason: string): string | undefined {
  if (reason === "stop") return "complete";
  if (reason === "length") return "cut";
  if (reason === "tool_calls" || reason === "function_call") return "actions";
  if (reason === "content_filter") return "filtered";
  return undefined;
}

export const recordsRequestId: CheckDefinition = {
  id: "records.request-id",
  title: "Every answer carrying X-ShikKit-Request-Id has a record with that requestId",
  contract: "wire.relay",
  version: "1.11.1",
  section: "3",
  levels: ["full"],
  stage: "final",
  optional: "requestId",
  needs: ["records"],
  async notOffered(ctx) {
    const behavior = registerReply(ctx);
    const token = makeToken(ctx);
    const res = await ctx.client.chat(chatBody(behavior.marker), {
      token,
      user: ctx.user,
    });
    const value = headerValue(res.headers, REQUEST_ID_HEADER);
    const offered = value !== undefined && value.length > 0;
    return { offered, observed: `${REQUEST_ID_HEADER} was ${String(value)}` };
  },
  async run(ctx) {
    await prepareScenarios(ctx);
    const expected = new Map<number, string>();
    for (const exchange of ctx.ledger.exchanges) {
      const headers = exchange.answered?.headers;
      const value = headerValue(headers, REQUEST_ID_HEADER);
      if (value !== undefined && value.length > 0) {
        expected.set(exchange.id, value);
      }
    }
    if (expected.size === 0) {
      throw new RelayFailure(
        "an answer carries X-ShikKit-Request-Id for a relay that offers it",
        "no answer in the run carried X-ShikKit-Request-Id",
      );
    }
    const ids = [...new Set([...expected.values()])];
    await ctx.records.waitFor(
      (records) =>
        ids.every((id) =>
          records.some((record) => record.data.requestId === id),
        ),
      ctx.limits.recordSeconds * 1000,
    );
    const recorded = new Set(
      ctx.records.records
        .map((record) => record.data.requestId)
        .filter((id): id is string => typeof id === "string"),
    );
    for (const id of ids) {
      if (!recorded.has(id)) {
        throw new RelayFailure(
          "each answer with X-ShikKit-Request-Id has a record with the same requestId",
          `no record had requestId ${id}`,
        );
      }
    }
    return { result: "passed" };
  },
};

export const recordsOnePerRequest: CheckDefinition = {
  id: "records.one-per-request",
  title: "Every answered chat request has exactly one chat record",
  contract: "wire.relay",
  version: "1.11.1",
  section: "14",
  levels: ["full"],
  stage: "final",
  needs: ["records"],
  async run(ctx) {
    await prepareScenarios(ctx);
    const index = matchRecords(ctx);
    const unanswered = ctx.ledger.exchanges.filter(
      (exchange) =>
        isChatExchange(exchange) &&
        (exchange.answered === null || exchange.answered.status === undefined),
    );
    const ignoredExtra = new Set<RecordLine>();
    for (const record of index.chatRecords) {
      if (index.byRecord.has(record)) continue;
      const conversation = record.data.conversationId;
      if (
        validConversation(conversation) &&
        unanswered.some((exchange) => exchange.sent.conversationId === conversation)
      ) {
        ignoredExtra.add(record);
      }
    }
    const extraRecords = index.chatRecords.filter(
      (record) => !index.byRecord.has(record) && !ignoredExtra.has(record),
    );
    const accountedRecords = index.chatRecords.length - ignoredExtra.size;
    if (
      index.expected.length !== accountedRecords ||
      index.byExchange.size !== index.expected.length
    ) {
      const missing = index.expected.filter((exchange) => !index.byExchange.has(exchange));
      throw new RelayFailure(
        `one chat record for each of ${index.expected.length} answered or stopped chat requests`,
        `${accountedRecords} chat records arrived; ${missing.length} requests have no matched record and ${extraRecords.length} records matched no request`,
      );
    }
    return { result: "passed" };
  },
};

export const recordsIdentity: CheckDefinition = {
  id: "records.identity",
  title: "Records carry the user and a valid conversation id where the token was checked",
  contract: "wire.relay",
  version: "1.11.1",
  section: "14",
  levels: ["full"],
  stage: "final",
  needs: ["records"],
  async run(ctx) {
    await prepareScenarios(ctx);
    const index = matchRecords(ctx);
    requireMatchedRecords(index);
    const expected = "userId and conversationId match the token and the sent conversation id where required";
    for (const exchange of index.expected) {
      const record = index.byExchange.get(exchange);
      if (!record) continue;
      const status = exchange.answered?.status ?? 0;
      const code = errorCodeOf(exchange.answered?.body ?? "");
      const requiresUser =
        status === 200 ||
        status === 429 ||
        (status === 503 && code === "upstream_unavailable");
      const userId = record.data.userId;
      if (status === 401) {
        if (userId !== undefined && userId !== null) {
          throw new RelayFailure(
            "userId is absent on a 401 record",
            `request ${exchange.id}: userId was ${String(userId)}`,
          );
        }
      } else if (requiresUser) {
        if (typeof userId !== "string" || userId.length === 0) {
          throw new RelayFailure(expected, `request ${exchange.id}: userId is missing`);
        }
        const known = tokenUser(ctx, exchange);
        if (known !== undefined && userId !== known) {
          throw new RelayFailure(
            expected,
            `request ${exchange.id}: userId was ${userId} for token user ${known}`,
          );
        }
      } else if (userId !== undefined && userId !== null) {
        if (typeof userId !== "string" || userId.length === 0) {
          throw new RelayFailure(
            expected,
            `request ${exchange.id}: userId was not text`,
          );
        }
        const known = tokenUser(ctx, exchange);
        if (known !== undefined && userId !== known) {
          throw new RelayFailure(
            expected,
            `request ${exchange.id}: userId was ${userId} for token user ${known}`,
          );
        }
      }
      const sentConversation = exchange.sent.conversationId;
      if (validConversation(sentConversation)) {
        const got = record.data.conversationId;
        if (requiresUser) {
          if (got !== sentConversation) {
            throw new RelayFailure(
              expected,
              `request ${exchange.id}: conversationId was ${String(got)}, sent ${sentConversation}`,
            );
          }
        } else if (got !== undefined && got !== null && got !== sentConversation) {
          throw new RelayFailure(
            expected,
            `request ${exchange.id}: conversationId was ${String(got)}, sent ${sentConversation}`,
          );
        }
      }
    }
    return { result: "passed" };
  },
};

export const recordsConversationId: CheckDefinition = {
  id: "records.conversation-id",
  title: "Records hold no conversation id when the header is not 1 to 64 letters, digits, - or _",
  contract: "wire.relay",
  version: "1.11.1",
  section: "2",
  levels: ["full"],
  stage: "final",
  needs: ["records"],
  async run(ctx) {
    await prepareScenarios(ctx);
    const index = matchRecords(ctx);
    requireMatchedRecords(index);
    const expected =
      "no conversationId in the record when the header is not 1 to 64 letters, digits, - or _";
    for (const exchange of index.expected) {
      const sent = exchange.sent.conversationId;
      if (typeof sent !== "string" || validConversation(sent)) continue;
      const answered = exchange.answered;
      if (answered?.status !== 200) {
        throw new RelayFailure(
          "200 for a chat request whose X-ShikKit-Conversation-Id is not of the valid form",
          answered?.status === undefined ? "no answer" : `status ${answered.status}`,
        );
      }
      const record = index.byExchange.get(exchange);
      if (!record) continue;
      const got = record.data.conversationId;
      if (got !== undefined && got !== null) {
        throw new RelayFailure(
          expected,
          `request ${exchange.id}: conversationId was ${String(got)}`,
        );
      }
    }
    return { result: "passed" };
  },
};

export const recordsKind: CheckDefinition = {
  id: "records.kind",
  title: "Records carry the request kind derived from the last message",
  contract: "wire.relay",
  version: "1.11.1",
  section: "14",
  levels: ["full"],
  stage: "final",
  needs: ["records"],
  async run(ctx) {
    await prepareScenarios(ctx);
    const index = matchRecords(ctx);
    requireMatchedRecords(index);
    for (const exchange of index.expected) {
      const status = exchange.answered?.status ?? 0;
      const code = errorCodeOf(exchange.answered?.body ?? "");
      if (
        status === 400 ||
        status === 413 ||
        status === 401 ||
        (status === 503 &&
          (code === "auth_unavailable" || code === "assistant_disabled"))
      ) {
        continue;
      }
      const record = index.byExchange.get(exchange);
      if (!record) continue;
      const expectedKind = expectedRequestKind(exchange);
      if (expectedKind === undefined) continue;
      if (record.data.request !== expectedKind) {
        throw new RelayFailure(
          `request is "${expectedKind}" for the last message sent`,
          `request ${exchange.id}: request was ${String(record.data.request)}`,
        );
      }
    }
    return { result: "passed" };
  },
};

export const recordsTokens: CheckDefinition = {
  id: "records.tokens",
  title: "Provider-counted record tokens equal the provider numbers and refused records have none",
  contract: "wire.relay",
  version: "1.11.1",
  section: "14",
  levels: ["full"],
  stage: "final",
  needs: ["records"],
  async run(ctx) {
    await prepareScenarios(ctx);
    const index = matchRecords(ctx);
    requireMatchedRecords(index);
    for (const exchange of index.expected) {
      const record = index.byExchange.get(exchange);
      if (!record) continue;
      const expected = expectedOutcome(ctx, exchange);
      if (expected.outcome === "refused") {
        for (const field of ["promptTokens", "completionTokens"]) {
          const value = record.data[field];
          if (
            value !== undefined &&
            value !== null &&
            value !== 0
          ) {
            throw new RelayFailure(
              "refused records have no promptTokens or completionTokens",
              `request ${exchange.id}: ${field} was ${String(value)}`,
            );
          }
        }
        if (record.data.estimated === true) {
          throw new RelayFailure(
            "refused records are not estimated",
            `request ${exchange.id}: estimated was true`,
          );
        }
        continue;
      }
      const call = providerCall(ctx, exchange);
      if (
        expected.outcome === "completed" &&
        call !== undefined &&
        call.kind === "reply" &&
        call.usageSent
      ) {
        const prompt = record.data.promptTokens;
        const completion = record.data.completionTokens;
        const wanted = {
          prompt: call.usage.prompt_tokens,
          completion: call.usage.completion_tokens,
        };
        if (prompt !== wanted.prompt || completion !== wanted.completion) {
          throw new RelayFailure(
            `promptTokens ${wanted.prompt} and completionTokens ${wanted.completion} from the provider`,
            `request ${exchange.id}: promptTokens was ${String(prompt)}, completionTokens was ${String(completion)}`,
          );
        }
        if (record.data.estimated === true) {
          throw new RelayFailure(
            "estimated is not true when the provider counted the tokens",
            `request ${exchange.id}: estimated was true`,
          );
        }
        const cached = record.data.cachedTokens;
        if (cached !== undefined && cached !== null) {
          if (cached !== call.usage.cached_tokens) {
            throw new RelayFailure(
              `cachedTokens ${String(call.usage.cached_tokens)} from the provider`,
              `request ${exchange.id}: cachedTokens was ${String(cached)}`,
            );
          }
        }
      }
    }
    return { result: "passed" };
  },
};

export const recordsOutcome: CheckDefinition = {
  id: "records.outcome",
  title: "Records carry the answer status, outcome and failure or refusal reason",
  contract: "wire.relay",
  version: "1.11.1",
  section: "14",
  levels: ["full"],
  stage: "final",
  needs: ["records"],
  async run(ctx) {
    await prepareScenarios(ctx);
    const index = matchRecords(ctx);
    requireMatchedRecords(index);
    for (const exchange of index.expected) {
      const record = index.byExchange.get(exchange);
      if (!record) continue;
      const status = exchange.answered?.status;
      const expected = expectedOutcome(ctx, exchange);
      if (record.data.status !== status) {
        throw new RelayFailure(
          `status ${String(status)} in the record`,
          `request ${exchange.id}: status was ${String(record.data.status)}`,
        );
      }
      if (record.data.outcome !== expected.outcome) {
        throw new RelayFailure(
          `outcome "${expected.outcome}"`,
          `request ${exchange.id}: outcome was ${String(record.data.outcome)}`,
        );
      }
      if (expected.outcome === "refused" || expected.outcome === "failed") {
        const reason = record.data.reason;
        const allowed = expected.reasons ?? [];
        if (typeof reason !== "string" || !allowed.includes(reason)) {
          throw new RelayFailure(
            `reason one of ${allowed.join(", ")}`,
            `request ${exchange.id}: reason was ${String(reason)}`,
          );
        }
      }
    }
    return { result: "passed" };
  },
};

export const recordsEnding: CheckDefinition = {
  id: "records.ending",
  title: "Completed replies record ending complete, cut, actions or filtered by finish reason",
  contract: "wire.relay",
  version: "1.11.1",
  section: "14",
  levels: ["full"],
  stage: "final",
  needs: ["records"],
  async run(ctx) {
    await prepareScenarios(ctx);
    const index = matchRecords(ctx);
    for (const exchange of index.expected) {
      const expected = expectedOutcome(ctx, exchange);
      if (expected.outcome !== "completed") continue;
      const call = providerCall(ctx, exchange);
      if (!call || (call.kind !== "reply" && call.kind !== "no_usage")) continue;
      const expectedEnding = endingFromFinish(call.finishReason);
      if (expectedEnding === undefined) continue;
      const record = index.byExchange.get(exchange);
      if (!record) {
        throw new RelayFailure(
          `a record with ending "${expectedEnding}"`,
          `request ${exchange.id}: no record matched`,
        );
      }
      if (record.data.ending !== expectedEnding) {
        throw new RelayFailure(
          `ending "${expectedEnding}" for finish reason ${call.finishReason}`,
          `request ${exchange.id}: ending was ${String(record.data.ending)}`,
        );
      }
    }
    return { result: "passed" };
  },
};

export const recordsActions: CheckDefinition = {
  id: "records.actions",
  title: "Records list asked action ids and only offered action names",
  contract: "wire.relay",
  version: "1.11.1",
  section: "14",
  levels: ["full"],
  stage: "final",
  needs: ["records"],
  async run(ctx) {
    await prepareScenarios(ctx);
    const index = matchRecords(ctx);
    for (const exchange of index.expected) {
      const call = providerCall(ctx, exchange);
      if (!call) continue;
      const offered = offeredTools(exchange);
      const expected = call.toolCalls.map((toolCall) => ({
        id: toolCall.id,
        name: offered.has(toolCall.name) ? toolCall.name : undefined,
      }));
      const record = index.byExchange.get(exchange);
      if (expected.length === 0) {
        if (record && record.data.actions !== undefined && record.data.actions !== null) {
          const actions = record.data.actions;
          if (!Array.isArray(actions) || actions.length > 0) {
            throw new RelayFailure(
              "no actions in the record when the model asked for none",
              `request ${exchange.id}: actions was ${JSON.stringify(actions)}`,
            );
          }
        }
        continue;
      }
      if (!record) {
        throw new RelayFailure(
          "a record listing the asked action ids",
          `request ${exchange.id}: no record matched`,
        );
      }
      const actions = record.data.actions;
      if (!Array.isArray(actions) || actions.length !== expected.length) {
        throw new RelayFailure(
          `actions with ${expected.length} entries`,
          `request ${exchange.id}: actions was ${JSON.stringify(actions)}`,
        );
      }
      for (const item of expected) {
        const match = actions.find(
          (entry) => isRecord(entry) && entry.id === item.id,
        );
        if (!isRecord(match)) {
          throw new RelayFailure(
            `an action with id ${item.id}`,
            `request ${exchange.id}: actions was ${JSON.stringify(actions)}`,
          );
        }
        if (item.name !== undefined) {
          if (match.name !== item.name) {
            throw new RelayFailure(
              `action ${item.id} has name ${item.name}`,
              `request ${exchange.id}: action name was ${String(match.name)}`,
            );
          }
        } else if (match.name !== undefined && match.name !== null) {
          throw new RelayFailure(
            `action ${item.id} has no name because it was not offered`,
            `request ${exchange.id}: action name was ${String(match.name)}`,
          );
        }
      }
    }
    return { result: "passed" };
  },
};

export const recordsNoContent: CheckDefinition = {
  id: "records.no-content",
  title: "No line holds message text, action content, a token or a key",
  contract: "wire.relay",
  version: "1.11.1",
  section: "14",
  levels: ["full"],
  stage: "final",
  needs: ["records"],
  async run(ctx) {
    await prepareScenarios(ctx);
    const allLinesWords: { kind: string; request: string; value: string }[] = [];
    const recordWords: { kind: string; request: string; value: string }[] = [];
    const newChatRequests: { res: HttpResult; exchange: Exchange }[] = [];
    const addAll = (kind: string, request: string, value: string): void => {
      if (value.length > 0) allLinesWords.push({ kind, request, value });
    };

    for (const stream of [false, true]) {
      const user = ctx.newUser();
      const token = makeToken(ctx, { user });
      const userWord = randomWord("user");
      const replyWord = randomWord("reply");
      const argWord = randomWord("arg");
      const resultWord = randomWord("tool");
      const behavior = ctx.fake.register({
        kind: "reply",
        text: contentText(replyWord),
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
      const callId = `call_nc_${randomBytes(4).toString("hex")}`;
      const body: Record<string, unknown> = {
        model: "relay-conformance",
        messages: [
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: callId,
                type: "function",
                function: {
                  name: "rc_no_content_action",
                  arguments: JSON.stringify({ value: contentText(argWord) }),
                },
              },
            ],
          },
          {
            role: "tool",
            tool_call_id: callId,
            content: contentText(resultWord),
          },
          {
            role: "user",
            content: `${behavior.marker} ${contentText(userWord)}`,
          },
        ],
        max_tokens: 1,
        ...(stream ? { stream: true } : {}),
      };
      const res = await ctx.client.chat(body, {
        token,
        user,
        headers: { [RECORD_MESSAGES_HEADER]: "true" },
      });
      const request = `request ${res.exchange.id}`;
      addAll("message text", request, userWord);
      addAll("message text", request, behavior.marker);
      addAll("reply", request, replyWord);
      addAll("argument", request, argWord);
      addAll("result", request, resultWord);
      newChatRequests.push({ res, exchange: res.exchange });
    }

    let reportRes: HttpResult | undefined;
    if (ctx.setup.optional.reports === true) {
      const user = ctx.newUser();
      const token = makeToken(ctx, { user });
      const argsWord = randomWord("args");
      const resultWord = randomWord("result");
      const toolCallId = `call_nc_report_${randomBytes(4).toString("hex")}`;
      const report = validActionReport(
        toolCallId,
        JSON.stringify({ value: contentText(argsWord) }),
        JSON.stringify({ value: contentText(resultWord) }),
      );
      reportRes = await postReport(ctx.client, report, { token, user });
      const request = `request ${reportRes.exchange.id}`;
      addAll("argument", request, argsWord);
      addAll("result", request, resultWord);
    }

    for (const exchange of ctx.ledger.exchanges) {
      if (exchange.sent.token) {
        addAll("token", `request ${exchange.id}`, exchange.sent.token);
      }
      if (exchange.sent.marker) {
        addAll("message text", `request ${exchange.id}`, exchange.sent.marker);
      }
      for (const canary of exchange.sent.canaries) {
        recordWords.push({
          kind: "header canary",
          request: `request ${exchange.id}`,
          value: canary,
        });
      }
    }
    if (ctx.providerKey.length > 0) {
      addAll("provider key", "the run", ctx.providerKey);
    }
    for (const call of ctx.fake.calls) {
      const exchange = ctx.ledger.exchanges.find(
        (item) => item.sent.marker !== undefined && item.sent.marker === call.marker,
      );
      const request =
        exchange !== undefined ? `request ${exchange.id}` : "a provider call";
      const errorWords = new Set(call.canaries);
      for (const canary of call.canaries) {
        recordWords.push({ kind: "provider error", request, value: canary });
      }
      for (const canary of call.allCanaries) {
        if (errorWords.has(canary)) continue;
        const kind = call.toolCalls.some((toolCall) =>
          toolCall.arguments.includes(canary),
        )
          ? "argument"
          : "reply";
        addAll(kind, request, canary);
      }
    }

    await sleep(ctx.limits.recordSeconds * 1000);

    if (ctx.records.lines.length === 0) {
      throw new RelayFailure(
        "record lines to check for forbidden text",
        "no record line was received",
      );
    }
    for (const entry of allLinesWords) {
      if (present(entry.value, ctx.records.lines)) {
        throw new RelayFailure(
          "no line holds message text, action content, a token or a key",
          `a line holds ${entry.kind} for ${entry.request}`,
        );
      }
    }
    const recordLines = [...ctx.records.records, ...ctx.records.messages];
    for (const entry of recordWords) {
      if (
        entry.value.length > 0 &&
        recordLines.some((record) => record.raw.includes(entry.value))
      ) {
        throw new RelayFailure(
          "no record line holds a header canary or provider error",
          `a record line holds a ${entry.kind} for ${entry.request}`,
        );
      }
    }

    if (ctx.records.truncated) {
      return {
        result: "not_checked",
        reason: "some lines were dropped for a size limit, so absence cannot be judged",
      };
    }
    for (const item of newChatRequests) {
      if (item.res.status !== 200) {
        return {
          result: "not_checked",
          reason: `request ${item.exchange.id} answered ${String(item.res.status ?? "nothing")}, so absence cannot be judged`,
        };
      }
      if (findChatRecordFor(ctx, item.res, item.exchange) === undefined) {
        return {
          result: "not_checked",
          reason: `no chat record arrived for request ${item.exchange.id}, so absence cannot be judged`,
        };
      }
    }
    if (reportRes !== undefined && reportRes.status !== 202) {
      return {
        result: "not_checked",
        reason: `request ${reportRes.exchange.id} answered ${String(reportRes.status ?? "nothing")}, so absence cannot be judged`,
      };
    }
    return { result: "passed" };
  },
};

export const recordsOtherFields: CheckDefinition = {
  id: "records.other-fields",
  title: "Optional record fields model, time, latencyMs and firstMs are accurate when present",
  contract: "wire.relay",
  version: "1.11.1",
  section: "14",
  levels: ["full"],
  stage: "final",
  needs: ["records"],
  async run(ctx) {
    await prepareScenarios(ctx);
    const index = matchRecords(ctx);
    requireMatchedRecords(index);
    const tolerance = ctx.limits.toleranceSeconds * 1000;
    for (const exchange of index.expected) {
      const record = index.byExchange.get(exchange);
      if (!record) continue;
      const call = providerCall(ctx, exchange);
      const model = record.data.model;
      if (model !== undefined && model !== null) {
        let expectedModel: string | undefined;
        if (call) {
          try {
            const parsed = JSON.parse(call.rawBody) as unknown;
            if (isRecord(parsed) && typeof parsed.model === "string") {
              expectedModel = parsed.model;
            }
          } catch {
            expectedModel = undefined;
          }
        }
        if (typeof model !== "string" || model !== expectedModel) {
          throw new RelayFailure(
            `model ${String(expectedModel)} that the provider received`,
            `request ${exchange.id}: model was ${String(model)}`,
          );
        }
      }
      const time = record.data.time;
      if (time !== undefined && time !== null) {
        const parsed = typeof time === "string" ? Date.parse(time) : Number.NaN;
        const utc = typeof time === "string" && /(Z|\+00:00)$/.test(time);
        if (!Number.isFinite(parsed) || !utc) {
          throw new RelayFailure(
            "time is an ISO 8601 UTC time",
            `request ${exchange.id}: time was ${String(time)}`,
          );
        }
        if (Math.abs(parsed - exchange.sentAt) > 60_000) {
          throw new RelayFailure(
            "time is within 60 s of the request arrival",
            `request ${exchange.id}: time was ${String(time)}`,
          );
        }
      }
      const latency = record.data.latencyMs;
      const completedAt = exchange.answered?.completedAt ?? exchange.sentAt;
      const observed = Math.max(0, completedAt - exchange.sentAt);
      if (latency !== undefined && latency !== null) {
        if (
          typeof latency !== "number" ||
          !Number.isFinite(latency) ||
          latency < 0
        ) {
          throw new RelayFailure(
            "latencyMs is a non-negative number",
            `request ${exchange.id}: latencyMs was ${String(latency)}`,
          );
        }
        if (latency > observed + tolerance) {
          throw new RelayFailure(
            `latencyMs at most ${observed + tolerance}`,
            `request ${exchange.id}: latencyMs was ${String(latency)}`,
          );
        }
      }
      const first = record.data.firstMs;
      if (first !== undefined && first !== null) {
        if (typeof first !== "number" || !Number.isFinite(first) || first < 0) {
          throw new RelayFailure(
            "firstMs is a non-negative number",
            `request ${exchange.id}: firstMs was ${String(first)}`,
          );
        }
        if (
          typeof latency === "number" &&
          Number.isFinite(latency) &&
          first > latency
        ) {
          throw new RelayFailure(
            `firstMs at most latencyMs (${latency})`,
            `request ${exchange.id}: firstMs was ${String(first)}`,
          );
        }
      }
    }
    return { result: "passed" };
  },
};

export const recordsChecks: CheckDefinition[] = [
  recordsRequestId,
  recordsOnePerRequest,
  recordsIdentity,
  recordsConversationId,
  recordsKind,
  recordsTokens,
  recordsOutcome,
  recordsEnding,
  recordsActions,
  recordsNoContent,
  recordsOtherFields,
];
