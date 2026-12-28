import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupError";
  }
}

export interface Arrangement {
  baseUrl: string;
  command?: string;
  args: string[];
  env: Record<string, string>;
  urlOnly: boolean;
}

export interface TokensConfig {
  type: "keyset" | "shared_secret";
  issuer: string;
  audience: string;
  claims: Record<string, unknown>;
  userClaim: string;
}

export interface RecordsConfig {
  from: "stdout" | "file";
  path?: string;
  interactionField?: string;
}

export interface Declared {
  maxTokens?: number;
  tokensPerUser?: number;
  requestsAtOnce?: number;
  maxRequestBytes?: number;
  turnGraceCalls?: number;
  turnGraceSeconds?: number;
  providerTimeoutSeconds?: number;
  streamSilenceSeconds?: number;
  keyWaitSeconds?: number;
}

export interface OptionalFeatures {
  cors?: boolean;
  reports?: boolean;
  actionsOff?: boolean;
  turnGrace?: boolean;
  admittedUsers?: boolean;
  interactions?: boolean;
  tenantLimits?: boolean;
  requestId?: boolean;
  recordedMessages?: boolean;
  recordedActionContent?: boolean;
}

export interface ListenConfig {
  host: string;
  advertiseHost: string;
  providerPort: number;
  keysPort: number;
  silentKeysPort: number;
}

export interface Limits {
  runSeconds: number;
  requestSeconds: number;
  startSeconds: number;
  recordSeconds: number;
  toleranceSeconds: number;
}

export interface Setup {
  sourcePath: string;
  dir: string;
  arrangements: Record<string, Arrangement>;
  tokens: TokensConfig;
  records?: RecordsConfig;
  declared: Declared;
  optional: OptionalFeatures;
  origin: string;
  admittedUser: string;
  listen: ListenConfig;
  limits: Limits;
}

export interface PlaceholderValues {
  port: number;
  providerUrl: string;
  providerKey: string;
  jwksUrl: string;
  silentJwksUrl: string;
  issuer: string;
  audience: string;
  sharedSecret: string;
  origin: string;
  admittedUser: string;
}

export interface ResolvedArrangement {
  name: string;
  baseUrl: string;
  command?: string;
  args: string[];
  env: Record<string, string>;
  urlOnly: boolean;
  cwd: string;
}

const TOP_KEYS = [
  "arrangements",
  "tokens",
  "records",
  "declared",
  "optional",
  "origin",
  "admittedUser",
  "listen",
  "limits",
];
const ARRANGEMENT_NAMES = [
  "main",
  "switched_off",
  "admitted_users",
  "silent_keys",
  "tenant_at_limit",
  "messages_on",
  "action_content_on",
];
const ARRANGEMENT_KEYS = ["command", "args", "env", "baseUrl"];
const TOKEN_KEYS = ["type", "issuer", "audience", "claims", "userClaim"];
const RECORD_KEYS = ["from", "path", "interactionField"];
const DECLARED_KEYS = [
  "maxTokens",
  "tokensPerUser",
  "requestsAtOnce",
  "maxRequestBytes",
  "turnGraceCalls",
  "turnGraceSeconds",
  "providerTimeoutSeconds",
  "streamSilenceSeconds",
  "keyWaitSeconds",
];
const OPTIONAL_KEYS = [
  "cors",
  "reports",
  "actionsOff",
  "turnGrace",
  "admittedUsers",
  "interactions",
  "tenantLimits",
  "requestId",
  "recordedMessages",
  "recordedActionContent",
];
const LISTEN_KEYS = ["host", "advertiseHost", "providerPort", "keysPort", "silentKeysPort"];
const LIMIT_KEYS = ["runSeconds", "requestSeconds", "startSeconds", "recordSeconds", "toleranceSeconds"];
const KNOWN_PLACEHOLDERS = [
  "port",
  "providerUrl",
  "providerKey",
  "jwksUrl",
  "silentJwksUrl",
  "issuer",
  "audience",
  "sharedSecret",
  "origin",
  "admittedUser",
];
const PLACEHOLDER_RE = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new SetupError(message);
}

function checkKeys(obj: Record<string, unknown>, allowed: string[], where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`${where}: unknown key "${key}"`);
  }
}

function wantString(value: unknown, where: string): string {
  if (typeof value !== "string") fail(`${where}: wrong type, expected text`);
  return value;
}

