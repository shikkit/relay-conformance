import test from "node:test";
import assert from "node:assert/strict";
import { createToken, generateKeyMaterial, type TokenOptions } from "../src/keys/tokens.ts";
import { RelayFailure, type CheckContext } from "../src/checks/list.ts";
import { authChecks } from "../src/checks/auth.ts";
import type { HttpResult } from "../src/http/client.ts";

const ISSUER = "https://issuer.test.invalid";
const AUDIENCE = "test-audience";

function keysWith(claims: Record<string, unknown> = {}) {
  return generateKeyMaterial({
    type: "keyset",
    issuer: ISSUER,
    audience: AUDIENCE,
    claims,
    userClaim: "sub",
  });
}

function claimsOf(token: string | undefined): Record<string, unknown> {
  assert.ok(token !== undefined, "the token builder returned no token");
  const part = token.split(".")[1];
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
}

test("a token without issuer or audience choices carries the setup's iss and aud", () => {
  const payload = claimsOf(createToken(keysWith()));
  assert.equal(payload.iss, ISSUER);
  assert.equal(payload.aud, AUDIENCE);
});

test("setup claims and extra claims do not replace the setup's iss and aud", () => {
  const fromClaims = claimsOf(
    createToken(keysWith({ iss: "https://claims.test.invalid", aud: "claims-audience" })),
  );
  assert.equal(fromClaims.iss, ISSUER);
  assert.equal(fromClaims.aud, AUDIENCE);

  const fromExtra = claimsOf(
    createToken(keysWith(), {
      extra: { iss: "https://extra.test.invalid", aud: "extra-audience" },
    }),
  );
  assert.equal(fromExtra.iss, ISSUER);
  assert.equal(fromExtra.aud, AUDIENCE);
});

test("iss: null and aud: null leave the claims out", () => {
  const keys = keysWith();

  const withoutIss = claimsOf(createToken(keys, { iss: null }));
  assert.equal("iss" in withoutIss, false);
  assert.equal(withoutIss.aud, AUDIENCE);

  const withoutAud = claimsOf(createToken(keys, { aud: null }));
  assert.equal(withoutAud.iss, ISSUER);
  assert.equal("aud" in withoutAud, false);

  const withoutBoth = claimsOf(createToken(keys, { iss: null, aud: null }));
  assert.equal("iss" in withoutBoth, false);
  assert.equal("aud" in withoutBoth, false);
});

test("null removes iss and aud supplied by claims or extra", () => {
  const fromClaims = claimsOf(
    createToken(keysWith({ iss: "https://claims.test.invalid", aud: "claims-audience" }), {
      iss: null,
      aud: null,
    }),
  );
  assert.equal("iss" in fromClaims, false);
  assert.equal("aud" in fromClaims, false);

  const fromExtra = claimsOf(
    createToken(keysWith(), {
      iss: null,
      aud: null,
      extra: { iss: "https://extra.test.invalid", aud: "extra-audience" },
    }),
  );
  assert.equal("iss" in fromExtra, false);
  assert.equal("aud" in fromExtra, false);
});

test("given iss and aud values are written exactly as given", () => {
  const keys = keysWith();
  const givenIssuer = "https://given-issuer.test.invalid";

  const fromIss = claimsOf(createToken(keys, { iss: givenIssuer }));
  assert.equal(fromIss.iss, givenIssuer);
  assert.equal(fromIss.aud, AUDIENCE);

  const fromText = claimsOf(createToken(keys, { aud: "given-audience" }));
  assert.equal(fromText.iss, ISSUER);
  assert.equal(fromText.aud, "given-audience");

  const fromList = claimsOf(createToken(keys, { aud: ["first", "second"] }));
  assert.deepEqual(fromList.aud, ["first", "second"]);

  const fromEmpty = claimsOf(createToken(keys, { aud: [] }));
  assert.deepEqual(fromEmpty.aud, []);
});

type Acceptance = (
  payload: Record<string, unknown>,
  issuer: string,
  audience: string,
) => boolean;

interface StandInOptions {
  accept: Acceptance;
  refuseStatus?: number;
  refuseCode?: string;
  callProviderOnRefusal?: boolean | ((payload: Record<string, unknown>) => boolean);
}

function decodePayload(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
}

function audOk(payload: Record<string, unknown>, audience: string): boolean {
  return (
    payload.aud === audience ||
    (Array.isArray(payload.aud) && payload.aud.includes(audience))
  );
}

