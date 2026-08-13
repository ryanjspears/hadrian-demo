#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { rm } from "node:fs/promises";
import { loadRepo } from "../detect/index.js";
import { generatePipeline } from "../generate/index.js";
import { validateWorkflow } from "../policy/engine.js";
import { LIBRARY_DEFAULT_RUNNER } from "../library/templates.js";
import { auditPlatform } from "../platform/audit.js";
import { buildScorecard, recordValidation, readRecords } from "../telemetry/index.js";
import { parseWorkflow } from "../workflow/parse.js";
import type { RepoContext, ValidationResult } from "../policy/types.js";
import { bar, bold, dim, green, pad, pct, red, yellow } from "../cli/format.js";

/**
 * The A/B eval.
 *
 * Two arms, same five repos, same rules:
 *
 *   A  agent alone       — the workflow already committed in the fixture, which
 *                          stands in for what a model writes with no knowledge
 *                          of internal standards
 *   B  agent + harness   — what the harness generates today
 *
 * There is deliberately no third arm.
 *
 * An earlier version had one: arm B re-run with a corrected runner passed in as
 * a parameter. It reported 100% and it was worthless. Nothing in the system
 * produced that number — the demo script typed the right answer into a function
 * call. A tool that only reaches the target when its author supplies the answer
 * has not demonstrated anything about the tool.
 *
 * So the fix is not simulated here. `forge platform` finds the bad default, a
 * human changes it at the source, and this eval is re-run unchanged. The second
 * number comes from the system, or it does not come at all.
 *
 * Deterministic and offline — no model calls. See demo/README for how the arm A
 * baseline is recorded from real model output.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const ALL_FIXTURES = [
  "machine-controller",
  "inspection-vision",
  "opus-scheduler",
  "atlas-web",
  "metrology-lib",
];
const DEMO_LOG = join(root, ".forge", "demo-verdicts.jsonl");

/**
 * Naming fixtures on the command line scopes the eval to those repos.
 *
 * Two different situations produce a short run, and they deserve different
 * output. A full run that is short because baselines are still being recorded
 * is incomplete, and says so. A run the caller deliberately scoped to one repo
 * is complete for what it claims — nagging about the four repos you did not ask
 * for would be noise, and on camera it reads as a broken tool.
 */
function selectFixtures(argv: string[]): { fixtures: string[]; scoped: boolean } {
  const named = argv.filter((a) => !a.startsWith("-"));
  if (named.length === 0) return { fixtures: ALL_FIXTURES, scoped: false };

  const unknown = named.filter((n) => !ALL_FIXTURES.includes(n));
  if (unknown.length > 0) {
    throw new Error(
      `unknown fixture(s): ${unknown.join(", ")}. Known: ${ALL_FIXTURES.join(", ")}`,
    );
  }
  return { fixtures: named, scoped: true };
}

interface ArmResult {
  evaluated: number;
  passed: number;
  glyphs: string;
  result: ValidationResult;
}

function score(result: ValidationResult): ArmResult {
  let evaluated = 0;
  let passed = 0;
  const glyphs: string[] = [];

  for (const verdict of result.verdicts) {
    if (verdict.status === "skip") {
      glyphs.push(dim("–"));
      continue;
    }
    evaluated += 1;
    if (verdict.status === "pass") {
      passed += 1;
      glyphs.push(green("✓"));
    } else {
      glyphs.push(red("✗"));
    }
  }
  return { evaluated, passed, glyphs: glyphs.join(""), result };
}

/**
 * Arm A is whatever workflow is committed in the fixture — in a finished demo,
 * real agent output restored from demo/recorded/.
 *
 * Returns null when the fixture has no workflow at all. That is the normal
 * state midway through a recording session, and the eval should report partial
 * progress rather than refusing to run: being unable to see the numbers until
 * every fixture is captured makes the recording loop much harder to work in.
 */
function armAgentAlone(repo: RepoContext): ArmResult | null {
  const workflow = repo.workflows[0];
  if (!workflow) return null;
  return score(validateWorkflow(repo, workflow));
}

/** No runner parameter. Whatever the library currently defaults to is what runs. */
function armHarness(repo: RepoContext): ArmResult {
  const generated = generatePipeline(repo);
  return score(validateWorkflow(repo, parseWorkflow(generated.path, generated.content)));
}

