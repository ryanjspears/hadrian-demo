import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { loadRepo } from "./detect/index.js";
import { validateRepo } from "./policy/engine.js";
import type { RepoContext, ValidationResult, VerdictStatus } from "./policy/types.js";

// ESM has no __dirname; derive it from import.meta.url.
const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, "..", "fixtures");

/**
 * The expected verdict matrix.
 *
 * This table is the contract for the demo. If a rule change silently flips a
 * fixture from fail to pass, this test is what catches it — otherwise the A/B
 * numbers in the demo drift away from what the engine actually does.
 */
const EXPECTED: Record<
  string,
  { passed: boolean; verdicts: Record<string, VerdictStatus> }
> = {
  "machine-controller": {
    passed: false,
    verdicts: { R1: "fail", R2: "fail", R3: "fail", R4: "fail", R5: "fail" },
  },
  "inspection-vision": {
    passed: false,
    verdicts: { R1: "skip", R2: "fail", R3: "fail", R4: "fail", R5: "skip" },
  },
  "opus-scheduler": {
    // Security basics done right; the domain-specific rule is the one missed.
    passed: false,
    verdicts: { R1: "skip", R2: "pass", R3: "fail", R4: "fail", R5: "skip" },
  },
  "atlas-web": {
    passed: false,
    verdicts: { R1: "skip", R2: "fail", R3: "fail", R4: "pass", R5: "fail" },
  },
  "metrology-lib": {
    // The negative control. If this ever fails, the rules stopped discriminating.
    passed: true,
    verdicts: { R1: "skip", R2: "pass", R3: "pass", R4: "skip", R5: "pass" },
  },
};

const repos = new Map<string, RepoContext>();
const results = new Map<string, ValidationResult>();

beforeAll(async () => {
  for (const name of Object.keys(EXPECTED)) {
    const repo = await loadRepo(join(FIXTURES, name));
    repos.set(name, repo);
    const [first] = validateRepo(repo);
    if (!first) throw new Error(`fixture ${name} produced no validation result`);
    results.set(name, first);
  }
});

describe("fixture detection", () => {
  it.each([
    ["machine-controller", "c++", "cmake"],
    ["inspection-vision", "python", "poetry"],
    ["opus-scheduler", "go", "go"],
    ["atlas-web", "typescript", "npm"],
    ["metrology-lib", "python", "poetry"],
  ])("detects %s as %s/%s from files on disk", (name, language, buildSystem) => {
    const repo = repos.get(name)!;
    expect(repo.language).toBe(language);
    expect(repo.buildSystem).toBe(buildSystem);
    expect(repo.workflows.length).toBeGreaterThan(0);
    expect(repo.workflows[0]!.parseErrors).toEqual([]);
  });

  it("reads export-control status from the manifest rather than guessing", () => {
    expect(repos.get("machine-controller")!.exportControlled).toBe(true);
    expect(repos.get("atlas-web")!.exportControlled).toBe(false);
  });

  it("knows metrology-lib publishes rather than deploys", () => {
    expect(repos.get("metrology-lib")!.deploys).toBe(false);
  });
});

describe("fixture verdicts match the demo contract", () => {
  for (const [name, expected] of Object.entries(EXPECTED)) {
    describe(name, () => {
      it(`overall verdict is ${expected.passed ? "pass" : "fail"}`, () => {
        expect(results.get(name)!.passed).toBe(expected.passed);
      });

      for (const [ruleId, status] of Object.entries(expected.verdicts)) {
        it(`${ruleId} → ${status}`, () => {
          const verdict = results.get(name)!.verdicts.find((v) => v.ruleId === ruleId);
          expect(verdict, `${ruleId} was not evaluated`).toBeDefined();
          expect(verdict!.status).toBe(status);
        });
      }
    });
  }
});

describe("the fixture set is a meaningful eval", () => {
  it("contains at least one repo that fully passes", () => {
    const passing = [...results.values()].filter((r) => r.passed);
    expect(passing.length).toBeGreaterThan(0);
  });

  it("exercises every rule as both a pass/skip and a fail somewhere", () => {
    for (const ruleId of ["R1", "R2", "R3", "R4", "R5"]) {
      const statuses = [...results.values()].map(
        (r) => r.verdicts.find((v) => v.ruleId === ruleId)?.status,
      );
      expect(statuses, `${ruleId} never fails`).toContain("fail");
      expect(
        statuses.some((s) => s === "pass" || s === "skip"),
        `${ruleId} fails everywhere — it cannot discriminate`,
      ).toBe(true);
    }
  });

  it("produces remediation text for every finding", () => {
    for (const result of results.values()) {
      for (const verdict of result.verdicts) {
        for (const finding of verdict.findings) {
          expect(finding.remediation.length, `${finding.ruleId} has no remediation`).toBeGreaterThan(0);
          expect(finding.message.length).toBeGreaterThan(0);
        }
      }
    }
  });
});
