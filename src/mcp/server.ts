#!/usr/bin/env node
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { loadRepo, manifestExists, summarize as summarizeDetection } from "../detect/index.js";
import { generatePipeline } from "../generate/index.js";
import { renderRule, renderStandards } from "../library/standards.js";
import { TEMPLATES, getTemplate, templatesFor } from "../library/templates.js";
import { auditPlatform } from "../platform/audit.js";
import { validateRepo, validateWorkflow } from "../policy/engine.js";
import { RULES, getRule } from "../policy/rules.js";
import { buildScorecard, readRecords, recordValidation } from "../telemetry/index.js";
import { parseWorkflow } from "../workflow/parse.js";
import type { ValidationResult } from "../policy/types.js";

/**
 * Pipeline Forge MCP server — the harness layer.
 *
 * Tool descriptions here are load-bearing product surface, not documentation.
 * An agent decides whether to call a tool almost entirely from its description,
 * so each one states *when to call it*, not merely what it does. A description
 * that reads "Validate a workflow" gets skipped; one that says "call this before
 * writing any workflow file" gets called. Discoverability is the feature.
 */

const server = new McpServer({ name: "pipeline-forge", version: "0.1.0" });

/** Resolve a caller-supplied path against cwd, rejecting nothing — see note below. */
function resolveRepo(repoPath: string): string {
  return isAbsolute(repoPath) ? repoPath : resolve(process.cwd(), repoPath);
}

