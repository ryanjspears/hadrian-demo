import { APPROVED_RUNNERS, LIBRARY_PREFIX, RULES } from "../policy/rules.js";
import { LIBRARY_VERSION, TEMPLATES } from "./templates.js";
import type { Rule } from "../policy/types.js";

/**
 * The standards document, rendered from the rule data.
 *
 * This is deliberately generated rather than hand-written. A prose standards
 * page maintained alongside an enforcement engine becomes two sources of truth,
 * and the prose always loses — it drifts, nobody notices, and engineers end up
 * following a document the gate disagrees with. Here the document *is* the
 * rules, so the thing an agent reads and the thing that blocks the merge cannot
 * diverge.
 */
export function renderStandards(): string {
  const lines: string[] = [
    "# Hadrian CI standards",
    "",
    "Generated from the policy rule set. Do not edit by hand — change the rules.",
    "",
    "## How pipelines are structured",
    "",
    "Repos do not copy pipelines, they call them. Build, release, and deploy",
    `delegate to versioned reusable workflows under \`${LIBRARY_PREFIX}\` (current: ${LIBRARY_VERSION}),`,
    "so a change made centrally reaches every consumer on its next run. Only the",
    "test job is normally written inline, because test invocation is genuinely",
    "repo-specific.",
    "",
    "## Approved runners",
    "",
    ...APPROVED_RUNNERS.map((r) => `- \`${r}\``),
    "",
    "## Rules",
    "",
  ];

  for (const rule of RULES) {
    lines.push(...renderRule(rule), "");
  }

  lines.push(
    "## Library templates",
    "",
    ...TEMPLATES.map((t) => `- \`${t.id}\` (${t.jobKind}) — ${t.summary}`),
    "",
  );

  return lines.join("\n");
}

export function renderRule(rule: Rule): string[] {
  const scope: string[] = [];
  if (rule.applicability.exportControlledOnly) scope.push("export-controlled repos");
  if (rule.applicability.deployingReposOnly) scope.push("repos that deploy");
  if (rule.applicability.jobKinds) scope.push(`${rule.applicability.jobKinds.join("/")} jobs`);

  return [
    `### ${rule.id} — ${rule.title}`,
    "",
    `**Severity:** ${rule.severity}${rule.severity === "warn" ? " (reported, does not block)" : ""}`,
    `**Applies to:** ${scope.length > 0 ? scope.join(", ") : "all jobs"}`,
    "",
    rule.rationale,
    "",
    `**How to comply:** ${rule.remediation}`,
    "",
    "```yaml",
    rule.compliantExample,
    "```",
  ];
}
