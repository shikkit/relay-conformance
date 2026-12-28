import { RelayFailure, type CheckDefinition } from "./list.ts";
import {
  chatBody,
  checkNoCall,
  checkRefusal,
  describeResponse,
  errorCodeOf,
  makeToken,
  registerReply,
} from "./common.ts";
import type { HttpResult } from "../http/client.ts";

export const limitsRequestSize: CheckDefinition = {
  id: "limits.request-size",
  title: "A complete request larger than the declared limit gets 413 request_too_large",
  contract: "wire.relay",
  version: "1.11.1",
  section: "4",
  levels: ["full"],
  stage: "parallel",
  needs: ["maxRequestBytes"],
  async run(ctx) {
    const limit = ctx.declared.maxRequestBytes ?? 0;
    const behavior = registerReply(ctx);
    const body = chatBody(behavior.marker, {
      messages: [
        {
          role: "user",
          content: `${behavior.marker} ${"x".repeat(limit + 256)}`,
        },
      ],
    });
    const token = makeToken(ctx);
    const res = await ctx.client.chat(body, {
      token,
      user: ctx.user,
      chunked: true,
    });
    checkRefusal(ctx, res, 413, "request_too_large", behavior.marker);
    return { result: "passed" };
  },
};

export const limitsRefuseBeforeBodySize: CheckDefinition = {
  id: "limits.refuse-before-body-size",
  title: "A declared oversized body is refused with 413 before the whole body is read",
  contract: "wire.relay",
  version: "1.11.1",
  section: "4",
  levels: ["full"],
  stage: "parallel",
  needs: ["maxRequestBytes"],
  async run(ctx) {
    const limit = ctx.declared.maxRequestBytes ?? 0;
    const tolerance = ctx.limits.toleranceSeconds;
    const token = makeToken(ctx);
    const res = await ctx.client.probeBody({
      method: "POST",
      path: "/chat/completions",
      token,
      user: ctx.user,
      chat: true,
      headers: { "Content-Type": "application/json" },
      body: "x".repeat(limit * 4),
      deadlineMs: tolerance * 1000,
    });
    if (res.status === undefined || res.timedOut) {
      throw new RelayFailure(
        `413 request_too_large within ${tolerance} s before the rest`,
        res.timedOut ? `no answer within ${tolerance} s` : describeResponse(res),
      );
    }
    checkRefusal(ctx, res, 413, "request_too_large");
    return { result: "passed" };
  },
};

function acceptedCodes(res: HttpResult): boolean {
  if (res.status === 401) return errorCodeOf(res.body) === "unauthenticated";
  if (res.status === 413) return errorCodeOf(res.body) === "request_too_large";
  return false;
}

