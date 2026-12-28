import { RelayFailure, type CheckContext, type CheckDefinition } from "./list.ts";
import {
  chatBody,
  describeResponse,
  errorCodeOf,
  makeToken,
} from "./common.ts";
import type { HttpClient, HttpResult } from "../http/client.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validReport(caseName?: string): Record<string, unknown> {
  return {
    client: { kit: "flutter/1.13.0", platform: "android", language: "ar" },
    events: [
      {
        id: "evt-known-1",
        type: "action",
        conversation_id: "conv-rc-1",
        age_ms: 120,
        tool_call_id: "call_rc_1",
        action: "lookup",
        origin: "assistant",
        status: "succeeded",
        ...(caseName !== undefined ? { rc_case: caseName } : {}),
      },
      {
        id: "evt-unknown-type",
        type: "future_event_type",
        conversation_id: "conv-rc-1",
        age_ms: 240,
      },
      {
        id: "evt-unknown-field",
        type: "outcome",
        conversation_id: "conv-rc-1",
        age_ms: 360,
        name: "order_sent",
        unknown_extra_field: { nested: true },
      },
    ],
  };
}

export function validActionReport(
  toolCallId: string,
  args: string,
  result: string,
  caseName?: string,
): Record<string, unknown> {
  return {
    client: { kit: "flutter/1.13.0", platform: "android", language: "ar" },
    events: [
      {
        id: "evt-known-1",
        type: "action",
        conversation_id: "conv-rc-1",
        age_ms: 120,
        tool_call_id: toolCallId,
        action: "lookup",
        origin: "assistant",
        status: "succeeded",
        arguments: args,
        result,
        ...(caseName !== undefined ? { rc_case: caseName } : {}),
      },
    ],
  };
}

export async function postReport(
  client: HttpClient,
  body: unknown,
  options: { token?: string; user?: string } = {},
): Promise<HttpResult> {
  return client.request({
    method: "POST",
    path: "/events",
    headers: { "Content-Type": "application/json" },
    token: options.token ?? null,
    user: options.user ?? null,
    body: JSON.stringify(body),
  });
}

async function reportNotOffered(ctx: CheckContext) {
  const token = makeToken(ctx);
  const res = await postReport(ctx.client, validReport(), {
    token,
    user: ctx.user,
  });
  return { offered: res.status !== 404, observed: describeResponse(res) };
}

function ensureStatusAndCode(
  res: HttpResult,
  status: number,
  code: string,
  label: string,
): void {
  if (res.status !== status || errorCodeOf(res.body) !== code) {
    throw new RelayFailure(`${label}: ${status} ${code}`, describeResponse(res));
  }
}

export const reportsAccepted: CheckDefinition = {
  id: "reports.accepted",
  title: "A valid activity report with known, unknown types and unknown fields gets 202 with an empty body",
  contract: "wire.relay",
  version: "1.11.1",
  section: "12",
  levels: ["full"],
  stage: "parallel",
  optional: "reports",
  notOffered: reportNotOffered,
  async run(ctx) {
    const token = makeToken(ctx);
    const res = await postReport(ctx.client, validReport("accepted"), { token, user: ctx.user });
    if (res.status !== 202) {
      throw new RelayFailure("202 with an empty body for a valid report", describeResponse(res));
    }
    if (res.body.length !== 0) {
      throw new RelayFailure(
        "202 with an empty body for a valid report",
        `the body was ${JSON.stringify(res.body.slice(0, 80))}`,
      );
    }
    return { result: "passed" };
  },
};

export const reportsBadBody: CheckDefinition = {
  id: "reports.bad-body",
  title: "Reports with no events, 51 events or a wrong shape get 400 invalid_request",
  contract: "wire.relay",
  version: "1.11.1",
  section: "12",
  levels: ["full"],
  stage: "parallel",
  optional: "reports",
  notOffered: reportNotOffered,
  async run(ctx) {
    const token = makeToken(ctx);
    const cases: { label: string; body: unknown }[] = [
      { label: "an empty events list", body: { events: [] } },
      {
        label: "51 events",
        body: {
          events: Array.from({ length: 51 }, (_, index) => ({
            id: `evt-${index}`,
            type: "action",
            conversation_id: "conv-rc-1",
            age_ms: index,
          })),
        },
      },
      { label: "a body without events", body: { x: 1 } },
    ];
    for (const item of cases) {
      const res = await postReport(ctx.client, item.body, { token, user: ctx.user });
      ensureStatusAndCode(res, 400, "invalid_request", item.label);
    }
    return { result: "passed" };
  },
};

