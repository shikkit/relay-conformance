import { RelayFailure, type CheckContext, type CheckDefinition } from "./list.ts";
import {
  chatBody,
  checkRefusal,
  describeResponse,
  errorCodeOf,
  headerValue,
  isRecord,
  makeToken,
} from "./common.ts";
import type { HttpClient, HttpResult } from "../http/client.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getAllowances(
  client: HttpClient,
  options: { token?: string; user?: string } = {},
): Promise<HttpResult> {
  return client.request({
    method: "GET",
    path: "/allowances",
    token: options.token ?? null,
    user: options.user ?? null,
  });
}

async function notOfferedProbe(ctx: CheckContext) {
  const token = makeToken(ctx);
  const res = await getAllowances(ctx.client, { token, user: ctx.user });
  return { offered: res.status !== 404, observed: describeResponse(res) };
}

export const actionsOffList: CheckDefinition = {
  id: "actions-off.list",
  title: "The switched-off actions list answers 200 with actions_off text names and Cache-Control no-store",
  contract: "wire.relay",
  version: "1.11.1",
  section: "13",
  levels: ["full"],
  stage: "parallel",
  optional: "actionsOff",
  notOffered: notOfferedProbe,
  async run(ctx) {
    const token = makeToken(ctx);
    const res = await getAllowances(ctx.client, { token, user: ctx.user });
    if (res.status !== 200) {
      throw new RelayFailure("200 from GET /allowances", describeResponse(res));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      throw new RelayFailure("a JSON object with actions_off", "the body is not JSON");
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.actions_off)) {
      throw new RelayFailure(
        "a JSON object with an actions_off array",
        `the body was ${JSON.stringify(res.body.slice(0, 120))}`,
      );
    }
    if (!parsed.actions_off.every((item) => typeof item === "string")) {
      throw new RelayFailure(
        "actions_off is an array of text",
        `actions_off was ${JSON.stringify(parsed.actions_off)}`,
      );
    }
    const cache = headerValue(res.headers, "Cache-Control");
    if (cache === undefined || !cache.toLowerCase().includes("no-store")) {
      throw new RelayFailure(
        "Cache-Control contains no-store",
        `Cache-Control was ${String(cache)}`,
      );
    }
    return { result: "passed" };
  },
};

export const actionsOffToken: CheckDefinition = {
  id: "actions-off.token",
  title: "A switched-off actions read without a token gets 401 unauthenticated",
  contract: "wire.relay",
  version: "1.11.1",
  section: "13",
  levels: ["full"],
  stage: "parallel",
  optional: "actionsOff",
  notOffered: notOfferedProbe,
  async run(ctx) {
    const res = await getAllowances(ctx.client, { user: ctx.user });
    if (res.status !== 401 || errorCodeOf(res.body) !== "unauthenticated") {
      throw new RelayFailure(
        "401 unauthenticated for GET /allowances without a token",
        describeResponse(res),
      );
    }
    return { result: "passed" };
  },
};

export const actionsOffKillSwitch: CheckDefinition = {
  id: "actions-off.kill-switch",
  title: "While the kill switch is active, GET /allowances gets 503 assistant_disabled",
  contract: "wire.relay",
  version: "1.11.1",
  section: "13",
  levels: ["full"],
  stage: "parallel",
  optional: "actionsOff",
  needs: ["switched_off"],
  notOffered: notOfferedProbe,
  async run(ctx) {
    const client = ctx.clients["switched_off"];
    if (!client) throw new Error('the "switched_off" arrangement is not started');
    const token = makeToken(ctx);
    const res = await getAllowances(client, { token, user: ctx.user });
    checkRefusal(ctx, res, 503, "assistant_disabled");
    return { result: "passed" };
  },
};

