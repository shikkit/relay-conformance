import {
  createHmac,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { registerSecret } from "../report/output.ts";
import type { TokensConfig } from "../setup/load.ts";

export const UNUSABLE_KID = "rc-unusable-key";

export interface KeyMaterial {
  type: "keyset" | "shared_secret";
  kidA: string;
  kidB: string;
  publicKeyA: KeyObject;
  publicKeyB: KeyObject;
  privateKeyA: KeyObject;
  privateKeyB: KeyObject;
  roguePrivateKey: KeyObject;
  sharedSecret: string;
  issuer: string;
  audience: string;
  userClaim: string;
  claims: Record<string, unknown>;
}

function registerPrivateKey(privateKey: KeyObject): void {
  const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  registerSecret(pem);
  const der = privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url");
  registerSecret(der);
}

export function generateKeyMaterial(
  config: TokensConfig,
  sharedSecretInput?: string,
): KeyMaterial {
  const keyA = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyB = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const rogue = generateKeyPairSync("rsa", { modulusLength: 2048 });
  registerPrivateKey(keyA.privateKey);
  registerPrivateKey(keyB.privateKey);
  registerPrivateKey(rogue.privateKey);
  const sharedSecret = sharedSecretInput ?? randomBytes(32).toString("base64url");
  registerSecret(sharedSecret);
  return {
    type: config.type,
    kidA: "rc-key-a",
    kidB: "rc-key-b",
    publicKeyA: keyA.publicKey,
    publicKeyB: keyB.publicKey,
    privateKeyA: keyA.privateKey,
    privateKeyB: keyB.privateKey,
    roguePrivateKey: rogue.privateKey,
    sharedSecret,
    issuer: config.issuer,
    audience: config.audience,
    userClaim: config.userClaim,
    claims: config.claims,
  };
}

export interface TokenOptions {
  kind?: "normal" | "missing" | "random" | "wrong-key";
  user?: string;
  omitUser?: boolean;
  iss?: string | null;
  aud?: string | string[] | null;
  exp?: number | string;
  nbf?: number | string;
  iat?: number | string;
  key?: "A" | "B";
  extra?: Record<string, unknown>;
  nowSeconds?: number;
  lifetimeSeconds?: number;
}

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function createToken(keys: KeyMaterial, options: TokenOptions = {}): string | undefined {
  const kind = options.kind ?? "normal";
  if (kind === "missing") return undefined;
  if (kind === "random") {
    const token = `random-${randomBytes(12).toString("hex")}`;
    registerSecret(token);
    return token;
  }

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = { ...keys.claims, ...(options.extra ?? {}) };
  if (options.iss === undefined) payload.iss = keys.issuer;
  else if (options.iss === null) delete payload.iss;
  else payload.iss = options.iss;
  if (options.aud === undefined) payload.aud = keys.audience;
  else if (options.aud === null) delete payload.aud;
  else payload.aud = options.aud;
  payload.iat = options.iat !== undefined ? options.iat : now;
  payload.exp =
    options.exp !== undefined ? options.exp : now + (options.lifetimeSeconds ?? 300);
  if (options.nbf !== undefined) payload.nbf = options.nbf;
  if (!options.omitUser && options.user !== undefined) {
    payload[keys.userClaim] = options.user;
  }

  if (keys.type === "shared_secret") {
    const header = { alg: "HS256", typ: "JWT" };
    const input = `${base64urlJson(header)}.${base64urlJson(payload)}`;
    let secret: Buffer;
    let key: string | Buffer;
    if (kind === "wrong-key") {
      secret = randomBytes(32);
      key = secret;
    } else {
      secret = Buffer.from(keys.sharedSecret, "base64url");
      key = secret;
    }
    const signature = createHmac("sha256", key).update(input).digest("base64url");
    const token = `${input}.${signature}`;
    registerSecret(token);
    return token;
  }

  const kid = options.key === "B" ? keys.kidB : keys.kidA;
  const header = { alg: "RS256", typ: "JWT", kid };
  const input = `${base64urlJson(header)}.${base64urlJson(payload)}`;
  let privateKey = keys.privateKeyA;
  if (kind === "wrong-key") privateKey = keys.roguePrivateKey;
  else if (options.key === "B") privateKey = keys.privateKeyB;
  const signature = sign("sha256", Buffer.from(input, "utf8"), privateKey).toString("base64url");
  const token = `${input}.${signature}`;
  registerSecret(token);
  return token;
}

export function bearerValue(token: string): string {
  return `Bearer ${token}`;
}