function text(body: string) {
  return { content: [{ type: "text" as const, text: body }] };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

server.registerTool(
  "detect_project",
  {
    title: "Detect project shape and CI state",
    description:
      "Inspect a repository on disk and report its language, build system, test runner, " +
      "export-control status, and every existing workflow with its jobs. Call this FIRST, " +
      "before writing or modifying any CI configuration — it reads the filesystem and the " +
      "repo's .forge.yml, so it returns facts rather than inferences. Do not guess a project's " +
      "stack from its filenames when this tool can tell you.",
    inputSchema: {
      repo_path: z.string().describe("Path to the repository root, absolute or relative to cwd."),
    },
  },
  async ({ repo_path }) => {
    const path = resolveRepo(repo_path);
    const repo = await loadRepo(path);
    const summary = summarizeDetection(repo, await manifestExists(path));

    const lines = [
      `# ${summary.name}`,
      "",
      `- Language: ${summary.language}`,
      `- Build system: ${summary.buildSystem}`,
      `- Test runner: ${summary.testRunner ?? "not detected"}`,
      `- Export-controlled: ${summary.exportControlled}`,
      `- Deploys to machines: ${summary.deploys}`,
      `- .forge.yml present: ${summary.manifestFound}`,
      "",
    ];

    if (summary.workflows.length === 0) {
      lines.push("No workflows found under .github/workflows.");
    } else {
      lines.push("## Existing workflows", "");
      for (const wf of summary.workflows) {
        lines.push(`### ${wf.path}`);
        for (const job of wf.jobs) {
          lines.push(
            `- \`${job.id}\` (${job.kind})${job.usesLibrary ? " — calls the shared library" : " — inline"}`,
          );
        }
        lines.push("");
      }
    }

    if (summary.libraryDrift.length > 0) {
      lines.push(
        "## Library drift",
        "",
        "These build/release jobs define steps inline instead of calling the shared library, so",
        "central changes will not reach them:",
        "",
        ...summary.libraryDrift.map((d) => `- ${d}`),
        "",
      );
    }

    return text(lines.join("\n"));
  },
);

server.registerTool(
  "list_templates",
  {
    title: "List shared CI library templates",
    description:
      "List the reusable workflows in the Hadrian CI library, with their inputs and current " +
      "version. Call this before authoring any build, release, or deploy job — repos are " +
      "expected to call these rather than write their own, and writing a pipeline without " +
      "checking here first is how repos end up drifted. Optionally filter to templates that " +
      "fit a specific repository.",
    inputSchema: {
      repo_path: z
        .string()
        .optional()
        .describe("Optional repo path; when given, only templates fitting that repo are listed."),
    },
  },
  async ({ repo_path }) => {
    let templates = TEMPLATES;
    let scopeNote = "All library templates.";

    if (repo_path) {
      const repo = await loadRepo(resolveRepo(repo_path));
      templates = templatesFor(repo.buildSystem, repo.deploys);
      scopeNote = `Templates fitting ${repo.name} (${repo.buildSystem}, deploys=${repo.deploys}).`;
    }

    const lines = ["# CI library templates", "", scopeNote, ""];
    for (const t of templates) {
      lines.push(
        `## ${t.id} (${t.jobKind})`,
        "",
        t.summary,
        "",
        `\`\`\`yaml`,
        `uses: ${t.workflow}@${t.version}`,
        ...(t.inputs.length > 0 ? ["with:"] : []),
        ...t.inputs.map(
          (i) =>
            `  ${i.name}: ${i.default !== undefined ? i.default : "<required>"}` +
            `  # ${i.description}${i.required ? " (required)" : ""}`,
        ),
        "```",
        "",
      );
    }
    return text(lines.join("\n"));
  },
);

server.registerTool(
  "generate_pipeline",
  {
    title: "Generate a compliant pipeline for a repo",
    description:
      "Produce a CI workflow for a repository that calls the shared library for build, release, " +
      "and deploy. Use this instead of writing workflow YAML yourself: it wires library inputs " +
      "from what detect_project actually found and pins action refs correctly. This returns the " +
      "content only — it does not write anything. Validate the result before applying it.",
    inputSchema: {
      repo_path: z.string().describe("Path to the repository root."),
      runner: z
        .string()
        .optional()
        .describe(
          "Override the runner for inline jobs. Omit to use the library default — which is " +
            "what the fleet actually gets, so omit it unless you are testing a change.",
        ),
    },
  },
  async ({ repo_path, runner }) => {
    const repo = await loadRepo(resolveRepo(repo_path));
    const generated = generatePipeline(repo, runner ? { runner } : {});

    const lines = [
      `# Generated pipeline for ${repo.name}`,
      "",
      `Path: \`${generated.path}\``,
      `Library templates used: ${generated.templatesUsed.join(", ") || "none"}`,
      `Inline-job runner: \`${generated.runner.label}\` (${generated.runner.source})`,
      "",
    ];
    if (generated.notes.length > 0) {
      lines.push("## Notes", "", ...generated.notes.map((n) => `- ${n}`), "");
    }
    lines.push("```yaml", generated.content.trimEnd(), "```");
    return text(lines.join("\n"));
  },
);

server.registerTool(
  "validate_pipeline",
  {
    title: "Validate a workflow against Hadrian CI policy",
    description:
      "Check a workflow against Hadrian's CI policy and return a per-rule verdict with " +
      "remediation for anything that fails. Call this BEFORE writing any workflow file, and " +
      "again after any edit — this is the same engine the pre-merge check runs, so a config " +
      "that fails here will fail in CI. Pass workflow_content to check a proposal you have not " +
      "written yet, or omit it to check the workflows already in the repo. When a rule fails, " +
      "read ci://rules/{id} for the reasoning before changing anything.",
    inputSchema: {
      repo_path: z.string().describe("Path to the repository root."),
      workflow_content: z
        .string()
        .optional()
        .describe("Proposed workflow YAML. Omit to validate workflows already on disk."),
      authorship: z
        .enum(["human", "agent", "unknown"])
        .optional()
        .describe("Who authored this. Agents should pass 'agent' — it drives the scorecard."),
    },
  },
  async ({ repo_path, workflow_content, authorship }) => {
    const repo = await loadRepo(resolveRepo(repo_path));
    const results: ValidationResult[] = workflow_content
      ? [
          validateWorkflow(
            repo,
            parseWorkflow(".github/workflows/ci.yml (proposed)", workflow_content),
          ),
        ]
      : validateRepo(repo);

    if (results.length === 0) {
      return text(`No workflows to validate in ${repo.name}.`);
    }

    for (const result of results) {
      await recordValidation(result, authorship ?? "unknown");
    }

    const lines: string[] = [];
    for (const result of results) {
      lines.push(
        `# ${result.passed ? "PASS" : "FAIL"} — ${result.repo} · ${result.workflowPath}`,
        "",
      );
      for (const verdict of result.verdicts) {
        if (verdict.status === "skip") {
          lines.push(`- **${verdict.ruleId}** skip — ${verdict.skipReason}`);
          continue;
        }
        if (verdict.status === "pass") {
          lines.push(`- **${verdict.ruleId}** pass — ${verdict.title}`);
          continue;
        }
        lines.push(`- **${verdict.ruleId}** FAIL — ${verdict.title}`);
        for (const finding of verdict.findings) {
          lines.push(`    - ${finding.message}`);
        }
        lines.push(`    - _Fix:_ ${verdict.findings[0]?.remediation ?? ""}`);
        lines.push(`    - _Reasoning:_ read \`ci://rules/${verdict.ruleId}\``);
      }
      lines.push("");
    }
    return text(lines.join("\n"));
  },
);

server.registerTool(
  "apply_pipeline",
  {
    title: "Write a pipeline to the repo",
    description:
      "Write workflow content into a repository's .github/workflows directory. Defaults to a " +
      "dry run that returns the diff without touching disk — call it that way first and show " +
      "the diff to the user. Only set dry_run false after a human has approved the change. " +
      "This tool refuses to write content that fails policy validation.",
    inputSchema: {
      repo_path: z.string().describe("Path to the repository root."),
      workflow_content: z.string().describe("The workflow YAML to write."),
      workflow_name: z
        .string()
        .optional()
        .describe("Filename under .github/workflows. Defaults to ci.yml."),
      dry_run: z
        .boolean()
        .optional()
        .describe("Defaults to true. Set false only with explicit human approval."),
    },
  },
  async ({ repo_path, workflow_content, workflow_name, dry_run }) => {
    const path = resolveRepo(repo_path);
    const repo = await loadRepo(path);
    const filename = workflow_name ?? "ci.yml";
    const relative = join(".github", "workflows", filename);

    // Refuse to write non-compliant content. An apply tool that will write
    // anything makes the validate tool optional, and an optional gate is not a
    // gate — the agent would simply skip straight here.
    const result = validateWorkflow(repo, parseWorkflow(relative, workflow_content));
    if (!result.passed) {
      const failures = result.verdicts
        .filter((v) => v.status === "fail")
        .map((v) => `${v.ruleId} (${v.title})`)
        .join(", ");
      return text(
        `Refused to write ${relative}: content fails policy validation — ${failures}.\n\n` +
          `Run validate_pipeline for per-rule detail and remediation, fix the content, then retry.`,
      );
    }

    const target = join(path, relative);
    let existing = "";
    try {
      existing = await readFile(target, "utf8");
    } catch {
      // New file.
    }

    const isDryRun = dry_run !== false;
    if (isDryRun) {
      return text(
        [
          `DRY RUN — nothing written.`,
          "",
          `Target: \`${relative}\` (${existing ? "would overwrite" : "new file"})`,
          `Policy: PASS`,
          "",
          renderDiff(existing, workflow_content),
          "",
          "Show this diff to the user. Call again with dry_run: false only after they approve.",
        ].join("\n"),
      );
    }

    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, workflow_content, "utf8");
    return text(`Wrote \`${relative}\` (${workflow_content.split("\n").length} lines). Policy: PASS.`);
  },
);

