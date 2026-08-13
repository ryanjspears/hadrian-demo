#!/usr/bin/env node
import { isAbsolute, resolve } from "node:path";
import { loadRepo, manifestExists, summarize as summarizeDetection } from "../detect/index.js";
import { generatePipeline } from "../generate/index.js";
import { renderStandards } from "../library/standards.js";
import { auditPlatform } from "../platform/audit.js";
import { validateRepo } from "../policy/engine.js";
import { RULES_BY_ID } from "../policy/rules.js";
import { buildScorecard, readRecords, recordValidation } from "../telemetry/index.js";
import type { Authorship, ValidationResult } from "../policy/types.js";
import { bold, dim, green, pad, pct, red, statusLabel, yellow } from "./format.js";

/**
 * The CLI front door.
 *
 * This is the second adapter over the same engine the MCP server uses — no
 * duplicated rule logic, no second opinion. That is the point: a developer
 * running `forge validate` locally and an agent calling `validate_pipeline`
 * must reach the same verdict, and the cheapest way to guarantee that is for
 * both to call one function.
 *
 * Exit code 1 on failure, so this doubles as the pre-merge check without
 * needing a third implementation.
 */

const USAGE = `
${bold("forge")} — Hadrian CI policy tooling

  forge detect <repo>              Show project shape and existing CI
  forge validate <repo> [...]      Check workflows against policy (exit 1 on failure)
  forge generate <repo>            Print a compliant pipeline for the repo
  forge scorecard                  Pass rates and top failing rules
  forge platform                   Check the shared library against its own policy
  forge standards                  Print the CI standards document

Options
  --author <human|agent|unknown>   Attribution recorded with validate (default: human)
  --runner <label>                 Override the inline-job runner for generate
  --quiet                          Only report failures
`;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const flags = parseFlags(rest);

  switch (command) {
    case "detect":
      return await cmdDetect(flags.positional);
    case "validate":
      return await cmdValidate(flags.positional, flags);
    case "generate":
      return await cmdGenerate(flags.positional, flags);
    case "scorecard":
      return await cmdScorecard();
    case "platform":
      return await cmdPlatform();
    case "standards":
      process.stdout.write(renderStandards());
      return 0;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      process.stdout.write(USAGE);
      return 0;
    default:
      process.stderr.write(`Unknown command: ${command}\n${USAGE}`);
      return 2;
  }
}

// ---------------------------------------------------------------------------

async function cmdDetect(paths: string[]): Promise<number> {
  if (paths.length === 0) return missingArg("detect");

  for (const path of paths) {
    const abs = resolvePath(path);
    const repo = await loadRepo(abs);
    const summary = summarizeDetection(repo, await manifestExists(abs));

    process.stdout.write(
      [
        bold(summary.name),
        `  language        ${summary.language}`,
        `  build system    ${summary.buildSystem}`,
        `  test runner     ${summary.testRunner ?? dim("not detected")}`,
        `  export-control  ${summary.exportControlled ? yellow("yes") : "no"}`,
        `  deploys         ${summary.deploys ? "yes" : "no"}`,
        `  .forge.yml      ${summary.manifestFound ? "found" : dim("absent (defaults applied)")}`,
        "",
      ].join("\n"),
    );

    for (const wf of summary.workflows) {
      process.stdout.write(`  ${wf.path}\n`);
      for (const job of wf.jobs) {
        const tag = job.usesLibrary ? green("library") : yellow("inline");
        process.stdout.write(`    ${pad(job.id, 12)} ${pad(job.kind, 8)} ${tag}\n`);
      }
    }
    if (summary.libraryDrift.length > 0) {
      process.stdout.write(
        `\n  ${yellow("drift")} ${summary.libraryDrift.length} build/release job(s) not calling the library\n`,
      );
    }
    process.stdout.write("\n");
  }
  return 0;
}

async function cmdValidate(paths: string[], flags: Flags): Promise<number> {
  if (paths.length === 0) return missingArg("validate");

  let anyFailed = false;
  let evaluated = 0;
  let failed = 0;

  for (const path of paths) {
    const repo = await loadRepo(resolvePath(path));
    const results: ValidationResult[] = validateRepo(repo);

    if (results.length === 0) {
      process.stdout.write(`${bold(repo.name)}  ${yellow("no workflows found")}\n\n`);
      continue;
    }

    for (const result of results) {
      await recordValidation(result, flags.author);
      if (!result.passed) anyFailed = true;

      const header = result.passed ? green("PASS") : red("FAIL");
      process.stdout.write(`${header}  ${bold(result.repo)}  ${dim(result.workflowPath)}\n`);

      for (const verdict of result.verdicts) {
        if (verdict.status !== "skip") {
          evaluated += 1;
          if (verdict.status === "fail") failed += 1;
        }
        if (flags.quiet && verdict.status !== "fail") continue;

        const severity = RULES_BY_ID.get(verdict.ruleId)?.severity ?? "error";
        process.stdout.write(
          `  ${pad(statusLabel(verdict.status, severity), 14)} ${pad(verdict.ruleId, 4)} ${verdict.title}\n`,
        );
        if (verdict.status === "skip" && verdict.skipReason) {
          process.stdout.write(`       ${dim(verdict.skipReason)}\n`);
        }
        for (const finding of verdict.findings) {
          process.stdout.write(`       ${finding.message}\n`);
        }
        if (verdict.status === "fail" && verdict.findings[0]) {
          process.stdout.write(`       ${dim("fix: " + verdict.findings[0].remediation)}\n`);
        }
      }
      process.stdout.write("\n");
    }
  }

  process.stdout.write(
    `${evaluated - failed}/${evaluated} rule checks passed ` +
      `${dim(`(${pct(evaluated === 0 ? 0 : (evaluated - failed) / evaluated)})`)}\n`,
  );

  // Exit non-zero so this works unchanged as a pre-merge check.
  return anyFailed ? 1 : 0;
}

