# AGENTS.md

Guidance for agents (and humans) working in this repository. `CLAUDE.md` is a symlink to this file. Edit this one.

## What ikeda is

ikeda is one pi package that runs pi on the host in auto mode with every shell command and file operation inside srt, an LLM judge over what leaves the machine or writes outside an allowlist, credentials held only by host-side brokers, and subagents with the same guarantees. It replaces the human's previous pi security layer without forks or patches, on linux and macos.

## Read order

If you are resuming interrupted work, read "Picking up the work" below first. `docs/problem.md` (requirements R-1 to R-12), then `docs/design.md` (approach, guarantees, decisions, open questions with defaults), then `docs/plan.md` (phases, gates, deliverables). `docs/status.md` is the one-page summary of where the plan stands. `docs/reference/pi-and-srt-notes.md` holds pi and srt facts the plan relies on, each marked verified, refuted, or unverified. Each doc traces to the one before it. A change that would alter a requirement or a design decision updates that doc first, in the same commit or an earlier one.

## Status

In the P0 spikes, which live under `spikes/<name>/` and are deleted at the end of P9. `docs/status.md` says which gates have passed and what waits on the human. The tooling below arrives in P1, and until then there is nothing to run.

## Commands (from P1)

`npm run setup` installs dependencies and sets `core.hooksPath` to `.githooks`. `npm run check` is the offline gate (biome, tsc, boundaries, pins, prose, `unit` and `plugin` tests): run it before claiming done and paste the tail. `npm run check:all` adds the `rpc` and `srt` projects, `npm audit`, and gitleaks, and runs before closing a phase and whenever a change touches `src/sandbox`, `src/fs`, `src/scan`, a broker, or the launcher. `npm run check:pi` runs the conformance suite, on linux at every phase gate and on macos at the checkpoints. `npx vitest --project <unit|plugin|rpc|srt|model>` runs one layer, and `model` is opt-in on `IKEDA_MODEL_API_KEY`. `npm run fix` applies biome fixes.

There is no CI, ever. Every check runs on a developer machine, and the pasted tail is the evidence.

## Working on the plan

Work happens on `main`, one logical change per commit, each passing `npm run check`. Name the phase you are on in your first message, read the design sections the phase implements, and write the failing test first. A gate passes only when its evidence is committed under `docs/evidence/<gate>.md`. A failed gate takes its named fallback with the design doc updated, or stops for the human.

## Picking up the work

The build is run by an orchestrating agent that delegates to builder, reviewer, verifier, and docs agents. If you are taking over (after a crash, a context reset, or a new session), do this before anything else.

Read `docs/orchestration.md` first. It holds the human's standing instructions for the orchestrator, the per-unit process, what is committed, what is uncommitted and whose it is, what was running, the next steps, and decisions not yet folded into the docs. Then read `docs/status.md` for the human-facing view, including the questions parked for after the build.

Reconcile that file with reality: `git log --oneline -15`, `git status --short`, and `npm run check`. Uncommitted files belong to the unit named in `docs/orchestration.md`. Agents that were running are gone, so treat their files as unreviewed work in progress: rerun their tests, send them through an independent review, and only then commit. Never discard uncommitted work without the human's say.

Follow the standing instructions in `docs/orchestration.md`, update it at every step, and commit with explicit paths only (the pre-commit hook runs `npm run check` over the whole tree, so a commit waits until in-progress work passes).

## Conventions

typescript on node 22.19 or later (pi 1.7.0's minimum) with no build step. Relative imports carry `.ts`. biome formats (tabs, width 120). No `any`. typebox schemas are the single source of types. Pure functions with effects injected. Errors thrown, not returned. No default exports except `extensions/ikeda.ts`. Every dependency exact-pinned, and no lifecycle scripts in `package.json`. Code modeled on another project is written from its behavior, never copied, and carries a `// modeled on <source> <version>` header.

Commits: subject of 72 characters or less, a body that says why, no attribution trailers, no "Generated with", no em dashes.

## Tests

Layers: `unit` (pure, no I/O), `plugin` (pi in memory with the faux provider), `rpc` (a real pi child), `srt` (a real sandbox, needs srt and on linux `bwrap`), `model` (opt-in, the real judge model). Conformance tests carry the `conformance` tag and assert security outcomes that must be identical on both platforms. A test asserts one named behavior, fixtures live under `test/fixtures/`, and no test reaches the network except `model`.

## Do not

Do not bump a pin (pi, srt, a dependency). The human bumps pins.

Do not widen a policy default (paths, hosts, tools, the repository floor). Tightening is fine and is called out in the commit.

Do not add CI, workflows, bots, or repository secrets.

Do not edit `docs/problem.md` without the human's say.

Do not force-push, rewrite history, run `sudo`, or install global tools. Print the command for the human.

Do not claim done without `npm run check` output, and evidence for every behavioral claim. Mark anything unchecked "unverified:".

## Prose style

Complete sentences. One line per paragraph. No em dashes, no semicolons outside code, no bold, no numbered lists. Lowercase product names. Exact numbers. Write "unverified:" in front of anything not checked against source.