server.registerTool(
  "agent_scorecard",
  {
    title: "Report policy pass rates and top failing rules",
    description:
      "Report validation history: pass rate split by human vs. agent authorship, the rules " +
      "failing most often across the fleet, and how many repos currently pass. Use this to " +
      "answer whether contributions are improving and which rule is causing the most friction. " +
      "A rule with a high failure rate usually means the default is wrong or the guidance is " +
      "unclear — investigate the rule before blaming the repos.",
    inputSchema: {
      log_path: z
        .string()
        .optional()
        .describe("Verdict log path. Defaults to .forge/verdicts.jsonl."),
    },
  },
  async ({ log_path }) => {
    const records = await readRecords(log_path);
    if (records.length === 0) {
      return text("No validation history yet. Run validate_pipeline on some repos first.");
    }
    const card = buildScorecard(records);
    const pct = (n: number) => `${Math.round(n * 100)}%`;

    const lines = [
      "# Agent contribution scorecard",
      "",
      `Validations recorded: ${card.totalValidations}`,
      `Repos currently passing: ${card.reposPassing.passing}/${card.reposPassing.total}`,
      "",
      "## Pass rate by authorship",
      "",
      "| Author | Rules evaluated | Failed | Pass rate |",
      "|---|---:|---:|---:|",
    ];
    for (const [author, stats] of Object.entries(card.byAuthorship)) {
      if (stats.evaluated === 0) continue;
      lines.push(
        `| ${author} | ${stats.evaluated} | ${stats.failed} | ${pct(stats.passRate)} |`,
      );
    }

    lines.push(
      "",
      "## Rules by failure rate",
      "",
      "| Rule | Title | Evaluated | Failed | Failure rate |",
      "|---|---|---:|---:|---:|",
      ...card.rules.map(
        (r) =>
          `| ${r.ruleId} | ${r.title} | ${r.evaluated} | ${r.failed} | ${pct(r.failureRate)} |`,
      ),
      "",
    );

    const worst = card.rules[0];
    if (worst && worst.failed > 0) {
      lines.push(
        `Most-violated rule is **${worst.ruleId}** at ${pct(worst.failureRate)}. Before treating ` +
          `that as a repo problem, check whether the library default or the rule's guidance is ` +
          `what is actually driving it — read \`ci://rules/${worst.ruleId}\`.`,
      );
    }
    return text(lines.join("\n"));
  },
);

