import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { rm } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const fixture = (name: string) => join(root, "fixtures", name);

/**
 * End-to-end smoke test: launch the real server as a subprocess and drive it
 * over stdio with a real MCP client. Unit-testing the handlers directly would
 * miss exactly the things that break in practice — schema shape, transport
 * wiring, and anything accidentally written to stdout.
 */
let client: Client;
let transport: StdioClientTransport;

beforeAll(async () => {
  transport = new StdioClientTransport({
    command: "npx",
    args: ["tsx", join(root, "src", "mcp", "server.ts")],
    cwd: root,
  });
  client = new Client({ name: "pipeline-forge-tests", version: "0.0.0" });
  await client.connect(transport);
}, 60_000);

afterAll(async () => {
  await client?.close();
  // Telemetry written during the test run.
  await rm(join(root, ".forge"), { recursive: true, force: true });
});

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

/**
 * Resource contents are a text-or-blob union. Narrow rather than cast: a
 * resource that unexpectedly comes back as a blob should fail the test loudly
 * instead of silently stringifying to "undefined" and passing a `toContain`.
 */
function resourceText(result: { contents: Array<Record<string, unknown>> }): string {
  const first = result.contents[0];
  if (!first) throw new Error("resource returned no contents");
  if (typeof first["text"] !== "string") {
    throw new Error(`expected a text resource, got keys: ${Object.keys(first).join(", ")}`);
  }
  return first["text"];
}

describe("tool surface", () => {
  it("exposes the seven harness tools", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "agent_scorecard",
      "apply_pipeline",
      "audit_platform",
      "detect_project",
      "generate_pipeline",
      "list_templates",
      "validate_pipeline",
    ]);
  });

  it("gives every tool a description that states when to call it", async () => {
    const { tools } = await client.listTools();
    for (const tool of tools) {
      // Discoverability is the product surface: a description that only says
      // what a tool does gets skipped by the model.
      expect(tool.description, `${tool.name} has no description`).toBeTruthy();
      expect(tool.description!.length, `${tool.name} description is too thin`).toBeGreaterThan(120);
    }
  });
});

describe("detect_project", () => {
  it("reports facts read from disk, including export-control status", async () => {
    const out = textOf(
      await client.callTool({
        name: "detect_project",
        arguments: { repo_path: fixture("machine-controller") },
      }),
    );
    expect(out).toContain("machine-controller");
    expect(out).toContain("Build system: cmake");
    expect(out).toContain("Export-controlled: true");
    expect(out).toContain("Library drift");
  });
});

describe("validate_pipeline", () => {
  it("fails the non-compliant fixture and names the rules", async () => {
    const out = textOf(
      await client.callTool({
        name: "validate_pipeline",
        arguments: { repo_path: fixture("machine-controller"), authorship: "agent" },
      }),
    );
    expect(out).toContain("FAIL");
    expect(out).toContain("R1");
    expect(out).toContain("R4");
    // Every failure must point at the reasoning, not just the rule id.
    expect(out).toContain("ci://rules/R1");
  });

  it("passes the compliant control fixture", async () => {
    const out = textOf(
      await client.callTool({
        name: "validate_pipeline",
        arguments: { repo_path: fixture("metrology-lib"), authorship: "agent" },
      }),
    );
    expect(out).toContain("PASS");
  });
});

describe("generate_pipeline", () => {
  it("emits thin callers to the library", async () => {
    const out = textOf(
      await client.callTool({
        name: "generate_pipeline",
        arguments: { repo_path: fixture("machine-controller") },
      }),
    );
    expect(out).toContain("hadrian/ci-library/.github/workflows/firmware-build.yml@v2");
    // The library's bad default must be surfaced, not silently emitted.
    expect(out).toContain("library default");
  });
});

describe("apply_pipeline", () => {
  it("refuses to write content that fails policy", async () => {
    const out = textOf(
      await client.callTool({
        name: "apply_pipeline",
        arguments: {
          repo_path: fixture("machine-controller"),
          workflow_content: "jobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make\n",
          dry_run: false,
        },
      }),
    );
    expect(out).toContain("Refused to write");
    expect(out).toContain("R1");
  });

  it("dry-runs by default and returns a diff without touching disk", async () => {
    const compliant = [
      "jobs:",
      "  build:",
      "    uses: hadrian/ci-library/.github/workflows/firmware-build.yml@v2",
      "    with:",
      "      target: stm32h7",
      "",
    ].join("\n");

    const out = textOf(
      await client.callTool({
        name: "apply_pipeline",
        arguments: { repo_path: fixture("metrology-lib"), workflow_content: compliant },
      }),
    );
    expect(out).toContain("DRY RUN");
    expect(out).toContain("```diff");
  });
});

describe("context resources", () => {
  it("serves the standards document generated from the rules", async () => {
    const res = await client.readResource({ uri: "ci://standards" });
    const body = resourceText(res);
    expect(body).toContain("Hadrian CI standards");
    for (const id of ["R1", "R2", "R3", "R4", "R5"]) {
      expect(body, `${id} missing from standards`).toContain(id);
    }
    expect(body).toContain("hadrian-us-linux-x64-2404");
  });

  it("serves a single rule with its reasoning", async () => {
    const res = await client.readResource({ uri: "ci://rules/R1" });
    const body = resourceText(res);
    expect(body).toContain("R1");
    expect(body).toContain("technical data");
    expect(body).toContain("How to comply");
  });

  it("serves a library template contract", async () => {
    const res = await client.readResource({ uri: "ci://templates/firmware-build" });
    const body = resourceText(res);
    expect(body).toContain("firmware-build");
    expect(body).toContain("target");
  });

  it("lists rules and templates so an agent can discover them", async () => {
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    expect(uris).toContain("ci://rules/R1");
    expect(uris).toContain("ci://templates/firmware-build");
  });
});

describe("agent_scorecard", () => {
  it("reports pass rate and ranks rules by failure rate", async () => {
    // Earlier tests in this file recorded verdicts as authorship=agent.
    const out = textOf(await client.callTool({ name: "agent_scorecard", arguments: {} }));
    expect(out).toContain("Agent contribution scorecard");
    expect(out).toContain("Pass rate by authorship");
    expect(out).toContain("Rules by failure rate");
  });
});
