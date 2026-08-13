import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Authorship, Severity, ValidationResult, VerdictStatus } from "../policy/types.js";
import { RULES_BY_ID } from "../policy/rules.js";

/**
 * Verdict telemetry — the feedback half of the pattern.
 *
 * Every validation writes one record per rule evaluated. That turns policy
 * enforcement into a dataset, which is the only way to answer whether agent
 * contributions are improving, and the only way to tell a rule engineers keep
 * violating from a rule that is badly designed.
 *
 * Append-only JSONL because the write must never fail the validation that
 * produced it. Telemetry that can break the tool it measures gets turned off.
 */

export interface VerdictRecord {
  ts: string;
  repo: string;
  workflow: string;
  ruleId: string;
  status: VerdictStatus;
  severity: Severity;
  authorship: Authorship;
  findings: number;
}

export interface ScorecardRuleRow {
  ruleId: string;
  title: string;
  evaluated: number;
  failed: number;
  failureRate: number;
}

export interface Scorecard {
  totalValidations: number;
  byAuthorship: Record<Authorship, { evaluated: number; failed: number; passRate: number }>;
  rules: ScorecardRuleRow[];
  /** Repos whose most recent validation passed, over repos seen. */
  reposPassing: { passing: number; total: number };
}

const DEFAULT_LOG = join(".forge", "verdicts.jsonl");

export interface TelemetryOptions {
  /** Log path, relative to cwd unless absolute. */
  logPath?: string;
  /** Injectable clock so tests and recorded demo runs are deterministic. */
  now?: () => string;
}

export async function recordValidation(
  result: ValidationResult,
  authorship: Authorship,
  options: TelemetryOptions = {},
): Promise<VerdictRecord[]> {
  const logPath = options.logPath ?? DEFAULT_LOG;
  const now = options.now ?? (() => new Date().toISOString());
  const ts = now();

  const records: VerdictRecord[] = result.verdicts.map((v) => ({
    ts,
    repo: result.repo,
    workflow: result.workflowPath,
    ruleId: v.ruleId,
    status: v.status,
    severity: RULES_BY_ID.get(v.ruleId)?.severity ?? "error",
    authorship,
    findings: v.findings.length,
  }));

  try {
    await mkdir(dirname(logPath), { recursive: true });
    await appendFile(logPath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  } catch {
    // Deliberately swallowed. A validation must not fail because the metrics
    // sink is unwritable — the verdict is the product, the record is the
    // by-product.
  }

  return records;
}

export async function readRecords(logPath = DEFAULT_LOG): Promise<VerdictRecord[]> {
  let raw: string;
  try {
    raw = await readFile(logPath, "utf8");
  } catch {
    return [];
  }
  const records: VerdictRecord[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as VerdictRecord);
    } catch {
      // Skip a torn line rather than discarding the whole history.
    }
  }
  return records;
}

/**
 * Aggregate records into the scorecard.
 *
 * `skip` never counts toward either numerator or denominator: a rule that did
 * not apply is not evidence about anything, and folding skips into the pass
 * rate would let a repo improve its score by becoming less relevant.
 */
export function buildScorecard(records: VerdictRecord[]): Scorecard {
  const evaluated = records.filter((r) => r.status !== "skip");

  const byAuthorship = {} as Scorecard["byAuthorship"];
  for (const authorship of ["human", "agent", "unknown"] as Authorship[]) {
    const subset = evaluated.filter((r) => r.authorship === authorship);
    const failed = subset.filter((r) => r.status === "fail").length;
    byAuthorship[authorship] = {
      evaluated: subset.length,
      failed,
      passRate: subset.length === 0 ? 0 : (subset.length - failed) / subset.length,
    };
  }

  const ruleIds = [...new Set(evaluated.map((r) => r.ruleId))];
  const rules: ScorecardRuleRow[] = ruleIds
    .map((ruleId) => {
      const subset = evaluated.filter((r) => r.ruleId === ruleId);
      const failed = subset.filter((r) => r.status === "fail").length;
      return {
        ruleId,
        title: RULES_BY_ID.get(ruleId)?.title ?? ruleId,
        evaluated: subset.length,
        failed,
        failureRate: subset.length === 0 ? 0 : failed / subset.length,
      };
    })
    // Most-violated first: this ordering is the whole point of the report.
    .sort((a, b) => b.failureRate - a.failureRate || b.failed - a.failed);

  // "Latest state per repo" — a repo that failed yesterday and passes today
  // should count as passing, so walk records newest-last and keep the last
  // verdict seen for each repo.
  const latestByRepo = new Map<string, boolean>();
  const seenRepoWorkflow = new Map<string, boolean>();
  for (const record of records) {
    const key = `${record.repo}::${record.workflow}`;
    const priorFail = seenRepoWorkflow.get(key) ?? false;
    if (record.status === "fail" && record.severity === "error") {
      seenRepoWorkflow.set(key, true);
    } else if (!seenRepoWorkflow.has(key)) {
      seenRepoWorkflow.set(key, priorFail);
    }
  }
  for (const [key, failed] of seenRepoWorkflow) {
    const repo = key.split("::")[0]!;
    latestByRepo.set(repo, !failed);
  }

  return {
    totalValidations: new Set(records.map((r) => `${r.repo}::${r.workflow}::${r.ts}`)).size,
    byAuthorship,
    rules,
    reposPassing: {
      passing: [...latestByRepo.values()].filter(Boolean).length,
      total: latestByRepo.size,
    },
  };
}
