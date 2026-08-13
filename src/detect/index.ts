import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { parseWorkflow } from "../workflow/parse.js";
import { LIBRARY_PREFIX } from "../policy/rules.js";
import type { BuildSystem, RepoContext, WorkflowModel } from "../policy/types.js";

/** What `.forge.yml` may declare. Everything is optional; absence has a default. */
interface ForgeManifest {
  name?: string;
  description?: string;
  export_controlled?: boolean;
  deploys?: boolean;
}

export interface DetectionSummary {
  name: string;
  language: string;
  buildSystem: BuildSystem;
  testRunner?: string;
  exportControlled: boolean;
  deploys: boolean;
  /** Whether `.forge.yml` was present. Absent means defaults were assumed. */
  manifestFound: boolean;
  workflows: Array<{
    path: string;
    jobs: Array<{ id: string; kind: string; usesLibrary: boolean }>;
  }>;
  /** Jobs that define steps inline where a library call exists for the shape. */
  libraryDrift: string[];
}

/**
 * Load a repo into the context the policy engine consumes.
 *
 * Detection reads files rather than asking the model to guess. That is the
 * point of the tool existing: an agent that infers "this is probably a Python
 * project" from a filename is doing something the filesystem could have told it
 * for certain.
 */
export async function loadRepo(path: string): Promise<RepoContext> {
  const manifest = await readManifest(path);
  const entries = await safeReaddir(path);
  const { language, buildSystem } = detectStack(entries);

  const repo: RepoContext = {
    path,
    name: manifest?.name ?? basename(path),
    language,
    buildSystem,
    // Default to the safe side on export control, and to the permissive side on
    // deploys. An unmarked repo that turns out to be controlled should fail
    // loudly rather than skip R1 silently — but defaulting *every* unmarked repo
    // to controlled would flood the org with false positives on day one, so the
    // default is false and the manifest is how you opt in.
    exportControlled: manifest?.export_controlled ?? false,
    deploys: manifest?.deploys ?? true,
    workflows: await loadWorkflows(path),
  };

  const testRunner = await detectTestRunner(path, entries, buildSystem);
  if (testRunner) repo.testRunner = testRunner;

  return repo;
}

export function summarize(repo: RepoContext, manifestFound: boolean): DetectionSummary {
  const summary: DetectionSummary = {
    name: repo.name,
    language: repo.language,
    buildSystem: repo.buildSystem,
    exportControlled: repo.exportControlled,
    deploys: repo.deploys,
    manifestFound,
    workflows: repo.workflows.map((wf) => ({
      path: wf.path,
      jobs: wf.jobs.map((j) => ({
        id: j.id,
        kind: j.kind,
        usesLibrary: j.usesWorkflow?.startsWith(LIBRARY_PREFIX) ?? false,
      })),
    })),
    libraryDrift: repo.workflows.flatMap((wf) =>
      wf.jobs
        .filter(
          (j) =>
            (j.kind === "build" || j.kind === "release") &&
            !(j.usesWorkflow?.startsWith(LIBRARY_PREFIX) ?? false),
        )
        .map((j) => `${wf.path}#${j.id}`),
    ),
  };
  if (repo.testRunner) summary.testRunner = repo.testRunner;
  return summary;
}

export async function manifestExists(path: string): Promise<boolean> {
  return (await readManifest(path)) !== undefined;
}

// ---------------------------------------------------------------------------

async function readManifest(path: string): Promise<ForgeManifest | undefined> {
  for (const name of [".forge.yml", ".forge.yaml"]) {
    const raw = await safeReadFile(join(path, name));
    if (raw === undefined) continue;
    try {
      const parsed = parseYaml(raw) as unknown;
      if (typeof parsed === "object" && parsed !== null) return parsed as ForgeManifest;
    } catch {
      // A malformed manifest is worth surfacing, but not worth refusing to
      // analyze the repo over. Defaults apply.
      return undefined;
    }
  }
  return undefined;
}

function detectStack(entries: string[]): { language: string; buildSystem: BuildSystem } {
  const has = (name: string) => entries.includes(name);

  if (has("CMakeLists.txt")) return { language: "c++", buildSystem: "cmake" };
  if (has("Cargo.toml")) return { language: "rust", buildSystem: "cargo" };
  if (has("go.mod")) return { language: "go", buildSystem: "go" };
  if (has("pyproject.toml")) return { language: "python", buildSystem: "poetry" };
  if (has("setup.py")) return { language: "python", buildSystem: "setuptools" };
  if (has("package.json")) return { language: "typescript", buildSystem: "npm" };

  return { language: "unknown", buildSystem: "unknown" };
}

async function detectTestRunner(
  path: string,
  entries: string[],
  buildSystem: BuildSystem,
): Promise<string | undefined> {
  if (buildSystem === "go") return "go test";
  if (buildSystem === "cmake") return "ctest";

  if (entries.includes("pyproject.toml")) {
    const raw = (await safeReadFile(join(path, "pyproject.toml"))) ?? "";
    if (raw.includes("pytest")) return "pytest";
  }

  if (entries.includes("package.json")) {
    const raw = (await safeReadFile(join(path, "package.json"))) ?? "";
    if (raw.includes("vitest")) return "vitest";
    if (raw.includes("jest")) return "jest";
  }

  return undefined;
}

async function loadWorkflows(repoPath: string): Promise<WorkflowModel[]> {
  const dir = join(repoPath, ".github", "workflows");
  const entries = await safeReaddir(dir);
  const workflows: WorkflowModel[] = [];

  for (const entry of entries.sort()) {
    if (!/\.ya?ml$/i.test(entry)) continue;
    const source = await safeReadFile(join(dir, entry));
    if (source === undefined) continue;
    workflows.push(parseWorkflow(`.github/workflows/${entry}`, source));
  }
  return workflows;
}

async function safeReaddir(path: string): Promise<string[]> {
  try {
    const s = await stat(path);
    if (!s.isDirectory()) return [];
    return await readdir(path);
  } catch {
    return [];
  }
}

async function safeReadFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}
