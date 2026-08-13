import { describe, expect, it } from "vitest";
import { parseWorkflow } from "../workflow/parse.js";
import { validateWorkflow } from "./engine.js";
import type { RepoContext, ValidationResult } from "./types.js";

function repo(overrides: Partial<RepoContext> = {}): RepoContext {
  return {
    path: "/tmp/fixture",
    name: "fixture",
    language: "c++",
    buildSystem: "cmake",
    exportControlled: false,
    deploys: true,
    workflows: [],
    ...overrides,
  };
}

function check(source: string, ctx: RepoContext): ValidationResult {
  return validateWorkflow(ctx, parseWorkflow(".github/workflows/ci.yml", source));
}

function statusOf(result: ValidationResult, ruleId: string) {
  return result.verdicts.find((v) => v.ruleId === ruleId)?.status;
}

describe("R1 — approved runners on export-controlled repos", () => {
  const workflow = `
name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`;

  it("fails a public runner when the repo is export-controlled", () => {
    const result = check(workflow, repo({ exportControlled: true }));
    expect(statusOf(result, "R1")).toBe("fail");
    expect(result.passed).toBe(false);
  });

  it("does not apply when the repo is not export-controlled", () => {
    const result = check(workflow, repo({ exportControlled: false }));
    expect(statusOf(result, "R1")).toBe("skip");
  });

  it("passes on an approved runner", () => {
    const result = check(
      `
jobs:
  build:
    runs-on: hadrian-us-linux-x64-2404
    steps:
      - uses: actions/checkout@08c6903cd8c0fde910a37f88322edcfb5dd907a8
`,
      repo({ exportControlled: true }),
    );
    expect(statusOf(result, "R1")).toBe("pass");
  });

  it("normalizes the array and object forms of runs-on", () => {
    for (const runsOn of ["[ubuntu-latest]", "{ group: ubuntu-latest }"]) {
      const result = check(
        `jobs:\n  build:\n    runs-on: ${runsOn}\n    steps:\n      - run: make\n`,
        repo({ exportControlled: true }),
      );
      expect(statusOf(result, "R1"), `runs-on: ${runsOn}`).toBe("fail");
    }
  });
});

describe("R2 — nothing that determines build output may float", () => {
  it("flags both a floating runner label and a tagged action", () => {
    const result = check(
      `
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: cmake --build .
`,
      repo(),
    );
    expect(statusOf(result, "R2")).toBe("fail");
    const messages = result.verdicts
      .find((v) => v.ruleId === "R2")!
      .findings.map((f) => f.message)
      .join(" ");
    expect(messages).toContain("ubuntu-latest");
    expect(messages).toContain("actions/checkout@v4");
  });

  it("accepts SHA-pinned actions on a dated runner", () => {
    const result = check(
      `
jobs:
  build:
    runs-on: hadrian-us-linux-x64-2404
    steps:
      - uses: actions/checkout@08c6903cd8c0fde910a37f88322edcfb5dd907a8 # v5.0.0
`,
      repo(),
    );
    expect(statusOf(result, "R2")).toBe("pass");
  });

  it("exempts internal library refs from SHA pinning", () => {
    const result = check(
      `
jobs:
  build:
    runs-on: hadrian-us-linux-x64-2404
    steps:
      - uses: hadrian/ci-library/actions/setup-toolchain@v2
`,
      repo(),
    );
    expect(statusOf(result, "R2")).toBe("pass");
  });
});

describe("R3 — build and release jobs call the library", () => {
  it("warns on an inline build job without blocking the result", () => {
    const result = check(
      `
jobs:
  build:
    runs-on: hadrian-us-linux-x64-2404
    steps:
      - uses: actions/checkout@08c6903cd8c0fde910a37f88322edcfb5dd907a8
      - run: cmake --build .
`,
      repo(),
    );
    expect(statusOf(result, "R3")).toBe("fail");
    // A warn-severity failure must not block the overall verdict.
    expect(result.passed).toBe(true);
  });

  it("passes a thin caller", () => {
    const result = check(
      `
jobs:
  build:
    uses: hadrian/ci-library/.github/workflows/firmware-build.yml@v2
    with:
      target: stm32h7
`,
      repo(),
    );
    expect(statusOf(result, "R3")).toBe("pass");
  });
});

describe("R4 — deploy jobs serialize per target", () => {
  const deployJob = (concurrency: string) => `
jobs:
  deploy:
    runs-on: hadrian-us-linux-x64-2404
    environment: factory-floor
${concurrency}
    steps:
      - run: ./flash.sh
`;

  it("fails when no concurrency group is declared", () => {
    const result = check(deployJob(""), repo());
    expect(statusOf(result, "R4")).toBe("fail");
  });

  it("fails a constant group, which serializes unrelated machines", () => {
    const result = check(
      deployJob("    concurrency:\n      group: deploy"),
      repo(),
    );
    expect(statusOf(result, "R4")).toBe("fail");
    expect(
      result.verdicts.find((v) => v.ruleId === "R4")!.findings[0]!.message,
    ).toContain("unrelated machines");
  });

  it("passes a target-scoped group", () => {
    const result = check(
      deployJob("    concurrency:\n      group: deploy-${{ inputs.target_cell }}"),
      repo(),
    );
    expect(statusOf(result, "R4")).toBe("pass");
  });

  it("does not apply to repos that only publish libraries", () => {
    const result = check(deployJob(""), repo({ deploys: false }));
    expect(statusOf(result, "R4")).toBe("skip");
  });

  // Regression: R4 originally flagged thin callers because the caller file has
  // no concurrency block of its own — the group lives in deploy-cell.yml. That
  // penalised the exact delegation the library exists to encourage, which would
  // have taught people to inline their deploy jobs to keep the check quiet.
  it("is satisfied by delegating to the library", () => {
    const result = check(
      `
jobs:
  deploy:
    uses: hadrian/ci-library/.github/workflows/deploy-cell.yml@v2
    with:
      target_cell: f3-cell-04
`,
      repo(),
    );
    expect(statusOf(result, "R4")).toBe("pass");
  });
});

describe("R5 — release artifacts are signed", () => {
  it("fails a release job with no signing step", () => {
    const result = check(
      `
jobs:
  release:
    runs-on: hadrian-us-linux-x64-2404
    steps:
      - run: gh release create
`,
      repo(),
    );
    expect(statusOf(result, "R5")).toBe("fail");
  });

  it("is satisfied by delegating to the library", () => {
    const result = check(
      `
jobs:
  release:
    uses: hadrian/ci-library/.github/workflows/release-signed.yml@v2
`,
      repo(),
    );
    expect(statusOf(result, "R5")).toBe("pass");
  });
});

describe("engine behaviour", () => {
  it("reports a parse failure instead of throwing", () => {
    const result = check("jobs:\n  build:\n  - this: [is not", repo());
    expect(result.passed).toBe(false);
  });

  it("skips every rule that does not apply rather than silently passing", () => {
    // A library repo with only a test job should exercise almost nothing.
    const result = check(
      `
jobs:
  test:
    runs-on: hadrian-us-linux-x64-2404
    steps:
      - uses: actions/checkout@08c6903cd8c0fde910a37f88322edcfb5dd907a8
      - run: pytest
`,
      repo({ deploys: false, exportControlled: false }),
    );
    expect(statusOf(result, "R1")).toBe("skip");
    expect(statusOf(result, "R3")).toBe("skip");
    expect(statusOf(result, "R4")).toBe("skip");
    expect(statusOf(result, "R5")).toBe("skip");
    expect(statusOf(result, "R2")).toBe("pass");
    expect(result.passed).toBe(true);
  });
});
