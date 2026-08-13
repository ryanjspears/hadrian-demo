import { describe, expect, it } from "vitest";
import { auditLibraryWorkflows, auditPlatform, auditRegistry } from "./audit.js";
import { TEMPLATES } from "../library/templates.js";
import { APPROVED_RUNNERS } from "../policy/rules.js";

/**
 * Two kinds of test live in this file, and the difference matters.
 *
 * The `platform invariants` block is RED on the current codebase, on purpose.
 * The library defaults to `ubuntu-latest`, which the policy does not approve,
 * and these tests fail until that is fixed at the source. A guard that has
 * never once failed is decoration; this one demonstrably catches the exact bug
 * the fleet has today.
 *
 * The `audit mechanics` block is green, and stays green either way — it checks
 * that the auditor reports usefully, not that the platform is currently clean.
 */

describe("platform invariants", () => {
  it("every template default is an approved runner", () => {
    const approved = new Set<string>(APPROVED_RUNNERS);
    const offenders = TEMPLATES.filter((t) => !approved.has(t.defaultRunner)).map(
      (t) => `${t.id} → ${t.defaultRunner}`,
    );
    expect(offenders).toEqual([]);
  });

  it("the shared library satisfies the rules it enforces on callers", async () => {
    const { findings } = await auditLibraryWorkflows();
    expect(findings.map((f) => `${f.subject}: ${f.message}`)).toEqual([]);
  });
});

describe("audit mechanics", () => {
  it("names the template and the offending label, not just a count", () => {
    const findings = auditRegistry();
    for (const finding of findings) {
      expect(finding.subject).not.toBe("");
      expect(finding.message).toContain(finding.subject);
      expect(finding.remediation.length).toBeGreaterThan(20);
    }
  });

  it("points the fix at the single source of truth, not at each call site", () => {
    const findings = auditRegistry();
    // The remediation has to describe removing the drift, not patching one
    // string — otherwise the same bug returns the next time someone adds a
    // template and copies the constant.
    for (const finding of findings) {
      expect(finding.remediation).toMatch(/APPROVED_RUNNERS/);
    }
  });

  it("audits both surfaces, so a half-applied fix cannot report clean", async () => {
    const audit = await auditPlatform();
    const surfaces = new Set(audit.findings.map((f) => f.surface));
    // Whatever state the platform is in, the auditor must have looked at more
    // subjects than there are templates — i.e. it read the library too.
    expect(audit.checked).toBeGreaterThan(TEMPLATES.length);
    expect([...surfaces].every((s) => s === "registry" || s === "workflow")).toBe(true);
  });

  it("passes only when there are no findings at all", async () => {
    const audit = await auditPlatform();
    expect(audit.passed).toBe(audit.findings.length === 0);
  });

  it("does not hold the library to rules the library exists to implement", async () => {
    const { findings } = await auditLibraryWorkflows();
    // R3 would tell the library to call itself; R4 and R5 are what deploy-cell
    // and release-signed implement on behalf of callers. Auditing the library
    // against them would be asking it to delegate its own job.
    for (const finding of findings) {
      expect(finding.message).not.toMatch(/shared library|serialize|signed/i);
    }
  });
});