async function main(argv: string[]) {
  const { fixtures, scoped } = selectFixtures(argv);

  // Fresh log each run so the scorecard reflects this eval, not history.
  await rm(DEMO_LOG, { force: true });

  const rows: Array<{ name: string; a: ArmResult; b: ArmResult }> = [];
  const pending: string[] = [];

  for (const name of fixtures) {
    const repo = await loadRepo(join(root, "fixtures", name));
    const a = armAgentAlone(repo);
    if (!a) {
      pending.push(name);
      continue;
    }
    const b = armHarness(repo);
    rows.push({ name, a, b });

    // Only the harness arm is recorded as agent authorship — that is the arm
    // where an agent was actually working through the tools.
    await recordValidation(b.result, "agent", { logPath: DEMO_LOG, now: () => "2026-08-13T12:00:00Z" });
    await recordValidation(a.result, "human", { logPath: DEMO_LOG, now: () => "2026-08-13T11:00:00Z" });
  }

  const totals = (pick: (r: (typeof rows)[number]) => ArmResult) => {
    const evaluated = rows.reduce((n, r) => n + pick(r).evaluated, 0);
    const passed = rows.reduce((n, r) => n + pick(r).passed, 0);
    return { evaluated, passed, rate: evaluated === 0 ? 0 : passed / evaluated };
  };

  const A = totals((r) => r.a);
  const B = totals((r) => r.b);

  if (rows.length === 0) {
    process.stdout.write(
      `\n${yellow("no baselines yet")} — every fixture is missing its arm-A workflow.\n` +
        `Stage a fixture, run the agent against it, then capture:\n\n` +
        `  npx tsx src/demo/record.ts stage <fixture> --arm a\n` +
        `  npx tsx src/demo/record.ts capture <fixture> --model <id> --from ~/forge-stage/<fixture>\n` +
        `  npx tsx src/demo/record.ts restore <fixture>\n\n`,
    );
    return;
  }

  const out: string[] = [
    "",
    bold("PIPELINE FORGE — agent contribution eval"),
    dim(`${rows.length} repo${rows.length === 1 ? "" : "s"} · rules R1–R5 · deterministic, no model calls`),
    "",
    `  ${pad("", 20)}${pad("agent alone", 18)}${"+ harness"}`,
    "",
  ];

  for (const row of rows) {
    const cell = (r: ArmResult) => pad(`${r.passed}/${r.evaluated}  ${r.glyphs}`, 18);
    const control = row.name === "metrology-lib" ? dim("  (control)") : "";
    out.push(`  ${pad(row.name, 20)}${cell(row.a)}${cell(row.b)}${control}`);
  }

  out.push(
    "",
    `  ${pad("pass rate", 20)}${pad(pct(A.rate), 18)}${pct(B.rate)}`,
    "",
    `  ${pad("", 20)}${bar(A.rate, 14)}    ${bar(B.rate, 14)}`,
    "",
  );

  const card = buildScorecard(await readRecords(DEMO_LOG));
  const worst = card.rules.find((r) => r.failed > 0);

  out.push(bold("  What the feedback loop says"), "");
  for (const rule of card.rules.slice(0, 3)) {
    const label = rule.failed > 0 ? red(pct(rule.failureRate)) : green(pct(rule.failureRate));
    out.push(
      `    ${pad(rule.ruleId, 4)} ${pad(label, 14)} ${pad(`${rule.failed}/${rule.evaluated}`, 8)} ${dim(rule.title)}`,
    );
  }

  // The scorecard can say which rule fails most. It cannot say why. Pointing
  // the engine at the library is what turns "R1 leads" into a named cause, so
  // the eval runs that audit rather than asserting the answer in prose.
  const audit = await auditPlatform();

  if (worst && worst.failed > 0) {
    // With several repos the distribution is itself the evidence: one rule
    // failing across teams that share no code is a shared cause. With one repo
    // it is evidence of nothing, and claiming otherwise from a sample of one is
    // exactly the reasoning this tool exists to replace. Either way the next
    // step is the same — stop inferring and read the platform.
    const inference =
      rows.length > 1
        ? [
            `    ${yellow("→")} ${worst.ruleId} leads, across repos with nothing in common. That pattern is`,
            `      a shared cause, not ${worst.failed} careless ${worst.failed === 1 ? "team" : "teams"}. Checking the platform itself:`,
          ]
        : [
            `    ${yellow("→")} ${worst.ruleId} leads. One repo proves nothing about why — a sample of one`,
            `      supports any story you like. So don't infer; check the platform directly:`,
          ];
    out.push("", ...inference, "");

    if (audit.passed) {
      // Failures can remain here after the platform is clean, and they should:
      // the unassisted arm is still in this log. Saying "the cause is elsewhere"
      // would imply an unsolved problem where there is only a control group.
      out.push(
        `      ${green("forge platform")} — clean. What is left failing is the unassisted arm,`,
        `      ${dim("which is the control and is supposed to fail.")}`,
      );
    } else {
      const registry = audit.findings.filter((f) => f.surface === "registry").length;
      const library = audit.findings.filter((f) => f.surface === "workflow").length;
      out.push(
        `      ${red("forge platform")} — ${audit.findings.length} findings, one cause.`,
        `      ${dim(`${registry} in the template registry, ${library} in the library's own workflows.`)}`,
        "",
        `      The shared library defaults to ${bold(LIBRARY_DEFAULT_RUNNER)}. Every repo calling it`,
        `      inherits that. Nothing in the harness column is a repo problem.`,
      );
    }
  }

  if (pending.length > 0 && !scoped) {
    out.push(
      `  ${yellow("partial")} ${pending.length} fixture(s) not yet recorded: ${pending.join(", ")}.`,
      `  ${dim("These numbers cover only the repos captured so far.")}`,
      "",
    );
  }

  out.push("", bold("  Result"), "");

  if (audit.passed) {
    out.push(
      `    Making the system agent-ready moved the pass rate from ${pct(A.rate)} to ${pct(B.rate)},`,
      `    and the platform now satisfies the rules it enforces on callers.`,
      "",
    );
  } else {
    out.push(
      `    Making the system agent-ready moved the pass rate from ${pct(A.rate)} to ${pct(B.rate)}.`,
      `    The remaining gap is not in the repos — it is ${audit.findings.length} findings in the`,
      `    platform, which this eval will not paper over.`,
      "",
      `    ${bold("Next:")} fix the source, then run this again. The number moves or it does not.`,
      `      ${dim("npx tsx src/cli/index.ts platform     # what is wrong, and where")}`,
      "",
    );
  }

  process.stdout.write(out.join("\n") + "\n");
}

main(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`${red("demo failed")} ${String(err)}\n`);
  process.exit(1);
});
