import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "node:test";
import {
  fillPlaceholders,
  loadSetup,
  resolveArrangement,
  SetupError,
  type PlaceholderValues,
} from "../src/setup/load.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempSetup(value: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "rc-setup-"));
  tempDirs.push(dir);
  const file = join(dir, "setup.json");
  writeFileSync(file, JSON.stringify(value));
  return file;
}

const fixedListen = { providerPort: 4000, keysPort: 4001, silentKeysPort: 4002 };

const minimal = {
  arrangements: { main: { baseUrl: "http://127.0.0.1:{port}/v1" } },
  listen: fixedListen,
};

function values(overrides: Partial<PlaceholderValues> = {}): PlaceholderValues {
  return {
    port: 12345,
    providerUrl: "http://127.0.0.1:4100/v1",
    providerKey: "pk_test",
    jwksUrl: "http://127.0.0.1:4101/jwks.json",
    silentJwksUrl: "http://127.0.0.1:4102/jwks.json",
    issuer: "https://relay-conformance.invalid",
    audience: "relay-conformance",
    sharedSecret: "shared-secret-value",
    origin: "https://app.example",
    admittedUser: "user-1",
    ...overrides,
  };
}

test("unreadable setup file names the file", () => {
  assert.throws(() => loadSetup("/definitely/not/here/setup.json"), (err: unknown) => {
    assert.ok(err instanceof SetupError);
    assert.match(err.message, /setup\.json/);
    return true;
  });
});

test("unknown key names the key", () => {
  assert.throws(
    () => loadSetup(tempSetup({ ...minimal, surprise: true })),
    (err: unknown) => err instanceof SetupError && /surprise/.test(err.message),
  );
  assert.throws(
    () =>
      loadSetup(
        tempSetup({
          arrangements: { main: { baseUrl: "http://127.0.0.1:1/v1", extra: 1 } },
          listen: fixedListen,
        }),
      ),
    (err: unknown) => err instanceof SetupError && /extra/.test(err.message),
  );
});

test("wrong type names the key", () => {
  assert.throws(
    () => loadSetup(tempSetup({ ...minimal, arrangements: [] })),
    (err: unknown) => err instanceof SetupError && /arrangements/.test(err.message),
  );
  assert.throws(
    () => loadSetup(tempSetup({ ...minimal, limits: { runSeconds: "120" } })),
    (err: unknown) => err instanceof SetupError && /runSeconds/.test(err.message),
  );
});

test("an arrangement is baseUrl alone or command, args, env, baseUrl", () => {
  const ok = loadSetup(tempSetup(minimal));
  assert.equal(ok.arrangements.main.urlOnly, true);
  assert.equal(ok.arrangements.main.baseUrl, "http://127.0.0.1:{port}/v1");

  const managed = loadSetup(
    tempSetup({
      arrangements: {
        main: {
          command: "../.relay/server",
          args: [],
          env: {},
          baseUrl: "http://127.0.0.1:{port}/v1",
        },
      },
    }),
  );
  assert.equal(managed.arrangements.main.urlOnly, false);
  assert.equal(managed.arrangements.main.command, "../.relay/server");

  assert.throws(
    () =>
      loadSetup(
        tempSetup({
          arrangements: {
            main: { args: [], baseUrl: "http://127.0.0.1:{port}/v1" },
          },
        }),
      ),
    (err: unknown) => err instanceof SetupError && /command/.test(err.message),
  );
});

test("claims may not override exp, nbf, iat or the user claim", () => {
  for (const claim of ["exp", "nbf", "iat", "sub"]) {
    assert.throws(
      () =>
        loadSetup(
          tempSetup({
            ...minimal,
            tokens: { claims: { [claim]: 1 } },
          }),
        ),
      (err: unknown) => err instanceof SetupError && new RegExp(claim).test(err.message),
    );
  }
  const custom = loadSetup(
    tempSetup({
      ...minimal,
      tokens: { userClaim: "uid", claims: { role: "x" } },
    }),
  );
  assert.equal(custom.tokens.userClaim, "uid");
  assert.deepEqual(custom.tokens.claims, { role: "x" });
  assert.throws(
    () =>
      loadSetup(
        tempSetup({
          ...minimal,
          tokens: { userClaim: "uid", claims: { uid: "x" } },
        }),
      ),
    (err: unknown) => err instanceof SetupError && /uid/.test(err.message),
  );
});