export const actionsOffNotAdmitted: CheckDefinition = {
  id: "actions-off.not-admitted",
  title: "GET /allowances for a user outside the admitted list gets 503 assistant_disabled",
  contract: "wire.relay",
  version: "1.11.1",
  section: "13",
  levels: ["full"],
  stage: "parallel",
  optional: "actionsOff",
  needs: ["admitted_users"],
  notOffered: notOfferedProbe,
  async run(ctx) {
    const admitted = ctx.setup.optional.admittedUsers;
    if (admitted === false) return { result: "not_offered" };
    if (admitted === undefined) {
      return {
        result: "not_checked",
        reason: 'optional feature "admittedUsers" is not declared in the setup',
      };
    }
    const client = ctx.clients["admitted_users"];
    if (!client) throw new Error('the "admitted_users" arrangement is not started');
    const otherUser = ctx.newUser();
    const token = makeToken(ctx, { user: otherUser });
    const res = await getAllowances(client, { token, user: otherUser });
    if (res.status !== 503 || errorCodeOf(res.body) !== "assistant_disabled") {
      throw new RelayFailure(
        "503 assistant_disabled for GET /allowances by a user outside the admitted list",
        describeResponse(res),
      );
    }
    return { result: "passed" };
  },
};

export const actionsOffAtLimit: CheckDefinition = {
  id: "actions-off.at-limit",
  title: "A user past the per-user limit still reads GET /allowances with 200",
  contract: "wire.relay",
  version: "1.11.1",
  section: "13",
  levels: ["full"],
  stage: "parallel",
  optional: "actionsOff",
  needs: ["tokensPerUser"],
  notOffered: notOfferedProbe,
  async run(ctx) {
    const limit = ctx.declared.tokensPerUser ?? 0;
    const token = makeToken(ctx);
    const behavior = ctx.fake.register({
      kind: "reply",
      text: "big usage",
      usage: { prompt_tokens: limit, completion_tokens: limit },
    });
    const chatRes = await ctx.client.chat(
      chatBody(behavior.marker, { max_tokens: 51 }),
      { token, user: ctx.user },
    );
    if (chatRes.status !== 200) {
      throw new RelayFailure(
        "the big-usage chat request before GET /allowances is 200",
        describeResponse(chatRes),
      );
    }
    const res = await getAllowances(ctx.client, { token, user: ctx.user });
    if (res.status !== 200) {
      throw new RelayFailure(
        "200 from GET /allowances for a user past the limit",
        describeResponse(res),
      );
    }
    return { result: "passed" };
  },
};

export const actionsOffNoSlot: CheckDefinition = {
  id: "actions-off.no-slot",
  title: "GET /allowances uses no concurrency slot and gets 200 while the user's streams are held",
  contract: "wire.relay",
  version: "1.11.1",
  section: "13",
  levels: ["full"],
  stage: "parallel",
  optional: "actionsOff",
  needs: ["requestsAtOnce"],
  notOffered: notOfferedProbe,
  async run(ctx) {
    const count = Math.max(1, Math.floor(ctx.declared.requestsAtOnce ?? 1));
    const token = makeToken(ctx);
    const holds = Array.from({ length: count }, () =>
      ctx.fake.register({ kind: "hold", text: "hold allowances" }),
    );
    const pending = holds.map((behavior) =>
      ctx.client.chat(chatBody(behavior.marker, { max_tokens: 52, stream: true }), {
        token,
        user: ctx.user,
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
      const res = await getAllowances(ctx.client, { token, user: ctx.user });
      if (res.status !== 200) {
        throw new RelayFailure(
          "200 from GET /allowances while every concurrency slot is held",
          describeResponse(res),
        );
      }
    } finally {
      for (const behavior of holds) ctx.fake.release(behavior.marker);
      await Promise.allSettled(pending);
    }
    return { result: "passed" };
  },
};

export const actionsOffChecks: CheckDefinition[] = [
  actionsOffList,
  actionsOffToken,
  actionsOffKillSwitch,
  actionsOffNotAdmitted,
  actionsOffAtLimit,
  actionsOffNoSlot,
];