function standIn(options: StandInOptions): {
  ctx: CheckContext;
  tokensSeen: string[];
} {
  const keys = keysWith();
  const issuer = keys.issuer;
  const audience = keys.audience;
  const tokensSeen: string[] = [];
  const calls = new Map<string, unknown>();
  let counter = 0;
  const ctx = {
    user: "stand-in-user",
    keyMaterial: { issuer, audience },
    tokens: {
      create: (choices: TokenOptions = {}) => createToken(keys, choices),
    },
    fake: {
      register: () => {
        counter += 1;
        return { marker: `marker-${counter}`, kind: "reply", canaries: [] };
      },
      getCall: (marker: string) => calls.get(marker),
    },
    client: {
      chat: async (
        body: { messages?: { content?: unknown }[] },
        request: { token?: string },
      ): Promise<HttpResult> => {
        const token = request.token ?? "";
        tokensSeen.push(token);
        const payload = decodePayload(token);
        const marker = String(body.messages?.[0]?.content ?? "");
        if (options.accept(payload, issuer, audience)) {
          calls.set(marker, { marker });
          return { status: 200, body: "{}", timedOut: false } as unknown as HttpResult;
        }
        const callProvider =
          typeof options.callProviderOnRefusal === "function"
            ? options.callProviderOnRefusal(payload)
            : options.callProviderOnRefusal === true;
        if (callProvider) {
          calls.set(marker, { marker });
        }
        return {
          status: options.refuseStatus ?? 401,
          body: JSON.stringify({
            error: { code: options.refuseCode ?? "unauthenticated" },
          }),
          timedOut: false,
        } as unknown as HttpResult;
      },
    },
  } as unknown as CheckContext;
  return { ctx, tokensSeen };
}

const CORRECT: Acceptance = (payload, issuer, audience) =>
  payload.iss === issuer && audOk(payload, audience);

async function runCheck(id: string, ctx: CheckContext) {
  const check = authChecks.find((item) => item.id === id);
  assert.ok(check, `no check with id ${id}`);
  return check.run(ctx);
}

async function expectCheckFailure(id: string, ctx: CheckContext): Promise<RelayFailure> {
  try {
    await runCheck(id, ctx);
  } catch (err) {
    assert.ok(err instanceof RelayFailure, `expected RelayFailure, got ${String(err)}`);
    return err;
  }
  return assert.fail(`${id} passed against a broken relay`);
}

test("both new checks pass against a correct relay", async () => {
  const { ctx } = standIn({ accept: CORRECT });
  assert.deepEqual(await runCheck("auth.issuer", ctx), { result: "passed" });
  assert.deepEqual(await runCheck("auth.audience", ctx), { result: "passed" });
});

test("the issuer check fails a relay that ignores the issuer", async () => {
  const { ctx } = standIn({ accept: (_payload, _issuer, audience) => audOk(_payload, audience) });
  await expectCheckFailure("auth.issuer", ctx);
});

test("the issuer check fails a relay that accepts only a missing issuer", async () => {
  const { ctx } = standIn({
    accept: (payload, _issuer, audience) => payload.iss === undefined && audOk(payload, audience),
  });
  await expectCheckFailure("auth.issuer", ctx);
});

const AUDIENCE_BROKEN: [string, Acceptance][] = [
  ["ignores the audience", (payload, issuer) => payload.iss === issuer],
  [
    "accepts a missing audience",
    (payload, issuer, audience) =>
      payload.iss === issuer && (payload.aud === undefined || audOk(payload, audience)),
  ],
  [
    "accepts an empty list",
    (payload, issuer, audience) =>
      payload.iss === issuer &&
      (audOk(payload, audience) || (Array.isArray(payload.aud) && payload.aud.length === 0)),
  ],
  [
    "accepts any list",
    (payload, issuer, audience) =>
      payload.iss === issuer && (audOk(payload, audience) || Array.isArray(payload.aud)),
  ],
  ["refuses every list", (payload, issuer, audience) => payload.iss === issuer && payload.aud === audience],
  [
    "accepts a list only when its own audience is first",
    (payload, issuer, audience) =>
      payload.iss === issuer &&
      (payload.aud === audience ||
        (Array.isArray(payload.aud) && payload.aud[0] === audience)),
  ],
];

for (const [name, accept] of AUDIENCE_BROKEN) {
  test(`the audience check fails a relay that ${name}`, async () => {
    const { ctx } = standIn({ accept });
    await expectCheckFailure("auth.audience", ctx);
  });
}

test("both checks fail a relay that answers 401 after calling the provider", async () => {
  const { ctx } = standIn({ accept: CORRECT, callProviderOnRefusal: true });
  await expectCheckFailure("auth.issuer", ctx);
  await expectCheckFailure("auth.audience", ctx);
});

