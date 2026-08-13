/**
 * Core types for the policy engine.
 *
 * A note on "policy is data": rules are declarative records that *name* a check
 * and parameterize it. The check implementations are shared code in
 * `checks.ts`. This is a deliberate middle path — a full expression DSL would
 * be more purely declarative and considerably more machinery than five rules
 * justify. What matters for the design commitment is that authoring a rule
 * which reuses an existing check is a pure data diff, reviewable by someone who
 * does not read TypeScript.
 */

export type Severity = "error" | "warn";

/** What a job is for. Inferred, because policy differs by job purpose. */
export type JobKind = "build" | "test" | "release" | "deploy" | "other";

// ---------------------------------------------------------------------------
// Normalized workflow model
//
// Checks never touch raw YAML. GitHub Actions accepts most fields in several
// shapes (`runs-on` as a string, an array, or an object with `group`/`labels`),
// and pushing that normalization into every check is how rules end up
// disagreeing with each other about what a workflow says.
// ---------------------------------------------------------------------------

export interface StepModel {
  index: number;
  name?: string;
  /** Action reference, e.g. `actions/checkout@v4`. Absent for `run:` steps. */
  uses?: string;
  run?: string;
}

export interface ConcurrencyModel {
  group: string;
  cancelInProgress: boolean;
}

export interface JobModel {
  id: string;
  name?: string;
  kind: JobKind;
  /** Normalized to a label array regardless of the source shape. */
  runsOn: string[];
  /** Set when the job delegates to a reusable workflow (`jobs.<id>.uses`). */
  usesWorkflow?: string;
  environment?: string;
  concurrency?: ConcurrencyModel;
  steps: StepModel[];
}

export interface WorkflowModel {
  /** Repo-relative path, e.g. `.github/workflows/ci.yml`. */
  path: string;
  name?: string;
  concurrency?: ConcurrencyModel;
  jobs: JobModel[];
  /** Parse diagnostics. A workflow that fails to parse is a finding, not a crash. */
  parseErrors: string[];
}

// ---------------------------------------------------------------------------
// Repo context
// ---------------------------------------------------------------------------

export type BuildSystem =
  | "cmake"
  | "cargo"
  | "go"
  | "npm"
  | "poetry"
  | "uv"
  | "setuptools"
  | "unknown";

export interface RepoContext {
  /** Absolute path on disk. */
  path: string;
  /** Short name used in reports, e.g. `machine-controller`. */
  name: string;
  language: string;
  buildSystem: BuildSystem;
  testRunner?: string;
  /**
   * Whether this repo holds export-controlled technical data.
   *
   * Read from `.forge.yml`, never inferred. Guessing this wrong in either
   * direction is bad: a false negative skips a compliance check, and a false
   * positive trains people to ignore the tool.
   */
  exportControlled: boolean;
  /** Whether the repo produces a deployable artifact vs. a published library. */
  deploys: boolean;
  /** Workflows found under `.github/workflows`. */
  workflows: WorkflowModel[];
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

/** Named check kinds. Adding a genuinely new shape of check means adding one here. */
export type CheckKind =
  | "runner_allowlist"
  | "pinned_refs"
  | "requires_library_call"
  | "requires_concurrency"
  | "requires_step";

export interface CheckSpec {
  kind: CheckKind;
  /** Check-specific parameters. Validated by the check implementation. */
  params: Record<string, unknown>;
}

/** Narrows which jobs a rule applies to. Omitted fields mean "no constraint". */
export interface Applicability {
  /** Only these job kinds. */
  jobKinds?: JobKind[];
  /** Only repos flagged export-controlled. */
  exportControlledOnly?: boolean;
  /** Only repos that produce a deployable artifact. */
  deployingReposOnly?: boolean;
}

export interface Rule {
  id: string;
  title: string;
  /**
   * Why the rule exists, in plain language.
   *
   * This is served to agents via `ci://rules/{id}` and is the highest-leverage
   * field in the record. A rule stated without its reason gets worked around;
   * a rule with its reason gets generalized correctly to cases the rule never
   * anticipated.
   */
  rationale: string;
  severity: Severity;
  applicability: Applicability;
  check: CheckSpec;
  remediation: string;
  compliantExample: string;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface Location {
  path: string;
  job?: string;
  step?: number;
}

export interface Finding {
  ruleId: string;
  severity: Severity;
  message: string;
  location: Location;
  remediation: string;
}

export type VerdictStatus = "pass" | "fail" | "skip";

export interface RuleVerdict {
  ruleId: string;
  title: string;
  status: VerdictStatus;
  /** Populated when status is `skip` — why the rule did not apply here. */
  skipReason?: string;
  findings: Finding[];
}

export interface ValidationResult {
  repo: string;
  workflowPath: string;
  /** True when no `error`-severity rule failed. Warnings do not block. */
  passed: boolean;
  verdicts: RuleVerdict[];
}

/** Who authored the thing being validated. Drives the scorecard split. */
export type Authorship = "human" | "agent" | "unknown";
