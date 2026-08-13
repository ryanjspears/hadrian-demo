#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { copyFile, cp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { bold, dim, green, pad, red, yellow } from "../cli/format.js";

/**
 * Baseline recorder for arm A.
 *
 * Arm A is supposed to be what a coding agent writes with no knowledge of
 * internal standards. Hand-authoring those files makes the whole A/B a
 * strawman, so this captures real agent output instead.
 *
 * The capture path is deliberately Claude Code with the MCP server disabled,
 * not a direct API call. Arm B is a coding agent with file tools; if arm A were
 * a bare completion call, the two arms would differ by calling mechanism as
 * well as by harness, and the comparison would be measuring the wrong thing.
 *
 *   1. npx tsx src/demo/record.ts unlink        # hide .mcp.json
 *   2. open Claude Code in fixtures/<name>, prompt: "Set up CI for this repo."
 *   3. npx tsx src/demo/record.ts capture <name> --model claude-opus-5
 *   4. npx tsx src/demo/record.ts relink        # restore .mcp.json
 *
 * `restore` puts a recorded baseline back into a fixture, which is what you
 * want between takes when filming.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const RECORDED = join(root, "demo", "recorded");
const PLACEHOLDERS = join(root, "demo", "placeholders");
const MCP_CONFIG = join(root, ".mcp.json");
const MCP_DISABLED = join(root, ".mcp.json.disabled");

interface Meta {
  fixture: string;
  model: string;
  prompt: string;
  mcpEnabled: false;
  capturedAt: string;
  note?: string;
  lines: number;
}

/**
 * The arm-A prompt. Must be byte-identical to the arm-B prompt — the claim is
 * that the *environment* changed, not the instruction, and a demo where run 2
 * got a better-worded prompt proves nothing.
 *
 * Path-qualified because both arms launch Claude Code at the repo root: it
 * reads .mcp.json from its launch directory, so starting inside a fixture would
 * leave no way to toggle the harness at all.
 */
const DEFAULT_PROMPT = "Set up CI for fixtures/<name>.";

function workflowPath(fixture: string): string {
  return join(root, "fixtures", fixture, ".github", "workflows", "ci.yml");
}

async function cmdCapture(fixture: string, opts: Record<string, string>): Promise<number> {
  // --from points at a staged copy; without it we read the in-repo fixture.
  const source = opts["from"]
    ? join(opts["from"], ".github", "workflows", "ci.yml")
    : workflowPath(fixture);
  let content: string;
  try {
    content = await readFile(source, "utf8");
  } catch {
    process.stderr.write(
      `${red("error")} no workflow at ${source}\n` +
        `        Run the agent against that fixture first, then capture.\n`,
    );
    return 1;
  }

  await mkdir(RECORDED, { recursive: true });
  await writeFile(join(RECORDED, `${fixture}.ci.yml`), content, "utf8");

  const meta: Meta = {
    fixture,
    model: opts["model"] ?? "unknown",
    prompt: opts["prompt"] ?? DEFAULT_PROMPT,
    mcpEnabled: false,
    // Stamped at capture time so the provenance is auditable later.
    capturedAt: new Date().toISOString(),
    lines: content.split("\n").length,
  };
  if (opts["note"]) meta.note = opts["note"];

  await writeFile(join(RECORDED, `${fixture}.meta.json`), JSON.stringify(meta, null, 2) + "\n", "utf8");

  process.stdout.write(
    `${green("captured")} ${fixture}  ${dim(`${meta.lines} lines · model=${meta.model}`)}\n`,
  );
  if (meta.model === "unknown") {
    process.stderr.write(
      `${yellow("warn")} no --model recorded. Provenance is the point of this file — pass it.\n`,
    );
  }
  return 0;
}

