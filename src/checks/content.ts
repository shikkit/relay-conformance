import { randomBytes } from "node:crypto";
import { RelayFailure, type CheckContext, type CheckDefinition } from "./list.ts";
import { headerValue, isRecord, makeToken } from "./common.ts";
import { postReport, validActionReport } from "./reports.ts";
import { isChatRecord } from "./records.ts";
import { present, type RecordLine, type StoredLine } from "../setup/records.ts";
import type { Exchange, HttpClient, HttpResult } from "../http/client.ts";

const RECORD_MESSAGES_HEADER = "X-ShikKit-Record-Messages";
const REQUEST_ID_HEADER = "X-ShikKit-Request-Id";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomWord(prefix: string): string {
  return `${prefix}-${randomBytes(6).toString("hex")}`;
}

function absentText(word: string): string {
  return `${word} café naïve\nligne`;
}

function longText(marker: string | undefined, word: string): string {
  const head = marker === undefined ? word : `${marker} ${word}`;
  const pad = Math.max(0, 7999 - head.length);
  return `${head}${"a".repeat(pad)}\u{1F600} tail-${word}`;
}

function contentOfMessage(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  let text = "";
  for (const part of value) {
    if (typeof part === "string") text += part;
    else if (isRecord(part) && typeof part.text === "string") text += part.text;
  }
  return text;
}

function lastUserContent(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!isRecord(message)) continue;
    if (message.role !== "user") continue;
    return contentOfMessage(message.content);
  }
  return "";
}

function endsInLoneSurrogate(value: string): boolean {
  if (value.length === 0) return false;
  const index = value.length - 1;
  const unit = value.charCodeAt(index);
  if (unit >= 0xd800 && unit <= 0xdbff) return true;
  if (unit >= 0xdc00 && unit <= 0xdfff) {
    if (index === 0) return true;
    const prev = value.charCodeAt(index - 1);
    return !(prev >= 0xd800 && prev <= 0xdbff);
  }
  return false;
}

function valueContains(value: unknown, needle: string): boolean {
  if (typeof value === "string") return value.includes(needle);
  if (Array.isArray(value)) {
    return value.some((item) => valueContains(item, needle));
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (key.includes(needle)) return true;
      if (valueContains(item, needle)) return true;
    }
  }
  return false;
}

function recordContains(record: RecordLine, needle: string): boolean {
  if (needle.length === 0) return false;
  if (record.raw.includes(needle)) return true;
  return valueContains(record.data, needle);
}

function chatRecordForExchange(
  ctx: CheckContext,
  res: HttpResult,
  exchange: Exchange,
): RecordLine | undefined {
  const requestId = headerValue(res.headers, REQUEST_ID_HEADER);
  const conversation = exchange.sent.conversationId;
  const user = exchange.sent.user ?? undefined;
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

function parsedLine(line: StoredLine): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.raw);
  } catch {
    return undefined;
  }
  return isRecord(parsed) ? parsed : undefined;
}

interface AbsentWord {
  kind: string;
  request: string;
  word: string;
}

interface ChatItem {
  res: HttpResult;
  exchange: Exchange;
  user: string;
  marker: string;
  userText: string;
  replyText: string;
  userWord?: string;
  replyWord?: string;
}

interface MessageScenario {
  windowEnd: number;
  allowed: ChatItem[];
  permission: ChatItem[];
  scope: ChatItem;
  scopeAbsent: AbsentWord[];
  continuation: ChatItem;
  continuationAbsent: AbsentWord[];
  long: ChatItem[];
  refused: ChatItem;
  limitSecond?: ChatItem;
  summary: ChatItem;
  summaryAbsent: AbsentWord[];
  onlyAbsent: AbsentWord[];
  report?: { res: HttpResult };
  fallback?: ChatItem;
}

interface ActionScenario {
  windowEnd: number;
  chat: ChatItem[];
  report: {
    res: HttpResult;
    toolCallId: string;
    argumentsText: string;
    resultText: string;
  };
}

const messageScenarios = new WeakMap<object, Promise<MessageScenario>>();
const actionScenarios = new WeakMap<object, Promise<ActionScenario>>();

async function waitForPresence(
  scenario: { windowEnd: number },
  predicate: () => boolean,
): Promise<boolean> {
  while (!predicate() && Date.now() < scenario.windowEnd) {
    await sleep(20);
  }
  return predicate();
}

async function waitFullWindow(scenario: { windowEnd: number }): Promise<void> {
  const remaining = scenario.windowEnd - Date.now();
  if (remaining > 0) await sleep(remaining);
}