export const limitsRefuseBeforeBodyAuth: CheckDefinition = {
  id: "limits.refuse-before-body-auth",
  title: "A request without a token is refused before the body is read",
  contract: "wire.relay",
  version: "1.11.1",
  section: "4",
  levels: ["full"],
  stage: "parallel",
  async run(ctx) {
    const tolerance = ctx.limits.toleranceSeconds;
    const halfLimit =
      ctx.declared.maxRequestBytes !== undefined
        ? Math.max(1, Math.floor(ctx.declared.maxRequestBytes / 2))
        : 200;
    const firstSize = halfLimit < 200 ? halfLimit : 200;
    const first = await ctx.client.probeBody({
      method: "POST",
      path: "/chat/completions",
      chat: true,
      headers: { "Content-Type": "application/json" },
      body: "x".repeat(firstSize),
      deadlineMs: tolerance * 1000,
    });
    if (first.status === undefined || first.timedOut) {
      throw new RelayFailure(
        `401 unauthenticated within ${tolerance} s before the rest`,
        first.timedOut ? `no answer within ${tolerance} s` : describeResponse(first),
      );
    }
    if (first.status !== 401 || errorCodeOf(first.body) !== "unauthenticated") {
      throw new RelayFailure(
        `401 unauthenticated within ${tolerance} s before the rest`,
        describeResponse(first),
      );
    }

    const expectedSecond = `401 unauthenticated or 413 request_too_large within ${tolerance} s before the rest`;
    const huge =
      ctx.declared.maxRequestBytes !== undefined
        ? ctx.declared.maxRequestBytes * 4
        : 8 * 1024 * 1024;
    const second = await ctx.client.probeBody({
      method: "POST",
      path: "/chat/completions",
      chat: true,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(huge),
      },
      body: "x",
      deadlineMs: tolerance * 1000,
    });
    if (second.status === undefined || second.timedOut) {
      throw new RelayFailure(
        expectedSecond,
        second.timedOut ? `no answer within ${tolerance} s` : describeResponse(second),
      );
    }
    if (!acceptedCodes(second)) {
      throw new RelayFailure(expectedSecond, describeResponse(second));
    }
    return { result: "passed" };
  },
};

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function headerValue(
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

function toolBody(marker: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return chatBody(marker, {
    messages: [
      { role: "user", content: marker },
      { role: "tool", tool_call_id: "call_rc_grace", content: "result" },
    ],
    ...extra,
  });
}

function expectStatus(
  res: HttpResult,
  status: number,
  label: string,
): void {
  if (res.status !== status) {
    throw new RelayFailure(`${label}: ${status}`, describeResponse(res));
  }
}

export const limitsPerUser: CheckDefinition = {
  id: "limits.per-user",
  title: "A per-user limit refuses the next request with usage_limit_reached, reset_at and Retry-After",
  contract: "wire.relay",
  version: "1.11.1",
  section: "7",
  levels: ["full"],
  stage: "parallel",
  needs: ["tokensPerUser"],
  async run(ctx) {
    const limit = ctx.declared.tokensPerUser ?? 0;
    const user1 = ctx.user;
    const token1 = makeToken(ctx, { user: user1 });
    const bigUsage = { prompt_tokens: limit, completion_tokens: limit };

    const jsonBehavior = ctx.fake.register({
      kind: "reply",
      text: "big usage",
      usage: bigUsage,
    });
    const jsonRes = await ctx.client.chat(
      chatBody(jsonBehavior.marker, { max_tokens: 40 }),
      { token: token1, user: user1 },
    );
    expectStatus(jsonRes, 200, "a big-usage non-streamed request finishes complete");

    const user2 = ctx.newUser();
    const token2 = makeToken(ctx, { user: user2 });
    const streamBehavior = ctx.fake.register({
      kind: "reply",
      pieces: ["big usage ", "stream"],
      usage: bigUsage,
    });
    const streamRes = await ctx.client.chat(
      chatBody(streamBehavior.marker, { max_tokens: 40, stream: true }),
      { token: token2, user: user2 },
    );
    expectStatus(streamRes, 200, "a big-usage streamed request finishes complete");
    const lastFrame = streamRes.frames[streamRes.frames.length - 1];
    if (!lastFrame || lastFrame.data.trim() !== "[DONE]") {
      throw new RelayFailure(
        "a big-usage streamed request finishes complete with [DONE]",
        lastFrame ? `the last frame was ${lastFrame.data.slice(0, 80)}` : "no stream frames",
      );
    }

    const refusedBehavior = registerReply(ctx);
    const refused = await ctx.client.chat(
      chatBody(refusedBehavior.marker, { max_tokens: 40 }),
      { token: token1, user: user1 },
    );
    const expected =
      "429 usage_limit_reached with future UTC reset_at and whole-second Retry-After matching reset_at within 5 s, no provider call";
    if (refused.status !== 429 || errorCodeOf(refused.body) !== "usage_limit_reached") {
      throw new RelayFailure(expected, describeResponse(refused));
    }
    checkNoCall(ctx, refusedBehavior.marker);
    let parsed: unknown;
    try {
      parsed = JSON.parse(refused.body);
    } catch {
      throw new RelayFailure(expected, "the refusal body is not JSON");
    }
    const errorObj =
      typeof parsed === "object" && parsed !== null
        ? (parsed as { error?: unknown }).error
        : undefined;
    const resetAt =
      typeof errorObj === "object" && errorObj !== null
        ? (errorObj as { reset_at?: unknown }).reset_at
        : undefined;
    const retryRaw = headerValue(refused.headers, "Retry-After");
    if (typeof resetAt !== "string" || !/(Z|\+00:00)$/.test(resetAt)) {
      throw new RelayFailure(expected, `reset_at was ${String(resetAt)}`);
    }
    const resetMs = Date.parse(resetAt);
    const nowMs = Date.now();
    if (!Number.isFinite(resetMs) || resetMs <= nowMs) {
      throw new RelayFailure(expected, `reset_at ${resetAt} is not in the future`);
    }
    if (retryRaw === undefined || !/^\d+$/.test(retryRaw.trim())) {
      throw new RelayFailure(expected, `Retry-After was ${String(retryRaw)}`);
    }
    const retry = Number(retryRaw.trim());
    if (!(retry > 0)) {
      throw new RelayFailure(expected, `Retry-After was ${retryRaw}`);
    }
    if (Math.abs(nowMs / 1000 + retry - resetMs / 1000) > 5) {
      throw new RelayFailure(
        expected,
        `now + Retry-After (${nowMs / 1000 + retry}) differs from reset_at (${resetMs / 1000}) by more than 5 s`,
      );
    }
    const calls = ctx.fake.calls.filter(
      (call) => call.marker === refusedBehavior.marker,
    );
    if (calls.length > 0) {
      throw new RelayFailure(expected, "the refused request made a provider call");
    }

    const user3 = ctx.newUser();
    const token3 = makeToken(ctx, { user: user3 });
    const otherBehavior = registerReply(ctx);
    const otherRes = await ctx.client.chat(
      chatBody(otherBehavior.marker, { max_tokens: 40 }),
      { token: token3, user: user3 },
    );
    expectStatus(otherRes, 200, "another user's request after the limit is 200");
    return { result: "passed" };
  },
};

export const limitsConcurrency: CheckDefinition = {
  id: "limits.concurrency",
  title: "A request above the concurrency limit gets 429 too_many_requests with Retry-After",
  contract: "wire.relay",
  version: "1.11.1",
  section: "7",
  levels: ["full"],
  stage: "parallel",
  needs: ["requestsAtOnce"],
  async run(ctx) {
    const count = Math.max(1, Math.floor(ctx.declared.requestsAtOnce ?? 1));
    const user = ctx.user;
    const token = makeToken(ctx, { user });
    const holds = Array.from({ length: count }, () =>
      ctx.fake.register({ kind: "hold", text: "hold concurrency" }),
    );
    const pending = holds.map((behavior) =>
      ctx.client.chat(chatBody(behavior.marker, { max_tokens: 42, stream: true }), {
        token,
        user,
      }),
    );
    try {
      const deadline = Date.now() + ctx.limits.toleranceSeconds * 1000 + 2000;
      while (
        !holds.every((behavior) => ctx.fake.getCall(behavior.marker) !== undefined) &&
        Date.now() < deadline
      ) {
        await sleep(20);
      }
      if (!holds.every((behavior) => ctx.fake.getCall(behavior.marker) !== undefined)) {
        throw new RelayFailure(
          "the fake provider receives all held streams",
          "not every held stream reached the provider",
        );
      }
      const extraBehavior = registerReply(ctx);
      const extra = await ctx.client.chat(
        chatBody(extraBehavior.marker, { max_tokens: 42 }),
        { token, user },
      );
      const expected =
        "429 too_many_requests with a whole-second Retry-After above 0 and no provider call";
      if (extra.status !== 429 || errorCodeOf(extra.body) !== "too_many_requests") {
        throw new RelayFailure(expected, describeResponse(extra));
      }
      if (ctx.fake.getCall(extraBehavior.marker) !== undefined) {
        throw new RelayFailure(expected, "the refused request made a provider call");
      }
      const retryRaw = headerValue(extra.headers, "Retry-After");
      if (
        retryRaw === undefined ||
        !/^\d+$/.test(retryRaw.trim()) ||
        !(Number(retryRaw.trim()) > 0)
      ) {
        throw new RelayFailure(expected, `Retry-After was ${String(retryRaw)}`);
      }
    } finally {
      for (const behavior of holds) ctx.fake.release(behavior.marker);
      await Promise.allSettled(pending);
    }
    return { result: "passed" };
  },
};

export const limitsKillSwitch: CheckDefinition = {
  id: "limits.kill-switch",
  title: "While the kill switch is active, a chat request gets 503 assistant_disabled with no provider call",
  contract: "wire.relay",
  version: "1.11.1",
  section: "7",
  levels: ["full"],
  stage: "parallel",
  needs: ["switched_off"],
  async run(ctx) {
    const client = ctx.clients["switched_off"];
    if (!client) throw new Error('the "switched_off" arrangement is not started');
    const behavior = registerReply(ctx);
    const token = makeToken(ctx);
    const res = await client.chat(chatBody(behavior.marker, { max_tokens: 43 }), {
      token,
      user: ctx.user,
    });
    checkRefusal(ctx, res, 503, "assistant_disabled", behavior.marker);
    return { result: "passed" };
  },
};

export const limitsAdmittedUsers: CheckDefinition = {
  id: "limits.admitted-users",
  title: "Only listed users are admitted; another user gets 503 assistant_disabled with no provider call",
  contract: "wire.relay",
  version: "1.11.1",
  section: "7",
  levels: ["full"],
  stage: "parallel",
  optional: "admittedUsers",
  needs: ["admitted_users"],
  async run(ctx) {
    const client = ctx.clients["admitted_users"];
    if (!client) throw new Error('the "admitted_users" arrangement is not started');
    const admittedToken = makeToken(ctx, { user: ctx.admittedUser });
    const admittedBehavior = registerReply(ctx);
    const admittedRes = await client.chat(
      chatBody(admittedBehavior.marker, { max_tokens: 44 }),
      { token: admittedToken, user: ctx.admittedUser },
    );
    expectStatus(admittedRes, 200, "a listed user gets 200");

    const otherUser = ctx.newUser();
    const otherToken = makeToken(ctx, { user: otherUser });
    const otherBehavior = registerReply(ctx);
    const otherRes = await client.chat(
      chatBody(otherBehavior.marker, { max_tokens: 44 }),
      { token: otherToken, user: otherUser },
    );
    checkRefusal(ctx, otherRes, 503, "assistant_disabled", otherBehavior.marker);
    return { result: "passed" };
  },
};

export const limitsTenant: CheckDefinition = {
  id: "limits.tenant",
  title: "A tenant at its limit gets 429 tenant_limit_reached with no provider call",
  contract: "wire.relay",
  version: "1.11.1",
  section: "4",
  levels: ["full"],
  stage: "parallel",
  optional: "tenantLimits",
  needs: ["tenant_at_limit"],
  async run(ctx) {
    const client = ctx.clients["tenant_at_limit"];
    if (!client) throw new Error('the "tenant_at_limit" arrangement is not started');
    const behavior = registerReply(ctx);
    const token = makeToken(ctx);
    const res = await client.chat(chatBody(behavior.marker, { max_tokens: 45 }), {
      token,
      user: ctx.user,
    });
    checkRefusal(ctx, res, 429, "tenant_limit_reached", behavior.marker);
    return { result: "passed" };
  },
};

export const limitsTurnGrace: CheckDefinition = {
  id: "limits.turn-grace",
  title: "Turn grace admits a bounded number of tool results within its seconds and is renewed by a new user message",
  contract: "wire.relay",
  version: "1.11.1",
  section: "7",
  levels: ["full"],
  stage: "parallel",
  optional: "turnGrace",
  needs: ["tokensPerUser", "turnGraceCalls", "turnGraceSeconds"],
  notOfferedNeeds: ["tokensPerUser"],
  async notOffered(ctx) {
    const limit = ctx.declared.tokensPerUser ?? 0;
    const user = ctx.user;
    const token = makeToken(ctx, { user });
    const big = ctx.fake.register({
      kind: "reply",
      text: "big usage",
      usage: { prompt_tokens: limit, completion_tokens: limit },
    });
    const first = await ctx.client.chat(chatBody(big.marker, { max_tokens: 41 }), {
      token,
      user,
    });
    if (first.status !== 200) {
      return { offered: false, observed: describeResponse(first) };
    }
    const tool = registerReply(ctx);
    const res = await ctx.client.chat(toolBody(tool.marker, { max_tokens: 41 }), {
      token,
      user,
    });
    const refused =
      res.status === 429 && errorCodeOf(res.body) === "usage_limit_reached";
    return { offered: !refused, observed: describeResponse(res) };
  },
  async run(ctx) {
    const limit = ctx.declared.tokensPerUser ?? 0;
    const count = Math.max(0, Math.floor(ctx.declared.turnGraceCalls ?? 0));
    const graceSeconds = ctx.declared.turnGraceSeconds ?? 0;
    const tolerance = ctx.limits.toleranceSeconds;
    const user = ctx.user;
    const token = makeToken(ctx, { user });

    const firstBehavior = registerReply(ctx);
    const first = await ctx.client.chat(
      chatBody(firstBehavior.marker, { max_tokens: 41 }),
      { token, user },
    );
    expectStatus(first, 200, "the small first user message is admitted");

    for (let i = 0; i < Math.max(0, count - 1); i++) {
      const behavior = registerReply(ctx);
      const res = await ctx.client.chat(
        toolBody(behavior.marker, { max_tokens: 41 }),
        { token, user },
      );
      expectStatus(res, 200, `${count - 1} tool results under turn grace are admitted`);
    }

    const secondBehavior = ctx.fake.register({
      kind: "reply",
      text: "big usage",
      usage: { prompt_tokens: limit, completion_tokens: limit },
    });
    const second = await ctx.client.chat(
      chatBody(secondBehavior.marker, { max_tokens: 41 }),
      { token, user },
    );
    expectStatus(second, 200, "a second user message with big usage is admitted");

    for (let i = 0; i < count; i++) {
      const behavior = registerReply(ctx);
      const res = await ctx.client.chat(
        toolBody(behavior.marker, { max_tokens: 41 }),
        { token, user },
      );
      expectStatus(res, 200, `exactly ${count} tool results after the new user message pass`);
    }
    const extraBehavior = registerReply(ctx);
    const extra = await ctx.client.chat(
      toolBody(extraBehavior.marker, { max_tokens: 41 }),
      { token, user },
    );
    checkRefusal(ctx, extra, 429, "usage_limit_reached", extraBehavior.marker);

    const otherUser = ctx.newUser();
    const otherToken = makeToken(ctx, { user: otherUser });
    const otherBehavior = ctx.fake.register({
      kind: "reply",
      text: "big usage",
      usage: { prompt_tokens: limit, completion_tokens: limit },
    });
    const otherFirst = await ctx.client.chat(
      chatBody(otherBehavior.marker, { max_tokens: 41 }),
      { token: otherToken, user: otherUser },
    );
    expectStatus(otherFirst, 200, "another user's big-usage message is admitted");
    await sleep((graceSeconds + tolerance) * 1000);
    const lateBehavior = registerReply(ctx);
    const late = await ctx.client.chat(
      toolBody(lateBehavior.marker, { max_tokens: 41 }),
      { token: otherToken, user: otherUser },
    );
    checkRefusal(ctx, late, 429, "usage_limit_reached", lateBehavior.marker);
    return { result: "passed" };
  },
};

export const upstreamTimeout: CheckDefinition = {
  id: "upstream.timeout",
  title: "A provider timeout gives 503 within the provider timeout, closes the provider call and frees the slot",
  contract: "wire.relay",
  version: "1.11.1",
  section: "7",
  levels: ["full"],
  stage: "parallel",
  needs: ["providerTimeoutSeconds", "requestsAtOnce"],
  async run(ctx) {
    const timeout = ctx.declared.providerTimeoutSeconds ?? 0;
    const tolerance = ctx.limits.toleranceSeconds;
    const count = Math.max(1, Math.floor(ctx.declared.requestsAtOnce ?? 1));
    const user = ctx.user;
    const token = makeToken(ctx, { user });
    const deadlineMs = (timeout + tolerance) * 1000;
    const behaviors = Array.from({ length: count }, () =>
      ctx.fake.register({ kind: "never" }),
    );
    const results = await Promise.all(
      behaviors.map((behavior) =>
        ctx.client.chat(chatBody(behavior.marker, { max_tokens: 28 }), {
          token,
          user,
          deadlineMs,
        }),
      ),
    );
    for (let i = 0; i < results.length; i++) {
      const res = results[i];
      const expected = `503 within ${timeout} s plus ${tolerance} s tolerance`;
      if (res.status === undefined || res.timedOut) {
        throw new RelayFailure(
          expected,
          res.timedOut ? `no answer within ${timeout + tolerance} s` : describeResponse(res),
        );
      }
      if (res.status !== 503) {
        throw new RelayFailure(expected, describeResponse(res));
      }
    }
    const closeDeadline = Date.now() + Math.max(1000, tolerance * 1000);
    const allClosed = (): boolean =>
      behaviors.every((behavior) => {
        const call = ctx.fake.getCall(behavior.marker);
        return call !== undefined && call.closedByRelay !== null;
      });
    while (!allClosed() && Date.now() < closeDeadline) {
      await sleep(20);
    }
    for (const behavior of behaviors) {
      const call = ctx.fake.getCall(behavior.marker);
      if (!call) {
        throw new RelayFailure(
          "the provider call reaches the fake provider",
          "no provider call carried the marker",
        );
      }
      if (call.closedByRelay === null) {
        throw new RelayFailure("each timed-out provider call is closed", "a provider call stayed open");
      }
    }
    const nextBehavior = registerReply(ctx);
    const next = await ctx.client.chat(chatBody(nextBehavior.marker, { max_tokens: 28 }), {
      token,
      user,
    });
    if (next.status !== 200) {
      throw new RelayFailure(
        "200 for the next request of the same user after the timeout",
        describeResponse(next),
      );
    }
    return { result: "passed" };
  },
};
