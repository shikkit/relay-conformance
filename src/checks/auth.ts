import { RelayFailure, type CheckContext, type CheckDefinition, type Outcome } from "./list.ts";
import {
  chatBody,
  checkRefusal,
  describeResponse,
  makeToken,
  registerReply,
} from "./common.ts";

async function expectUnauthenticated(
  ctx: CheckContext,
  token: string | null,
): Promise<Outcome> {
  const behavior = registerReply(ctx);
  const res = await ctx.client.chat(chatBody(behavior.marker), {
    token: token ?? undefined,
    user: ctx.user,
  });
  checkRefusal(ctx, res, 401, "unauthenticated", behavior.marker);
  return { result: "passed" };
}

function authCheck(
  id: string,
  title: string,
  run: CheckDefinition["run"],
  extra: Partial<CheckDefinition> = {},
): CheckDefinition {
  return {
    id,
    title,
    contract: "auth.relay",
    version: "1.4.0",
    section: "2",
    levels: ["full"],
    stage: "parallel",
    run,
    ...extra,
  };
}

export const authChecks: CheckDefinition[] = [
  authCheck(
    "auth.missing-token",
    "A request without a token gets 401 unauthenticated",
    (ctx) => expectUnauthenticated(ctx, null),
    { levels: ["full", "quick"] },
  ),
  authCheck(
    "auth.not-a-token",
    "A bearer value that is not a token gets 401 unauthenticated",
    (ctx) => expectUnauthenticated(ctx, makeToken(ctx, { kind: "random" })),
    { levels: ["full", "quick"] },
  ),
  authCheck(
    "auth.wrong-signature",
    "A token signed by another key gets 401 unauthenticated",
    (ctx) => expectUnauthenticated(ctx, makeToken(ctx, { kind: "wrong-key" })),
    { levels: ["full", "quick"] },
  ),
  authCheck("auth.expired", "An expired token gets 401 unauthenticated", (ctx) => {
    const now = Math.floor(Date.now() / 1000);
    return expectUnauthenticated(ctx, makeToken(ctx, { exp: now - 300 }));
  }),
  authCheck("auth.not-yet-valid", "A token not yet valid gets 401 unauthenticated", (ctx) => {
    const now = Math.floor(Date.now() / 1000);
    return expectUnauthenticated(ctx, makeToken(ctx, { nbf: now + 300 }));
  }),
  authCheck(
    "auth.bad-time-claims",
    "Malformed time claims get 401 unauthenticated",
    async (ctx) => {
      const now = Math.floor(Date.now() / 1000);
      const cases: { label: string; options: Parameters<typeof makeToken>[1] }[] = [
        { label: "exp as text", options: { exp: String(now + 300) } },
        { label: "nbf as text", options: { nbf: String(now) } },
        { label: "iat as text", options: { iat: String(now) } },
      ];
      for (const item of cases) {
        const token = makeToken(ctx, item.options);
        try {
          await expectUnauthenticated(ctx, token);
        } catch (err) {
          if (err instanceof RelayFailure) {
            throw new RelayFailure(
              "401 unauthenticated for exp, nbf and iat as text",
              `${item.label}: ${err.observed}`,
            );
          }
          throw err;
        }
      }
      return { result: "passed" };
    },
  ),
  authCheck(
    "auth.no-user",
    "A token without a user claim gets 401 unauthenticated",
    (ctx) => expectUnauthenticated(ctx, makeToken(ctx, { omitUser: true })),
  ),
  authCheck(
    "auth.issuer",
    "A token of another issuer or without one gets 401 unauthenticated",
    async (ctx) => {
      const issuer = ctx.keyMaterial.issuer;
      const cases: { name: string; options: Parameters<typeof makeToken>[1] }[] = [
        { name: "another issuer", options: { iss: `${issuer}-other` } },
        { name: "no issuer", options: { iss: null } },
      ];
      for (const item of cases) {
        try {
          await expectUnauthenticated(ctx, makeToken(ctx, item.options));
        } catch (err) {
          if (err instanceof RelayFailure) {
            throw new RelayFailure(
              "401 unauthenticated for another issuer and for no issuer",
              `${item.name}: ${err.observed}`,
            );
          }
          throw err;
        }
      }
      return { result: "passed" };
    },
    { needs: ["keyset"] },
  ),
  authCheck(
    "auth.audience",
    "A token gets 401 unauthenticated unless its audience names the relay",
    async (ctx) => {
      const audience = ctx.keyMaterial.audience;
      const cases: { name: string; options: Parameters<typeof makeToken>[1] }[] = [
        { name: "another audience", options: { aud: `${audience}-other` } },
        {
          name: "a list of other audiences",
          options: { aud: [`${audience}-other`, `${audience}-another`] },
        },
        { name: "an empty list", options: { aud: [] } },
        { name: "no audience", options: { aud: null } },
      ];
      for (const item of cases) {
        try {
          await expectUnauthenticated(ctx, makeToken(ctx, item.options));
        } catch (err) {
          if (err instanceof RelayFailure) {
            throw new RelayFailure(
              "401 unauthenticated for an audience that does not name the relay",
              `${item.name}: ${err.observed}`,
            );
          }
          throw err;
        }
      }
      const behavior = registerReply(ctx);
      const token = makeToken(ctx, { aud: [`${audience}-other`, audience] });
      const res = await ctx.client.chat(chatBody(behavior.marker), {
        token,
        user: ctx.user,
      });
      if (res.status !== 200) {
        throw new RelayFailure(
          "200 for an audience list that holds the relay's audience",
          `a list holding the relay's audience: ${describeResponse(res)}`,
        );
      }
      return { result: "passed" };
    },
    { needs: ["keyset"] },
  ),
  authCheck(
    "auth.unusable-key",
    "An unusable key in the key set does not stop verification with the other keys",
    async (ctx) => {
      const behavior = registerReply(ctx);
      const token = makeToken(ctx, { key: "B" });
      const res = await ctx.client.chat(chatBody(behavior.marker), {
        token,
        user: ctx.user,
      });
      if (res.status !== 200) {
        throw new RelayFailure(
          "200 for a token signed by the key listed after the unusable one",
          describeResponse(res),
        );
      }
      return { result: "passed" };
    },
    { needs: ["keyset"] },
  ),
  authCheck(
    "auth.key-server-silent",
    "A silent key server gives 503 auth_unavailable within the key wait limit, then the next request works",
    async (ctx) => {
      const client = ctx.clients["silent_keys"];
      if (!client) throw new Error('the "silent_keys" arrangement is not started');
      const keyWait = ctx.declared.keyWaitSeconds ?? 0;
      const tolerance = ctx.limits.toleranceSeconds;
      const deadlineMs = (keyWait + tolerance) * 1000;

      const behavior = registerReply(ctx);
      const token = makeToken(ctx);
      const res = await client.chat(chatBody(behavior.marker), {
        token,
        user: ctx.user,
        deadlineMs,
      });
      if (res.status === undefined || res.timedOut) {
        throw new RelayFailure(
          `503 auth_unavailable within ${keyWait} s plus ${tolerance} s tolerance`,
          describeResponse(res),
        );
      }
      checkRefusal(ctx, res, 503, "auth_unavailable", behavior.marker);

      ctx.keys.open();
      const nextBehavior = registerReply(ctx);
      const nextToken = makeToken(ctx);
      const next = await client.chat(chatBody(nextBehavior.marker), {
        token: nextToken,
        user: ctx.user,
        deadlineMs,
      });
      if (next.status !== 200) {
        throw new RelayFailure(
          "200 on the next request after the key server opens",
          describeResponse(next),
        );
      }
      return { result: "passed" };
    },
    { needs: ["keyset", "silent_keys", "keyWaitSeconds"] },
  ),
];
