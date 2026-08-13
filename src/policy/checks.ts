import type {
  CheckKind,
  Finding,
  JobModel,
  RepoContext,
  Rule,
  WorkflowModel,
} from "./types.js";
import { LIBRARY_PREFIX } from "./rules.js";

export interface CheckContext {
  rule: Rule;
  repo: RepoContext;
  workflow: WorkflowModel;
  /** Jobs already filtered by the rule's applicability. */
  jobs: JobModel[];
}

export type CheckFn = (ctx: CheckContext) => Finding[];

const SHA_RE = /^[0-9a-f]{40}$/i;
const FLOATING_LABEL_RE = /-latest$/i;

// ---------------------------------------------------------------------------

/**
 * Every label on an applicable job must be in the approved pool.
 *
 * Jobs that delegate to a library workflow are exempt here: the runner is
 * chosen by the library, not by this file. That is not a loophole — the library
 * workflows are validated as repos in their own right, so the guarantee holds;
 * it just holds one level up.
 */
const runnerAllowlist: CheckFn = ({ rule, workflow, jobs }) => {
  const allowed = new Set(asStringArray(rule.check.params["allowed"]));
  const findings: Finding[] = [];

  for (const job of jobs) {
    if (job.usesWorkflow) continue;
    if (job.runsOn.length === 0) {
      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        message: `Job \`${job.id}\` does not declare \`runs-on\`, so the runner cannot be verified.`,
        location: { path: workflow.path, job: job.id },
        remediation: rule.remediation,
      });
      continue;
    }
    for (const label of job.runsOn) {
      if (!allowed.has(label)) {
        findings.push({
          ruleId: rule.id,
          severity: rule.severity,
          message:
            `Job \`${job.id}\` runs on \`${label}\`, which is not an approved runner for an ` +
            `export-controlled repo. Approved: ${[...allowed].join(", ")}.`,
          location: { path: workflow.path, job: job.id },
          remediation: rule.remediation,
        });
      }
    }
  }
  return findings;
};

// ---------------------------------------------------------------------------

/**
 * Nothing that determines build output may float.
 *
 * Third-party actions must be SHA-pinned because we do not control the
 * repository a tag points at. References to our own library are exempt: we own
 * that repo, semantic tags there are a deliberate contract, and SHA-pinning
 * internal calls would defeat the whole point of central fixes propagating.
 */
const pinnedRefs: CheckFn = ({ rule, workflow, jobs }) => {
  const checkActions = rule.check.params["actions"] !== false;
  const checkLabels = rule.check.params["runnerLabels"] !== false;
  const findings: Finding[] = [];

  for (const job of jobs) {
    if (checkLabels) {
      for (const label of job.runsOn) {
        if (FLOATING_LABEL_RE.test(label)) {
          findings.push({
            ruleId: rule.id,
            severity: rule.severity,
            message:
              `Job \`${job.id}\` runs on \`${label}\`. The \`-latest\` image is rebuilt on ` +
              `GitHub's schedule, so the toolchain can change between two runs of the same commit.`,
            location: { path: workflow.path, job: job.id },
            remediation: rule.remediation,
          });
        }
      }
    }

    if (!checkActions) continue;

    for (const step of job.steps) {
      const uses = step.uses;
      if (!uses) continue;
      if (uses.startsWith("./") || uses.startsWith("docker://")) continue;
      if (uses.startsWith(LIBRARY_PREFIX)) continue;

      const at = uses.lastIndexOf("@");
      if (at === -1) {
        findings.push({
          ruleId: rule.id,
          severity: rule.severity,
          message: `Step ${step.index} in \`${job.id}\` uses \`${uses}\` with no ref at all.`,
          location: { path: workflow.path, job: job.id, step: step.index },
          remediation: rule.remediation,
        });
        continue;
      }

      const ref = uses.slice(at + 1);
      if (!SHA_RE.test(ref)) {
        findings.push({
          ruleId: rule.id,
          severity: rule.severity,
          message:
            `Step ${step.index} in \`${job.id}\` uses \`${uses}\`. \`${ref}\` is a mutable tag — ` +
            `pin to a full commit SHA.`,
          location: { path: workflow.path, job: job.id, step: step.index },
          remediation: rule.remediation,
        });
      }
    }
  }
  return findings;
};

// ---------------------------------------------------------------------------

