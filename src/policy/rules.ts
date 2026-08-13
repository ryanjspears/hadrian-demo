import type { Rule } from "./types.js";

/**
 * The policy set.
 *
 * Every field here is data. `rationale` is served to coding agents through
 * `ci://rules/{id}` and is the reason the agent can cite a rule rather than
 * merely obey it — which is the difference between a diff a reviewer can check
 * and one they have to take on faith.
 */

/** Runner labels approved by the platform team. Pinned images, US regions. */
export const APPROVED_RUNNERS = [
  "hadrian-us-linux-x64-2404",
  "hadrian-us-linux-arm64-2404",
  "hadrian-us-macos-14",
] as const;

export const LIBRARY_PREFIX = "hadrian/ci-library/";

export const RULES: Rule[] = [
  {
    id: "R1",
    title: "Export-controlled repos build on approved US runners",
    rationale:
      "Source, build logs, and artifacts for export-controlled projects are technical data. " +
      "GitHub-hosted runners execute in regions we do not choose and on infrastructure we do " +
      "not control, so a build that touches this repo on a shared public runner moves " +
      "controlled data outside our boundary. The approved pool is US-based, access-controlled, " +
      "and runs pinned images. This is the one rule in the set where a violation is a " +
      "reportable incident rather than a defect.",
    severity: "error",
    applicability: { exportControlledOnly: true },
    check: {
      kind: "runner_allowlist",
      params: { allowed: [...APPROVED_RUNNERS] },
    },
    remediation:
      "Replace `runs-on` with an approved label from the Hadrian pool. If this repo does not " +
      "actually hold export-controlled data, correct `export_controlled` in .forge.yml instead " +
      "of weakening the workflow.",
    compliantExample: [
      "jobs:",
      "  build:",
      "    runs-on: hadrian-us-linux-x64-2404",
    ].join("\n"),
  },

  {
    id: "R2",
    title: "Nothing that determines build output may float",
    rationale:
      "`ubuntu-latest` and `actions/checkout@v4` both move underneath you: the runner image is " +
      "rebuilt on GitHub's schedule and a tag can be repointed at any commit. When either " +
      "changes, the artifact you ship is not the artifact you tested, and the diff that " +
      "explains the difference exists in someone else's repository. For firmware that gets " +
      "flashed onto a machine, that gap is the whole ballgame — the binary under test and the " +
      "binary on the spindle have to be the same binary. Pin runner labels to dated images and " +
      "action references to full commit SHAs.",
    severity: "error",
    applicability: {},
    check: {
      kind: "pinned_refs",
      params: { actions: true, runnerLabels: true },
    },
    remediation:
      "Pin action refs to a 40-character commit SHA (keep the version in a trailing comment) " +
      "and use a dated runner label rather than a `-latest` alias.",
    compliantExample: [
      "jobs:",
      "  build:",
      "    runs-on: hadrian-us-linux-x64-2404",
      "    steps:",
      "      - uses: actions/checkout@08c6903cd8c0fde910a37f88322edcfb5dd907a8 # v5.0.0",
    ].join("\n"),
  },

  {
    id: "R3",
    title: "Build and release jobs call the shared library",
    rationale:
      "A copied pipeline is a fork. When the platform team changes how artifacts are published " +
      "or which scanner runs at release, a repo with inline YAML does not get the change — it " +
      "gets a pull request, eventually, if someone remembers. Calling the versioned reusable " +
      "workflow means central fixes propagate on the next run. This is the whole reason the " +
      "library exists; every other rule is guardrail around it.",
    // Deliberately a warning. An adoption rule that hard-blocks on day one does not get
    // adopted, it gets bypassed — and a bypassed rule teaches people the tool is an obstacle.
    // Promote to `error` once the scorecard shows adoption above the agreed threshold.
    severity: "warn",
    applicability: { jobKinds: ["build", "release"] },
    check: {
      kind: "requires_library_call",
      params: { libraryPrefix: LIBRARY_PREFIX },
    },
    remediation:
      "Replace the inline job body with a `uses:` call to the matching library workflow, " +
      "passing project specifics as `with:` inputs.",
    compliantExample: [
      "jobs:",
      "  build:",
      `    uses: ${LIBRARY_PREFIX}.github/workflows/firmware-build.yml@v2`,
      "    with:",
      "      target: stm32h7",
    ].join("\n"),
  },

  {
    id: "R4",
    title: "Deploy jobs serialize per target",
    rationale:
      "Deploy targets here are physical: a cell controller, an inspection station, a machine on " +
      "the floor. Two pipeline runs pushing to the same target concurrently produce a device in " +
      "a state neither run intended, and the failure surfaces as a mechanical symptom hours " +
      "later rather than a red build. A concurrency group keyed on the target makes the second " +
      "run wait instead of interleave.",
    severity: "error",
    applicability: { jobKinds: ["deploy"], deployingReposOnly: true },
    check: {
      kind: "requires_concurrency",
      params: { mustBeTargetScoped: true },
    },
    remediation:
      "Add a `concurrency` block whose `group` interpolates the deploy target, so runs against " +
      "different machines still proceed in parallel.",
    compliantExample: [
      "jobs:",
      "  deploy:",
      "    concurrency:",
      "      group: deploy-${{ inputs.target_cell }}",
      "      cancel-in-progress: false",
    ].join("\n"),
  },

  {
    id: "R5",
    title: "Release artifacts are signed with provenance recorded",
    rationale:
      "Parts we machine end up in vehicles our customers certify, and the software that drove " +
      "the machine is part of that record. Signing at release is what lets us answer 'which " +
      "commit produced the binary that cut this lot' months later, without trusting a filename. " +
      "It is also the cheapest moment to do it — reconstructing provenance after the fact is " +
      "not really possible.",
    severity: "error",
    applicability: { jobKinds: ["release"] },
    check: {
      kind: "requires_step",
      params: { matchAny: ["sign", "cosign", "attest", "provenance"] },
    },
    remediation:
      "Call the library release workflow, which signs and records provenance, or add an " +
      "explicit signing step to the release job.",
    compliantExample: [
      "jobs:",
      "  release:",
      `    uses: ${LIBRARY_PREFIX}.github/workflows/release-signed.yml@v2`,
    ].join("\n"),
  },
];

export const RULES_BY_ID = new Map(RULES.map((r) => [r.id, r]));

export function getRule(id: string): Rule | undefined {
  return RULES_BY_ID.get(id.toUpperCase());
}