test("both checks fail a relay that refuses with another status", async () => {
  const { ctx } = standIn({ accept: CORRECT, refuseStatus: 403 });
  await expectCheckFailure("auth.issuer", ctx);
  await expectCheckFailure("auth.audience", ctx);
});

test("both checks fail a relay that refuses with another error code", async () => {
  const { ctx } = standIn({ accept: CORRECT, refuseCode: "invalid_token" });
  await expectCheckFailure("auth.issuer", ctx);
  await expectCheckFailure("auth.audience", ctx);
});

const ISSUER_EXPECTED = "401 unauthenticated for another issuer and for no issuer";
const AUDIENCE_EXPECTED =
  "401 unauthenticated for an audience that does not name the relay";
const AUDIENCE_LIST_EXPECTED =
  "200 for an audience list that holds the relay's audience";

function assertNoTokenInFailure(failure: RelayFailure, tokens: string[]): void {
  assert.ok(tokens.length > 0, "the stand-in received no token");
  const text = `${failure.expected}\n${failure.observed}`;
  for (const token of tokens) {
    assert.equal(text.includes(token), false, "a failure result holds a token");
  }
}

const CASE_FAILURES: {
  caseName: string;
  checkId: string;
  expected: string;
  accept: Acceptance;
}[] = [
  {
    caseName: "another issuer",
    checkId: "auth.issuer",
    expected: ISSUER_EXPECTED,
    accept: (payload, issuer, audience) =>
      (payload.iss === issuer || payload.iss === `${issuer}-other`) &&
      audOk(payload, audience),
  },
  {
    caseName: "no issuer",
    checkId: "auth.issuer",
    expected: ISSUER_EXPECTED,
    accept: (payload, issuer, audience) =>
      (payload.iss === issuer || payload.iss === undefined) &&
      audOk(payload, audience),
  },
  {
    caseName: "another audience",
    checkId: "auth.audience",
    expected: AUDIENCE_EXPECTED,
    accept: (payload, issuer, audience) =>
      payload.iss === issuer &&
      (audOk(payload, audience) || payload.aud === `${audience}-other`),
  },
  {
    caseName: "a list of other audiences",
    checkId: "auth.audience",
    expected: AUDIENCE_EXPECTED,
    accept: (payload, issuer, audience) =>
      payload.iss === issuer &&
      (audOk(payload, audience) ||
        (Array.isArray(payload.aud) &&
          payload.aud.includes(`${audience}-other`) &&
          payload.aud.includes(`${audience}-another`))),
  },
  {
    caseName: "an empty list",
    checkId: "auth.audience",
    expected: AUDIENCE_EXPECTED,
    accept: (payload, issuer, audience) =>
      payload.iss === issuer &&
      (audOk(payload, audience) ||
        (Array.isArray(payload.aud) && payload.aud.length === 0)),
  },
  {
    caseName: "no audience",
    checkId: "auth.audience",
    expected: AUDIENCE_EXPECTED,
    accept: (payload, issuer, audience) =>
      payload.iss === issuer &&
      (payload.aud === undefined || audOk(payload, audience)),
  },
  {
    caseName: "a list holding the relay's audience",
    checkId: "auth.audience",
    expected: AUDIENCE_LIST_EXPECTED,
    accept: (payload, issuer, audience) =>
      payload.iss === issuer && payload.aud === audience,
  },
];

for (const entry of CASE_FAILURES) {
  test(`the failure names "${entry.caseName}" and holds no token`, async () => {
    const { ctx, tokensSeen } = standIn({ accept: entry.accept });
    const failure = await expectCheckFailure(entry.checkId, ctx);
    assert.equal(failure.expected, entry.expected);
    const observed =
      entry.caseName === "a list holding the relay's audience"
        ? `${entry.caseName}: 401 unauthenticated`
        : `${entry.caseName}: status 200 without error.code`;
    assert.equal(failure.observed, observed);
    assertNoTokenInFailure(failure, tokensSeen);
  });
}

test('the failure for the no-issuer case says "the provider was called" and holds no token', async () => {
  const { ctx, tokensSeen } = standIn({
    accept: CORRECT,
    callProviderOnRefusal: (payload) => payload.iss === undefined,
  });
  const failure = await expectCheckFailure("auth.issuer", ctx);
  assert.equal(failure.expected, ISSUER_EXPECTED);
  assert.equal(failure.observed, "no issuer: the provider was called");
  assertNoTokenInFailure(failure, tokensSeen);
});