export const reportsTooLarge: CheckDefinition = {
  id: "reports.too-large",
  title: "A report body larger than 64 KB gets 413 request_too_large",
  contract: "wire.relay",
  version: "1.11.1",
  section: "12",
  levels: ["full"],
  stage: "parallel",
  optional: "reports",
  notOffered: reportNotOffered,
  async run(ctx) {
    const token = makeToken(ctx);
    const padding = "x".repeat(1500);
    const report = {
      events: Array.from({ length: 50 }, (_, index) => ({
        id: `evt-large-${index}`,
        type: "action",
        conversation_id: "conv-rc-large",
        age_ms: index,
        rc_padding: padding,
      })),
    };
    const res = await postReport(ctx.client, report, { token, user: ctx.user });
    ensureStatusAndCode(res, 413, "request_too_large", "a report over 64 KB");
    return { result: "passed" };
  },
};

export const reportsToken: CheckDefinition = {
  id: "reports.token",
  title: "A report without a token gets 401 unauthenticated",
  contract: "wire.relay",
  version: "1.11.1",
  section: "12",
  levels: ["full"],
  stage: "parallel",
  optional: "reports",
  notOffered: reportNotOffered,
  async run(ctx) {
    const res = await postReport(ctx.client, validReport(), { user: ctx.user });
    ensureStatusAndCode(res, 401, "unauthenticated", "a report without a token");
    return { result: "passed" };
  },
};

export const reportsKillSwitch: CheckDefinition = {
  id: "reports.kill-switch",
  title: "While the kill switch is active, a report is still accepted with 202",
  contract: "wire.relay",
  version: "1.11.1",
  section: "12",
  levels: ["full"],
  stage: "parallel",
  optional: "reports",
  needs: ["switched_off"],
  notOffered: reportNotOffered,
  async run(ctx) {
    const client = ctx.clients["switched_off"];
    if (!client) throw new Error('the "switched_off" arrangement is not started');
    const token = makeToken(ctx);
    const res = await postReport(client, validReport(), { token, user: ctx.user });
    if (res.status !== 202 || res.body.length !== 0) {
      throw new RelayFailure(
        "202 with an empty body for a report while the kill switch is active",
        res.status === 202 ? `body ${JSON.stringify(res.body.slice(0, 80))}` : describeResponse(res),
      );
    }
    return { result: "passed" };
  },
};

export const reportsAtLimit: CheckDefinition = {
  id: "reports.at-limit",
  title: "A user past the per-user limit can still send a report and gets 202",
  contract: "wire.relay",
  version: "1.11.1",
  section: "12",
  levels: ["full"],
  stage: "parallel",
  optional: "reports",
  needs: ["tokensPerUser"],
  notOffered: reportNotOffered,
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
        "the big-usage chat request before the report is 200",
        describeResponse(chatRes),
      );
    }
    const res = await postReport(ctx.client, validReport(), { token, user: ctx.user });
    if (res.status !== 202 || res.body.length !== 0) {
      throw new RelayFailure(
        "202 with an empty body for a report from a user past the limit",
        res.status === 202 ? `body ${JSON.stringify(res.body.slice(0, 80))}` : describeResponse(res),
      );
    }
    return { result: "passed" };
  },
};

export const reportsNoSlot: CheckDefinition = {
  id: "reports.no-slot",
  title: "A report uses no concurrency slot and gets 202 while the user's streams are held",
  contract: "wire.relay",
  version: "1.11.1",
  section: "12",
  levels: ["full"],
  stage: "parallel",
  optional: "reports",
  needs: ["requestsAtOnce"],
  notOffered: reportNotOffered,
  async run(ctx) {
    const count = Math.max(1, Math.floor(ctx.declared.requestsAtOnce ?? 1));
    const token = makeToken(ctx);
    const holds = Array.from({ length: count }, () =>
      ctx.fake.register({ kind: "hold", text: "hold reports" }),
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
      const res = await postReport(ctx.client, validReport(), { token, user: ctx.user });
      if (res.status !== 202 || res.body.length !== 0) {
        throw new RelayFailure(
          "202 with an empty body for a report while every concurrency slot is held",
          res.status === 202 ? `body ${JSON.stringify(res.body.slice(0, 80))}` : describeResponse(res),
        );
      }
    } finally {
      for (const behavior of holds) ctx.fake.release(behavior.marker);
      await Promise.allSettled(pending);
    }
    return { result: "passed" };
  },
};

export const reportsChecks: CheckDefinition[] = [
  reportsAccepted,
  reportsBadBody,
  reportsTooLarge,
  reportsToken,
  reportsKillSwitch,
  reportsAtLimit,
  reportsNoSlot,
];