async function cmdGenerate(paths: string[], flags: Flags): Promise<number> {
  if (paths.length === 0) return missingArg("generate");
  const path = paths[0]!;
  const repo = await loadRepo(resolvePath(path));
  const generated = generatePipeline(repo, flags.runner ? { runner: flags.runner } : {});

  for (const note of generated.notes) {
    process.stderr.write(`${yellow("note")} ${note}\n`);
  }
  process.stdout.write(generated.content);
  return 0;
}

async function cmdScorecard(): Promise<number> {
  const records = await readRecords();
  if (records.length === 0) {
    process.stdout.write(
      `No validation history yet. Run ${bold("forge validate <repo>")} on some repos first.\n`,
    );
    return 0;
  }

  const card = buildScorecard(records);
  process.stdout.write(
    `${bold("Agent contribution scorecard")}\n\n` +
      `  validations       ${card.totalValidations}\n` +
      `  repos passing     ${card.reposPassing.passing}/${card.reposPassing.total}\n\n`,
  );

  process.stdout.write(`  ${bold("pass rate by author")}\n`);
  for (const [author, stats] of Object.entries(card.byAuthorship)) {
    if (stats.evaluated === 0) continue;
    process.stdout.write(
      `    ${pad(author, 10)} ${pad(pct(stats.passRate), 6)} ${dim(`(${stats.evaluated - stats.failed}/${stats.evaluated})`)}\n`,
    );
  }

  process.stdout.write(`\n  ${bold("rules by failure rate")}\n`);
  for (const rule of card.rules) {
    const label = rule.failed > 0 ? red(pct(rule.failureRate)) : green(pct(rule.failureRate));
    process.stdout.write(
      `    ${pad(rule.ruleId, 4)} ${pad(label, 14)} ${pad(`${rule.failed}/${rule.evaluated}`, 8)} ${dim(rule.title)}\n`,
    );
  }

  const worst = card.rules[0];
  if (worst && worst.failed > 0) {
    process.stdout.write(
      `\n  ${yellow("→")} ${worst.ruleId} leads at ${pct(worst.failureRate)}. Before treating that as a repo\n` +
        `    problem, check whether the library default or the rule's guidance is what is\n` +
        `    actually driving it.\n`,
    );
  }
  process.stdout.write("\n");
  return 0;
}

/**
 * The same engine, aimed at us instead of at a repo.
 *
 * Exits 1 like `validate` does, so the platform is held to the standard it
 * publishes by the same pre-merge check every other repo runs.
 */
async function cmdPlatform(): Promise<number> {
  const audit = await auditPlatform();

  const header = audit.passed ? green("PASS") : red("FAIL");
  process.stdout.write(
    `${header}  ${bold("ci-library")}  ${dim(`${audit.checked} subjects checked`)}\n\n`,
  );

  if (audit.passed) {
    process.stdout.write(
      `  The shared library satisfies the rules it enforces on callers.\n\n`,
    );
    return 0;
  }

  const registry = audit.findings.filter((f) => f.surface === "registry");
  const workflows = audit.findings.filter((f) => f.surface === "workflow");

  for (const [label, group] of [
    ["template registry", registry],
    ["library workflows", workflows],
  ] as const) {
    if (group.length === 0) continue;
    process.stdout.write(`  ${bold(label)}\n`);
    for (const finding of group) {
      // Workflow findings name a job, and there are three files with a job in
      // each — without the path prefix the reader cannot tell them apart.
      const where = finding.surface === "workflow" ? `${dim(finding.subject)}\n      ` : "";
      process.stdout.write(`    ${red("✗")} ${where}${finding.message}\n`);
    }
    process.stdout.write("\n");
  }

  // One remediation, not one per finding. Printing the same fix eleven times
  // would imply eleven problems; there is one, in two places.
  const fix = audit.findings[0]?.remediation;
  if (fix) {
    process.stdout.write(
      `  ${yellow("→")} ${audit.findings.length} findings, one cause.\n` +
        `    ${dim(fix)}\n\n`,
    );
  }

  return 1;
}

// ---------------------------------------------------------------------------

interface Flags {
  positional: string[];
  author: Authorship;
  runner?: string;
  quiet: boolean;
}

function parseFlags(argv: string[]): Flags {
  const positional: string[] = [];
  let author: Authorship = "human";
  let runner: string | undefined;
  let quiet = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--author") {
      const value = argv[++i];
      if (value === "human" || value === "agent" || value === "unknown") author = value;
    } else if (arg === "--runner") {
      runner = argv[++i];
    } else if (arg === "--quiet") {
      quiet = true;
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }

  const flags: Flags = { positional, author, quiet };
  if (runner) flags.runner = runner;
  return flags;
}

function resolvePath(path: string): string {
  return isAbsolute(path) ? path : resolve(process.cwd(), path);
}

function missingArg(command: string): number {
  process.stderr.write(`${command} needs a repo path.\n`);
  return 2;
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`${red("error")} ${String(err)}\n`);
    process.exit(2);
  });