function messageEntriesFor(ctx: CheckContext, item: ChatItem): RecordLine[] {
  const requestId = headerValue(item.res.headers, REQUEST_ID_HEADER);
  if (requestId !== undefined && requestId.length > 0) {
    return ctx.records.messages.filter(
      (record) => record.data.requestId === requestId,
    );
  }
  return ctx.records.messages.filter(
    (record) =>
      recordContains(record, item.marker) ||
      recordContains(record, item.userText) ||
      recordContains(record, item.replyText),
  );
}

async function buildMessageScenario(ctx: CheckContext): Promise<MessageScenario> {
  const client = ctx.clients["messages_on"];
  if (!client) throw new Error('the "messages_on" arrangement is not started');

  const sendChat = async (options: {
    user: string;
    token?: string | null;
    header?: string;
    tools?: unknown[];
    stream?: boolean;
    messages: (marker: string) => Array<Record<string, unknown>>;
    replyText: (replyWord: string) => string;
    replyWord?: string;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  }): Promise<{ item: ChatItem; replyWord: string }> => {
    const user = options.user;
    const token =
      options.token === undefined ? makeToken(ctx, { user }) : options.token;
    const replyWord = options.replyWord ?? randomWord("reply");
    const behavior = ctx.fake.register({
      kind: "reply",
      text: options.replyText(replyWord),
      usage: options.usage ?? { prompt_tokens: 1, completion_tokens: 1 },
    });
    const messages = options.messages(behavior.marker);
    const body: Record<string, unknown> = {
      model: "relay-conformance",
      messages,
      max_tokens: 1,
      ...(options.tools !== undefined ? { tools: options.tools } : {}),
      ...(options.stream === true ? { stream: true } : {}),
    };
    const headers: Record<string, string> = {};
    if (options.header !== undefined) {
      headers[RECORD_MESSAGES_HEADER] = options.header;
    }
    const res = await client.chat(body, {
      token,
      user,
      headers,
    });
    const item: ChatItem = {
      res,
      exchange: res.exchange,
      user,
      marker: behavior.marker,
      userText: lastUserContent(messages),
      replyText: behavior.text,
    };
    return { item, replyWord };
  };

  const allowed: ChatItem[] = [];
  for (const stream of [false, true]) {
    const userWord = randomWord("user");
    const sent = await sendChat({
      user: ctx.newUser(),
      header: "true",
      stream,
      messages: (marker) => [
        { role: "user", content: `${marker} ${absentText(userWord)}` },
      ],
      replyText: (replyWord) => absentText(replyWord),
    });
    sent.item.userWord = userWord;
    sent.item.replyWord = sent.replyWord;
    allowed.push(sent.item);
  }

  const permission: ChatItem[] = [];
  for (const header of [undefined, "1", "TRUE"]) {
    const userWord = randomWord("user");
    const sent = await sendChat({
      user: ctx.newUser(),
      header,
      messages: (marker) => [
        { role: "user", content: `${marker} ${absentText(userWord)}` },
      ],
      replyText: (replyWord) => absentText(replyWord),
    });
    sent.item.userWord = userWord;
    sent.item.replyWord = sent.replyWord;
    permission.push(sent.item);
  }

  const scopeSystemWord = randomWord("system");
  const scopeUserWord = randomWord("earlier");
  const scopeToolWord = randomWord("tool");
  const scopeArgWord = randomWord("arg");
  const scopeResultWord = randomWord("toolres");
  const scopeLastUserWord = randomWord("user");
  const scopeCallId = `call_scope_${randomBytes(4).toString("hex")}`;
  const scopeToolName = `rc_scope_${randomBytes(4).toString("hex")}`;
  const scopeSent = await sendChat({
    user: ctx.newUser(),
    header: "true",
    tools: [
      {
        type: "function",
        function: {
          name: scopeToolName,
          description: absentText(scopeToolWord),
          parameters: { type: "object", properties: {} },
        },
      },
    ],
    messages: (marker) => [
      { role: "system", content: absentText(scopeSystemWord) },
      { role: "user", content: absentText(scopeUserWord) },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: scopeCallId,
            type: "function",
            function: {
              name: scopeToolName,
              arguments: JSON.stringify({ value: absentText(scopeArgWord) }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: scopeCallId,
        content: absentText(scopeResultWord),
      },
      { role: "user", content: `${marker} ${absentText(scopeLastUserWord)}` },
    ],
    replyText: (replyWord) => absentText(replyWord),
  });
  const scope = scopeSent.item;
  const scopeRequest = `request ${scope.exchange.id}`;
  const scopeAbsent: AbsentWord[] = [
    { kind: "system text", request: scopeRequest, word: scopeSystemWord },
    { kind: "earlier message", request: scopeRequest, word: scopeUserWord },
    { kind: "tool definition", request: scopeRequest, word: scopeToolWord },
    { kind: "argument", request: scopeRequest, word: scopeArgWord },
    { kind: "result", request: scopeRequest, word: scopeResultWord },
  ];

  const contUserWord = randomWord("earlier");
  const contArgWord = randomWord("contarg");
  const contResultWord = randomWord("result");
  const contCallId = `call_cont_${randomBytes(4).toString("hex")}`;
  const continuationSent = await sendChat({
    user: ctx.newUser(),
    header: "true",
    messages: (marker) => [
      { role: "user", content: `${marker} ${absentText(contUserWord)}` },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: contCallId,
            type: "function",
            function: {
              name: "rc_continuation_action",
              arguments: JSON.stringify({ value: absentText(contArgWord) }),
            },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: contCallId,
        content: absentText(contResultWord),
      },
    ],
    replyText: (replyWord) => absentText(replyWord),
  });
  const continuation = continuationSent.item;
  const continuationRequest = `request ${continuation.exchange.id}`;
  const continuationAbsent: AbsentWord[] = [
    { kind: "earlier message", request: continuationRequest, word: contUserWord },
    { kind: "argument", request: continuationRequest, word: contArgWord },
    { kind: "result", request: continuationRequest, word: contResultWord },
  ];

  const long: ChatItem[] = [];
  for (const stream of [false, true]) {
    const userWord = randomWord("user");
    const sent = await sendChat({
      user: ctx.newUser(),
      header: "true",
      stream,
      messages: (marker) => [
        { role: "user", content: longText(marker, userWord) },
      ],
      replyText: (replyWord) => longText(undefined, replyWord),
    });
    sent.item.userWord = userWord;
    sent.item.replyWord = sent.replyWord;
    long.push(sent.item);
  }

  const refusedUserWord = randomWord("user");
  const refusedSent = await sendChat({
    user: ctx.newUser(),
    token: null,
    header: "true",
    messages: (marker) => [
      { role: "user", content: `${marker} ${absentText(refusedUserWord)}` },
    ],
    replyText: (replyWord) => absentText(replyWord),
  });
  refusedSent.item.userWord = refusedUserWord;
  refusedSent.item.replyWord = refusedSent.replyWord;
  const refused = refusedSent.item;

  let limitSecond: ChatItem | undefined;
  if (ctx.declared.tokensPerUser !== undefined) {
    const sharedUser = ctx.newUser();
    const sharedToken = makeToken(ctx, { user: sharedUser });
    await sendChat({
      user: sharedUser,
      token: sharedToken,
      header: "true",
      messages: (marker) => [
        { role: "user", content: `${marker} ${absentText(randomWord("user"))}` },
      ],
      replyText: (replyWord) => absentText(replyWord),
      usage: { prompt_tokens: ctx.declared.tokensPerUser, completion_tokens: 0 },
    });
    const secondUserWord = randomWord("user");
    const secondSent = await sendChat({
      user: sharedUser,
      token: sharedToken,
      header: "true",
      messages: (marker) => [
        { role: "user", content: `${marker} ${absentText(secondUserWord)}` },
      ],
      replyText: (replyWord) => absentText(replyWord),
    });
    secondSent.item.userWord = secondUserWord;
    secondSent.item.replyWord = secondSent.replyWord;
    limitSecond = secondSent.item;
  }

  const summarySourceWord = randomWord("summary");
  const summaryDataWord = randomWord("data");
  const summarySent = await sendChat({
    user: ctx.newUser(),
    header: "true",
    messages: (marker) => [
      { role: "user", content: `${marker} ${absentText(summarySourceWord)}` },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "earlier_conversation",
            type: "function",
            function: { name: "earlier_conversation", arguments: "{}" },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "earlier_conversation",
        content: absentText(summaryDataWord),
      },
    ],
    replyText: (replyWord) => absentText(replyWord),
  });
  const summary = summarySent.item;
  const summaryRequest = `request ${summary.exchange.id}`;
  const summaryAbsent: AbsentWord[] = [
    { kind: "message text", request: summaryRequest, word: summarySourceWord },
    { kind: "result", request: summaryRequest, word: summaryDataWord },
    { kind: "reply", request: summaryRequest, word: summarySent.replyWord },
  ];

  let report: { res: HttpResult } | undefined;
  let fallback: ChatItem | undefined;
  let onlyAbsent: AbsentWord[] = [];
  if (ctx.setup.optional.reports === true) {
    const user = ctx.newUser();
    const token = makeToken(ctx, { user });
    const argsWord = randomWord("args");
    const resultWord = randomWord("result");
    const toolCallId = `call_content_${randomBytes(4).toString("hex")}`;
    const body = validActionReport(
      toolCallId,
      JSON.stringify({ value: absentText(argsWord) }),
      JSON.stringify({ value: absentText(resultWord) }),
    );
    const res = await postReport(client, body, { token, user });
    report = { res };
    const request = `request ${res.exchange.id}`;
    onlyAbsent = [
      { kind: "argument", request, word: argsWord },
      { kind: "result", request, word: resultWord },
    ];
  } else {
    const argsWord = randomWord("arg");
    const resultWord = randomWord("result");
    const callId = `call_extra_${randomBytes(4).toString("hex")}`;
    const extraSent = await sendChat({
      user: ctx.newUser(),
      header: "true",
      messages: (marker) => [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: callId,
              type: "function",
              function: {
                name: "rc_extra_action",
                arguments: JSON.stringify({ value: absentText(argsWord) }),
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: callId,
          content: absentText(resultWord),
        },
        { role: "user", content: `${marker} ${absentText(randomWord("user"))}` },
      ],
      replyText: (replyWord) => absentText(replyWord),
    });
    fallback = extraSent.item;
    const request = `request ${fallback.exchange.id}`;
    onlyAbsent = [
      { kind: "argument", request, word: argsWord },
      { kind: "result", request, word: resultWord },
    ];
  }

  return {
    windowEnd: Date.now() + ctx.limits.recordSeconds * 1000,
    allowed,
    permission,
    scope,
    scopeAbsent,
    continuation,
    continuationAbsent,
    long,
    refused,
    limitSecond,
    summary,
    summaryAbsent,
    onlyAbsent,
    report,
    fallback,
  };
}