const requiresLibraryCall: CheckFn = ({ rule, workflow, jobs }) => {
  const prefix = asString(rule.check.params["libraryPrefix"]) ?? LIBRARY_PREFIX;
  const findings: Finding[] = [];

  for (const job of jobs) {
    if (job.usesWorkflow?.startsWith(prefix)) continue;
    findings.push({
      ruleId: rule.id,
      severity: rule.severity,
      message:
        `Job \`${job.id}\` (${job.kind}) defines its steps inline instead of calling the shared ` +
        `library. Central changes will not reach this repo.`,
      location: { path: workflow.path, job: job.id },
      remediation: rule.remediation,
    });
  }
  return findings;
};

// ---------------------------------------------------------------------------

/**
 * Deploy jobs must serialize per target.
 *
 * A workflow-level concurrency group counts, but only if it is target-scoped —
 * a constant group serializes deploys to *different* machines against each
 * other, which looks compliant and quietly halves throughput.
 *
 * Known limitation: "target-scoped" is approximated by the presence of *any*
 * `${{ }}` interpolation in the group. That cannot distinguish a group keyed on
 * the deploy target from one keyed on `github.ref`, which is branch-scoped and
 * does not actually prevent two runs reaching the same machine. Closing the gap
 * needs the set of legitimate target inputs, which lives in the library
 * workflow's `inputs` block rather than in the caller — so the honest fix is to
 * resolve the called workflow's signature, not to write a cleverer regex here.
 * Until then this check has a known false-negative and is documented as such
 * rather than being quietly trusted.
 */
const requiresConcurrency: CheckFn = ({ rule, workflow, jobs }) => {
  const mustBeTargetScoped = rule.check.params["mustBeTargetScoped"] !== false;
  const findings: Finding[] = [];

  for (const job of jobs) {
    // Delegating to the library satisfies this: `deploy-cell.yml` declares a
    // target-scoped group, and the caller cannot see it from here. Without this
    // exemption the rule punishes exactly the delegation the library exists to
    // encourage — which is how a policy engine ends up training people to
    // inline their pipelines to keep the linter quiet.
    if (job.usesWorkflow?.startsWith(LIBRARY_PREFIX)) continue;

    const concurrency = job.concurrency ?? workflow.concurrency;
    if (!concurrency) {
      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        message:
          `Deploy job \`${job.id}\` declares no concurrency group. Two runs can push to the same ` +
          `machine at once.`,
        location: { path: workflow.path, job: job.id },
        remediation: rule.remediation,
      });
      continue;
    }
    if (mustBeTargetScoped && !concurrency.group.includes("${{")) {
      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        message:
          `Deploy job \`${job.id}\` uses the constant concurrency group \`${concurrency.group}\`. ` +
          `That serializes deploys to unrelated machines against each other; key the group on the ` +
          `deploy target instead.`,
        location: { path: workflow.path, job: job.id },
        remediation: rule.remediation,
      });
    }
  }
  return findings;
};

// ---------------------------------------------------------------------------

const requiresStep: CheckFn = ({ rule, workflow, jobs }) => {
  const needles = asStringArray(rule.check.params["matchAny"]).map((s) => s.toLowerCase());
  const findings: Finding[] = [];

  for (const job of jobs) {
    // Delegating to the library satisfies this: the library workflow performs
    // the step, and it is validated on its own.
    if (job.usesWorkflow?.startsWith(LIBRARY_PREFIX)) continue;

    const haystack = job.steps
      .map((s) => `${s.name ?? ""} ${s.run ?? ""} ${s.uses ?? ""}`)
      .join(" ")
      .toLowerCase();

    if (!needles.some((n) => haystack.includes(n))) {
      findings.push({
        ruleId: rule.id,
        severity: rule.severity,
        message:
          `Job \`${job.id}\` (${job.kind}) has no step matching any of: ${needles.join(", ")}.`,
        location: { path: workflow.path, job: job.id },
        remediation: rule.remediation,
      });
    }
  }
  return findings;
};

// ---------------------------------------------------------------------------

export const CHECKS: Record<CheckKind, CheckFn> = {
  runner_allowlist: runnerAllowlist,
  pinned_refs: pinnedRefs,
  requires_library_call: requiresLibraryCall,
  requires_concurrency: requiresConcurrency,
  requires_step: requiresStep,
};

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
