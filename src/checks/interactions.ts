import { readFileSync } from "node:fs";
import { RelayFailure, type CheckDefinition } from "./list.ts";
import { chatBody, makeToken } from "./common.ts";

interface InteractionCase {
  name: string;
  steps: string[];
  count: number;
}

const CASES = JSON.parse(
  readFileSync(new URL("./interactions.json", import.meta.url), "utf8"),
) as InteractionCase[];

function toolBody(marker: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: "relay-conformance",
    messages: [
      { role: "user", content: marker },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_rc_interaction",
            type: "function",
            function: { name: "rc_action", arguments: "{}" },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_rc_interaction",
        content: "interaction result",
      },
    ],
    max_tokens: 1,
    ...extra,
  };
}

export const interactionsCount: CheckDefinition = {
  id: "interactions.count",
  title: "Interaction counting follows the billable call and block-of-ten rules",
  contract: "wire.relay",
  version: "1.10.1",
  section: "11",
  levels: ["full"],
  stage: "parallel",
  optional: "interactions",
  needs: ["records", "interactionField", "tokensPerUser"],
  async run(ctx) {
    const field = ctx.setup.records?.interactionField;
    if (!field) {
      throw new RelayFailure(
        "records.interactionField is configured",
        "records.interactionField is missing",
      );
    }
    for (const testCase of CASES) {
      const user = ctx.newUser();
      const token = makeToken(ctx, { user });
      for (const step of testCase.steps) {
        if (step === "user") {
          const behavior = ctx.fake.register({
            kind: "reply",
            text: "interaction reply",
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          });
          await ctx.client.chat(chatBody(behavior.marker), { token, user });
        } else if (step === "tool") {
          const behavior = ctx.fake.register({
            kind: "reply",
            text: "interaction reply",
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          });
          await ctx.client.chat(toolBody(behavior.marker), { token, user });
        } else if (step === "refused") {
          await ctx.client.request({
            method: "POST",
            path: "/chat/completions",
            token,
            user,
            headers: { "Content-Type": "application/json" },
            body: '{"model":',
          });
        } else if (step === "failed") {
          const behavior = ctx.fake.register({
            kind: "http_error",
            status: 500,
            providerCode: "server_error",
            message: "provider failed",
          });
          await ctx.client.chat(chatBody(behavior.marker), { token, user });
        }
      }
      const expectedRecords = testCase.steps.length;
      await ctx.records.waitFor(
        (records) =>
          records.filter(
            (record) => record.data.userId === user && record.data.request !== "other",
          ).length >= expectedRecords,
        ctx.limits.recordSeconds * 1000,
      );
      const records = ctx.records.records.filter(
        (record) => record.data.userId === user && record.data.request !== "other",
      );
      const counted = records.filter((record) => Boolean(record.data[field])).length;
      if (counted !== testCase.count) {
        throw new RelayFailure(
          `case "${testCase.name}": ${testCase.count} interactions`,
          `case "${testCase.name}": ${counted} records had a truthy ${field}`,
        );
      }
    }
    return { result: "passed" };
  },
};

export const interactionsChecks: CheckDefinition[] = [interactionsCount];