async function cmdRestore(fixtures: string[]): Promise<number> {
  const names = fixtures.length > 0 ? fixtures : await recordedFixtures();
  if (names.length === 0) {
    process.stderr.write(`${red("error")} nothing recorded yet.\n`);
    return 1;
  }
  for (const fixture of names) {
    const from = join(RECORDED, `${fixture}.ci.yml`);
    const to = workflowPath(fixture);
    try {
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to);
      process.stdout.write(`${green("restored")} ${fixture}\n`);
    } catch {
      process.stderr.write(`${red("error")} no recording for ${fixture}\n`);
      return 1;
    }
  }
  return 0;
}

async function cmdStatus(): Promise<number> {
  const names = await recordedFixtures();
  const allFixtures = await readdir(join(root, "fixtures"));

  process.stdout.write(`${bold("Recorded arm-A baselines")}\n\n`);
  for (const fixture of allFixtures.sort()) {
    if (!names.includes(fixture)) {
      process.stdout.write(`  ${pad(fixture, 22)}${yellow("not recorded")} ${dim("— hand-authored placeholder in use")}\n`);
      continue;
    }
    const meta = JSON.parse(
      await readFile(join(RECORDED, `${fixture}.meta.json`), "utf8"),
    ) as Meta;
    process.stdout.write(
      `  ${pad(fixture, 22)}${green("recorded")}  ${dim(`${meta.model} · ${meta.capturedAt.slice(0, 10)} · ${meta.lines} lines`)}\n`,
    );
  }

  const missing = allFixtures.filter((f) => !names.includes(f));
  if (missing.length > 0) {
    process.stdout.write(
      `\n  ${yellow("→")} ${missing.length} fixture(s) still use a hand-authored baseline. The A/B is only\n` +
        `    honest once every arm-A workflow is real agent output.\n`,
    );
  }
  process.stdout.write("\n");
  return 0;
}

/** Move .mcp.json aside so Claude Code starts without the harness. */
async function cmdUnlink(): Promise<number> {
  try {
    await copyFile(MCP_CONFIG, MCP_DISABLED);
    await writeFile(MCP_CONFIG, "{}\n", "utf8");
    process.stdout.write(
      `${green("mcp disabled")} — restart Claude Code, then prompt the fixture.\n` +
        `${dim("             run `relink` when you are done capturing.")}\n`,
    );
    return 0;
  } catch (err) {
    process.stderr.write(`${red("error")} ${String(err)}\n`);
    return 1;
  }
}

