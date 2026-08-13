import { parse as parseYaml } from "yaml";
import type {
  ConcurrencyModel,
  JobKind,
  JobModel,
  StepModel,
  WorkflowModel,
} from "../policy/types.js";

/**
 * Parse a GitHub Actions workflow into the normalized model the checks consume.
 *
 * Actions accepts most fields in several shapes. Normalizing once here is what
 * keeps two rules from disagreeing about what the same workflow says.
 */
export function parseWorkflow(path: string, source: string): WorkflowModel {
  const parseErrors: string[] = [];
  let doc: unknown;

  try {
    doc = parseYaml(source);
  } catch (err) {
    return {
      path,
      jobs: [],
      parseErrors: [`YAML parse failed: ${(err as Error).message}`],
    };
  }

  if (!isRecord(doc)) {
    return { path, jobs: [], parseErrors: ["Workflow root is not a mapping."] };
  }

  const rawJobs = doc["jobs"];
  const jobs: JobModel[] = [];

  if (!isRecord(rawJobs)) {
    parseErrors.push("Workflow has no `jobs` mapping.");
  } else {
    for (const [id, rawJob] of Object.entries(rawJobs)) {
      if (!isRecord(rawJob)) {
        parseErrors.push(`Job \`${id}\` is not a mapping.`);
        continue;
      }
      jobs.push(parseJob(id, rawJob));
    }
  }

  const model: WorkflowModel = { path, jobs, parseErrors };
  const name = doc["name"];
  if (typeof name === "string") model.name = name;
  const concurrency = parseConcurrency(doc["concurrency"]);
  if (concurrency) model.concurrency = concurrency;
  return model;
}

function parseJob(id: string, raw: Record<string, unknown>): JobModel {
  const steps = parseSteps(raw["steps"]);
  const usesWorkflow = typeof raw["uses"] === "string" ? raw["uses"] : undefined;

  const job: JobModel = {
    id,
    runsOn: normalizeRunsOn(raw["runs-on"]),
    kind: inferJobKind(id, raw, steps, usesWorkflow),
    steps,
  };

  if (typeof raw["name"] === "string") job.name = raw["name"];
  if (usesWorkflow) job.usesWorkflow = usesWorkflow;

  const env = raw["environment"];
  if (typeof env === "string") job.environment = env;
  else if (isRecord(env) && typeof env["name"] === "string") {
    job.environment = env["name"];
  }

  const concurrency = parseConcurrency(raw["concurrency"]);
  if (concurrency) job.concurrency = concurrency;

  return job;
}

function parseSteps(raw: unknown): StepModel[] {
  if (!Array.isArray(raw)) return [];
  const steps: StepModel[] = [];
  raw.forEach((entry, index) => {
    if (!isRecord(entry)) return;
    const step: StepModel = { index };
    if (typeof entry["name"] === "string") step.name = entry["name"];
    if (typeof entry["uses"] === "string") step.uses = entry["uses"];
    if (typeof entry["run"] === "string") step.run = entry["run"];
    steps.push(step);
  });
  return steps;
}

/**
 * `runs-on` is valid as a string, an array of labels, or an object with
 * `group` and/or `labels`. All three collapse to a label array.
 */
function normalizeRunsOn(raw: unknown): string[] {
  if (typeof raw === "string") return [raw];
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string");
  if (isRecord(raw)) {
    const labels: string[] = [];
    const group = raw["group"];
    if (typeof group === "string") labels.push(group);
    const rawLabels = raw["labels"];
    if (typeof rawLabels === "string") labels.push(rawLabels);
    else if (Array.isArray(rawLabels)) {
      labels.push(...rawLabels.filter((v): v is string => typeof v === "string"));
    }
    return labels;
  }
  return [];
}

function parseConcurrency(raw: unknown): ConcurrencyModel | undefined {
  if (typeof raw === "string") {
    return { group: raw, cancelInProgress: false };
  }
  if (isRecord(raw)) {
    const group = raw["group"];
    if (typeof group !== "string") return undefined;
    return {
      group,
      cancelInProgress: raw["cancel-in-progress"] === true,
    };
  }
  return undefined;
}

/**
 * Infer what a job is for.
 *
 * Policy differs by job purpose, and Actions has no field that states it, so we
 * read the signals authors actually leave: the job id, its display name, a
 * reusable-workflow reference, and whether it targets a deployment environment.
 * Inference is a heuristic and is allowed to be wrong — which is why rules that
 * hinge on it (R4, R5) also carry a repo-level applicability gate, so a
 * misread job id cannot by itself manufacture a compliance failure.
 */
function inferJobKind(
  id: string,
  raw: Record<string, unknown>,
  steps: StepModel[],
  usesWorkflow: string | undefined,
): JobKind {
  const haystack = [
    id,
    typeof raw["name"] === "string" ? raw["name"] : "",
    usesWorkflow ?? "",
  ]
    .join(" ")
    .toLowerCase();

  // An `environment:` is the strongest available signal that a job ships
  // something somewhere, and it outranks name matching.
  if (raw["environment"] !== undefined) return "deploy";

  if (/\b(deploy|rollout|flash|provision|ship)\b/.test(haystack)) return "deploy";
  if (/\b(release|publish|tag)\b/.test(haystack)) return "release";
  if (/\b(build|compile|package|firmware)\b/.test(haystack)) return "build";
  if (/\b(test|lint|check|verify|unit|integration)\b/.test(haystack)) return "test";

  // Fall back to what the steps do.
  const stepText = steps
    .map((s) => `${s.name ?? ""} ${s.run ?? ""} ${s.uses ?? ""}`)
    .join(" ")
    .toLowerCase();
  if (/\b(deploy|flash|rollout)\b/.test(stepText)) return "deploy";
  if (/\b(cmake|make|cargo build|go build|npm run build)\b/.test(stepText)) return "build";
  if (/\b(pytest|vitest|jest|go test|ctest)\b/.test(stepText)) return "test";

  return "other";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