server.registerTool(
  "audit_platform",
  {
    title: "Check the shared CI library against the policy it enforces",
    description:
      "Run the policy engine against the shared pipeline library itself — both the template " +
      "registry's declared runners and the library's own reusable workflows. Use this when " +
      "agent_scorecard shows one rule failing across many unrelated repos, which is the " +
      "signature of a bad platform default rather than many careless repos. A finding here " +
      "explains failures in every repo that calls the library, so fix it before opening any " +
      "issue against an individual repo.",
    inputSchema: {
      library_path: z
        .string()
        .optional()
        .describe("Path to the library checkout. Defaults to the bundled ci-library/."),
    },
  },
  async ({ library_path }) => {
    const audit = await auditPlatform(library_path ? resolveRepo(library_path) : undefined);

    if (audit.passed) {
      return text(
        `# Platform audit: PASS\n\n${audit.checked} subjects checked. The shared library ` +
          `satisfies the rules it enforces on callers.\n`,
      );
    }

    const lines = [
      "# Platform audit: FAIL",
      "",
      `${audit.findings.length} finding(s) across ${audit.checked} subjects.`,
      "",
      "| Surface | Subject | Problem |",
      "|---|---|---|",
      ...audit.findings.map((f) => `| ${f.surface} | \`${f.subject}\` | ${f.message} |`),
      "",
    ];

    const fix = audit.findings[0]?.remediation;
    if (fix) {
      lines.push(
        `These share one cause. ${fix}`,
        "",
        "Repos calling the library inherit this, so validation failures in those repos are a " +
          "symptom. Fix the library first, then re-validate.",
      );
    }
    return text(lines.join("\n"));
  },
);

