import type { FakeProvider } from "../provider/fake.ts";
import type { HttpClient, Ledger } from "../http/client.ts";
import type { KeyServers } from "../keys/server.ts";
import type { KeyMaterial, TokenOptions } from "../keys/tokens.ts";
import type { RecordStore } from "../setup/records.ts";
import type { Declared, Limits, OptionalFeatures, Setup } from "../setup/load.ts";
import { endpointChat } from "./endpoint.ts";
import { authChecks } from "./auth.ts";
import {
  errorsInvalidRequest,
  errorsNoSecrets,
  errorsShape,
  upstreamChecks,
} from "./errors.ts";
import {
  limitsAdmittedUsers,
  limitsConcurrency,
  limitsKillSwitch,
  limitsPerUser,
  limitsRefuseBeforeBodyAuth,
  limitsRefuseBeforeBodySize,
  limitsRequestSize,
  limitsTenant,
  limitsTurnGrace,
  upstreamTimeout,
} from "./limits.ts";
import { corsChecks } from "./cors.ts";
import { reportsChecks } from "./reports.ts";
import { actionsOffChecks } from "./actions-off.ts";
import { recordsChecks } from "./records.ts";
import { interactionsChecks } from "./interactions.ts";
import { contentChecks } from "./content.ts";
import { estimateChecks } from "./estimate.ts";
import { requestChecks } from "./request.ts";
import { streamChecks } from "./stream.ts";
import { quickOfferedChecks } from "./quick.ts";

export type ContractId = "wire.relay" | "auth.relay";
export type ContractVersion = "1.11.1" | "1.4.0";
export type Level = "full" | "quick";
export type Stage = "first" | "parallel" | "final";

export type Need =
  | "maxTokens"
  | "tokensPerUser"
  | "requestsAtOnce"
  | "maxRequestBytes"
  | "turnGraceCalls"
  | "turnGraceSeconds"
  | "providerTimeoutSeconds"
  | "streamSilenceSeconds"
  | "keyWaitSeconds"
  | "records"
  | "interactionField"
  | "switched_off"
  | "admitted_users"
  | "silent_keys"
  | "tenant_at_limit"
  | "messages_on"
  | "action_content_on"
  | "keyset";

export type OptionalKey = keyof OptionalFeatures;

export type Outcome =
  | { result: "passed" }
  | { result: "failed"; expected: string; observed: string }
  | { result: "not_offered" }
  | { result: "not_checked"; reason: string };

export class RelayFailure extends Error {
  expected: string;
  observed: string;

  constructor(expected: string, observed: string) {
    super(`${expected}: ${observed}`);
    this.name = "RelayFailure";
    this.expected = expected;
    this.observed = observed;
  }
}

export interface TokenFactory {
  create(options?: TokenOptions): string | undefined;
  bearer(token: string): string;
}

export interface NotOfferedProbe {
  offered: boolean;
  observed?: string;
}

export interface CheckContext {
  setup: Setup;
  arrangement: string;
  baseUrl: string;
  client: HttpClient;
  clients: Record<string, HttpClient>;
  fake: FakeProvider;
  keys: KeyServers;
  keyMaterial: KeyMaterial;
  tokens: TokenFactory;
  records: RecordStore;
  ledger: Ledger;
  declared: Declared;
  limits: Limits;
  origin: string;
  admittedUser: string;
  providerKey: string;
  user: string;
  newUser(): string;
  signal: AbortSignal;
}

export interface CheckDefinition {
  id: string;
  title: string;
  contract: ContractId;
  version: ContractVersion;
  section: string;
  levels: Level[];
  needs?: Need[];
  notOfferedNeeds?: Need[];
  optional?: OptionalKey;
  stage: Stage;
  run(context: CheckContext): Outcome | Promise<Outcome>;
  notOffered?: (context: CheckContext) => NotOfferedProbe | Promise<NotOfferedProbe>;
}

export const CONTRACT_VERSIONS: { id: ContractId; version: ContractVersion }[] = [
  { id: "wire.relay", version: "1.11.1" },
  { id: "auth.relay", version: "1.4.0" },
];

export const NEVER_CHECKED: string[] = [
  "What the relay does when its own usage store fails (§4 r.9).",
  "What it keeps across a restart (§4 r.9).",
  "The end of a whole limit window (§7).",
  "The 15 minutes of §11.",
  "Whether the relay documents its values.",
];

export const CHECKS: CheckDefinition[] = [
  endpointChat,
  ...authChecks,
  errorsShape,
  errorsInvalidRequest,
  errorsNoSecrets,
  limitsRequestSize,
  limitsRefuseBeforeBodySize,
  limitsRefuseBeforeBodyAuth,
  ...requestChecks,
  ...streamChecks,
  ...upstreamChecks,
  upstreamTimeout,
  limitsPerUser,
  limitsTurnGrace,
  limitsConcurrency,
  limitsKillSwitch,
  limitsAdmittedUsers,
  limitsTenant,
  ...estimateChecks,
  ...corsChecks,
  ...reportsChecks,
  ...actionsOffChecks,
  ...recordsChecks,
  ...interactionsChecks,
  ...contentChecks,
  ...quickOfferedChecks,
];