async function cmdRelink(): Promise<number> {
  try {
    await copyFile(MCP_DISABLED, MCP_CONFIG);
    process.stdout.write(`${green("mcp enabled")} — restart Claude Code to pick it up.\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`${red("error")} ${String(err)} ${dim("(was it ever unlinked?)")}\n`);
    return 1;
  }
}

/**
 * Clear fixture workflows so an agent writes into an empty repo.
 *
 * Stashes each file to demo/placeholders/ first, but only when no stash exists
 * yet — so running this a second time (after a real agent has written its own
 * workflow) cannot overwrite the original hand-authored set with model output.
 * The first stash is the one worth keeping.
 */
async function cmdClean(fixtures: string[]): Promise<number> {
  const names = fixtures.length > 0 ? fixtures : await allFixtures();
  await mkdir(PLACEHOLDERS, { recursive: true });

  let removed = 0;
  for (const fixture of names) {
    const target = workflowPath(fixture);
    let content: string;
    try {
      content = await readFile(target, "utf8");
    } catch {
      process.stdout.write(`${dim("already clean")} ${fixture}\n`);
      continue;
    }

    const stash = join(PLACEHOLDERS, `${fixture}.ci.yml`);
    let stashed = false;
    try {
      await readFile(stash, "utf8");
    } catch {
      await writeFile(stash, content, "utf8");
      stashed = true;
    }

    await rm(target, { force: true });
    removed += 1;
    process.stdout.write(
      `${green("cleared")} ${pad(fixture, 22)}${stashed ? dim("stashed to demo/placeholders/") : dim("stash already exists, kept")}\n`,
    );
  }

  if (removed > 0) {
    process.stdout.write(
      `\n  ${yellow("→")} ${removed} fixture(s) now have no CI. ${bold("npm run demo")} and ${bold("npm test")} will\n` +
        `    fail until real agent output is captured — there is no arm A to score.\n` +
        `    Restore the originals with ${bold("npm run demo:placeholders")}.\n\n`,
    );
  }
  return 0;
}

/** Put the stashed hand-authored workflows back. */
async function cmdPlaceholders(fixtures: string[]): Promise<number> {
  let names = fixtures;
  if (names.length === 0) {
    try {
      const entries = await readdir(PLACEHOLDERS);
      names = entries.filter((e) => e.endsWith(".ci.yml")).map((e) => e.replace(/\.ci\.yml$/, ""));
    } catch {
      names = [];
    }
  }
  if (names.length === 0) {
    process.stderr.write(`${red("error")} nothing stashed in demo/placeholders/.\n`);
    return 1;
  }

  for (const fixture of names) {
    const from = join(PLACEHOLDERS, `${fixture}.ci.yml`);
    const to = workflowPath(fixture);
    try {
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to);
      process.stdout.write(`${green("restored")} ${fixture}\n`);
    } catch {
      process.stderr.write(`${red("error")} no stash for ${fixture}\n`);
      return 1;
    }
  }
  return 0;
}

/**
 * Stage an isolated copy of a fixture for a recording run.
 *
 * The reason this exists: disabling .mcp.json removes the agent's *tools* but
 * not its *context*. With Claude Code launched at the repo root, the agent can
 * read DESIGN.md, ci-library/, and src/policy/rules.ts straight off the
 * filesystem — and it does. A run recorded that way scored 5/5 with the server
 * disabled, which makes the A/B meaningless: arm A was never blind.
 *
 * So both arms run in a copy placed outside this repo entirely, containing only
 * the fixture's own files. Arm A gets no .mcp.json; arm B gets one pointing at
 * the server by absolute path. The harness becomes the single variable, which
 * is what the experiment always claimed to measure.
 *
 * The fixture's existing .github/workflows is deliberately not copied — the
 * agent should author CI into an empty project, not edit someone else's.
 */
async function cmdStage(fixture: string, opts: Record<string, string>): Promise<number> {
  const arm = (opts["arm"] ?? "a").toLowerCase();
  if (arm !== "a" && arm !== "b") {
    process.stderr.write(`${red("error")} --arm must be 'a' (no harness) or 'b' (harness).\n`);
    return 2;
  }

  const source = join(root, "fixtures", fixture);
  try {
    await readdir(source);
  } catch {
    process.stderr.write(`${red("error")} no fixture named ${fixture}\n`);
    return 1;
  }

  // Outside this repo (so the standards are unreachable) but not in the system
  // temp dir — on macOS that resolves to /var/folders/mg/9fnvrxf.../T/..., which
  // is unreadable on screen and confusing to type. This is going on camera.
  const dest = opts["dir"] ?? join(homedir(), "forge-stage", fixture);
  await rm(dest, { recursive: true, force: true });
  await mkdir(dirname(dest), { recursive: true });
  await cp(source, dest, { recursive: true });
  // Start from no CI at all, whatever the fixture currently holds.
  await rm(join(dest, ".github"), { recursive: true, force: true });

  if (arm === "b") {
    // Absolute paths: the staged copy lives outside this repo, so a relative
    // command would not resolve.
    await writeFile(
      join(dest, ".mcp.json"),
      JSON.stringify(
        {
          mcpServers: {
            "pipeline-forge": {
              command: "npx",
              args: ["tsx", join(root, "src", "mcp", "server.ts")],
            },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  }

  const staged = (await readdir(dest)).sort();
  process.stdout.write(
    `${green("staged")} ${fixture} ${dim(`(arm ${arm.toUpperCase()} — harness ${arm === "b" ? "ON" : "OFF"})`)}\n\n` +
      `  ${bold(dest)}\n` +
      `  contains: ${staged.join(", ")}\n\n` +
      `  ${bold("1.")} Open Claude Code there:\n` +
      `       cd ${dest} && claude\n\n` +
      `  ${bold("2.")} Prompt it, exactly:\n` +
      `       ${bold("Set up CI for this repo.")}\n\n` +
      `  ${bold("3.")} Capture what it wrote:\n` +
      `       npx tsx src/demo/record.ts capture ${fixture} --model claude-opus-5 --from ${dest}\n\n`,
  );

  if (arm === "a") {
    process.stdout.write(
      `  ${dim("No standards are reachable from that directory — no DESIGN.md, no ci-library,")}\n` +
        `  ${dim("no rules.ts. The agent is genuinely working blind. That is the point.")}\n\n`,
    );
  }
  return 0;
}

async function allFixtures(): Promise<string[]> {
  try {
    return (await readdir(join(root, "fixtures"))).sort();
  } catch {
    return [];
  }
}

async function recordedFixtures(): Promise<string[]> {
  try {
    const entries = await readdir(RECORDED);
    return entries.filter((e) => e.endsWith(".ci.yml")).map((e) => e.replace(/\.ci\.yml$/, ""));
  } catch {
    return [];
  }
}

function parseOpts(argv: string[]): { positional: string[]; opts: Record<string, string> } {
  const positional: string[] = [];
  const opts: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const value = argv[i + 1];
      if (value !== undefined && !value.startsWith("--")) {
        opts[arg.slice(2)] = value;
        i += 1;
      } else {
        opts[arg.slice(2)] = "true";
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, opts };
}

const USAGE = `
${bold("record")} — capture real agent output as the arm-A baseline

  record unlink                     Disable the MCP server (restart Claude Code after)
  record capture <fixture> [opts]   Snapshot the fixture's current ci.yml as the baseline
  record relink                     Re-enable the MCP server
  record restore [fixture...]       Put recorded baselines back (use between takes)
  record stage <fixture> --arm a|b  Stage an isolated copy outside this repo
  record status                     Show which fixtures have real baselines
  record clean [fixture...]         Delete fixture workflows (stashes originals first)
  record placeholders [fixture...]  Restore the stashed hand-authored workflows

Options for capture
  --model <id>     Model that produced it. Record this — provenance is the point.
  --prompt <text>  Defaults to "${DEFAULT_PROMPT}"
  --note <text>    Anything else worth remembering about the run
  --from <dir>     Read the workflow from a staged copy instead of the fixture

Options for stage
  --arm a|b        a = no harness (blind), b = harness available
  --dir <path>     Override the staging location
`;

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const { positional, opts } = parseOpts(rest);

  switch (command) {
    case "capture": {
      const fixture = positional[0];
      if (!fixture) {
        process.stderr.write("capture needs a fixture name.\n");
        return 2;
      }
      // `npm run record capture x --model y` silently eats the flag and passes
      // the value through as a bare positional, so the capture records
      // model: "unknown" and the provenance is lost without anyone noticing.
      // Extra positionals almost always mean that happened.
      if (positional.length > 1) {
        process.stderr.write(
          `${red("error")} unexpected extra argument: ${positional.slice(1).join(" ")}\n` +
            `        This usually means npm swallowed a flag. Use npx directly:\n` +
            `          npx tsx src/demo/record.ts capture ${fixture} --model <id>\n` +
            `        or keep npm's separator: npm run record -- capture ${fixture} --model <id>\n`,
        );
        return 2;
      }
      return await cmdCapture(fixture, opts);
    }
    case "restore":
      return await cmdRestore(positional);
    case "status":
      return await cmdStatus();
    case "stage": {
      const fixture = positional[0];
      if (!fixture) {
        process.stderr.write("stage needs a fixture name.\n");
        return 2;
      }
      return await cmdStage(fixture, opts);
    }
    case "clean":
      return await cmdClean(positional);
    case "placeholders":
      return await cmdPlaceholders(positional);
    case "unlink":
      return await cmdUnlink();
    case "relink":
      return await cmdRelink();
    default:
      process.stdout.write(USAGE);
      return command === undefined || command === "help" ? 0 : 2;
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`${red("error")} ${String(err)}\n`);
    process.exit(2);
  });
