import type { BuildSystem, JobKind } from "../policy/types.js";
import { LIBRARY_PREFIX } from "../policy/rules.js";

/**
 * The shared pipeline library, as a registry.
 *
 * These records describe reusable workflows that live in `ci-library/`. Repos
 * call them; they do not copy them. The registry exists so the harness can
 * answer "which library workflow fits this repo" without the agent guessing
 * from a filename.
 */

export interface TemplateInput {
  name: string;
  description: string;
  required: boolean;
  default?: string;
}

export interface Template {
  id: string;
  /** Path within the library repo. */
  workflow: string;
  version: string;
  jobKind: JobKind;
  summary: string;
  /** Build systems this template is written for. Empty means any. */
  buildSystems: BuildSystem[];
  inputs: TemplateInput[];
  /**
   * Runner the library uses for jobs it owns.
   *
   * This is the org-wide default, and right now it is wrong: `ubuntu-latest`
   * is a public, floating image. It is left wrong deliberately — it is the
   * single upstream cause behind most of the fleet's R1/R2 failures, and
   * fixing it here is what the feedback loop is supposed to surface. Changing
   * this one string is Act 3 of the demo.
   */
  defaultRunner: string;
}

export const LIBRARY_VERSION = "v2";

/** The default every template currently inherits. See `defaultRunner` above. */
export const LIBRARY_DEFAULT_RUNNER = "ubuntu-latest";

export const TEMPLATES: Template[] = [
  {
    id: "firmware-build",
    workflow: `${LIBRARY_PREFIX}.github/workflows/firmware-build.yml`,
    version: LIBRARY_VERSION,
    jobKind: "build",
    summary:
      "Cross-compile embedded firmware with a pinned ARM toolchain, run ctest, and upload the " +
      "binary as a build artifact.",
    buildSystems: ["cmake"],
    inputs: [
      { name: "target", description: "Target MCU, e.g. stm32h7", required: true },
      {
        name: "cmake-preset",
        description: "CMake configure preset",
        required: false,
        default: "release",
      },
    ],
    defaultRunner: LIBRARY_DEFAULT_RUNNER,
  },
  {
    id: "python-service-build",
    workflow: `${LIBRARY_PREFIX}.github/workflows/python-service-build.yml`,
    version: LIBRARY_VERSION,
    jobKind: "build",
    summary: "Build and package a deployable Python service, producing a container image.",
    buildSystems: ["poetry", "uv", "setuptools"],
    inputs: [
      {
        name: "python-version",
        description: "Interpreter version",
        required: false,
        default: "3.12",
      },
    ],
    defaultRunner: LIBRARY_DEFAULT_RUNNER,
  },
  {
    id: "python-lib-build",
    workflow: `${LIBRARY_PREFIX}.github/workflows/python-lib-build.yml`,
    version: LIBRARY_VERSION,
    jobKind: "build",
    summary: "Build a Python wheel for publication to the internal package index.",
    buildSystems: ["poetry", "uv", "setuptools"],
    inputs: [
      {
        name: "python-version",
        description: "Interpreter version",
        required: false,
        default: "3.12",
      },
    ],
    defaultRunner: LIBRARY_DEFAULT_RUNNER,
  },
  {
    id: "go-service-build",
    workflow: `${LIBRARY_PREFIX}.github/workflows/go-service-build.yml`,
    version: LIBRARY_VERSION,
    jobKind: "build",
    summary: "Build a Go service with the race detector enabled and produce a container image.",
    buildSystems: ["go"],
    inputs: [
      { name: "go-version", description: "Go toolchain version", required: false, default: "1.23" },
    ],
    defaultRunner: LIBRARY_DEFAULT_RUNNER,
  },
  {
    id: "node-app-build",
    workflow: `${LIBRARY_PREFIX}.github/workflows/node-app-build.yml`,
    version: LIBRARY_VERSION,
    jobKind: "build",
    summary: "Install, typecheck, and build a Node application, producing a container image.",
    buildSystems: ["npm"],
    inputs: [
      { name: "node-version", description: "Node version", required: false, default: "22" },
    ],
    defaultRunner: LIBRARY_DEFAULT_RUNNER,
  },
  {
    id: "release-signed",
    workflow: `${LIBRARY_PREFIX}.github/workflows/release-signed.yml`,
    version: LIBRARY_VERSION,
    jobKind: "release",
    summary:
      "Sign a release artifact, record SLSA provenance, and publish. Satisfies R5 on behalf of " +
      "the calling repo.",
    buildSystems: [],
    inputs: [
      {
        name: "artifact",
        description: "Artifact kind: firmware | container | python-wheel | npm-package",
        required: true,
      },
    ],
    defaultRunner: LIBRARY_DEFAULT_RUNNER,
  },
  {
    id: "deploy-cell",
    workflow: `${LIBRARY_PREFIX}.github/workflows/deploy-cell.yml`,
    version: LIBRARY_VERSION,
    jobKind: "deploy",
    summary:
      "Deploy to a named machine cell with a target-scoped concurrency group. Satisfies R4 on " +
      "behalf of the calling repo.",
    buildSystems: [],
    inputs: [
      { name: "target_cell", description: "Cell identifier, e.g. f3-cell-04", required: true },
    ],
    defaultRunner: LIBRARY_DEFAULT_RUNNER,
  },
];

export const TEMPLATES_BY_ID = new Map(TEMPLATES.map((t) => [t.id, t]));

export function getTemplate(id: string): Template | undefined {
  return TEMPLATES_BY_ID.get(id);
}

/** Templates that fit a build system, ordered build → release → deploy. */
export function templatesFor(buildSystem: BuildSystem, deploys: boolean): Template[] {
  const order: JobKind[] = ["build", "release", "deploy"];
  return TEMPLATES.filter((t) => {
    if (t.buildSystems.length > 0 && !t.buildSystems.includes(buildSystem)) return false;
    if (t.jobKind === "deploy" && !deploys) return false;
    return true;
  }).sort((a, b) => order.indexOf(a.jobKind) - order.indexOf(b.jobKind));
}

/**
 * Pick the single build template for a repo.
 *
 * The library/service split cannot be read off the build system — both are
 * `pyproject.toml` — so it comes from whether the repo deploys, which is
 * declared in `.forge.yml`.
 */
export function buildTemplateFor(buildSystem: BuildSystem, deploys: boolean): Template | undefined {
  if (buildSystem === "cmake") return getTemplate("firmware-build");
  if (buildSystem === "go") return getTemplate("go-service-build");
  if (buildSystem === "npm") return getTemplate("node-app-build");
  if (["poetry", "uv", "setuptools"].includes(buildSystem)) {
    return getTemplate(deploys ? "python-service-build" : "python-lib-build");
  }
  return undefined;
}
