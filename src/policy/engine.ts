import { CHECKS, type CheckContext } from "./checks.js";
import { RULES } from "./rules.js";
import type {
  JobModel,
  RepoContext,
  Rule,
  RuleVerdict,
  ValidationResult,
  WorkflowModel,
} from "./types.js";

/**
 * The single validation path.
 *
 * The MCP server, the CLI, and the pre-merge check are all adapters over this
 * function. If an agent and a merge gate can reach different verdicts about the
 * same file, the platform is advisory rather than real — so there is exactly
 * one implementation and everything else is a caller.
 */
export function validateWorkflow(
  repo: RepoContext,
  workflow: WorkflowModel,
  rules: Rule[] = RULES,
): ValidationResult {
  const verdicts: RuleVerdict[] = [];

  for (const rule of rules) {
    const skipReason = repoLevelSkip(rule, repo);
    if (skipReason) {
      verdicts.push({ ruleId: rule.id, title: rule.title, status: "skip", skipReason, findings: [] });
      continue;
    }

    const jobs = applicableJobs(rule, workflow.jobs);
    if (jobs.length === 0) {
      verdicts.push({
        ruleId: rule.id,
        title: rule.title,
        status: "skip",
        skipReason: rule.applicability.jobKinds
          ? `No ${rule.applicability.jobKinds.join("/")} jobs in this workflow.`
          : "No applicable jobs in this workflow.",
        findings: [],
      });
      continue;
    }

    const check = CHECKS[rule.check.kind];
    const ctx: CheckContext = { rule, repo, workflow, jobs };
    const findings = check(ctx);

    verdicts.push({
      ruleId: rule.id,
      title: rule.title,
      status: findings.length === 0 ? "pass" : "fail",
      findings,
    });
  }

  // Warnings are reported but do not block. A rule that blocks before the org
  // has adopted it gets routed around, and a routed-around rule is worse than
  // no rule because it also teaches people the tool is an obstacle.
  const blocking = verdicts.some(
    (v) => v.status === "fail" && v.findings.some((f) => f.severity === "error"),
  );

  return {
    repo: repo.name,
    workflowPath: workflow.path,
    passed: !blocking && workflow.parseErrors.length === 0,
    verdicts,
  };
}

export function validateRepo(repo: RepoContext, rules: Rule[] = RULES): ValidationResult[] {
  return repo.workflows.map((wf) => validateWorkflow(repo, wf, rules));
}

function repoLevelSkip(rule: Rule, repo: RepoContext): string | undefined {
  if (rule.applicability.exportControlledOnly && !repo.exportControlled) {
    return "Repo is not marked export-controlled in .forge.yml.";
  }
  if (rule.applicability.deployingReposOnly && !repo.deploys) {
    return "Repo publishes a library and does not deploy.";
  }
  return undefined;
}

function applicableJobs(rule: Rule, jobs: JobModel[]): JobModel[] {
  const kinds = rule.applicability.jobKinds;
  if (!kinds || kinds.length === 0) return jobs;
  return jobs.filter((j) => kinds.includes(j.kind));
}

/** Flatten results into the findings a caller usually wants to print. */
export function collectFindings(results: ValidationResult[]) {
  return results.flatMap((r) => r.verdicts.flatMap((v) => v.findings));
}

export function summarize(results: ValidationResult[]) {
  const verdicts = results.flatMap((r) => r.verdicts);
  return {
    workflows: results.length,
    passed: results.filter((r) => r.passed).length,
    failed: results.filter((r) => !r.passed).length,
    rulesEvaluated: verdicts.filter((v) => v.status !== "skip").length,
    rulesFailed: verdicts.filter((v) => v.status === "fail").length,
    rulesSkipped: verdicts.filter((v) => v.status === "skip").length,
  };
}