function wantNumber(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    fail(`${where}: wrong type, expected number`);
  }
  return value;
}

function wantPort(value: unknown, where: string): number {
  const n = wantNumber(value, where);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    fail(`${where}: wrong type, expected a port number`);
  }
  return n;
}

function wantBoolean(value: unknown, where: string): boolean {
  if (typeof value !== "boolean") fail(`${where}: wrong type, expected boolean`);
  return value;
}

function wantStringArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) fail(`${where}: wrong type, expected list of text`);
  return value.map((item, index) => wantString(item, `${where}[${index}]`));
}

function checkPlaceholders(text: string, where: string): void {
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const name = match[1];
    if (!KNOWN_PLACEHOLDERS.includes(name)) {
      fail(`${where}: unknown placeholder "{${name}}"`);
    }
  }
}

export function fillPlaceholders(text: string, values: PlaceholderValues): string {
  return text.replace(PLACEHOLDER_RE, (_full, name: string) => {
    if (!KNOWN_PLACEHOLDERS.includes(name)) fail(`unknown placeholder "{${name}}"`);
    const value = (values as unknown as Record<string, unknown>)[name];
    if (value === undefined) fail(`unknown placeholder "{${name}}"`);
    return String(value);
  });
}

export function loadSetup(filePath: string): Setup {
  const absolute = resolve(filePath);
  let text: string;
  try {
    text = readFileSync(absolute, "utf8");
  } catch (err) {
    fail(`cannot read setup file ${absolute}: ${(err as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    fail(`setup file ${absolute} is not valid JSON: ${(err as Error).message}`);
  }
  if (!isObject(raw)) fail(`setup file ${absolute}: top level must be an object`);
  checkKeys(raw, TOP_KEYS, "setup");

  if (!isObject(raw.arrangements)) {
    fail("setup: wrong type for \"arrangements\", expected an object");
  }
  checkKeys(raw.arrangements, ARRANGEMENT_NAMES, "arrangements");
  if (!("main" in raw.arrangements)) {
    fail('setup: arrangements must include "main"');
  }
  const arrangements: Record<string, Arrangement> = {};
  for (const [name, value] of Object.entries(raw.arrangements)) {
    const where = `arrangements.${name}`;
    if (!isObject(value)) fail(`${where}: wrong type, expected an object`);
    checkKeys(value, ARRANGEMENT_KEYS, where);
    const baseUrl = wantString(value.baseUrl, `${where}.baseUrl`);
    if (baseUrl.length === 0) fail(`${where}.baseUrl: must not be empty`);
    checkPlaceholders(baseUrl, `${where}.baseUrl`);
    const hasCommand = "command" in value && value.command !== undefined;
    if (!hasCommand) {
      if ("args" in value && value.args !== undefined) {
        fail(`${where}.args: needs "command" in the arrangement`);
      }
      if ("env" in value && value.env !== undefined) {
        fail(`${where}.env: needs "command" in the arrangement`);
      }
      arrangements[name] = { baseUrl, args: [], env: {}, urlOnly: true };
      continue;
    }
    const command = wantString(value.command, `${where}.command`);
    if (command.length === 0) fail(`${where}.command: must not be empty`);
    checkPlaceholders(command, `${where}.command`);
    const args =
      value.args === undefined ? [] : wantStringArray(value.args, `${where}.args`);
    args.forEach((arg, index) => checkPlaceholders(arg, `${where}.args[${index}]`));
    let env: Record<string, string> = {};
    if (value.env !== undefined) {
      if (!isObject(value.env)) fail(`${where}.env: wrong type, expected an object`);
      env = {};
      for (const [key, item] of Object.entries(value.env)) {
        const envWhere = `${where}.env.${key}`;
        const str = wantString(item, envWhere);
        checkPlaceholders(str, envWhere);
        env[key] = str;
      }
    }
    arrangements[name] = { baseUrl, command, args, env, urlOnly: false };
  }

  const tokensRaw = raw.tokens === undefined ? {} : raw.tokens;
  if (!isObject(tokensRaw)) fail('setup: wrong type for "tokens", expected an object');
  checkKeys(tokensRaw, TOKEN_KEYS, "tokens");
  const tokenType = tokensRaw.type === undefined ? "keyset" : tokensRaw.type;
  if (tokenType !== "keyset" && tokenType !== "shared_secret") {
    fail('tokens.type: wrong type, expected "keyset" or "shared_secret"');
  }
  const issuer =
    tokensRaw.issuer === undefined
      ? "https://relay-conformance.invalid"
      : wantString(tokensRaw.issuer, "tokens.issuer");
  const audience =
    tokensRaw.audience === undefined
      ? "relay-conformance"
      : wantString(tokensRaw.audience, "tokens.audience");
  const userClaim =
    tokensRaw.userClaim === undefined
      ? "sub"
      : wantString(tokensRaw.userClaim, "tokens.userClaim");
  if (userClaim.length === 0) fail("tokens.userClaim: must not be empty");
  let claims: Record<string, unknown> = {};
  if (tokensRaw.claims !== undefined) {
    if (!isObject(tokensRaw.claims)) fail('tokens: wrong type for "claims", expected an object');
    for (const key of Object.keys(tokensRaw.claims)) {
      if (key === "exp" || key === "nbf" || key === "iat" || key === userClaim) {
        fail(`tokens.claims.${key}: may not override "${key}"`);
      }
    }
    claims = { ...tokensRaw.claims };
  }
  const tokens: TokensConfig = { type: tokenType, issuer, audience, claims, userClaim };

  let records: RecordsConfig | undefined;
  if (raw.records !== undefined) {
    if (!isObject(raw.records)) fail('setup: wrong type for "records", expected an object');
    checkKeys(raw.records, RECORD_KEYS, "records");
    if (raw.records.from !== "stdout" && raw.records.from !== "file") {
      fail('records.from: wrong type, expected "stdout" or "file"');
    }
    const from = raw.records.from;
    if (from === "file") {
      if (typeof raw.records.path !== "string" || raw.records.path.length === 0) {
        fail('records.path: required text when records.from is "file"');
      }
    } else if (raw.records.path !== undefined) {
      wantString(raw.records.path, "records.path");
    }
    if (
      raw.records.interactionField !== undefined &&
      (typeof raw.records.interactionField !== "string" ||
        raw.records.interactionField.length === 0)
    ) {
      fail("records.interactionField: wrong type, expected non-empty text");
    }
    records = { from };
    if (raw.records.path !== undefined) records.path = raw.records.path as string;
    if (raw.records.interactionField !== undefined) {
      records.interactionField = raw.records.interactionField as string;
    }
  }

  const declared: Declared = {};
  if (raw.declared !== undefined) {
    if (!isObject(raw.declared)) fail('setup: wrong type for "declared", expected an object');
    checkKeys(raw.declared, DECLARED_KEYS, "declared");
    for (const key of DECLARED_KEYS) {
      if (raw.declared[key] !== undefined) {
        (declared as Record<string, number>)[key] = wantNumber(raw.declared[key], `declared.${key}`);
      }
    }
  }

  const optional: OptionalFeatures = {};
  if (raw.optional !== undefined) {
    if (!isObject(raw.optional)) fail('setup: wrong type for "optional", expected an object');
    checkKeys(raw.optional, OPTIONAL_KEYS, "optional");
    for (const key of OPTIONAL_KEYS) {
      if (raw.optional[key] !== undefined) {
        (optional as Record<string, boolean>)[key] = wantBoolean(raw.optional[key], `optional.${key}`);
      }
    }
  }

  if (declared.turnGraceCalls === 0 && optional.turnGrace === true) {
    fail("declared.turnGraceCalls: 0 cannot be used with optional.turnGrace true");
  }
  if (optional.recordedMessages === true && arrangements.messages_on === undefined) {
    fail('optional.recordedMessages: true needs arrangements.messages_on');
  }
  if (optional.recordedActionContent === true) {
    if (arrangements.action_content_on === undefined) {
      fail('optional.recordedActionContent: true needs arrangements.action_content_on');
    }
    if (optional.reports !== true) {
      fail("optional.recordedActionContent: true needs optional.reports true");
    }
  }

  const urlOnlyNames = Object.entries(arrangements)
    .filter(([, arrangement]) => arrangement.urlOnly)
    .map(([name]) => name);
  if (tokens.type === "shared_secret" && urlOnlyNames.length > 0) {
    fail(
      `tokens.type: shared_secret needs arrangements that start a relay; ${urlOnlyNames.join(", ")} only has a baseUrl`,
    );
  }

  const origin =
    raw.origin === undefined ? "https://app.example" : wantString(raw.origin, "origin");
  if (origin.length === 0) fail("origin: must not be empty");

  let admittedUser: string;
  if (raw.admittedUser === undefined) {
    admittedUser = `user-${randomBytes(6).toString("hex")}`;
  } else {
    admittedUser = wantString(raw.admittedUser, "admittedUser");
    if (admittedUser.length === 0) fail("admittedUser: must not be empty");
  }

  const listenRaw = raw.listen === undefined ? {} : raw.listen;
  if (!isObject(listenRaw)) fail('setup: wrong type for "listen", expected an object');
  checkKeys(listenRaw, LISTEN_KEYS, "listen");
  const listen: ListenConfig = {
    host: listenRaw.host === undefined ? "127.0.0.1" : wantString(listenRaw.host, "listen.host"),
    advertiseHost:
      listenRaw.advertiseHost === undefined
        ? "127.0.0.1"
        : wantString(listenRaw.advertiseHost, "listen.advertiseHost"),
    providerPort:
      listenRaw.providerPort === undefined
        ? 0
        : wantPort(listenRaw.providerPort, "listen.providerPort"),
    keysPort:
      listenRaw.keysPort === undefined ? 0 : wantPort(listenRaw.keysPort, "listen.keysPort"),
    silentKeysPort:
      listenRaw.silentKeysPort === undefined
        ? 0
        : wantPort(listenRaw.silentKeysPort, "listen.silentKeysPort"),
  };
  if (urlOnlyNames.length > 0) {
    if (listen.providerPort === 0) {
      fail("listen.providerPort: must be a fixed port with URL-only arrangements");
    }
    if (listen.keysPort === 0) {
      fail("listen.keysPort: must be a fixed port with URL-only arrangements");
    }
    if (listen.silentKeysPort === 0) {
      fail("listen.silentKeysPort: must be a fixed port with URL-only arrangements");
    }
  }

  const limitsRaw = raw.limits === undefined ? {} : raw.limits;
  if (!isObject(limitsRaw)) fail('setup: wrong type for "limits", expected an object');
  checkKeys(limitsRaw, LIMIT_KEYS, "limits");
  const limits: Limits = {
    runSeconds:
      limitsRaw.runSeconds === undefined
        ? 120
        : wantNumber(limitsRaw.runSeconds, "limits.runSeconds"),
    requestSeconds:
      limitsRaw.requestSeconds === undefined
        ? 15
        : wantNumber(limitsRaw.requestSeconds, "limits.requestSeconds"),
    startSeconds:
      limitsRaw.startSeconds === undefined
        ? 20
        : wantNumber(limitsRaw.startSeconds, "limits.startSeconds"),
    recordSeconds:
      limitsRaw.recordSeconds === undefined
        ? 5
        : wantNumber(limitsRaw.recordSeconds, "limits.recordSeconds"),
    toleranceSeconds:
      limitsRaw.toleranceSeconds === undefined
        ? 3
        : wantNumber(limitsRaw.toleranceSeconds, "limits.toleranceSeconds"),
  };

  return {
    sourcePath: absolute,
    dir: dirname(absolute),
    arrangements,
    tokens,
    records,
    declared,
    optional,
    origin,
    admittedUser,
    listen,
    limits,
  };
}

export function resolveArrangement(
  setup: Setup,
  name: string,
  values: PlaceholderValues,
): ResolvedArrangement {
  const arrangement = setup.arrangements[name];
  if (!arrangement) fail(`unknown arrangement "${name}"`);
  const baseUrl = fillPlaceholders(arrangement.baseUrl, values);
  const args = arrangement.args.map((arg) => fillPlaceholders(arg, values));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(arrangement.env)) {
    env[key] = fillPlaceholders(value, values);
  }
  if (arrangement.urlOnly) {
    return { name, baseUrl, args: [], env: {}, urlOnly: true, cwd: setup.dir };
  }
  const command = arrangement.command ?? "";
  const resolvedCommand = isAbsolute(command) ? command : resolve(setup.dir, command);
  return {
    name,
    baseUrl,
    command: resolvedCommand,
    args,
    env,
    urlOnly: false,
    cwd: setup.dir,
  };
}