test("turnGraceCalls 0 with turnGrace true is an error", () => {
  assert.throws(
    () =>
      loadSetup(
        tempSetup({
          ...minimal,
          declared: { turnGraceCalls: 0 },
          optional: { turnGrace: true },
        }),
      ),
    (err: unknown) => err instanceof SetupError && /turnGraceCalls/.test(err.message),
  );
  const fine = loadSetup(
    tempSetup({
      ...minimal,
      declared: { turnGraceCalls: 0 },
      optional: { turnGrace: false },
    }),
  );
  assert.equal(fine.declared.turnGraceCalls, 0);
});

test("shared secret with a URL-only arrangement is an error", () => {
  assert.throws(
    () =>
      loadSetup(
        tempSetup({
          ...minimal,
          tokens: { type: "shared_secret" },
        }),
      ),
    (err: unknown) => err instanceof SetupError && /shared_secret/.test(err.message),
  );
  const ok = loadSetup(
    tempSetup({
      arrangements: {
        main: { command: "../server", baseUrl: "http://127.0.0.1:{port}/v1" },
      },
      tokens: { type: "shared_secret" },
    }),
  );
  assert.equal(ok.tokens.type, "shared_secret");
});

test("a listen port 0 with URL-only arrangements is an error", () => {
  assert.throws(
    () =>
      loadSetup(
        tempSetup({
          ...minimal,
          listen: { providerPort: 0, keysPort: 4001, silentKeysPort: 4002 },
        }),
      ),
    (err: unknown) => err instanceof SetupError && /providerPort/.test(err.message),
  );
  assert.throws(
    () =>
      loadSetup(
        tempSetup({
          arrangements: { main: { baseUrl: "http://127.0.0.1:1/v1" } },
        }),
      ),
    (err: unknown) => err instanceof SetupError && /listen/.test(err.message),
  );
  const ok = loadSetup(
    tempSetup({
      ...minimal,
      listen: { providerPort: 4000, keysPort: 4001, silentKeysPort: 4002 },
    }),
  );
  assert.equal(ok.listen.providerPort, 4000);
});

test("an unknown placeholder is an error and JSON text is not a placeholder", () => {
  assert.throws(
    () =>
      loadSetup(
        tempSetup({
          arrangements: {
            main: {
              command: "../server",
              args: ["{bogus}"],
              env: {},
              baseUrl: "http://127.0.0.1:{port}/v1",
            },
          },
        }),
      ),
    (err: unknown) => err instanceof SetupError && /bogus/.test(err.message),
  );
  assert.equal(fillPlaceholders('{"a":1}', values()), '{"a":1}');
});

test("defaults are filled and omitted declared and optional values stay omitted", () => {
  const setup = loadSetup(
    tempSetup({
      ...minimal,
      listen: { providerPort: 4000, keysPort: 4001, silentKeysPort: 4002 },
      declared: { maxTokens: 64 },
      optional: { cors: true },
    }),
  );
  assert.deepEqual(setup.tokens, {
    type: "keyset",
    issuer: "https://relay-conformance.invalid",
    audience: "relay-conformance",
    claims: {},
    userClaim: "sub",
  });
  assert.deepEqual(setup.limits, {
    runSeconds: 120,
    requestSeconds: 15,
    startSeconds: 20,
    recordSeconds: 5,
    toleranceSeconds: 3,
  });
  assert.deepEqual(setup.declared, { maxTokens: 64 });
  assert.deepEqual(setup.optional, { cors: true });
  assert.equal(setup.origin, "https://app.example");
  assert.equal(setup.listen.host, "127.0.0.1");
  assert.equal(setup.listen.advertiseHost, "127.0.0.1");
  assert.equal(setup.listen.providerPort, 4000);
  assert.equal(typeof setup.admittedUser, "string");
  assert.ok(setup.admittedUser.length > 0);
});

test("recordedMessages true needs arrangements.messages_on", () => {
  assert.throws(
    () =>
      loadSetup(
        tempSetup({
          ...minimal,
          optional: { recordedMessages: true },
        }),
      ),
    (err: unknown) =>
      err instanceof SetupError &&
      /recordedMessages/.test(err.message) &&
      /messages_on/.test(err.message),
  );
  const ok = loadSetup(
    tempSetup({
      ...minimal,
      arrangements: {
        ...minimal.arrangements,
        messages_on: { baseUrl: "http://127.0.0.1:1/v1" },
      },
      optional: { recordedMessages: true },
    }),
  );
  assert.equal(ok.optional.recordedMessages, true);
});