// ---------------------------------------------------------------------------
// Resources — the context layer
// ---------------------------------------------------------------------------

server.registerResource(
  "standards",
  "ci://standards",
  {
    title: "Hadrian CI standards",
    description:
      "The full CI policy: how pipelines are structured, approved runners, and every rule with " +
      "its reasoning. Read this before authoring a pipeline.",
    mimeType: "text/markdown",
  },
  async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "text/markdown", text: renderStandards() }],
  }),
);

server.registerResource(
  "rule",
  new ResourceTemplate("ci://rules/{id}", {
    list: async () => ({
      resources: RULES.map((rule) => ({
        uri: `ci://rules/${rule.id}`,
        name: `${rule.id} — ${rule.title}`,
        mimeType: "text/markdown",
      })),
    }),
  }),
  {
    title: "A single CI rule",
    description:
      "One rule with its rationale, remediation, and a compliant example. Read this when a " +
      "validation fails — the reasoning usually tells you the right fix rather than the " +
      "minimum one.",
    mimeType: "text/markdown",
  },
  async (uri, { id }) => {
    const rule = getRule(String(id));
    if (!rule) {
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: `No rule \`${id}\`. Known rules: ${RULES.map((r) => r.id).join(", ")}.`,
          },
        ],
      };
    }
    return {
      contents: [
        { uri: uri.href, mimeType: "text/markdown", text: renderRule(rule).join("\n") },
      ],
    };
  },
);

server.registerResource(
  "template",
  new ResourceTemplate("ci://templates/{id}", {
    list: async () => ({
      resources: TEMPLATES.map((t) => ({
        uri: `ci://templates/${t.id}`,
        name: `${t.id} — ${t.summary}`,
        mimeType: "text/markdown",
      })),
    }),
  }),
  {
    title: "A library workflow contract",
    description: "The inputs, version, and purpose of one shared library workflow.",
    mimeType: "text/markdown",
  },
  async (uri, { id }) => {
    const template = getTemplate(String(id));
    if (!template) {
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: `No template \`${id}\`. Known: ${TEMPLATES.map((t) => t.id).join(", ")}.`,
          },
        ],
      };
    }
    const body = [
      `# ${template.id}`,
      "",
      template.summary,
      "",
      `- Job kind: ${template.jobKind}`,
      `- Version: ${template.version}`,
      `- Build systems: ${template.buildSystems.join(", ") || "any"}`,
      "",
      "## Inputs",
      "",
      ...template.inputs.map(
        (i) =>
          `- \`${i.name}\`${i.required ? " (required)" : ""} — ${i.description}` +
          (i.default !== undefined ? ` Default: \`${i.default}\`.` : ""),
      ),
      "",
      "## Call it like this",
      "",
      "```yaml",
      `uses: ${template.workflow}@${template.version}`,
      "```",
    ];
    return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: body.join("\n") }] };
  },
);

// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdio is the protocol channel — never write to stdout. stderr is safe.
  process.stderr.write("pipeline-forge MCP server ready on stdio\n");
}

main().catch((err) => {
  process.stderr.write(`pipeline-forge failed to start: ${String(err)}\n`);
  process.exit(1);
});

function renderDiff(before: string, after: string): string {
  if (!before) {
    return ["```diff", ...after.trimEnd().split("\n").map((l) => `+${l}`), "```"].join("\n");
  }
  const beforeLines = before.trimEnd().split("\n");
  const afterLines = after.trimEnd().split("\n");
  const out = ["```diff"];
  // Whole-file replacement rather than a real LCS diff: generated pipelines
  // replace the file outright, so a line-level diff would be noise dressed up
  // as precision.
  out.push(...beforeLines.map((l) => `-${l}`));
  out.push(...afterLines.map((l) => `+${l}`));
  out.push("```");
  return out.join("\n");
}
