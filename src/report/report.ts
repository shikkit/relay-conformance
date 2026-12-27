import {
  CONTRACT_VERSIONS,
  NEVER_CHECKED,
  type CheckDefinition,
  type Level,
  type Outcome,
} from "../checks/list.ts";
import type { Setup } from "../setup/load.ts";
import { cleanRelayText, redact } from "./output.ts";

export const PUBLIC_CONTRACT =
  "https://github.com/shikkit/shikkit-flutter/blob/main/docs/contracts/proxy-wire.md";

export const REPORT_NOTES: string[] = [
  "A relay whose provider is not in the OpenAI chat-completions format is not supported in this version.",
];

export interface ReportResult {
  id: string;
  title: string;
  contract: string;
  version: string;
  section: string;
  optional: boolean;
  result: string;
  expected: string;
  observed: string;
  reason: string;
}

export interface ReportData {
  suite: "relay-conformance";
  level: Level;
  startedAt: string;
  durationMs: number;
  contracts: { id: string; version: string }[];
  publicContract: string;
  verdict: string;
  reasons: string[];
  results: ReportResult[];
  neverChecked: string[];
  notes: string[];
}

export interface CheckRun {
  check: CheckDefinition;
  outcome: Outcome;
}

export interface Verdict {
  verdict: string;
  reasons: string[];
  exitCode: number;
}

function clip(text: string): string {
  return redact(cleanRelayText(text, 200));
}

export function toReportResult(check: CheckDefinition, outcome: Outcome): ReportResult {
  return {
    id: check.id,
    title: check.title,
    contract: check.contract,
    version: check.version,
    section: check.section,
    optional: check.optional !== undefined,
    result: outcome.result,
    expected: outcome.result === "failed" ? clip(outcome.expected) : "",
    observed: outcome.result === "failed" ? clip(outcome.observed) : "",
    reason: outcome.result === "not_checked" ? clip(outcome.reason) : "",
  };
}

function isMustCheck(check: CheckDefinition, setup: Setup): boolean {
  if (check.optional === undefined) return true;
  return setup.optional[check.optional] === true;
}

export function computeFullVerdict(
  runs: CheckRun[],
  setup: Setup,
  options: { completed: boolean; stopReason?: string; firstStepFailed?: boolean },
): Verdict {
  const reasons: string[] = [];
  const failed = runs.filter((run) => run.outcome.result === "failed");
  const notChecked = runs.filter(
    (run) => run.outcome.result === "not_checked" && isMustCheck(run.check, setup),
  );

  if (!options.completed) {
    reasons.push(options.stopReason ?? "the run did not reach its end");
  }
  for (const run of failed) {
    const outcome = run.outcome as Extract<Outcome, { result: "failed" }>;
    reasons.push(
      `rule ${run.check.id} failed (expected: ${clip(outcome.expected)}; observed: ${clip(outcome.observed)})`,
    );
  }
  for (const run of notChecked) {
    const outcome = run.outcome as Extract<Outcome, { result: "not_checked" }>;
    reasons.push(`rule ${run.check.id} was not checked: ${clip(outcome.reason)}`);
  }

  const canBeConformant =
    options.completed &&
    failed.length === 0 &&
    notChecked.length === 0 &&
    options.stopReason === undefined;
  if (canBeConformant) {
    return { verdict: "conformant", reasons: [], exitCode: 0 };
  }

  let exitCode: number;
  if (!options.completed || options.firstStepFailed) exitCode = 2;
  else if (failed.length > 0) exitCode = 1;
  else exitCode = 2;
  return { verdict: "not conformant", reasons, exitCode };
}

export function computeQuickVerdict(
  runs: CheckRun[],
  options: { completed: boolean; stopReason?: string; noAnswerAtAll?: boolean },
): Verdict {
  const reasons: string[] = [];
  const failed = runs.filter((run) => run.outcome.result === "failed");
  const incomplete = !options.completed || options.noAnswerAtAll === true;

  if (incomplete) {
    reasons.push(
      options.stopReason ??
        (options.noAnswerAtAll ? "no request got an answer" : "the run did not finish"),
    );
  }
  for (const run of failed) {
    const outcome = run.outcome as Extract<Outcome, { result: "failed" }>;
    reasons.push(
      `rule ${run.check.id} failed (expected: ${clip(outcome.expected)}; observed: ${clip(outcome.observed)})`,
    );
  }
  if (incomplete) {
    return { verdict: "incomplete", reasons, exitCode: 2 };
  }
  if (failed.length > 0) {
    return { verdict: "failed", reasons, exitCode: 1 };
  }
  return { verdict: "nothing failed", reasons: [], exitCode: 0 };
}

function withoutConformant(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/conformant/gi, "[removed]");
  if (Array.isArray(value)) return value.map((item) => withoutConformant(item));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = withoutConformant(item);
    }
    return out;
  }
  return value;
}

export function sanitizeQuickReport(report: ReportData): ReportData {
  return withoutConformant(report) as ReportData;
}

export function sanitizeQuickScreen(screen: string): string {
  return screen.replace(/conformant/gi, "[removed]");
}

export function buildReport(input: {
  level: Level;
  startedAtMs: number;
  durationMs: number;
  verdict: string;
  reasons: string[];
  results: ReportResult[];
}): ReportData {
  return {
    suite: "relay-conformance",
    level: input.level,
    startedAt: new Date(input.startedAtMs).toISOString(),
    durationMs: Math.max(0, Math.round(input.durationMs)),
    contracts: CONTRACT_VERSIONS.map((item) => ({ id: item.id, version: item.version })),
    publicContract: PUBLIC_CONTRACT,
    verdict: input.verdict,
    reasons: input.reasons,
    results: input.results,
    neverChecked: [...NEVER_CHECKED],
    notes: [...REPORT_NOTES],
  };
}

export function formatReport(report: ReportData): string {
  const lines: string[] = [];
  lines.push(`relay-conformance — ${report.level} level`);
  lines.push(`started: ${report.startedAt}  duration: ${report.durationMs} ms`);
  lines.push(
    `contracts: ${report.contracts.map((c) => `${c.id} ${c.version}`).join(", ")}`,
  );
  lines.push(`public contract: ${report.publicContract}`);
  lines.push("");
  lines.push("results:");
  for (const result of report.results) {
    lines.push(
      `  ${result.id}: ${result.result} — ${result.title} [${result.contract} ${result.version} §${result.section}]`,
    );
    if (result.expected.length > 0 || result.observed.length > 0) {
      lines.push(`    expected: ${result.expected}`);
      lines.push(`    observed: ${result.observed}`);
    }
    if (result.reason.length > 0) {
      lines.push(`    reason: ${result.reason}`);
    }
  }
  lines.push("");
  lines.push(`verdict: ${report.verdict}`);
  for (const reason of report.reasons) {
    lines.push(`  - ${reason}`);
  }
  lines.push("");
  lines.push("not checked:");
  const notChecked = report.results.filter((result) => result.result === "not_checked");
  if (notChecked.length === 0) {
    lines.push("  (none)");
  } else {
    for (const result of notChecked) {
      lines.push(`  - ${result.id}: ${result.reason}`);
    }
  }
  lines.push("");
  lines.push("never checked:");
  for (const item of report.neverChecked) {
    lines.push(`  - ${item}`);
  }
  lines.push("");
  lines.push("notes:");
  for (const note of report.notes) {
    lines.push(`  - ${note}`);
  }
  lines.push("");
  return lines.join("\n");
}