test("recordedActionContent true needs arrangements.action_content_on and reports true", () => {
  assert.throws(
    () =>
      loadSetup(
        tempSetup({
          ...minimal,
          optional: { recordedActionContent: true, reports: true },
        }),
      ),
    (err: unknown) =>
      err instanceof SetupError &&
      /recordedActionContent/.test(err.message) &&
      /action_content_on/.test(err.message),
  );
  const withArrangement = {
    ...minimal.arrangements,
    action_content_on: { baseUrl: "http://127.0.0.1:1/v1" },
  };
  assert.throws(
    () =>
      loadSetup(
        tempSetup({
          ...minimal,
          arrangements: withArrangement,
          optional: { recordedActionContent: true },
        }),
      ),
    (err: unknown) =>
      err instanceof SetupError &&
      /recordedActionContent/.test(err.message) &&
      /reports/.test(err.message),
  );
  assert.throws(
    () =>
      loadSetup(
        tempSetup({
          ...minimal,
          arrangements: withArrangement,
          optional: { recordedActionContent: true, reports: false },
        }),
      ),
    (err: unknown) =>
      err instanceof SetupError &&
      /recordedActionContent/.test(err.message) &&
      /reports/.test(err.message),
  );
  const ok = loadSetup(
    tempSetup({
      ...minimal,
      arrangements: withArrangement,
      optional: { recordedActionContent: true, reports: true },
    }),
  );
  assert.equal(ok.optional.recordedActionContent, true);
});

test("false or omitted recording features need no arrangement", () => {
  for (const optional of [
    {},
    { recordedMessages: false, recordedActionContent: false },
    { recordedMessages: false, recordedActionContent: false, reports: false },
  ]) {
    const setup = loadSetup(tempSetup({ ...minimal, optional }));
    assert.deepEqual(setup.optional, optional);
  }
});

test("messages_on and action_content_on are accepted arrangement names", () => {
  const setup = loadSetup(
    tempSetup({
      ...minimal,
      arrangements: {
        ...minimal.arrangements,
        messages_on: { baseUrl: "http://127.0.0.1:1/v1" },
        action_content_on: { baseUrl: "http://127.0.0.1:2/v1" },
      },
    }),
  );
  assert.equal(setup.arrangements.messages_on.urlOnly, true);
  assert.equal(setup.arrangements.action_content_on.urlOnly, true);
});

test("a setup without the recording keys loads as before", () => {
  const setup = loadSetup(
    tempSetup({
      ...minimal,
      optional: { cors: true },
    }),
  );
  assert.deepEqual(setup.optional, { cors: true });
  assert.deepEqual(Object.keys(setup.arrangements), ["main"]);
});

test("placeholders are filled per arrangement", () => {
  const v = values();
  assert.equal(
    fillPlaceholders(
      "http://suite:{port}/x?u={providerUrl}&k={providerKey}&j={jwksUrl}&s={silentJwksUrl}&i={issuer}&a={audience}&sec={sharedSecret}&o={origin}&ad={admittedUser}",
      v,
    ),
    "http://suite:12345/x?u=http://127.0.0.1:4100/v1&k=pk_test&j=http://127.0.0.1:4101/jwks.json&s=http://127.0.0.1:4102/jwks.json&i=https://relay-conformance.invalid&a=relay-conformance&sec=shared-secret-value&o=https://app.example&ad=user-1",
  );
  // A second arrangement gets its own port.
  assert.equal(fillPlaceholders("http://127.0.0.1:{port}", values({ port: 12346 })), "http://127.0.0.1:12346");

  const file = tempSetup({
    arrangements: {
      main: {
        command: "../server",
        args: ["--port", "{port}"],
        env: { PROVIDER_URL: "{providerUrl}", ISSUER: "{issuer}" },
        baseUrl: "http://127.0.0.1:{port}/v1",
      },
    },
    origin: "https://app.example",
  });
  const setup = loadSetup(file);
  const resolved = resolveArrangement(setup, "main", values());
  assert.equal(resolved.baseUrl, "http://127.0.0.1:12345/v1");
  assert.deepEqual(resolved.args, ["--port", "12345"]);
  assert.deepEqual(resolved.env, {
    PROVIDER_URL: "http://127.0.0.1:4100/v1",
    ISSUER: "https://relay-conformance.invalid",
  });
});