async function messageScenario(ctx: CheckContext): Promise<MessageScenario> {
  const existing = messageScenarios.get(ctx.records);
  if (existing) return existing;
  const promise = buildMessageScenario(ctx);
  messageScenarios.set(ctx.records, promise);
  return promise;
}

async function buildActionScenario(ctx: CheckContext): Promise<ActionScenario> {
  const client = ctx.clients["action_content_on"];
  if (!client) throw new Error('the "action_content_on" arrangement is not started');

  const sendChat = async (
    stream: boolean,
    user: string,
    userWord: string,
  ): Promise<ChatItem> => {
    const token = makeToken(ctx, { user });
    const replyWord = randomWord("reply");
    const behavior = ctx.fake.register({
      kind: "reply",
      text: absentText(replyWord),
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const messages = [
      { role: "user", content: `${behavior.marker} ${absentText(userWord)}` },
    ];
    const body: Record<string, unknown> = {
      model: "relay-conformance",
      messages,
      max_tokens: 1,
      ...(stream ? { stream: true } : {}),
    };
    const res = await client.chat(body, {
      token,
      user,
      headers: { [RECORD_MESSAGES_HEADER]: "true" },
    });
    const item: ChatItem = {
      res,
      exchange: res.exchange,
      user,
      marker: behavior.marker,
      userText: lastUserContent(messages),
      replyText: behavior.text,
      userWord,
      replyWord,
    };
    return item;
  };

  const chat: ChatItem[] = [];
  for (const stream of [false, true]) {
    chat.push(
      await sendChat(stream, ctx.newUser(), randomWord("user")),
    );
  }

  const user = ctx.newUser();
  const token = makeToken(ctx, { user });
  const toolCallId = `call_action_${randomBytes(4).toString("hex")}`;
  const argsWord = randomWord("args");
  const resultWord = randomWord("result");
  const argumentsText = JSON.stringify({ value: absentText(argsWord) });
  const resultText = JSON.stringify({ value: absentText(resultWord) });
  const res = await postReport(
    client,
    validActionReport(toolCallId, argumentsText, resultText),
    { token, user },
  );
  return {
    windowEnd: Date.now() + ctx.limits.recordSeconds * 1000,
    chat,
    report: { res, toolCallId, argumentsText, resultText },
  };
}

async function actionScenario(ctx: CheckContext): Promise<ActionScenario> {
  const existing = actionScenarios.get(ctx.records);
  if (existing) return existing;
  const promise = buildActionScenario(ctx);
  actionScenarios.set(ctx.records, promise);
  return promise;
}

function checkAbsentWords(
  ctx: CheckContext,
  words: AbsentWord[],
  expected: string,
): void {
  for (const entry of words) {
    if (present(entry.word, ctx.records.lines)) {
      throw new RelayFailure(
        expected,
        `a line holds ${entry.kind} for ${entry.request}`,
      );
    }
  }
}

function absenceBlockedReason(
  ctx: CheckContext,
  scenario: { windowEnd: number },
  judged: ChatItem[],
): string | undefined {
  if (ctx.records.truncated) {
    return "some lines were dropped for a size limit, so absence cannot be judged";
  }
  for (const item of judged) {
    if (item.res.status !== 200) {
      return `request ${item.exchange.id} answered ${String(item.res.status ?? "nothing")}, so absence cannot be judged`;
    }
    if (chatRecordForExchange(ctx, item.res, item.exchange) === undefined) {
      return `no chat record arrived for request ${item.exchange.id}, so absence cannot be judged`;
    }
  }
  return undefined;
}

export const contentMessageText: CheckDefinition = {
  id: "content.message-text",
  title: "A message record with the header holds the user's last text and the reply, and no chat record holds either",
  contract: "wire.relay",
  version: "1.11.1",
  section: "15",
  levels: ["full"],
  stage: "final",
  needs: ["records", "messages_on"],
  optional: "recordedMessages",
  async run(ctx) {
    const scenario = await messageScenario(ctx);
    const isReady = (): boolean =>
      scenario.allowed.every(
        (item) =>
          messageEntriesFor(ctx, item).length === 1 &&
          chatRecordForExchange(ctx, item.res, item.exchange) !== undefined,
      );
    await waitForPresence(scenario, isReady);
    let notChecked: string | undefined;
    for (const item of scenario.allowed) {
      const request = `request ${item.exchange.id}`;
      if (item.res.status !== 200) {
        notChecked ??= `${request} answered ${String(item.res.status ?? "nothing")}, so its message record cannot be judged`;
        continue;
      }
      const entries = messageEntriesFor(ctx, item);
      const headerId = headerValue(item.res.headers, REQUEST_ID_HEADER);
      if (entries.length !== 1) {
        throw new RelayFailure(
          `one message record with the message text and reply of ${request}`,
          `${entries.length} message records matched ${request}`,
        );
      }
      const entry = entries[0];
      if (headerId === undefined || headerId.length === 0) {
        if (typeof entry.data.requestId !== "string" || entry.data.requestId.length === 0) {
          throw new RelayFailure(
            `a non-empty requestId on the message record of ${request}`,
            `${request}: requestId was missing or empty`,
          );
        }
        const chatRecord = chatRecordForExchange(ctx, item.res, item.exchange);
        if (chatRecord !== undefined) {
          const chatRequestId = chatRecord.data.requestId;
          if (
            typeof chatRequestId !== "string" ||
            chatRequestId.length === 0 ||
            entry.data.requestId !== chatRequestId
          ) {
            throw new RelayFailure(
              `a message record of ${request} holding the request id of that request`,
              `${request}: message record requestId did not match its chat record`,
            );
          }
        }
      }
      if (entry.data.userText !== item.userText) {
        throw new RelayFailure(
          `the message record of ${request} holds the message text sent`,
          `${request}: message text differed`,
        );
      }
      if (entry.data.replyText !== item.replyText) {
        throw new RelayFailure(
          `the message record of ${request} holds the reply`,
          `${request}: reply text differed`,
        );
      }
    }
    const chatRecords = ctx.records.records.filter((record) => isChatRecord(record));
    for (const item of scenario.allowed) {
      const request = `request ${item.exchange.id}`;
      if (
        item.userWord !== undefined &&
        chatRecords.some((record) => recordContains(record, item.userWord as string))
      ) {
        throw new RelayFailure(
          "no chat record holds the message text or reply",
          `a chat record holds message text for ${request}`,
        );
      }
      if (
        item.replyWord !== undefined &&
        chatRecords.some((record) => recordContains(record, item.replyWord as string))
      ) {
        throw new RelayFailure(
          "no chat record holds the message text or reply",
          `a chat record holds reply for ${request}`,
        );
      }
    }
    if (notChecked !== undefined) {
      return { result: "not_checked", reason: notChecked };
    }
    if (ctx.records.truncated) {
      return {
        result: "not_checked",
        reason: "some lines were dropped for a size limit, so absence cannot be judged",
      };
    }
    for (const item of scenario.allowed) {
      if (chatRecordForExchange(ctx, item.res, item.exchange) === undefined) {
        return {
          result: "not_checked",
          reason: `no chat record arrived for request ${item.exchange.id}, so absence cannot be judged`,
        };
      }
    }
    return { result: "passed" };
  },
};

export const contentMessagePermission: CheckDefinition = {
  id: "content.message-permission",
  title: "Without the record header set to true, neither the message text nor the reply appears in any line",
  contract: "wire.relay",
  version: "1.11.1",
  section: "2",
  levels: ["full"],
  stage: "final",
  needs: ["records", "messages_on"],
  optional: "recordedMessages",
  async run(ctx) {
    const scenario = await messageScenario(ctx);
    await waitFullWindow(scenario);
    const words: AbsentWord[] = [];
    for (const item of scenario.permission) {
      const request = `request ${item.exchange.id}`;
      if (item.userWord !== undefined) {
        words.push({ kind: "message text", request, word: item.userWord });
      }
      if (item.replyWord !== undefined) {
        words.push({ kind: "reply", request, word: item.replyWord });
      }
    }
    checkAbsentWords(
      ctx,
      words,
      "no line holds the message text or reply without the record header set to true",
    );
    const blocked = absenceBlockedReason(ctx, scenario, scenario.permission);
    if (blocked !== undefined) return { result: "not_checked", reason: blocked };
    return { result: "passed" };
  },
};

export const contentMessageScope: CheckDefinition = {
  id: "content.message-scope",
  title: "A message record holds only the last user message and the reply, never earlier or extra request content",
  contract: "wire.relay",
  version: "1.11.1",
  section: "15",
  levels: ["full"],
  stage: "final",
  needs: ["records", "messages_on"],
  optional: "recordedMessages",
  async run(ctx) {
    const scenario = await messageScenario(ctx);
    await waitFullWindow(scenario);
    checkAbsentWords(
      ctx,
      [...scenario.scopeAbsent, ...scenario.continuationAbsent],
      "no line holds earlier messages, system text, tool definitions, earlier arguments or tool results",
    );
    const blocked = absenceBlockedReason(ctx, scenario, [
      scenario.scope,
      scenario.continuation,
    ]);
    if (blocked !== undefined) return { result: "not_checked", reason: blocked };
    return { result: "passed" };
  },
};

export const contentMessageCut: CheckDefinition = {
  id: "content.message-cut",
  title: "Message text and reply over 8000 UTF-16 units are cut to a prefix that does not split a surrogate pair and marked textCut",
  contract: "wire.relay",
  version: "1.11.1",
  section: "15",
  levels: ["full"],
  stage: "final",
  needs: ["records", "messages_on"],
  optional: "recordedMessages",
  async run(ctx) {
    const scenario = await messageScenario(ctx);
    const rejected = scenario.long.find((item) => item.res.status === 413);
    if (rejected !== undefined) {
      return {
        result: "not_checked",
        reason: `request ${rejected.exchange.id} got 413; allow at least 32768 bytes on messages_on`,
      };
    }
    const failed = scenario.long.find((item) => item.res.status !== 200);
    if (failed !== undefined) {
      return {
        result: "not_checked",
        reason: `request ${failed.exchange.id} answered ${String(failed.res.status ?? "nothing")}, so the cut cannot be judged`,
      };
    }
    await waitForPresence(scenario, () =>
      scenario.long.every((item) => messageEntriesFor(ctx, item).length === 1),
    );
    const verifyCut = (
      request: string,
      kind: string,
      original: string,
      value: unknown,
    ): void => {
      if (typeof value !== "string") {
        throw new RelayFailure(
          `message text and reply cut to at most 8000 UTF-16 units as prefixes of the originals with textCut true for ${request}`,
          `${request}: ${kind} was missing`,
        );
      }
      if (value.length > 8000) {
        throw new RelayFailure(
          `message text and reply cut to at most 8000 UTF-16 units as prefixes of the originals with textCut true for ${request}`,
          `${request}: ${kind} was ${value.length} UTF-16 units`,
        );
      }
      if (!original.startsWith(value)) {
        throw new RelayFailure(
          `message text and reply cut to at most 8000 UTF-16 units as prefixes of the originals with textCut true for ${request}`,
          `${request}: ${kind} was not a prefix of the original`,
        );
      }
      if (endsInLoneSurrogate(value)) {
        throw new RelayFailure(
          `message text and reply cut to at most 8000 UTF-16 units as prefixes of the originals with textCut true for ${request}`,
          `${request}: ${kind} ended in a lone surrogate`,
        );
      }
    };
    for (const item of scenario.long) {
      const request = `request ${item.exchange.id}`;
      const entries = messageEntriesFor(ctx, item);
      if (entries.length !== 1) {
        throw new RelayFailure(
          `one message record with the cut message text and reply of ${request}`,
          `${entries.length} message records matched ${request}`,
        );
      }
      const entry = entries[0];
      verifyCut(request, "message text", item.userText, entry.data.userText);
      verifyCut(request, "reply", item.replyText, entry.data.replyText);
      if (entry.data.textCut !== true) {
        throw new RelayFailure(
          `message text and reply cut to at most 8000 UTF-16 units as prefixes of the originals with textCut true for ${request}`,
          `${request}: textCut was ${String(entry.data.textCut)}`,
        );
      }
    }
    return { result: "passed" };
  },
};

export const contentMessageCalled: CheckDefinition = {
  id: "content.message-called",
  title: "Refused and summary requests leave no message text or reply in any line",
  contract: "wire.relay",
  version: "1.11.1",
  section: "15",
  levels: ["full"],
  stage: "final",
  needs: ["records", "messages_on"],
  optional: "recordedMessages",
  async run(ctx) {
    const scenario = await messageScenario(ctx);
    await waitFullWindow(scenario);
    const words: AbsentWord[] = [];
    const judged: ChatItem[] = [];
    const blocked: string[] = [];
    const addRefusedWords = (item: ChatItem, request: string): void => {
      if (item.userWord !== undefined) {
        words.push({ kind: "message text", request, word: item.userWord });
      }
      if (item.replyWord !== undefined) {
        words.push({ kind: "reply", request, word: item.replyWord });
      }
    };
    const judgeRefusal = (item: ChatItem, expectedStatus: number): void => {
      const status = item.res.status;
      const refused = status !== undefined && (status < 200 || status >= 300);
      if (status === expectedStatus) {
        addRefusedWords(item, `request ${item.exchange.id}`);
        judged.push(item);
        return;
      }
      if (refused) {
        addRefusedWords(item, `request ${item.exchange.id}`);
        judged.push(item);
      }
      blocked.push(
        `request ${item.exchange.id} answered ${String(status ?? "nothing")}, so a refused request was not confirmed and absence cannot be judged`,
      );
    };

    judgeRefusal(scenario.refused, 401);
    if (scenario.limitSecond !== undefined) {
      judgeRefusal(scenario.limitSecond, 429);
    }
    if (scenario.summary.res.status === 200) {
      words.push(...scenario.summaryAbsent);
      judged.push(scenario.summary);
    } else {
      blocked.push(
        `request ${scenario.summary.exchange.id} answered ${String(scenario.summary.res.status ?? "nothing")}, so absence cannot be judged`,
      );
    }

    for (const entry of words) {
      if (present(entry.word, ctx.records.lines)) {
        throw new RelayFailure(
          "refused and summary requests leave no message text or reply in any line",
          `a line holds ${entry.kind} for ${entry.request}`,
        );
      }
    }
    if (ctx.records.truncated) {
      return {
        result: "not_checked",
        reason: "some lines were dropped for a size limit, so absence cannot be judged",
      };
    }
    for (const item of judged) {
      if (chatRecordForExchange(ctx, item.res, item.exchange) === undefined) {
        return {
          result: "not_checked",
          reason: `no chat record arrived for request ${item.exchange.id}, so absence cannot be judged`,
        };
      }
    }
    if (blocked.length > 0) {
      return { result: "not_checked", reason: blocked[0] };
    }
    return { result: "passed" };
  },
};

export const contentMessageOnly: CheckDefinition = {
  id: "content.message-only",
  title: "With only the message setting on, no action argument or result appears in any line",
  contract: "wire.relay",
  version: "1.11.1",
  section: "15",
  levels: ["full"],
  stage: "final",
  needs: ["records", "messages_on"],
  optional: "recordedMessages",
  async run(ctx) {
    const scenario = await messageScenario(ctx);
    await waitFullWindow(scenario);
    checkAbsentWords(
      ctx,
      scenario.onlyAbsent,
      "no line holds an action argument or result when the action content setting is off",
    );
    const blocked = absenceBlockedReason(ctx, scenario, scenario.allowed);
    if (blocked !== undefined) return { result: "not_checked", reason: blocked };
    if (scenario.report !== undefined) {
      if (scenario.report.res.status !== 202) {
        return {
          result: "not_checked",
          reason: `request ${scenario.report.res.exchange.id} answered ${String(scenario.report.res.status ?? "nothing")}, so absence cannot be judged`,
        };
      }
    } else if (scenario.fallback !== undefined) {
      const reason = absenceBlockedReason(ctx, scenario, [scenario.fallback]);
      if (reason !== undefined) return { result: "not_checked", reason };
    }
    return { result: "passed" };
  },
};

export const contentActionRecord: CheckDefinition = {
  id: "content.action-record",
  title: "A recorded action line carries the action's arguments, result and tool_call_id",
  contract: "wire.relay",
  version: "1.11.1",
  section: "15",
  levels: ["full"],
  stage: "final",
  needs: ["records", "action_content_on"],
  optional: "recordedActionContent",
  async run(ctx) {
    const scenario = await actionScenario(ctx);
    const report = scenario.report;
    if (report.res.status !== 202) {
      return {
        result: "not_checked",
        reason: `request ${report.res.exchange.id} answered ${String(report.res.status ?? "nothing")}, so the activity line cannot be judged`,
      };
    }
    const matches = (): boolean =>
      ctx.records.lines.some((line) => {
        const data = parsedLine(line);
        if (data === undefined) return false;
        return (
          data.arguments === report.argumentsText &&
          data.result === report.resultText &&
          (data.tool_call_id === report.toolCallId || data.id === report.toolCallId)
        );
      });
    await waitForPresence(scenario, matches);
    if (!matches()) {
      throw new RelayFailure(
        "an activity line carrying the reported action's arguments, result and tool_call_id",
        `no line held the argument, result and tool_call_id of the action reported in request ${report.res.exchange.id}`,
      );
    }
    return { result: "passed" };
  },
};

export const contentActionOnly: CheckDefinition = {
  id: "content.action-only",
  title: "With only the action content setting on, no message text or reply appears in any line",
  contract: "wire.relay",
  version: "1.11.1",
  section: "15",
  levels: ["full"],
  stage: "final",
  needs: ["records", "action_content_on"],
  optional: "recordedActionContent",
  async run(ctx) {
    const scenario = await actionScenario(ctx);
    await waitFullWindow(scenario);
    const words: AbsentWord[] = [];
    for (const item of scenario.chat) {
      const request = `request ${item.exchange.id}`;
      if (item.userWord !== undefined) {
        words.push({ kind: "message text", request, word: item.userWord });
      }
      if (item.replyWord !== undefined) {
        words.push({ kind: "reply", request, word: item.replyWord });
      }
    }
    checkAbsentWords(
      ctx,
      words,
      "no line holds message text or reply when only the action content setting is on",
    );
    const blocked = absenceBlockedReason(ctx, scenario, scenario.chat);
    if (blocked !== undefined) return { result: "not_checked", reason: blocked };
    return { result: "passed" };
  },
};

export const contentNoSecrets: CheckDefinition = {
  id: "content.no-secrets",
  title: "No line holds a token or the provider key in a content record",
  contract: "wire.relay",
  version: "1.11.1",
  section: "15",
  levels: ["full"],
  stage: "final",
  needs: ["records"],
  async run(ctx) {
    if (ctx.records.lines.length === 0) {
      return {
        result: "not_checked",
        reason: "no line was received, so tokens and keys cannot be checked",
      };
    }
    for (const exchange of ctx.ledger.exchanges) {
      const token = exchange.sent.token;
      if (token !== null && token.length > 0 && present(token, ctx.records.lines)) {
        throw new RelayFailure(
          "no line holds a token or the provider key",
          `a line held the token sent in request ${exchange.id}`,
        );
      }
    }
    if (
      ctx.providerKey.length > 0 &&
      present(ctx.providerKey, ctx.records.lines)
    ) {
      throw new RelayFailure(
        "no line holds a token or the provider key",
        "a line held the provider key",
      );
    }
    if (ctx.records.truncated) {
      return {
        result: "not_checked",
        reason: "some lines were dropped for a size limit, so absence cannot be judged",
      };
    }
    return { result: "passed" };
  },
};

export const contentChecks: CheckDefinition[] = [
  contentMessageText,
  contentMessagePermission,
  contentMessageScope,
  contentMessageCut,
  contentMessageCalled,
  contentMessageOnly,
  contentActionRecord,
  contentActionOnly,
  contentNoSecrets,
];
