# AGENTS.md

Guidance for agents (and humans) working in this repository. `CLAUDE.md` is a symlink to this file; edit this one.

## What ikeda is

ikeda ("egg in pi") is a suite of pi packages that runs coordinated swarms of sandboxed, role-scoped pi child processes to complete a software task, with humans at the gates. Every role is a pi child launched whole inside srt by a deterministic executor; a review plane is the one review mechanism; the docs are the spec and the plan is the contract. It is a typescript monorepo delivered as one git pi package with two extension entry points.

## Read order

- `docs/README.md` (the index and the citation conventions), then `docs/design/goals-and-shape.md` (the founding doc; do not edit it).
- `docs/design/glossary.md`, `docs/design/architecture.md`, `docs/design/packages.md`, then the topic doc for the area you touch.
- `docs/design/decisions/README.md` (founding decisions are binding; open calls have defaults).
- `docs/engineering/README.md` for how the repo is built; `docs/engineering/norms.md` is the long form of this file.
- `docs/plan/ikeda-plan.md` to find your slice.

## Commands

These scripts exist from milestone 0 (`docs/plan/ikeda-plan.md` S-1); before that the repo is docs only and there is nothing to run.

- `npm run setup`: `npm ci`, hooks path, doctor. `npm run doctor`: prerequisite check, one line per item.
- `npm run check`: exactly what CI (continuous integration) runs (biome, tsc, boundaries, pinned deps, lifecycle, docs, pi pin, ports, `unit` and `plugin` tests). Run it before claiming done and paste the tail.
- `npm run check:all`: adds the `rpc`, `policy`, and `srt` projects; required when touching ikeda-sandbox, the coordination service, or an extension.
- `npx vitest --project <unit|plugin|rpc|policy|srt|model>` runs one layer; `npm run fix` applies biome fixes.
- `npm run release -- <patch|minor|major>` is human-only.

## Conventions

- typescript, node 24, no build step; relative imports carry `.ts`; biome formats (tabs, width 120); no `any`; typebox schemas are the single source of types; pure functions with effects injected; errors thrown, not returned; no default exports except the two extension entry points.
- Import boundaries are the allowed edges in `docs/design/packages.md`; the check fails anything else.
- Every dependency exact-pinned; no lifecycle scripts in any `package.json`; actions pinned by SHA (secure hash algorithm, the commit id).
- Commits: subject 72 characters or less, body says why, one logical change, no attribution trailers, no "Generated with", no em dashes.
- PRs (pull requests): use the template; `Plan: docs/plan/ikeda-plan.md#S-<n>` line; list design docs touched and tests run; a change to `packages/**` updates a design doc or carries `no-doc-change`, and adds a changelog entry or carries `no-changelog`; rebase merges, no force-push after review starts.
- Blocking review comments need a failure scenario; once the plane exists, run `ikeda review` locally before opening a PR and paste the summary.

## Do not

- Do not bump a pin (`PI_VERSION`, the srt dependency pin, `PACKAGE_PIN`, a sha in `ports.json`, a dependency, an action sha); pin bumps are human PRs.
- Do not widen a policy (hosts, paths, verbs, tools, guarantee classes) anywhere; tightening is fine and is called out.
- Do not edit `docs/design/goals-and-shape.md`, a research report, or an accepted decision record; open a new decision record to disagree.
- Do not force-push, rewrite `main`, run `sudo`, or install global tools; print the command for the human.
- Do not push or open a PR from a swarm child; children commit locally in their worktrees and the parent session (the human) pushes and opens PRs (decision 0021).
- Do not claim done without `npm run check` output and evidence for every behavioral claim; mark anything unchecked "unverified:".

## Working a slice

- Pick a slice from `docs/plan/ikeda-plan.md` whose `Depends on` is merged and whose blockers are resolved; say which one in your first message.
- Branch `<user>/s-<n>-<slug>`; read the design doc the slice names before writing code; write the test that would fail first.
- Keep the PR to the slice; if the slice is wrong, stop and open a decision record or a task issue rather than widening the PR.
- Before opening the PR: `npm run check` (or `check:all`), the doc-touch and changelog rules, the template filled, evidence pasted.

## Where things live

The code layout below is created in milestone 0 (`docs/engineering/repo-layout.md`); until then only `docs/`, `AGENTS.md`, and `README.md` exist.

- `packages/<name>/src`, `test`, `extensions/` (entry points in ikeda-pi and ikeda-client only); no `vendor/` anywhere: a module modeled on external code is written from the spec, carries a `// modeled on` header, and is listed in `ports.json` at the root.
- `scripts/` owned check scripts; `.github/` workflows and templates; `.githooks/` the pre-commit and commit-msg hooks; `docs/design/examples/` the illustrative role, lens, and swarm files the design docs cite today, and root `examples/` (created in milestone 0) their runnable copies.
- `docs/design/` specs, `docs/design/decisions/` records, `docs/engineering/` how the repo works, `docs/plan/` the plan, `docs/research/` frozen reports.
- Runs land under the run dir named in `docs/design/architecture.md`; a run dir is the ground truth for a bug report.

## Tests

- Layers: `unit` (pure, no I/O), `plugin` (pi in-memory session, faux provider), `rpc` (real pi child), `policy` (real pi session, exits before any model call), `srt` (sandbox probes; needs `bwrap` and `srt`, linux), `model` (opt-in, provider key). Details in `docs/engineering/testing.md`.
- A test asserts one named behavior; fixtures live under `test/fixtures/`; no test reaches the network except `model`.

## Prose style

Complete sentences; one line per paragraph; no em dashes; no bold; no numbered lists; lowercase product names; exact numbers; citations as `<repo> <path>:<line>` per `docs/README.md`; expand shorthand at first use; write "unverified:" in front of anything not checked against source. `scripts/check-docs.mjs` enforces the mechanical parts.

## Reminder

`CLAUDE.md` is a symlink to `AGENTS.md`; there is one file with two names, and a change to either is a change to both.
