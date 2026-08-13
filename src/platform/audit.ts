import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadRepo } from "../detect/index.js";
import { TEMPLATES } from "../library/templates.js";
import { validateWorkflow } from "../policy/engine.js";
import { APPROVED_RUNNERS, RULES } from "../policy/rules.js";
import type { RepoContext, Rule } from "../policy/types.js";

/**
 * Point the policy engine at the platform itself.
 *
 * Every other part of this codebase validates *repos*. Nothing validated the
 * thing the repos call. That gap is not academic: `runnerAllowlist` in
 * checks.ts exempts jobs that delegate to a library workflow, and justifies the
 * exemption by asserting that "the library workflows are validated as repos in
 * their own right, so the guarantee holds; it just holds one level up." Until
 * this file existed, that sentence was false — the exemption was load-bearing
 * and nothing was holding the other end.
 *
 * Two surfaces are audited, because the org-wide runner is declared in two
 * places that can drift apart:
 *
 *   registry   `Template.defaultRunner` in library/templates.ts — what the
 *              generator writes into inline jobs
 *   workflow   the real reusable workflows in `ci-library/` — what a repo
 *              actually executes when it calls the library
 *
 * A fix applied to one and not the other leaves the fleet half-broken, so both
 * are reported together.
 */

const here = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LIBRARY_PATH = join(here, "..", "..", "ci-library");

export interface PlatformFinding {
  surface: "registry" | "workflow";
  /** Template id, or `workflow-path :: job-id`. */
  subject: string;
  message: string;
  remediation: string;
}

export interface PlatformAudit {
  passed: boolean;
  /** Subjects examined — templates plus library jobs. */
  checked: number;
  findings: PlatformFinding[];
}

/**
 * Rules that apply to the library itself.
 *
 * R1 and R2 govern anything that executes: what machine it runs on and whether
 * its dependencies float. The library executes, so they apply to it directly.
 *
 * The other three are deliberately excluded, and not for convenience:
 *
 *   R3  requires a library call. The library *is* the library; a rule telling
 *       it to delegate to itself is incoherent.
 *   R4  requires target-scoped concurrency, and R5 requires signing. The
 *       library is where both of those are implemented on behalf of callers.
 *       Auditing whether `deploy-cell.yml` "calls something that serializes
 *       deploys" would be asking it to delegate its own job.
 *
 * Stated as IDs rather than inferred from a flag on the rule, because which
 * rules bind the platform is a judgement about the platform, not a property of
 * each rule in isolation.
 */
const PLATFORM_RULE_IDS = new Set(["R1", "R2"]);

function platformRules(rules: Rule[] = RULES): Rule[] {
  return rules.filter((r) => PLATFORM_RULE_IDS.has(r.id));
}

/**
 * Check the template registry's declared runners against the policy.
 *
 * This is a pure data check — no filesystem, no YAML. It catches the case where
 * someone fixes the library workflows but leaves the generator emitting the old
 * label into every inline test job.
 */
export function auditRegistry(): PlatformFinding[] {
  const approved = new Set<string>(APPROVED_RUNNERS);
  const findings: PlatformFinding[] = [];

  for (const template of TEMPLATES) {
    if (approved.has(template.defaultRunner)) continue;
    findings.push({
      surface: "registry",
      subject: template.id,
      message:
        `Template \`${template.id}\` declares \`${template.defaultRunner}\` as its default ` +
        `runner, which R1 does not approve. Every repo generating a pipeline inherits this.`,
      remediation:
        `Derive the default from APPROVED_RUNNERS in policy/rules.ts rather than declaring it ` +
        `independently in library/templates.ts, so the two cannot drift again.`,
    });
  }
  return findings;
}

/**
 * Run the platform rules over the library's own reusable workflows.
 *
 * The library is loaded as export-controlled regardless of what any manifest
 * says. It builds firmware on behalf of repos that *are* controlled, so it has
 * to satisfy the strictest requirement of any caller — a shared workflow is
 * only as safe as the most sensitive repo that calls it.
 */
export async function auditLibraryWorkflows(
  libraryPath: string = DEFAULT_LIBRARY_PATH,
): Promise<{ findings: PlatformFinding[]; jobsChecked: number }> {
  const loaded = await loadRepo(libraryPath);
  const library: RepoContext = { ...loaded, name: "ci-library", exportControlled: true };

  const rules = platformRules();
  const findings: PlatformFinding[] = [];
  let jobsChecked = 0;

  for (const workflow of library.workflows) {
    jobsChecked += workflow.jobs.length;
    const result = validateWorkflow(library, workflow, rules);
    for (const verdict of result.verdicts) {
      for (const finding of verdict.findings) {
        findings.push({
          surface: "workflow",
          subject: finding.location.job
            ? `${workflow.path} :: ${finding.location.job}`
            : workflow.path,
          message: finding.message,
          remediation: finding.remediation,
        });
      }
    }
  }

  return { findings, jobsChecked };
}

export async function auditPlatform(
  libraryPath: string = DEFAULT_LIBRARY_PATH,
): Promise<PlatformAudit> {
  const registry = auditRegistry();
  const { findings: workflows, jobsChecked } = await auditLibraryWorkflows(libraryPath);
  const findings = [...registry, ...workflows];

  return {
    passed: findings.length === 0,
    checked: TEMPLATES.length + jobsChecked,
    findings,
  };
}
