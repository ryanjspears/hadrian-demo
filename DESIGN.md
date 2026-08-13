# Making internal systems agent-ready — a pattern, and a worked example

**Status:** proposal
**Author:** Ryan Spears
**Date:** 2026-08-13

## Problem

Hadrian set out to "build five software companies and a robotics company
internally." Opus and Atlas are two of them; the same shape repeats across the
factory automation, robotics, and enterprise applications teams. Every one of
them has internal systems with rules that live in people's heads and in
documents: which runners are permitted, how releases are cut, what a deploy is
allowed to touch.

Coding agents are now writing against those systems, and they cannot see any of
it. An agent asked to "set up CI for this repo" produces something plausible,
internally consistent, and wrong in ways that are invisible until review — a
public runner, a pinned-to-nothing toolchain, a workflow copy-pasted rather than
calling the shared library. The agent is not being careless. The rules were
never made legible to it.

This is the failure mode that gets worse with adoption. More agent throughput
against an unmodeled internal platform produces more drift, faster, and pushes
the cost onto human reviewers — who are the scarce resource the agents were
supposed to free up.

## Thesis

Making a system agent-ready is a repeatable pattern with three parts. This
proposal defines the pattern and builds it once, against CI/CD, as the worked
example.

**1. Harness** — the operations of the system, exposed as typed tools with
grounded inputs. Not documentation an agent might find; an interface it must go
through. Writes are dry-run by default: the agent proposes, a human accepts.

**2. Context** — the system's rules, served as retrievable resources rather than
buried in a wiki. An agent that can read the policy can *cite the rule it is
obeying*, which turns an unreviewable diff into a reviewable one.

**3. Feedback** — every decision the harness makes, logged with its rule ID and
whether the author was a human or an agent. Without this you cannot answer the
only question that matters: are agent contributions getting better?

The third part is the one that is almost always missing. Tools and context are
build-once artifacts; the feedback loop is what tells you which rules agents
actually trip over, and therefore which context to improve next.

## Worked example: CI/CD

CI is the right first instance. It is shared across every team, its rules are
unambiguous, and compliance is checkable from static YAML — so the feedback loop
produces real numbers on day one rather than requiring human grading.

### The library

Repos do not copy pipelines, they call them:

```yaml
jobs:
  build:
    uses: hadrian/ci-library/.github/workflows/firmware-build.yml@v2
    with:
      target: stm32h7
```

A change to the shared workflow reaches every consumer on their next run. This
is the leverage; the harness exists to drive adoption of it and keep it honest.

### Harness — tools

| Tool | Purpose |
|---|---|
| `detect_project` | Inspect a repo: language, build system, existing CI, drift from library |
| `list_templates` | Library workflows with inputs and current version |
| `generate_pipeline` | Emit a thin caller wired to detected facts |
| `validate_pipeline` | Check a workflow against policy; per-rule verdict with remediation |
| `apply_pipeline` | Write to `.github/workflows/`; dry-run by default |
| `agent_scorecard` | Pass rate and top failing rules, split by human vs. agent authorship |

`validate_pipeline` is load-bearing. Generation is a convenience a good model
approximates unaided; validation is a *decision the platform team owns*, and it
must return the same verdict whether called by an agent, a developer's CLI, or a
pre-merge check.

### Context — resources

- `ci://standards` — the policy document, so an agent can quote the rule
- `ci://templates/{name}` — library workflow contracts and inputs
- `ci://rules/{id}` — a single rule with rationale and a compliant example

Rationale matters. A rule stated without its reason gets worked around; a rule
with its reason gets generalized correctly to cases the rule never anticipated.

### Feedback — the loop

Every `validate_pipeline` call records rule ID, verdict, repo, and authorship.
That yields:

- **Agent contribution pass rate** — the headline metric, trended over time
- **Top failing rules** — where context is failing, not where engineers are
- **Library adoption** — repos on a current version vs. running drifted YAML

The loop closes when a high-failure rule is fixed *in the context layer* — a
clearer standards entry, a better tool description, a template default — and the
pass rate is re-measured. That is what "feedback loops that improve the quality
of AI-generated contributions" means operationally.

## Policy rules

Illustrative starting set. Rules are declarative data versioned alongside the
library, so adding one is a reviewable diff rather than a code change.

| ID | Rule | Why |
|---|---|---|
| R1 | Jobs on export-controlled repos run on US-based, access-controlled runners | Export-controlled technical data must not touch shared public infrastructure |
| R2 | Toolchain and action refs pinned to SHA, never floating tags | The binary you ship must be the binary you tested |
| R3 | Build/release jobs call the library, not inline copies | Otherwise central fixes never propagate |
| R4 | Deploy jobs declare a concurrency group per target | Two pipelines deploying to one machine is a bad day |
| R5 | Release artifacts signed and provenance recorded | Supply-chain integrity for defense customers |

**R1 carries an unverified assumption.** Hadrian machines flight-grade parts for
aerospace and defense customers, which makes ITAR/CMMC scope very likely — but
their specific compliance posture is not public and I have not confirmed it.
R1 is a plausible illustration of a Hadrian-shaped rule, not a claim about their
controls. R2 is the safe fallback if the demo should not lean on that assumption.

## Design commitments

**One engine, three front doors.** Validation lives in a plain library module;
the MCP server, a CLI, and the PR check are thin adapters over it. If an agent
and a merge gate can disagree about compliance, the platform is not real.

**Policy is data.** Declarative, versioned, reviewable.

**Writes are opt-in.** `apply_pipeline` returns a diff by default.

**Context is a product surface.** Standards are written to be retrieved and
quoted by an agent, not just read by a human once during onboarding.

## Non-goals

Not a CI runner. Not a general YAML generator. Multi-provider support is
deliberately deferred — that abstraction should be earned by a second real
consumer, not designed for speculatively.

## Demo

Two runs of the same task, same model, same prompt, same repo. The only variable
is whether the internal system was made agent-ready.

**Run 1 — agent alone.** Produces a 180-line standalone workflow on
`ubuntu-latest` with floating action tags. Plausible. Would pass a distracted
review. Violates R1, R2, and R3.

**Run 2 — agent with the harness.** `detect_project` grounds it in real repo
state; it reads `ci://standards`; `generate_pipeline` emits a thin caller;
`validate_pipeline` **fails** on R1; the agent reads `ci://rules/R1`, cites the
rationale, corrects the runner; validation passes; `apply_pipeline` shows a diff
for a human to accept.

**Then the loop.** `agent_scorecard` shows R1 as the top failing rule org-wide —
because the shared template still defaults to a public runner. Fix the default,
re-run, watch the pass rate move.

The failure in run 2 is the point. An agent that cannot be told "no" by the
platform is not integrated with the platform — it is guessing next to it.
