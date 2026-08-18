# Plan: ikeda, from bootstrap to v1

## Meta
- Schema version: 1.0
- Plan ID: PLAN-1
- Source: github #1
- Epic: (none)
- Authored by: human+ai
- Status: draft

## Summary

ikeda has a founding design doc (`docs/design/goals-and-shape.md`), a design document set under `docs/design/`, an engineering design under `docs/engineering/`, and no code. This plan turns those into slices sized for one PR each, in five milestones: M0 bootstraps the repo and runs the two spikes; M1 delivers v0, "review a local diff with a swarm", with its two acceptance tests as executable checks; M2 delivers v0.5, the writers; M3 delivers v1, egg's shape; M4 lists what comes later, each item behind a real consumer. Every slice names the files and interfaces it creates, the tests it adds, its acceptance, the evidence it attaches, an effort class, and the design doc section it implements. The plan was written on the defaults of the eleven open calls (`docs/design/decisions/README.md`) and folds in the human's decisions of 2026-08-18; the three calls that gated a slice are blockers (BL-1 resolved, BL-2 and BL-3 open on accepted defaults until the spikes), the other eight are open questions (all eight resolved on 2026-08-18) with what changed when the human chose. How to read and validate this document is in `docs/plan/README.md`.

## Background

Milestone boundaries and what "done" means per milestone are in `docs/plan/README.md`. Slice numbering follows milestone order: S-1 to S-10 are M0, S-11 to S-27 are M1 (v0), S-28 to S-36 are M2 (v0.5) except S-32, which moved to M4 with S-56 when the human closed decision 0021 (children never push), and S-34, which moved to M4 when the human closed decision 0016 (one-shot per event with verified session resume; the warm RPC child is the later optimization), S-37 to S-46 are M3 (v1), S-47 to S-53 plus S-32, S-34, and S-56 are M4 (later); S-54 to S-57 were split from S-20, S-25, S-32, and S-37 after review and belong to those slices' milestones (S-54 and S-55 to M1, S-56 to M4 with S-32, S-57 to M3) despite the higher numbers, so nothing else renumbers. A slice's `Depends on` names its one binding parent; a second prerequisite is a pre-merge step "S-<n> merged". Task bodies start with `Effort:` (S, M, L), `Implements:` (design doc and section), and `Evidence:` (what the PR attaches). Roles are the framework's `coder`, `tester`, `documenter`; ikeda's own producer role writes code, tests, and docs together, and a slice with one coder task and one documenter task is the common shape.

The eleven open calls, where each lives in this plan, and where each stands after the human's decisions of 2026-08-18: reuse boundary (decision 0011, BL-1, resolved: build from scratch, nothing vendored or imported, ports written from the specs and recorded in `ports.json`); control-plane ownership (0012, OQ-1, resolved: the executor); runner (0013, OQ-2, resolved: pi in pi); the child's model credential (0014, BL-2, open: the human accepted the model lane with the written fallback as the default, S-10's gates decide the mechanism); spawner (0015, BL-3, open: the human accepted the owned launcher with the per-child srt CLI as the default, S-9 measures the shared-proxy variant as an implementation measurement); lifecycle (0016, OQ-3, resolved: one-shot per event with verified session resume, so every spawn is a fresh pi process that resumes the role's session file when the verified-resume checks pass and reseeds from the root otherwise, verdicts and notes arrive in the next spawn's envelope, and the warm RPC child moves to M4 as S-34, an optimization measured against one-shot); BRC confirm (0017, OQ-4, resolved: dropped); review triggers (0018, OQ-5, resolved: both tiers, proposals derived from git and RPC events with the explicit `propose` optional, the commit tier as the `commitReview` knob); safety bar for v1 (0019, OQ-6, resolved: laptop posture with declared degradations, app tokens later); ad-hoc lens findings (0020, OQ-7, resolved: advisory with per-lens tallies in the summary); posting and pushing (0021, OQ-8, resolved: no posting from a local swarm and children never push, so the git and gh lanes, S-32 and S-56, move from M2 to M4 and children need no github access through v1). BRC is Broadcast-Review-Converge, egg's protocol; RPC is pi's `--mode rpc` stdio protocol. Approving PR #1 (the merge that moves this plan to `approved`) records these resolutions as final unless the human edits the plan first, so v0 starts once the plan is approved and BL-2 and BL-3 are closed at their gates (S-17, S-15); the openrouter key of BL-4 gates the slices that call a provider.

The two spikes named in the design doc are S-9 (spawner) and S-10 (model-lane gates); they are the first implementation tasks after the repo checks itself, and each produces a decision record as its deliverable. The eval corpus bootstrap is S-26; documentation tasks are inside every slice; the risk register is under Impact & Risk.

## Acceptance Criteria

### AC-1: A fresh clone checks itself
- Status: pending

On a fresh clone with node 24 and npm, `npm ci --ignore-scripts && npm run check` passes (biome, `tsc --noEmit`, boundary check, pinned-deps check, lifecycle check, docs check, pi-pin check, ports check, unit and plugin tests) and the hooks are installed by `npm run setup`; there is no CI job, the repo runs no github actions workflows, and the pre-commit, commit-msg, and pre-push hooks plus the norm that a PR body pastes the `npm run check:all` tail are the enforcement.

**Verification**

- Automated: `npm run check` exits 0 on the slice branch; a unit test in `scripts/` asserts `npm run setup` sets `core.hooksPath` to `.githooks` in a temp clone and that the pre-push hook script names `check:all`.
- Manual: clone into a temp dir, run the two commands and `npm run setup`, confirm exit 0 and `git config core.hooksPath` prints `.githooks`.

### AC-2: The doctor reports every prerequisite and fails on a missing one
- Status: pending

`npm run doctor` (and later `ikeda doctor`) prints one line per check (node 24.x, npm, bwrap and socat on linux, rg, git 2.40 or later, srt at the pinned version, pi at `PI_VERSION` from an explicit binary) with pass or fail and a fix hint, exits nonzero on any failure, and supports `--json`.

**Verification**

- Automated: unit tests with injected `which` and `--version` results cover every check's pass and fail path; a test asserts the exit code is nonzero when any check fails.
- Manual: run on the author's machine and confirm all pass; run with `IKEDA_PI_BIN=/nonexistent` and confirm the pi check fails.

### AC-3: Import boundaries are enforced
- Status: pending

`scripts/check-import-boundaries.mjs` fails on any import edge outside the allowed-edges table in `docs/design/packages.md` (for example ikeda-client importing ikeda-core, ikeda-review importing ikeda-core, ikeda-core importing ikeda-pi, any package importing pi internals), and on a package.json dependency that contradicts the table.

**Verification**

- Automated: a test adds a forbidden import to a fixture package and asserts the script exits nonzero naming the file and edge; a test asserts the allowed graph passes.

### AC-4: Every dependency is exact-pinned, install is inert, and the pi and srt pins have one source
- Status: pending

`scripts/check-pinned-deps.mjs` fails on any range specifier in dependencies, devDependencies, optionalDependencies, or peerDependencies, on any git dependency without a 40-hex commit, and on any lifecycle script; `scripts/check-pi-pin.mjs` fails when any package.json peer, the root test devDependency, or `packages/ikeda-core/src/pi-version.ts` disagree; the srt pin is exact and read by the doctor; `scripts/check-ports.mjs` fails when a module's `modeled on` header and its `ports.json` entry disagree or when either exists without the other.

**Verification**

- Automated: fixture-driven tests for each failure kind; the checks run inside `npm run check`.

### AC-5: Docs are indexed and checked
- Status: pending

`scripts/check-docs.mjs` fails when a markdown file under `docs/` is not linked from `docs/README.md`, when a link or a backticked repo path names a file that does not exist, or when prose breaks the style rules; `scripts/check-doc-touch.mjs` fails a PR that changes `packages/<pkg>/**` without touching a design doc mapped to that package in `docs/design/packages.md` unless `--allow no-doc-change` is passed (the PR body states the reason), and prints the touched design docs to stdout; the pre-push hook runs it over `origin/main...HEAD`.

**Verification**

- Automated: fixture tests for an unindexed doc, a dead link, a dead file reference, and a package change without a doc; the pre-push hook prints the touched-docs summary on the slice branch.

### AC-6: Prose and commit rules are enforced mechanically
- Status: pending

No file outside the frozen `docs/research/` and `docs/design/reviews/` directories contains an em dash; bold appears only as grammar labels in `docs/plan/ikeda-plan.md`; no numbered lists in docs; commit messages carry no `Co-Authored-By` or "Generated with" trailers and no em dash; the checks run in the pre-commit and commit-msg hooks and in `npm run check`.

**Verification**

- Automated: `check-docs.mjs` and `check-commit-message.mjs` fixture tests; the pre-push hook runs the commit-message check over the branch's commits.
- Manual: a commit whose subject contains an em dash is rejected by the hook.

### AC-7: Lockstep release with changelog, tag, and the pin discipline
- Status: pending

`npm run release -- patch` bumps every workspace and the root to one version, moves `## Unreleased` under the new heading, commits, tags `vX.Y.Z`, and a follow-up commit records the release sha in `PACKAGE_PIN`; a test asserts every tracked file that names the package uses `git:github.com/jwbron/ikeda` with canonical casing and that the documented install line equals `PACKAGE_SOURCE@PACKAGE_PIN`.

**Verification**

- Automated: the release script's dry-run mode is tested against a fixture repo; the package-source test runs in `npm run check`.
- Manual: cut `v0.0.1` at the end of M0 and confirm the tag and the pin commit exist.

### AC-8: The srt project proves the sandbox holds locally where bwrap exists
- Status: pending

On a linux host with bubblewrap and socat installed and `kernel.apparmor_restrict_unprivileged_userns=0`, the `srt` vitest project (`npm run test:srt`, part of `npm run check:all`) asserts that a child under `srt --settings <policy>` cannot read a denied path, cannot write outside `allowWrite`, cannot reach a host outside `allowedDomains`, and can reach the `127.0.0.2:<port>` alias; on a host without bwrap the project skips with a printed reason and never reports passed.

**Verification**

- Automated: `npm run test:srt` passes on the author's linux machine and its tail is pasted in the slice PR; each assertion is one test; the skip path is itself a `unit` test.

### AC-9: The spawner spike produced a decision record with measurements
- Status: pending

Decision record `docs/design/decisions/0015-spawner.md` records, for the owned spawner, pi-subagents 0.50.x, and pi-extensible-workflows 5.5.x, whether each composes with fail-closed srt, the broker, and the executor-supplied policy override, with the probe outputs, the lines of code, and the chosen option, and its status moves from open to accepted or to "decided by the human on <date>".

**Verification**

- Automated: the spike's probe scripts are committed under `spikes/spawner/` with a test that re-runs them when `IKEDA_SPIKES=1`.
- Manual: the human reads the record and closes the call.

### AC-10: The model-lane gates spike produced a decision record and the chosen route
- Status: pending

Decision record `docs/design/decisions/0014-child-model-credential.md` records the pass or fail of gates (a) `baseUrl` plus `apiKey` override reaches a lane on the alias through srt's proxy for the openrouter provider (openai-completions shape) first and anthropic direct second, (b) streaming and cache-read usage fields survive the hop unchanged, (c) which credential shape the lane injects, (d) request bodies are readable for tools count and `tool_choice`, and the chosen route (lane in v0, or the declared-degradation route with the lane in v0.5).

**Verification**

- Automated: the gate probes are committed under `spikes/model-lane/` with a test that re-runs them when `IKEDA_SPIKES=1` and a key is present.
- Manual: the human reads the record and closes the call.

### AC-11: Security checks run locally in the chain
- Status: pending

Security checks run locally in the chain: `check:audit` runs `npm audit --omit=dev` failing on high or critical plus `npm audit signatures`, and `check:secrets` runs the gitleaks CLI over the commit range with the repo's `.gitleaks.toml`; both are in `npm run check:all` and the pre-push hook; installs use `--ignore-scripts`; there are no github actions to pin and no `renovate.json` (dependency bumps are human PRs found by `npm outdated`).

**Verification**

- Automated: `check:audit` and `check:secrets` exit 0 on the slice branch; a fixture test plants a fake provider key in a temp repo and asserts `check:secrets` exits 1 naming the rule; a fixture test asserts `check:audit` exits 1 on a recorded high advisory.

### AC-12: Norms and templates exist and are used
- Status: pending

`AGENTS.md` (with `CLAUDE.md` as a symlink), `docs/engineering/norms.md`, `docs/engineering/onboarding.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `.github/ISSUE_TEMPLATE/{bug,task,decision}.md`, and `.github/CODEOWNERS` exist with the content in `docs/engineering/templates.md`, and the PR template carries the plan line, the design-docs-touched field, and the style checklist.

**Verification**

- Automated: a test asserts the `.github` files match the snippets in `docs/engineering/templates.md` (the doc is the source).
- Manual: open a PR and confirm the template renders.

### AC-13: Protocol schemas exist as typebox and validate against every pinned provider
- Status: pending

`packages/ikeda-comms/src/schemas/` defines the envelope, the six `CONSENSUS_*` messages and `NOTE`, the finding schema, decisions, attestations, session-token claims, and every run log entry kind as typebox schemas with derived types; a `unit` test validates every tool `parameters` schema ikeda registers against the constraints of every provider named in the model plans (for example `StringEnum` for google, no unsupported keywords for deepseek).

**Verification**

- Automated: round-trip tests per schema; the provider-constraint test enumerates providers from `docs/design/evals.md`'s model plans.

### AC-14: The run log is append-only with fsync-before-act and replay is deterministic
- Status: pending

`openRunLog`, `append`, `readAll`, and `reduce` in `packages/ikeda-comms/src/log/` implement the entry kinds in `docs/design/protocol.md`; `append` writes and fsyncs before returning; a snapshot entry lands every 200 entries; `reduce(entries, sessionReader)` returns the same `RunState` and `hashRunState` for the same inputs across processes.

**Verification**

- Automated: an injected-fs test asserts write then fsync order; a golden test replays a recorded log fixture and compares the state hash; a property test shuffles unrelated entries and asserts the reducer rejects out-of-order `seq`.

### AC-15: The protected root and the envelope are byte-identical and honor the caps
- Status: pending

`renderProtectedRoot` and `composeEnvelope` in `packages/ikeda-core/src/context/` produce identical bytes for identical inputs regardless of input ordering, enforce the caps (root section caps ported from egg's `RootCaps`; task and feedback 4000 chars, memory excerpt 2000 chars, envelope 10240 bytes with the delta outside it), and truncate in the specified priority.

**Verification**

- Automated: the twelve egg protected-root tests and the composer cap tests ported to vitest; a byte-stability test renders 100 shuffled inputs and asserts one distinct output.

### AC-16: The memory artifact is written only by ack and nack handlers, atomically, capped
- Status: pending

`writeMemory` is called only from the ACK and NACK handlers, writes through a temp file, fsync, and rename, caps the decision log at 20 entries and the prose sections at their char caps, and `readMemoryExcerpt` returns at most 2000 chars.

**Verification**

- Automated: handler tests assert propose does not write; an atomicity test kills the writer mid-write with an injected fs and asserts the old file is intact; cap tests.

### AC-17: Reseed, masking, and verified resume behave as specified
- Status: pending

Before every spawn of a role with a recorded session, `decideSessionAction` returns reseed when there is no recorded session, no threshold, unknown occupancy, or occupancy at or above `min(cap, floor(0.80 × realWindow))` from pi-ai's catalog window (never a `[1m]` alias), and resume otherwise; a resume starts the fresh process with `--session <file>` and `verifyResume` compares leaf id and seq with the session file and requires a nonzero first-call cache read only when the gap since the last call is inside the provider's cache TTL, counting a failure as a reseed; `maskingPlan` masks at 25K-token occupancy steps keeping the last K turns across spawns.

**Verification**

- Automated: the twelve egg reseed tests ported; per-model threshold tests for deepseek-v4-flash and claude-opus-5 (800000 at 1M); masking-boundary determinism tests; resume outcome tests with fixture session files.
- Manual: a producer session at 30 turns across successive spawns shows one masking step in its session file and no pi compaction entry.

### AC-18: A child launches whole inside srt with a run-owned config dir and passes the in-child probes
- Status: pending

`launchChild` starts `srt --settings <run>/srt/<role>.json <pi> --mode rpc -ne -e <ikeda-client> --no-skills --no-prompt-templates --no-themes --no-context-files --no-approve --session-dir <run>/sessions/<role>` with `PI_CODING_AGENT_DIR=<run>/agent/<role>` from an explicit pi binary at `PI_VERSION`, and a probe run inside the child asserts: the loaded extension list is exactly ikeda-client, the checkout is read-only, only the lanes' alias ports are reachable, the child config dir has no `auth.json`, and `~/.pi/agent/auth.json` and the other deny-listed paths are unreadable.

**Verification**

- Automated: the `srt` project's launcher test with the probe extension; skipped without bwrap; run by `npm run test:srt` in `check:all`.

### AC-19: Policy renders from the role spec, guarantee classes are checked, degradations are declared
- Status: pending

`renderRolePolicy` turns a role spec into srt settings, lane policy, and a tool list; `checkGuaranteeClasses` refuses a spec whose class the host cannot supply per `hostCapabilities()`; every accepted degradation is written to `summary.json`.

**Verification**

- Automated: renderer golden tests for the reviewer and producer profiles; refusal tests with a fake host lacking bwrap; a summary test.

### AC-20: The child's model credential never enters the child, or the degradation is declared
- Status: pending

With the model lane: the child's `models.json` routes its provider (`openrouter`, the one v0 upstream at `https://openrouter.ai/api/v1`; anthropic direct stays as configuration) to `http://127.0.0.2:<port>` with the per-child token as `apiKey`, the lane injects the provider credential (`IKEDA_MODEL_API_KEY`), streaming and cache usage fields pass unchanged, tools count and `tool_choice` are recorded, cost is priced with pi-ai's `calculateCost`, and a call past a per-run or per-role ceiling is refused with at most one call of overshoot. Without the lane (fallback route): the key is placed in the child, egress is allowlisted to the provider host only, and `summary.json` records the degradation.

**Verification**

- Automated: lane unit tests with a fake upstream (streaming passthrough, usage parsing per provider, ceiling boundary); an `srt` project test that a child under the lane cannot read any key file.
- Manual: the v0 acceptance run's summary shows per-role cost from the ledger (or the degradation line).

### AC-21: The review plane's seven stages are pure and tested with an injected spawn
- Status: pending

`stage`, `route`, `dispatch`, `validate`, `dedupe`, `verdict`, and `render` exist in `packages/ikeda-review/src/stages/` with the signatures in `docs/design/review-plane.md`; the modules written from the spec and modeled on the actions ones (diff, provenance, router, routing-config, glob-match, budgets, dedup, verdict, render-comment) carry tests modeled on theirs and are recorded in `ports.json`; `dispatch` and the execution half of `validate` take injected functions and are tested with fakes.

**Verification**

- Automated: the ported actions tests plus per-stage tests; a plane test runs all seven stages over a fixture diff with a fake spawn and asserts the rendered output.

### AC-22: The predefined lens files load, validate, and pass provider-contract validation
- Status: pending

The actions roster (`KNOWN_LENSES` plus the disciplines block) is ported to lens spec files under `packages/ikeda-review/src/lenses/`; `loadLens` and `validateLens` accept them and reject a malformed one; each lens's output contract validates against every provider it is pinned to.

**Verification**

- Automated: a test loads every predefined lens; a negative test for a lens missing `failure_scenario` in its contract; the provider-constraint test from AC-13 covers lens contracts.

### AC-23: `/review` runs on a diff and on a clean diff, renders in session with disposition capture, and cannot post
- Status: pending

From a pi session in a repo, `/review` spawns the routed lenses as srt-wrapped children, renders validated and deduped findings with a computed verdict in the session, captures a disposition per finding (accepted, fixed, dismissed with reason, wrong) into the run log, writes `<run>/review.md`, and on a clean diff reports no blocking finding; no code path in the suite calls a posting API, and the gh lane has no comment verb in v0.

**Verification**

- Automated: a plugin test drives `/review` with the faux provider and a fake launcher; a grep-level test asserts no `pr comment` or review-posting call exists outside the later `post` render target; the `model` project's acceptance test covers the real path.
- Manual: run `/review` on this repo's branch and on `main`.

### AC-24: Cost and cache-hit rate are reported per role and per model
- Status: pending

At the end of a run, `summary.json` and the session status line show cost and cache-hit rate per role and per model, from the model lane's ledger or, under the fallback route, from the children's session usage records, priced with `calculateCost`.

**Verification**

- Automated: a rollup test over a fixture ledger and over fixture session files produces the same summary shape; golden cost tests against the catalog values.

### AC-25: The v0 acceptance test passes as an executable check
- Status: pending

The `model` vitest project contains `v0-acceptance.test.ts`, which runs the design doc's first acceptance test end to end (a real diff and a clean diff, in-child probes, byte-identical root and envelope across two runs, validation, dedup, verdict, in-session dispositions, byte-identical replay, per-role and per-model cost and cache-hit rate, no posting path) against a real provider, and it passes.

**Verification**

- Automated: `IKEDA_MODEL_TESTS=1 npx vitest run --project model v0-acceptance` passes on the author's machine as an opt-in local run on `openrouter/deepseek/deepseek-v4-flash-0731` with the developer's openrouter key; the run dir is attached to the PR as evidence.

### AC-26: The eval corpus and `ikeda eval` exist with clean diffs, injection cases, dispositions, and metrics
- Status: pending

`eval/corpus/` holds cases in the format in `docs/design/evals.md` (categories `incident-repro`, `adversarial-injection`, `clean`, `golden`, `synthetic-mutation`), seeded only from at least 10 clean diffs, 12 hand-written injection cases, and in-session dispositions (nothing imported from the actions corpus); dispositions export to cases; `ikeda eval <corpus> --plan <plan>` replays lenses over the corpus and reports mustCatchRecall, goldenPrecision, cleanFalseBlock, noise, calibration, precision and recall against dispositions, cost, tokens by role and model, cache-read fraction, escalation rate, protocol conformance per model, and human minutes.

**Verification**

- Automated: loader tests over the committed corpus; a metrics test over recorded fixture runs; `ikeda eval` runs deterministically over recorded results without a provider.

### AC-27: The thesis experiment ran and its result is recorded
- Status: pending

Over the bootstrapped corpus, a baseline arm (one `openrouter/anthropic/claude-opus-5` `/review`) and the swarm under the three model plans (all `openrouter/deepseek/deepseek-v4-flash-0731`; deepseek lenses plus a different-family validator on `openrouter/anthropic/claude-opus-5`; cascade to opus on disagreement), every arm through the model lane and the one openrouter key, each ran at least 5 times per arm; the report states precision, recall, cost, human minutes, tokens by role and model, cache-read fraction, strong-model calls, escalation rate, and wall clock with intervals; a decision record and the README record whether any plan beat the baseline on precision at equal or lower cost, or on recall at equal precision, or that none did.

**Verification**

- Automated: the experiment runner writes `eval/reports/thesis-<date>.json`; a test asserts the report has every required field.
- Manual: the human reads the record; the README's "Current state" section states the outcome.

### AC-28: `ikeda replay <run>` reproduces a run byte-identically
- Status: pending

`ikeda replay <run-dir>` re-derives the run state and every spawn's root and envelope from the run log plus the referenced session files and prints a replay hash equal to the recorded one; a divergence names the first differing entry.

**Verification**

- Automated: replay of a recorded fixture run matches; a mutated fixture reports the divergence.

### AC-29: The evidence pack is byte-identical, facts only, and lenses get private tails
- Status: pending

`buildPack` and `renderPack` produce identical bytes for identical inputs regardless of input ordering, an import-time assertion rejects conclusion-shaped field names, caps are enforced (file 64 KiB, diff 256 KiB, 40 refs per symbol), and each lens receives its own evidence tail after the shared pack.

**Verification**

- Automated: egg's evidence gatherer tests ported (order independence, no conclusion fields, caps); a dispatch test asserts sibling lenses share pack bytes and differ only in tails.

### AC-30: The coordination service authorizes by token, never by body, and audits append-only
- Status: pending

Every route checks the bearer token in constant time, derives run id, role, instance, and allowed verbs from the token's claims and ignores any role field in the body, returns 401, 403, 409 (with the guard token), or 422 as specified, and appends one audit line per request; children reach it on `127.0.0.2:<port>`, the parent and CLI on `127.0.0.1:<port>`.

**Verification**

- Automated: route tests for each status; a test that a body claiming another role is ignored; an audit-line test.

### AC-31: The tracker guards and six invariants are pure functions with egg's tests ported
- Status: pending

`checkPropose`, `checkAck`, `checkNack`, `checkWithdraw`, `checkReReview`, and `validateInvariants` (INV-1 to INV-6) in `packages/ikeda-comms/src/tracker/` return the stable tokens in `docs/design/protocol.md`; convergence is "every critical edge ACKed at the current version" without CONFIRMED.

**Verification**

- Automated: egg's 72 guard tests ported (minus cooldown and flip-flop, which ikeda drops), invariant tests, a convergence test without confirm.

### AC-32: ikeda-client's protocol tools and the child-ask-to-parent-decision link work end to end
- Status: pending

A child's `propose` and `withdraw` (optional enrichments: attestations, self-assessment, contract row updates, mid-turn firing; proposals and withdraws are otherwise derived by the executor from git and RPC events), `ask_decision`, `note`, `read_state`, and `submit_result` (with `target.kind = "proposal"` for a review of a proposal; there is no separate `review` verb) plus the `read_peer_artifact` tool reach the coordination service with the child's token, and a policy `ask` inside a child becomes a keyed decision in the parent that resolves the child's call.

**Verification**

- Automated: plugin tests with a fake service; an `rpc` project test with a real child and the real service.

### AC-33: Keyed decisions live on disk, carry forward, converge-before-advance holds, unattended resolves from policy or stops
- Status: pending

Decisions are files under `<run>/decisions/<key>.json` with prompt, options, resolution, source, and timestamps; a resolved decision with the same key and normalized question is never re-asked in a later run of the same task; no phase advances while a critical review edge is open; with `--unattended`, a decision resolves from the policy file by key or the run stops with a `waiting` entry; `/decide` lists and answers.

**Verification**

- Automated: gate tests (carry-forward, converge-before-advance, unattended stop); a plugin test for `/decide`.

### AC-34: The git and gh lanes, later work (M4), carry every push and gh call with per-role branch patterns and no merge path
- Status: pending

Through v1 children never push and reach no github lane (decision 0021: children commit locally in their worktrees, the parent session pushes and opens PRs). When a later consumer needs a child to push, the git lane rewrites children's git remotes to itself, allows receive-pack only for `refs/heads/` matching the role's branch patterns, denies ref deletions and non-branch refs, the gh shim forwards only allowlisted verbs with `pr merge` absent and `gh api` GET-only, and the broker audits every decision; both are written from the spec, modeled on agent-settings' broker, and recorded in `ports.json`.

**Verification**

- Automated: an e2e test modeled on the agent-settings broker pattern (real git through the lane: allowed fetch, allowed push, denied branch, denied deletion); gh policy unit tests.

### AC-35: The commit shim emits `commit` events, the commit tier is the `commitReview` knob, and the shim never commits for the agent
- Status: pending

A `git` PATH shim in the producer sandbox lets the real commit run and emits a `commit` run-log event on every commit (and a `reset` event on `git reset`); the executor's commit tier runs under the swarm knob `commitReview: "triage" | "full" | "none"` (default `full`): `full` runs the routed roster and `triage` one cheap lens over the commit range, both as advisory notes to the producer with execution-only validation (no validator model, no human rendering) under a per-commit budget, and `none` runs nothing; the shim never commits or pushes on the agent's behalf.

**Verification**

- Automated: a shim test with a fixture repo; executor tests that a `commit` event under each knob value dispatches the roster, one lens, or nothing and returns advisory notes within the budget.

### AC-36: One implement slice runs end to end under BRC-lite, and salvage protects dirty trees
- Status: pending

With one producer, one verifier, and the routed lenses in one worktree, the producer's proposal is derived by the executor when its turn ends with HEAD moved (a `CONSENSUS_PROPOSE` at version+1 with `derived: true`; the explicit `propose` tool is optional), each review edge runs through the plane over the full delta, the executor appends the computed ACK or NACK, the verifier can NACK with a failing test, a NACK payload (and advisory notes) reaches the producer in the envelope of its next spawn without the producer blocking on review (a producer with more work is respawned with a "continue" event while review runs on the earlier version), a derived proposal with an empty attestation is NACKed with "attest which rows are done", superseded review edges are cancelled, convergence opens the phase gate, Feedback Contract dispositions are recorded, and a worktree reset snapshots the dirty tree to a local `ikeda/recovered/<run>/<scope>/<short_sha>` ref first (nothing is pushed).

**Verification**

- Automated: the `model` project's `v0.5-acceptance.test.ts` over a fixture task, including a producer that never calls `propose` and still gets reviewed and converges after attesting; salvage unit tests with a fixture repo.

### AC-37: Contracts exist with ownership, demote-only writes, a mutate chokepoint keyed by role, the completeness gate, the plan parser, the cross-artifact check, and the artifact registry
- Status: pending

`packages/ikeda-contracts/` implements the schema in `docs/design/contracts.md`, field ownership with reviewer writes demote-only, `POST /v1/contract/mutate` authorizing by the token's role, the completeness gate (no ACK past an incomplete owned row, no propose while owning incomplete rows, no converge past an incomplete row, attestation `tasks_verified` required and matched, fail closed), `parsePlan` for the actionable-plans grammar and the yaml-tasks fence, the cross-artifact check, and the artifact registry.

**Verification**

- Automated: egg's ownership, validator, completeness, and plan-parser tests ported; a round-trip test over this plan document; a fail-closed test when the contract cannot be read.

### AC-38: Every acceptance row's machine check is host-run and a row is verified only by it
- Status: pending

Each acceptance row carries a `check` the verifier writes; the harness runs it host-side under srt; the row's evidence level moves claimed to attested to checked to verified only through the harness, and the completeness gate treats anything below verified as incomplete.

**Verification**

- Automated: harness tests with passing and failing checks; a gate test that a model-claimed row does not pass.

### AC-39: The phase reviewers emit the finding schema with slice-level anchors that may block
- Status: pending

`reviewer_refine`, `reviewer_plan`, and `reviewer_contract` are lens files whose findings anchor at slice level and pass the verdict stage as blocking when validated, bypassing the line-provenance gate.

**Verification**

- Automated: lens load tests; a verdict test with a slice-level blocking finding.

### AC-40: The refine, plan, and implement swarms run with human gates and converge-before-advance and are ejectable
- Status: pending

The three predefined swarms under `packages/ikeda-templates/` run through the executor with phase gates as keyed decisions, converge-before-advance with carry-forward, and can be ejected to `.ikeda/swarms/` and modified without forking the executor.

**Verification**

- Automated: executor tests with fake children for each swarm's gate sequence; an eject test.
- Manual: run the refine swarm on a small task and answer its gate.

### AC-41: On-the-fly roles, lenses, and swarms are authored from the parent, validated, registered, advisory until promoted, and policy widening is a keyed decision
- Status: pending

`ikeda_define_role`, `ikeda_define_lens`, and `ikeda_define_swarm` write files under `.ikeda/`, the executor validates them (schema, guarantee classes, rule of two, tool ceilings) and registers them, an ad-hoc lens's findings are labeled unevaluated and advisory, and a spec that widens policy opens a keyed decision instead of applying.

**Verification**

- Automated: plugin tests for each tool; a refusal test for a widened policy; a labeling test.

### AC-42: Rule of two, guarantee classes, and provenance rules are enforced
- Status: pending

The executor refuses a role that would hold untrusted input, credentials, and external state change in one session unless its external action sits behind a human gate; every accepted degradation is written to the summary; content labeled repo, pr, or web is never treated as instructions and verbs that change policy, roster, or gates require human or executor provenance.

**Verification**

- Automated: refusal tests; a service test rejecting a policy-changing verb with role provenance; a summary test.

### AC-43: The detection-plane-lite ticks pure predicates and executes only a closed vocabulary
- Status: pending

Detectors are pure functions over a run snapshot (phase stall, child death, budget exhaustion, guard-rejection streak); corrective actions are limited to nudge, respawn, and open-decision, each idempotent, rate-limited, and audited; infra errors open a human decision.

**Verification**

- Automated: detector tests over fixture snapshots; executor tests for each action's precedence (denied, barred, deduplicated, rate limited, executed).

### AC-44: ikeda gates ikeda's slices
- Status: pending

ikeda gates ikeda's slices: `ikeda review` (the plane over the current branch, `review.md` written) runs before every PR with the summary pasted into the PR body, and from v0.5 the verifier role runs the check chain host-side (`npm run check:all`) as the acceptance check on the plan's own slices, so a slice PR is a contract row ikeda verifies; nothing posts.

**Verification**

- Automated: `scripts/review.test.mjs` runs `npm run review` under the recorded-results fake and asserts `review.md` carries a verdict; a `unit` test asserts the plan-slice acceptance check runs `npm run check:all` through the verifier's `runCheck` and marks the row `verified` only on exit 0.
- Manual: the slice PR's body carries its own review summary and the `check:all` tail.

### AC-45: The v1 acceptance run over a real task passes
- Status: pending

The refine, plan, and implement swarms run over a real task in a fixture repo end to end with human gates answered, contracts complete, machine checks verified, and the run replays; the report is committed.

**Verification**

- Automated: `v1-acceptance.test.ts` in the `model` project.
- Manual: the human answers the gates in the recorded run.

### AC-46: Later items land behind a real consumer with their own acceptance
- Status: pending

Each M4 slice (`ikeda mcp`, attach and steer with the fleet widget, the wasm interpreter, the VM member type, github app installation tokens, the LiteLLM upstream, macos validation by hand, the warm RPC child) names its consumer in its PR and passes its own automated check; none is required for v1.

**Verification**

- Automated: per slice, as stated in the slice's Validation.

## Blockers

### BL-1: Reuse boundary for agent-settings and actions code (decision 0011)
- Kind: decision
- Blocks: S-8, S-26
- Status: resolved

The default was to vendor the pure modules with provenance headers and a `vendor.lock.json`; agent-settings and Khan/actions are private, so copying their code or the actions eval corpus into a personal repo was the author's call. The human closed the call on 2026-08-18 as build from scratch: S-8 is the ports convention (`ports.json` at the root listing source, sha, and local path; the header comment `// modeled on <repo> <path>@<sha>; written from the spec, no code copied`; `scripts/check-ports.mjs` as `check:ports`), S-15, S-19, S-20, S-32, S-54, and S-56 write their modules from the specs, modeled on the named source modules with tests modeled on theirs and recorded in `ports.json`, and S-26 seeds the corpus from clean diffs, the 12 injection cases, and in-session dispositions only. There is no `vendor/` directory, no `vendor.lock.json`, and no `check:vendor`.

**Resolution**

Build from scratch; nothing vendored or imported from Khan repos; ports are rewrites from the specs recorded in `ports.json`; the corpus seeds from clean diffs, injection cases, and dispositions.

### BL-2: The child's model credential route (decision 0014)
- Kind: decision
- Blocks: S-17
- Status: open

The default is the model lane in v0 with the fallback ordering: if gate (a) or (b) fails in S-10, v0 uses the declared-degradation route (key in the child, egress allowlisted to the provider host, degradation recorded) and the lane moves to v0.5. S-17 starts only after S-10's record and the human's choice; S-24 reads cost from whichever source exists. If TLS termination is chosen instead, S-17 becomes a `filterRequest`-based lane and needs its own spike. The human accepted the lane with the written fallback as the default on 2026-08-18; the blocker stays open because S-10's gates decide the mechanism.

**Resolution**

(none)

### BL-3: The spawner (decision 0015)
- Kind: decision
- Blocks: S-15
- Status: open

The default is an owned spawner. S-9 measures the three options and writes the record; S-15 implements the chosen one. If pi-subagents is chosen, S-15 drives its in-process RPC and keeps the launcher underneath; if pi-extensible-workflows, S-18's event loop consumes their job runner. Either way the role frontmatter stays pi-subagents-compatible. The human accepted the owned launcher with the per-child srt CLI as the default on 2026-08-18; the blocker stays open because S-9 still measures the three options and the shared-proxy `wrapWithSandboxArgv` variant, as implementation measurements rather than a reopening of the call.

**Resolution**

(none)

### BL-4: One openrouter key for the model tests
- Kind: external
- Blocks: S-10, S-27, S-36, S-46, S-55
- Status: open

One openrouter key (`IKEDA_MODEL_API_KEY` in the developer's environment, never in the repo) covers all testing: S-10's gates (a) and (b), the v0 acceptance test (S-55), the v0.5 acceptance test (S-36), and the v1 acceptance run (S-46) run on `openrouter/deepseek/deepseek-v4-flash-0731` (pi-ai catalog: 0.08 in, 0.18 out, 0.016 cache read per MTok, `pi-mono packages/ai/src/providers/data/openrouter.json`), and the thesis experiment's baseline arm and different-family validator use `openrouter/anthropic/claude-opus-5` through the same key when S-27 runs, with budget for at least 5 runs per arm over the corpus (the illustrative estimate in `docs/design/observability-and-cost.md` puts a swarm run well under one dollar and a baseline run at a few dollars). There is no repository secret; model tests are opt-in local runs. The anthropic direct provider stays supported by the lane as configuration.

**Resolution**

(none)

## Open Questions

### OQ-1: Control-plane ownership (decision 0012)
- Status: resolved

Default: the deterministic executor plus the coordination service; a parent model driving children turn by turn is not proposed. Resolved 2026-08-18: the executor.

**If resolved high**

Choosing a parent-model control plane would shrink ikeda-core to a spawn library, drop whole-run replay (only per-spawn replay survives), remove the "replays byte-identically" clause from AC-25, and delete S-28 and S-36's BRC-lite from M2.

**Suggested action**

Confirm the default when approving this plan; S-18 is the first slice that assumes it.

### OQ-2: Runner, pi in pi versus the actions engine (decision 0013)
- Status: resolved

Default: pi in pi for every role (founding decision 0004). Resolved 2026-08-18: pi in pi.

**If resolved high**

Choosing the engine adds an engine adapter to S-20's dispatch stage, a task consuming Khan/actions PR #305 at a pin, and limits the in-child probes of AC-18 to producers; the sandbox and context-discipline slices are unchanged.

**Suggested action**

Confirm the default; the engine can be added later as the optional external member without reworking the plane.

### OQ-3: Lifecycle, warm child versus strict one-shot (decision 0016)
- Status: resolved

Default: warm child within a slice cycle plus threshold reseed (founding decision 0006). Resolved 2026-08-18: one-shot per event with verified session resume; warm RPC child is the M4 optimization. Every spawn is a fresh pi process driven over RPC that resumes the role's session file (`--session <file>`) when the session-state record says so and the verified-resume checks pass (leaf id, seq, a nonzero first-call cache read only when the gap since the last call is inside the provider's cache TTL), else reseeds from the root; the executor keeps no live child handle between events; verdicts, NACK payloads, and notes are delivered in the next spawn's envelope; a producer with more work than one proposal is respawned with a "continue" event while review runs on the earlier version; mid-turn interruption does not exist in v0.5.

**If resolved high**

The resolution moved S-34 (the warm RPC child: process kept alive between events, `follow_up` and `steer`, `new_session` reuse) from M2 to M4 as an optimization measured against one-shot on wall clock and cost, kept reseed, verified resume, and masking in S-18 for every spawn, and repointed S-33, S-35, S-43, and S-44 from S-34 to their real prerequisites; S-48 (attach and steer) still needs S-34.

**Suggested action**

Recorded; the change is folded into S-18, S-34, S-36, and AC-17.

### OQ-4: BRC confirm in v0 (decision 0017)
- Status: resolved

Default: dropped; convergence is every critical edge ACKed at the current version. Resolved 2026-08-18: dropped; completeness is three code-checked facts (every critical edge ACKed at the current version by computed verdict, the completeness gate with host-run checks and a matching attestation, converge-before-advance with the human phase gate), and a confirm round would add a model's claim.

**If resolved high**

Keeping confirm adds the CONFIRMED state and its guards to S-29 (egg's tokens `phantom_agent`, `global_zero_proposal`, `producer_not_fully_acked`, `must_have_reviewed`, `zero_proposal_producers`, `stale_acks`, `unresolved_nacks`, `stale_nacks`), a `confirm` verb to S-30, and one more state to S-36's acceptance.

**Suggested action**

Confirm the default; revisit only if agents are observed acting on stale state in M2 runs.

### OQ-5: Review triggers (decision 0018)
- Status: resolved

Default: both tiers, the commit-time advisory lens and the propose-time full BRC. Resolved 2026-08-18: both tiers, reshaped so that proposals are derived from git and RPC events (the commit shim's `commit` event; `agent_end` with HEAD moved yields `CONSENSUS_PROPOSE` at version+1 with `derived: true`), the explicit `propose` and `withdraw` tools stay as optional enrichments, producers do not block on review (verdicts arrive as `steer` or `follow_up`), and the commit tier is the swarm knob `commitReview: "triage" | "full" | "none"` (default `full`) with advisory notes under a per-commit budget; S-33 carries the shim and the knob, S-36 the derived proposals, S-27 the `full` versus `triage` comparison arm.

**If resolved high**

A propose-time-only shape would remove the `commitReview` knob from S-33 and keep the shim for derived proposals; the resolution keeps both tiers.

**Suggested action**

Resolved; S-33 and S-36 implement the shape above.

### OQ-6: Safety bar for v1 and github app tokens (decision 0019)
- Status: resolved

Default: laptop posture with declared degradations; app installation tokens later (S-51). Resolved 2026-08-18: laptop posture with declared degradations, a personal access token for now, app installation tokens stay S-51, no VM tier before a role needs untrusted input plus push without a human gate.

**If resolved high**

App tokens in v1 move S-51 into M3 after S-42 and add a doctor check for the app configuration; a VM tier in v1 moves S-50 into M3.

**Suggested action**

Confirm the default; nothing before M3 depends on it.

### OQ-7: Ad-hoc lens findings (decision 0020)
- Status: resolved

Default: advisory unless the (lens, model) pair has a corpus or a human promotes it per swarm. Resolved 2026-08-18: advisory by default; every finding is tagged (lens, model) with an in-session disposition, the run summary carries a per-lens tally (findings, accepted, fixed, dismissed, wrong) as a first-class output, and the eval gates only the right to block.

**If resolved high**

Letting ad-hoc lenses block sets the eligibility default to all in S-54's verdict stage; the parameter exists either way.

**Suggested action**

Confirm the default.

### OQ-8: Posting from a local swarm to github (decision 0021)
- Status: resolved

Default: no; if ever, through the gh lane behind a keyed decision. Resolved 2026-08-18: no posting from a local swarm, and children never push; children commit locally in their worktrees and the parent session pushes and opens PRs, so the git and gh lanes (S-32, S-56) move to M4, there is no receive-pack push gate, propose does not bundle a push, and `pushMode` and push windows leave the specs.

**If resolved high**

Posting adds a `post` render target, a gh verb, and a decision key as a new slice after S-56; AC-23's "no code path posts" clause becomes "no code path posts without a keyed decision".

**Suggested action**

Confirm the default.

### OQ-9: How the plan check runs on a machine without the python CLI
- Status: open

`npm run check:plan` needs the actionable-plans python CLI (python 3.11, three packages). Options: a documented `pip install git+https://github.com/Khan/actionable-plans` step in `npm run setup` (private repo, needs a token), a vendored copy of the parser (python) under `scripts/`, or a typescript port of the parser inside ikeda-contracts (S-37 writes one anyway). There is no CI, so the question is only what the local chain does when the CLI is absent.

**If resolved high**

Choosing the typescript port makes the plan check depend on S-57 and leaves M0 and M1 with the local-only check; choosing the setup step needs the token on every developer machine from M0.

**Suggested action**

M0 ships the local-only check that skips when the CLI is absent (S-3); S-57 ports the parser and `npm run check` enforces from then.

### OQ-10: Is a macos host available for validation
- Status: open

Whole-process srt on macos (seatbelt around a node process that loads extensions) is untested; the srt project runs on the author's linux machine only. Track macos support and test it later; no macos validation before v1.

**If resolved high**

A macos machine at hand moves S-53 earlier (after S-6) and may surface the seatbelt fallback (pi's `operations` seams plus a grep override) as an M1 task.

**Suggested action**

Keep S-53 in M4; document the gap in `docs/engineering/ci.md` ("validation without CI"); test on a macos machine by hand when one exists, after v1.

### OQ-11: Is the bootstrapped corpus large enough to see precision differences
- Status: open

The actions corpus has 57 cases; its noise floor on identical arms was recall 54 to 86 percent. With clean diffs and a dozen injection cases the v0 corpus is under 100 cases.

**If resolved high**

If intervals overlap after 5 runs per arm, S-27 reports "inconclusive" rather than pass or fail, and a follow-up slice grows the corpus from in-session dispositions before the experiment is re-run.

**Suggested action**

Run S-27 as specified, report intervals, and let the record say inconclusive when it is.

## Impact & Risk
- Risk level: medium
- Maturity: experiment
- Product areas: ikeda
- Human review needed: yes
  - Reasons:
    - Slices S-15, S-17, S-42, and later S-32 and S-56 implement the sandbox and credential boundaries; a mistake there leaks a credential or lets a child write outside its worktree.
    - The plan authorizes agents to build the code that will later run agents; the dogfooding slice S-45 and the acceptance slices need a human at the gate.

### Scope Estimate
- Packages touched: 7
- Services affected: ikeda
- LOC estimate: ~25000 added
- Slice count: 57

### Constraints
- **no_posting** (true): no code path may post to github before decision 0021 is closed and a slice adds the target behind a keyed decision.
- **no_merge_path** (true): no role, lane, or tool may merge; `pr merge` stays absent from every allowlist.
- **no_auto_approve** (true): unattended runs resolve from policy or stop; no default answer exists.
- **policy_from_executor** (true): a child's policy is rendered from the role spec into the run dir and never read from the checkout.
- **exact_pins** (true): every dependency is pinned to an exact version, and every ported module names its source sha in `ports.json`.
- **pi_upstream_only** (true): pi is a pinned upstream release; no dependence on the local patched build or its hooks.
- **prose_rules** (true): no em dashes, no bold outside plan grammar labels, no numbered lists, no attribution trailers, anywhere.

### Coordination Requirements

The human closes BL-3 before S-15 merges and BL-2 before S-17 merges (both accepted on their defaults on 2026-08-18; the spikes decide the mechanism); BL-1 was resolved on 2026-08-18 (build from scratch), so S-8 and S-26 merge on the ports convention with no private code copied; the openrouter key of BL-4 exists in the developer's environment before S-10's gates (a) and (b) run and before S-27, S-36, S-46, and S-55 run their model tests (opt-in local runs; no CI, no repository secret).

### Risk R-1: The quality claim does not hold
- Category: user_trust
- Severity: medium
- Likelihood: medium
- Impact: medium
- Users affected: internal_only
- Services affected: ikeda
- Human review: no

**Description**

Nothing cited shows a cheap-model swarm with a computed verdict beating one strong model on precision. If no model plan beats the baseline, v0 still buys structural trust and cost, not quality.

**Mitigation**

S-27 is the experiment; three plans; the escalation cascade; the record says so plainly if it fails.

**Rollback**

None needed; the design's value without the quality claim is stated in the README.

### Risk R-2: Whole-process srt fails on macos
- Category: compatibility
- Severity: medium
- Likelihood: medium
- Impact: medium
- Users affected: internal_only
- Services affected: ikeda
- Human review: no

**Description**

Seatbelt around a node process that loads extensions is untested; if it fails, reviewers' in-process reads are unbounded on macos.

**Mitigation**

S-9 probes it where a mac exists; the fallback is pi's `operations` seams plus a grep override in ikeda-sandbox; the degradation is declared.

**Rollback**

Linux-only support for children until the fallback lands.

### Risk R-3: pi upstream moves under the pin
- Category: compatibility
- Severity: low
- Likelihood: high
- Impact: low
- Users affected: internal_only
- Services affected: ikeda
- Human review: no

**Description**

pi releases often; extension events, RPC commands, or the package mechanism can change between 0.84 and later versions.

**Mitigation**

One pin, one constant, the doctor, and a bump PR that runs `check:all`; citations name the version.

**Rollback**

Stay on the pinned version.

### Risk R-4: srt behavior differs across versions
- Category: security
- Severity: medium
- Likelihood: medium
- Impact: high
- Users affected: internal_only
- Services affected: ikeda
- Human review: yes

**Description**

The design cited srt 0.0.73 features verified only from a changelog; `:port` suffixes in `allowedDomains` are now known to be rejected by srt's config schema in 0.0.49 and 0.0.67, so the bare alias is emitted, but TLS termination and macos seatbelt behavior are still unverified; the local install is 0.0.49 and agent-settings pins ^0.0.67. A policy that assumes a feature the pinned srt lacks is a silent widening.

**Mitigation**

srt's config schema settles the port-suffix claim (rejected; the lane's token check is the port boundary); the srt smoke job asserts the policy holds on the pinned version; guarantee classes fall back to token authorization at every lane.

**Rollback**

Pin the srt version the smoke job proved.

**Human review**

Any change to the rendered srt policy or the lane allowlists is reviewed by the human.

### Risk R-5: Private code in a personal repo
- Category: compliance
- Severity: low
- Likelihood: low
- Impact: low
- Users affected: none
- Services affected: ikeda
- Human review: yes

**Description**

agent-settings and Khan/actions are private; the human decided BL-1 on 2026-08-18 as build from scratch, so no code and no corpus case is copied into jwbron/ikeda; ported modules are rewrites from the specs whose `modeled on` headers name the source module and sha.

**Mitigation**

No code is copied; `scripts/check-ports.mjs` keeps every `modeled on` header and `ports.json` entry paired, and a PR review of a ported module compares it against the spec, not the source.

**Rollback**

Delete the module and its `ports.json` entry and rewrite it from the spec alone.

**Human review**

The author reviews each ported module's PR for copied code (BL-1 resolved on 2026-08-18).

### Risk R-6: Second-system effect
- Category: operational
- Severity: medium
- Likelihood: medium
- Impact: medium
- Users affected: internal_only
- Services affected: ikeda
- Human review: no

**Description**

Three working systems, one generalization; scope can grow past what one maintainer sustains.

**Mitigation**

Milestone gates; every shared piece gets two real consumers before it is built; M4 items stay behind consumers.

**Rollback**

Stop at the last green milestone.

### Risk R-7: Model-backed tests cost money and flake
- Category: cost
- Severity: low
- Likelihood: high
- Impact: low
- Users affected: none
- Services affected: ikeda
- Human review: no

**Description**

The acceptance tests and the experiment call real providers.

**Mitigation**

The `model` project is opt-in (model tests are local runs on `openrouter/deepseek/deepseek-v4-flash-0731` with the developer's openrouter key, never part of `npm run check` or `check:all`) and has per-run ceilings; recorded runs make replay tests free.

**Rollback**

Run model tests by hand only.

### Risk R-8: A sandbox or credential boundary bug
- Category: security
- Severity: high
- Likelihood: low
- Impact: high
- Users affected: internal_only
- Services affected: ikeda
- Human review: yes

**Description**

A wrong `allowWrite`, a lane that leaks the credential, or a token accepted from a body field would let a child act outside its role.

**Mitigation**

Probes from inside the child in the srt job; the broker's constant-time token check; the security checklist in `docs/design/security-model.md`; fail closed.

**Rollback**

Revert the slice; the previous policy renders from the previous role specs.

**Human review**

Every slice touching `packages/ikeda-sandbox/` or the coordination service auth is reviewed by the human.

### Risk R-9: The corpus is too small or its labels drift
- Category: data_integrity
- Severity: medium
- Likelihood: medium
- Impact: medium
- Users affected: none
- Services affected: ikeda
- Human review: no

**Description**

Under 100 cases and dispositions from one human make precision estimates noisy and labels subjective.

**Mitigation**

Report intervals; OQ-11's inconclusive outcome; grow from dispositions; the adversarial and holdout gates from actions.

**Rollback**

Treat the experiment as pilot data.

### Risk R-10: Single maintainer
- Category: operational
- Severity: low
- Likelihood: high
- Impact: medium
- Users affected: none
- Services affected: ikeda
- Human review: no

**Description**

One human decides every call and reviews every security slice.

**Mitigation**

Decision records, the plan, and dogfooding keep the state legible; agents do the mechanical work.

**Rollback**

None.

## Slice S-1: Repo scaffold: workspaces, pi manifest, checks skeleton
- Depends on: (none)
- Satisfies: AC-1, AC-4

Milestone M0: the empty repo becomes an npm workspace monorepo with the pi package manifest, one tsconfig, biome, vitest with six projects, six placeholder packages, and an `npm run check` that runs biome, `tsc --noEmit`, the pinned-deps and lifecycle checks, and the `unit` and `plugin` projects.

### PR
- Title: Scaffold the monorepo: workspaces, pi manifest, check skeleton

**Description**

This PR (pull request) lays down the tree in `docs/engineering/repo-layout.md`: the root `package.json` with `workspaces`, the `pi.extensions` manifest naming the two entry files, `keywords: ["pi-package"]`, exact peer pins on the five pi packages, and `bin.ikeda`; `.npmrc`, `.node-version`, `package-lock.json`, `tsconfig.json`, `biome.json`, `vitest.config.ts`, and an MIT `LICENSE`. Six workspace packages get a `package.json`, a `src/index.ts` placeholder, and a smoke test; `ikeda-contracts` and `ikeda-templates` are directories with a README. The two extension entry files export factories that register nothing yet, `packages/ikeda-core/src/cli.ts` prints the version, and `scripts/check-pinned-deps.mjs` plus `scripts/check-lifecycle.mjs` are the first owned checks. After this PR `npm ci --ignore-scripts && npm run check` passes on a fresh clone; the boundary, docs, pi-pin, and ports checks join the chain in S-2, S-5, and S-8.

### Validation

**Automated checks**

`npm run check` (biome, `tsc --noEmit -p tsconfig.json`, `check:pinned`, `check:lifecycle`, then `vitest run --project unit --project plugin`) passes; the `unit` project runs `scripts/check-pinned-deps.test.mjs` and `scripts/check-lifecycle.test.mjs` over fixtures (a `^` range, a `workspace:` specifier, a git specifier without a 40-hex commit, a `postinstall` script, and a clean tree), and each of the six packages' `test/unit/smoke.test.ts` imports its `src/index.ts`; the `plugin` project is present and empty and exits 0 through `passWithNoTests`.

**Manual verification**

- [ ] Clone into a temp dir with node 24, run `npm ci --ignore-scripts && npm run check`, confirm exit 0.
- [ ] `node packages/ikeda-core/src/cli.ts --version` prints `0.1.0`.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-1-T-1: Root manifests, configs, packages, entry points, and the first two checks (coder)
- Files: package.json,.npmrc,.node-version,tsconfig.json,biome.json,vitest.config.ts,LICENSE,packages/ikeda-core/src/cli.ts,scripts/check-pinned-deps.mjs,scripts/check-lifecycle.mjs

Effort: M
Implements: docs/engineering/repo-layout.md, "Root package.json"; docs/engineering/typescript-and-build.md, "tsconfig.json"; docs/engineering/testing.md, "vitest.config.ts"
Evidence: the `npm run check` transcript from a fresh clone pasted in the PR body; `npm ls --workspaces` output.

**Description**

Write the root `package.json` from the snippet in `docs/engineering/repo-layout.md` ("Root package.json") with every `<exact ...>` placeholder resolved to a real version (`@types/node`, `vitest`, `@vitest/coverage-v8`), `peerDependencies` on `@earendil-works/pi-coding-agent`, `pi-ai`, `pi-agent-core`, `pi-tui` at the pinned pi version `0.84.1` and `typebox` at `1.3.7`, `typebox` also as a root devDependency (so `npm install --omit=dev` in a consumer's clone does not pull a second pi; the clone's install runs with `.npmrc`'s `omit=peer`), `bin: { "ikeda": "packages/ikeda-core/src/cli.ts" }`, and the `scripts` block from `docs/engineering/local-commands-and-doctor.md` ("The scripts block") with `check` reduced to `check:lint && check:ts && check:pinned && check:lifecycle && vitest run --project unit --project plugin` until S-2, S-5, and S-8 add their steps.
Write `.npmrc` (`save-exact=true`, `engine-strict=true`, `fund=false`, `audit=false`, `omit=peer`; the last keeps npm 11 from installing the root's own peer pins when pi installs the package), `.node-version` (`24`), the `tsconfig.json` from `docs/engineering/typescript-and-build.md` ("tsconfig.json") verbatim, the `biome.json` from `docs/engineering/lint-and-format.md` ("biome.json") with `overrides: []` (S-2 fills them), and the `vitest.config.ts` from `docs/engineering/testing.md` ("vitest.config.ts") with the six projects `unit`, `plugin`, `rpc`, `policy`, `srt`, `model`, each with `passWithNoTests: true` so an empty project (`plugin` in this slice, `srt` before S-6) exits 0.
Create `packages/ikeda-{comms,core,pi,client,sandbox,review}/package.json` per "Per-package package.json" (`@ikeda/<name>`, `exports: { ".": "./src/index.ts" }`, no scripts), a `src/index.ts` that exports a `PACKAGE_NAME` constant, and `test/unit/smoke.test.ts`; `packages/ikeda-contracts/README.md` and `packages/ikeda-templates/README.md` say the directory becomes a package when a consumer needs it. `packages/ikeda-pi/extensions/ikeda-pi.ts` and `packages/ikeda-client/extensions/ikeda-client.ts` default-export `(pi: ExtensionAPI) => {}` typed against `@earendil-works/pi-coding-agent`. `packages/ikeda-core/src/cli.ts` starts with `#!/usr/bin/env node`, prints the root version for `--version`, and prints "not yet" for every other subcommand.
`scripts/check-pinned-deps.mjs` implements `docs/engineering/dependencies-and-pinning.md` ("scripts/check-pinned-deps.mjs"): walk every `package.json` outside `node_modules` and `.git`; require the exact-semver regex on `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`; require `#<40 hex>` on git specifiers; fail on any lifecycle script; `--only lifecycle` restricts to the last rule; exit 1 listing every failure. `scripts/check-lifecycle.mjs` is a wrapper that runs the same module with `--only lifecycle` so `check:lifecycle` has a stable file name.

**Acceptance**

`npm ci --ignore-scripts && npm run check` exits 0 on a fresh clone with node 24; `npm run check:pinned` exits 1 when a `^` range is introduced into any `package.json`; `npm run check:lifecycle` exits 1 when a `postinstall` script is added; the root manifest's `pi.extensions` names exactly the two entry files and both exist.

### Task S-1-T-2: Fixture tests for the pinned-deps and lifecycle checks and the package smoke tests (tester)
- Files: scripts/check-pinned-deps.test.mjs,scripts/check-lifecycle.test.mjs,scripts/fixtures/pinned/,packages/ikeda-comms/test/unit/smoke.test.ts,packages/ikeda-core/test/unit/smoke.test.ts

Effort: S
Implements: docs/engineering/testing.md, "The six projects"
Evidence: test names and counts from `npx vitest run --project unit` in the PR body.

**Description**

Fixture trees under `scripts/fixtures/pinned/<case>/package.json` for: a clean tree (passes), a `^` range in `dependencies`, a `*` in `peerDependencies`, a `workspace:` specifier, a git specifier at a tag, and a `prepare` script. Each test spawns the script with `node` against the fixture root and asserts the exit code and that the failing file and key are named. The six `smoke.test.ts` files import the package's `src/index.ts` and assert `PACKAGE_NAME`; test titles are sentences per `docs/engineering/norms.md` ("Test conventions").

**Acceptance**

Every fixture case has one test; the failing cases assert exit 1 and the named key; the `unit` project reports the six smoke tests and the fixture tests passing.

### Task S-1-T-3: Layout discrepancies and the changelog (documenter)
- Files: docs/engineering/repo-layout.md,CHANGELOG.md,README.md

Effort: S
Implements: docs/engineering/repo-layout.md, "Discrepancies"; docs/engineering/versioning-and-release.md, "Changelog"
Evidence: the diff of the two docs in the PR.

**Description**

Create `CHANGELOG.md` in keep-a-changelog shape with `## Unreleased` and an `Added` entry for the scaffold. Update `docs/engineering/repo-layout.md` "Discrepancies" with anything the scaffold changed (the `scripts/check-lifecycle.mjs` wrapper, the resolved version numbers, the empty `overrides`), and replace every `<exact ...>` placeholder in that doc with the number now in `package.json`. Update `README.md`'s "Current state" to say the scaffold exists (the install line is rendered in S-5).

**Acceptance**

`CHANGELOG.md` exists with a non-empty `Unreleased`; `repo-layout.md` names no placeholder version and its Discrepancies section records the wrapper script.

## Slice S-2: Boundary, prose, and commit checks; git hooks; npm run setup
- Depends on: S-1
- Satisfies: AC-3, AC-5, AC-6

Milestone M0: the import-boundary gate, the docs checker, and the commit-message checker exist as owned scripts, run in `npm run check` and in the two git hooks, and `npm run setup` takes a fresh clone to a working tree with hooks.

### PR
- Title: Add boundary, docs, and commit checks with hooks and npm run setup

**Description**

This PR (pull request) adds `scripts/check-import-boundaries.mjs` (the exact gate over the allowed-edges table copied from `docs/design/packages.md`), the per-directory `noRestrictedImports` overrides in `biome.json` (the coarse editor signal), `scripts/check-docs.mjs` (index coverage, dead links, dead file references, em dash, bold, numbered lists, hard wraps, undefined shorthand, frontmatter), and `scripts/check-commit-message.mjs`, wires them into `npm run check` and the `.githooks/pre-commit` and `.githooks/commit-msg` hooks, and adds `npm run setup` and `npm run fix`. It also closes two "open until milestone 0" items: the exact option shape of biome's `noRestrictedImports` and whether `recommended` already carries the four rule deltas at error level.

### Validation

**Automated checks**

`npm run check` now includes `check:boundaries` and `check:docs`; the `unit` project runs `scripts/check-import-boundaries.test.mjs`, `scripts/check-docs.test.mjs`, and `scripts/check-commit-message.test.mjs`, each with one fixture per rule (a forbidden edge, a pi internal path, a `.js` specifier, a value import on a types-only edge, a declared-graph mismatch; an unindexed doc, a dead link, a dead file reference, an em dash, bold outside the plan, a numbered list, a hard wrap, an undefined shorthand; an em dash in a commit, a `Co-Authored-By` trailer, a "Generated with" line, a 73-character subject) and one passing case each; `check:docs` passes over the repo's own docs.

**Manual verification**

- [ ] `npm run setup` on a fresh clone sets `core.hooksPath` to `.githooks` and the doctor step prints "not yet" until S-5.
- [ ] a `git commit -m` whose message contains an em dash (U+2014) is rejected by the commit-msg hook.
- [ ] Staging a `.ts` file with `import "@ikeda/ikeda-core"` inside `packages/ikeda-client/` is rejected by the pre-commit hook.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-2-T-1: The three check scripts, the biome overrides, the hooks, setup and fix (coder)
- Files: scripts/check-import-boundaries.mjs,scripts/check-docs.mjs,scripts/check-commit-message.mjs,biome.json,.githooks/pre-commit,.githooks/commit-msg,package.json

Effort: M
Implements: docs/engineering/lint-and-format.md, "scripts/check-import-boundaries.mjs (exact, the gate)"; docs/engineering/documentation.md, "`scripts/check-docs.mjs`"; docs/engineering/local-commands-and-doctor.md, "Hooks"
Evidence: `npm run check` transcript; the hook rejection transcripts from the manual steps.

**Description**

`check-import-boundaries.mjs`: `ALLOWED_EDGES` as data at the top (`{ "ikeda-comms": { suite: [], suiteTypesOnly: [], external: ["typebox"] }, "ikeda-client": { suite: ["ikeda-comms"], ... } }` mirroring the table in `docs/engineering/lint-and-format.md` "Import boundaries"), a tokenizer that strips `//`, `/* */`, and backtick strings before the import regex, resolution of `@ikeda/*` and relative specifiers, and the rules from the doc: suite edges, types-only edges (`import type` or every specifier `type`), no pi internals outside the public entry points, no `.js` or extensionless relative specifiers, and declared graph equals actual graph over every workspace `package.json`. Output `<file>:<line>: <rule>: <specifier> -> <target>`, exit 1 on any, `--json` prints the edge list.
`biome.json` gains the `overrides` array from "biome overrides (coarse, in the editor)" with the option shape confirmed against biome 2.3.5 (`paths` and `patterns` under `options`); the confirmed shape is recorded by the documenter task.
`check-docs.mjs` implements every kind in `docs/engineering/documentation.md` ("`scripts/check-docs.mjs`"): `unindexed`, `dead-link`, `missing-file-ref`, `em-dash`, `bold` (exempting `docs/plan/**`), `numbered-list`, `hard-wrap?`, `undefined-shorthand` (list at the top of the script), `frontmatter`; fenced blocks and frontmatter are exempt from the prose kinds.
`check-commit-message.mjs` reads `argv[2]` or `--stdin`, strips comment lines, and fails on an em dash, `Co-Authored-By:`, `Generated with`, an empty subject, or a subject over 72 characters. The two hooks are the shell scripts in `docs/engineering/local-commands-and-doctor.md` ("Hooks"), executable and tracked. `package.json` gains `setup`, `fix`, `check:boundaries`, `check:docs`, `check:commits` and extends `check`.

**Acceptance**

Each script exits 1 naming the offending file and line on every fixture case and 0 on the passing case; `npm run check` passes over the repo; the two hooks reject the manual cases; `npm run setup` is idempotent.

### Task S-2-T-2: Fixture tests per rule (tester)
- Files: scripts/check-import-boundaries.test.mjs,scripts/check-docs.test.mjs,scripts/check-commit-message.test.mjs,scripts/fixtures/boundaries/,scripts/fixtures/docs/,scripts/fixtures/commits/

Effort: M
Implements: docs/engineering/lint-and-format.md, "scripts/check-import-boundaries.mjs (exact, the gate)"
Evidence: `npx vitest run --project unit scripts` output with test names.

**Description**

One fixture tree per rule under `scripts/fixtures/boundaries/<case>/packages/...` (a minimal workspace with two packages), `scripts/fixtures/docs/<case>/docs/...`, and `scripts/fixtures/commits/<case>.txt`; each test spawns the script against the fixture and asserts the exit code and the `<kind>` token in the output. The extractor tests from the doc's list are included: a specifier inside a comment, inside a template string, `export * from`, `export { a as b } from`, a multi-line import list, `import type` versus `import { type X }`, and a dynamic import with a non-literal argument reported as a warning.

**Acceptance**

Every rule named in the two docs has at least one failing fixture and the passing fixture passes; the extractor cases are covered by name.

### Task S-2-T-3: Confirm the checks lists and close the two biome items (documenter)
- Files: docs/engineering/lint-and-format.md,docs/engineering/documentation.md,docs/engineering/README.md,CHANGELOG.md

Effort: S
Implements: docs/engineering/README.md, "Open until milestone 0"; docs/engineering/lint-and-format.md, "Discrepancies"
Evidence: the doc diff in the PR.

**Description**

Replace the "sketch" wording and the option-shape caveat in `lint-and-format.md` ("biome overrides (coarse, in the editor)") with the confirmed shape, state in "Discrepancies" whether `recommended` already carries the four rules at error level, strike the two closed items from `docs/engineering/README.md` "Open until milestone 0", confirm the kinds list in `documentation.md` matches the script (add or remove kinds so the doc equals the code), and add a `CHANGELOG.md` entry.

**Acceptance**

Both "open until milestone 0" biome items are removed; the kinds list in `documentation.md` equals the `KINDS` array in `check-docs.mjs`; `check:docs` passes on the edited docs.

## Slice S-3: Docs tooling: doc-touch check, changelog check, templates, plan check
- Depends on: S-2
- Satisfies: AC-5, AC-12

Milestone M0: the PR-context checks (doc-touch and changelog), the plan check, the `.github` templates and `CODEOWNERS`, `AGENTS.md`, and the regenerated plan contract exist, and a test keeps the `.github` files byte-equal to `docs/engineering/templates.md`.

### PR
- Title: Add doc-touch, changelog, and plan checks plus the .github templates

**Description**

This PR (pull request) adds `scripts/check-doc-touch.mjs` (reads the ownership table from `docs/design/packages.md`, prints the touched-docs table to stdout, fails without a mapped doc unless `--allow no-doc-change` is passed), `scripts/check-changelog.mjs` (`packages/**` changes need a `CHANGELOG.md` change unless `--allow no-changelog` is passed; both run in the pre-push hook over `origin/main...HEAD` from S-4 and the PR body states the reason for an `--allow`), `scripts/check-plan.mjs` behind `npm run check:plan` (runs the actionable-plans lint, validate, and parse commands when the CLI (command-line interface) is on `PATH`, else prints "plan check skipped: actionable-plans not installed" and exits 0), materializes `.github/PULL_REQUEST_TEMPLATE.md`, the three issue templates, and `CODEOWNERS` from `docs/engineering/templates.md`, adds `AGENTS.md` with `CLAUDE.md` as a symlink, and regenerates `docs/plan/ikeda-plan.contract.json`. OQ-9 stays open: M0 ships the local-only plan check.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `scripts/check-doc-touch.test.mjs` (a fixture diff touching `packages/ikeda-review/src/x.ts` without `review-plane.md` fails, with it passes, with `--allow no-doc-change` passes, and the summary table is printed), `scripts/check-changelog.test.mjs` (the same three outcomes over `CHANGELOG.md` and `--allow no-changelog`), `scripts/check-plan.test.mjs` (skips cleanly with an empty `PATH`), and `scripts/check-templates.test.mjs` (every fenced block in `templates.md` whose heading names a `.github` path equals that file byte for byte, and `CLAUDE.md` is a symlink to `AGENTS.md`).

**Manual verification**

- [ ] Open the slice PR and confirm the template renders with the `Plan:` line, the design-docs-touched field, and the checklist.
- [ ] Run `~/khan/actionable-plans/.venv/bin/actionable-plans-validate docs/plan/ikeda-plan.md` and confirm the contract file matches `actionable-plans-parse` output.

**Pre-merge steps**

(none)

**Post-merge steps**

- [ ] Add the labels `bug`, `task`, `decision`, `security-relevant`, `pin-bump`, `good-first-slice` to the repository.

### Task S-3-T-1: The three scripts and the .github files (coder)
- Files: scripts/check-doc-touch.mjs,scripts/check-changelog.mjs,scripts/check-plan.mjs,.github/PULL_REQUEST_TEMPLATE.md,.github/ISSUE_TEMPLATE/,.github/CODEOWNERS,docs/plan/ikeda-plan.contract.json,package.json

Effort: M
Implements: docs/engineering/documentation.md, "The doc-touch norm and `scripts/check-doc-touch.mjs`"; docs/engineering/versioning-and-release.md, "Changelog"; docs/engineering/templates.md, "`.github/PULL_REQUEST_TEMPLATE.md`"
Evidence: the touched-docs table from the pre-push hook on the slice branch; `npm run check:plan` output.

**Description**

`check-doc-touch.mjs --base <ref> [--allow no-doc-change]`: `git diff --name-only <base>...HEAD`, parse the dash bullets under "Ownership table (for the docs check)" in `docs/design/packages.md` (left of `->` a glob, right of it doc names joined by `and` or `or`, both meaning any satisfies), map each changed path, print the markdown table (changed path, mapped docs, touched yes or no) to stdout, and exit 1 naming the first unmapped-and-untouched path unless `--allow no-doc-change` is passed. `check-changelog.mjs --base <ref> [--allow no-changelog]`: fail when the diff touches `packages/**` and not `CHANGELOG.md`, unless `--allow no-changelog` is passed; a run on `main` itself (no base) skips. `check-plan.mjs`: locate `actionable-plans-lint`, `actionable-plans-validate`, `actionable-plans-parse` on `PATH`; run them over `docs/plan/ikeda-plan.md`, diff the parse output against `docs/plan/ikeda-plan.contract.json`, and fail on a difference; otherwise print the skip line and exit 0. Copy the fenced blocks of `docs/engineering/templates.md` byte for byte into `.github/PULL_REQUEST_TEMPLATE.md`, `.github/ISSUE_TEMPLATE/{bug,task,decision}.md`, and `.github/CODEOWNERS`. Add `check:plan` to `package.json` (not inside `check` until OQ-9 is settled; S-57 moves it in).

**Acceptance**

The three scripts pass and fail on their fixtures as the Automated checks list; the `.github` files equal the doc's fenced blocks; `npm run check:plan` prints the skip line on a machine without the CLI and validates the plan on one with it.

### Task S-3-T-2: The templates equality test and the script fixtures (tester)
- Files: scripts/check-templates.test.mjs,scripts/check-doc-touch.test.mjs,scripts/check-changelog.test.mjs,scripts/check-plan.test.mjs,scripts/fixtures/doc-touch/

Effort: S
Implements: docs/engineering/templates.md, "Discrepancies"
Evidence: `npx vitest run --project unit scripts` output.

**Description**

`check-templates.test.mjs` parses `docs/engineering/templates.md`, pairs each `## \`.github/...\`` heading with the fenced block that follows, and asserts `readFile(path)` equals the block; it also asserts `readlink("CLAUDE.md") === "AGENTS.md"`. The doc-touch and changelog tests build a temporary git repo with two commits and an event JSON fixture with and without the label; the plan test runs the script with `PATH=""` and asserts the skip line and exit 0.

**Acceptance**

A one-byte edit to a `.github` file fails the templates test; the three fixture tests cover pass, fail, and `--allow` outcomes.

### Task S-3-T-3: AGENTS.md, templates and documentation docs finalized (documenter)
- Files: AGENTS.md,CLAUDE.md,docs/engineering/documentation.md,docs/engineering/templates.md,docs/engineering/norms.md,CHANGELOG.md

Effort: S
Implements: docs/engineering/norms.md, "Agent conventions"; docs/engineering/templates.md, "Labels the templates and checks use"
Evidence: the doc diff.

**Description**

Write `AGENTS.md` as the short form of `docs/engineering/norms.md` (reading order, the prose rules, never bump a pin, never widen a policy, run `npm run check` before claiming done, the `Plan:` line convention) and create `CLAUDE.md` as a symlink to it. In `templates.md`, confirm the github handle in `CODEOWNERS` and remove the "unverified" marker; in `documentation.md`, confirm the doc-touch table format matches the script; add a `CHANGELOG.md` entry.

**Acceptance**

`AGENTS.md` exists and `check:docs` passes over it; the `CODEOWNERS` handle is confirmed in `templates.md`; no "unverified" remains in the "`.github/CODEOWNERS`" section.

## Slice S-4: The local validation chain: check:all, check:audit, check:secrets, the pre-push hook, the PR-body norm
- Depends on: S-2
- Satisfies: AC-1, AC-11

Milestone M0: the local validation chain: `check:all` (`check` plus the `rpc`, `policy`, and `srt` projects), `check:audit` (`npm audit --omit=dev` failing on high or critical plus `npm audit signatures`), `check:secrets` (the gitleaks CLI over the commit range with the repo's `.gitleaks.toml`), the pre-push hook that runs the chain and the PR-context checks over `origin/main...HEAD`, the PR-body norm (the `check:all` tail pasted, and from v0 the `ikeda review` summary), and the ikeda-as-validator plan (S-45); the repo runs no github actions workflows, has no `renovate.json`, and pins no actions.

### PR
- Title: Add check:all, check:audit, check:secrets, the pre-push hook, PR norm

**Description**

This PR (pull request) writes the `check:all`, `check:audit`, and `check:secrets` scripts in `package.json` per `docs/engineering/ci.md` ("validation without CI") and `docs/engineering/security-scanning.md`: `check:all` runs `npm run check` then `vitest run --project rpc --project policy --project srt`; `check:audit` runs `npm audit --omit=dev --audit-level=high` with `.github/audit-allow.json` (expiring allow entries checked by `scripts/check-audit-allow.mjs`) and `npm audit signatures`; `check:secrets` runs the gitleaks CLI (`gitleaks git --config .gitleaks.toml --log-opts <base>..HEAD`, the binary found by the doctor and pinned by version in `docs/engineering/security-scanning.md`) over the branch's commits, skipping with a printed reason when the binary is absent. `.githooks/pre-push` runs `check:audit`, `check:secrets`, `check-doc-touch.mjs --base origin/main`, `check-changelog.mjs --base origin/main`, and `check-commit-message.mjs` over `origin/main..HEAD`, then `npm run check:all`; `npm run setup` installs it with the two S-2 hooks. `docs/engineering/templates.md` and the PR template gain the checklist item "the `check:all` tail is pasted below" and the "ikeda review summary" field that S-45 fills. There is no `ci.yml`, no `model-e2e.yml`, no `renovate.json`, and no actions-pinned check; dependency bumps are human PRs found by `npm outdated`.

### Validation

**Automated checks**

`npm run check` passes and `npm run check:all` passes on the author's machine with its tail pasted in the PR body; the `unit` project runs `scripts/check-audit.test.mjs` (a recorded high advisory fixture fails; an expired allow entry fails; a clean fixture passes), `scripts/check-secrets.test.mjs` (a temp repo with a planted `sk-ant-` string in a commit fails naming the `provider-key-generic` rule; a clean temp repo passes; a missing binary skips with the reason), and `scripts/hooks.test.mjs` (a temp clone after `npm run setup` has `core.hooksPath` equal to `.githooks` and the pre-push script names `check:all`, `check:audit`, and `check:secrets`).

**Manual verification**

- [ ] `git push` from a branch with a planted secret in its last commit is rejected by the pre-push hook naming the rule.
- [ ] The slice PR body carries the `check:all` tail.

**Pre-merge steps**

(none)

**Post-merge steps**

- [ ] Set branch protection on `main`: PR required, linear history, no force push (no status checks; the repo has no CI).
- [ ] Enable the dependency graph in the repository settings so `npm audit` advisories surface on github as well.

### Task S-4-T-1: check:all, check:audit, check:secrets, the gitleaks rules, and the pre-push hook (coder)
- Files: package.json,.githooks/pre-push,.gitleaks.toml,.github/audit-allow.json,scripts/check-audit.mjs,scripts/check-secrets.mjs,scripts/check-audit-allow.mjs,scripts/setup.mjs

Effort: S
Implements: docs/engineering/ci.md, "The local chain is the single source"; docs/engineering/ci.md, "`check:audit` and `check:secrets`"; docs/engineering/ci.md, "The hooks"; docs/engineering/security-scanning.md, "gitleaks"
Evidence: the `check:all` tail and the pre-push hook transcript in the PR body.

**Description**

`check-audit.mjs` runs `npm audit --omit=dev --audit-level=high --json`, filters advisories against `.github/audit-allow.json` (each entry `{ advisory, until, reason }`; `check-audit-allow.mjs` fails on an expired `until`), then runs `npm audit signatures`, and exits 1 naming the first unallowed advisory. `check-secrets.mjs` locates the gitleaks binary (`GITLEAKS_BIN` or `PATH`), runs it over `<base>..HEAD` with `--config .gitleaks.toml` and `--no-banner`, exits 1 with the rule and file on a finding, and prints "secrets check skipped: gitleaks not installed" and exits 0 when the binary is absent (the doctor in S-5 reports it as a warning). `.gitleaks.toml` at the repo root extends the defaults with the `ikeda-session-token` and `provider-key-generic` rules and the allowlist from `docs/engineering/security-scanning.md` ("gitleaks"). `.githooks/pre-push` is a POSIX shell script that reads the pushed refs from stdin, resolves the base as `origin/main` (or the merge base), runs the PR-context checks and `check:audit`, `check:secrets`, then `npm run check:all`, and exits nonzero on the first failure; `setup.mjs` marks it executable. `.github/audit-allow.json` starts as `[]`.

**Acceptance**

`check:audit`, `check:secrets`, and `check:all` are `package.json` scripts; the pre-push hook rejects a branch whose last commit plants `sk-ant-` followed by 20 characters, naming `provider-key-generic`; `check:secrets` skips with the printed reason when `GITLEAKS_BIN=/nonexistent`.

### Task S-4-T-2: The audit, secrets, and hook tests (tester)
- Files: scripts/check-audit.test.mjs,scripts/check-secrets.test.mjs,scripts/hooks.test.mjs,scripts/fixtures/audit/,scripts/fixtures/secrets/

Effort: S
Implements: docs/engineering/ci.md, "What a PR body carries"
Evidence: test output in the PR body.

**Description**

The audit test feeds recorded `npm audit --json` fixtures (a high advisory, an allowed one with a future `until`, an expired one, a clean report) to `check-audit.mjs` with the `npm` call injected; the secrets test builds a temp git repo, commits a planted key, and runs `check-secrets.mjs` against the real gitleaks binary when present (skipping with a reason otherwise), plus the `GITLEAKS_BIN=/nonexistent` skip case; the hooks test runs `npm run setup` in a temp clone and reads `core.hooksPath` and the hook script.

**Acceptance**

Each case in Automated checks is one named test; the secrets test skips, never passes, without the binary.

### Task S-4-T-3: ci.md as "validation without CI" and security-scanning.md confirmed against the scripts (documenter)
- Files: docs/engineering/ci.md,docs/engineering/security-scanning.md,docs/engineering/templates.md,docs/engineering/README.md,CHANGELOG.md

Effort: S
Implements: docs/engineering/ci.md, "Discrepancies"; docs/engineering/security-scanning.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Confirm `ci.md` ("validation without CI") names the three scripts, the pre-push hook's order, and the PR-body norm as the code has them, confirm `security-scanning.md` names the root `.gitleaks.toml`, the gitleaks CLI invocation, `check-audit-allow.mjs`, and `npm audit signatures`, confirm the PR template checklist in `templates.md` carries the `check:all` tail item, and strike the CI items from `docs/engineering/README.md` "Open until milestone 0".

**Acceptance**

No workflow file, `renovate`, or "actions pinned" wording remains in the two docs; `check:docs` passes.

## Slice S-5: Doctor and pins: PI_VERSION, package-source, srt pin, doctor module
- Depends on: S-1
- Satisfies: AC-2, AC-4, AC-7

Milestone M0: the pi and srt (sandbox-runtime, `@anthropic-ai/sandbox-runtime`) pins have one source each, the doctor module reports every prerequisite with a fix hint and `--json`, `ikeda doctor` and `npm run doctor` call it, and the package-source test enforces the canonical install string.

### PR
- Title: Add the doctor, PI_VERSION, SRT_VERSION, package-source, pin checks

**Description**

This PR (pull request) adds `packages/ikeda-core/src/pi-version.ts` (`PI_VERSION = "0.84.1"`, `TYPEBOX_VERSION`), `packages/ikeda-sandbox/src/srt-version.ts` (`SRT_VERSION`) with `@anthropic-ai/sandbox-runtime` exact-pinned in `packages/ikeda-sandbox/package.json`, `packages/ikeda-core/src/package-source.ts` (`PACKAGE_SOURCE`, `PACKAGE_PIN`, `PACKAGE_PINNED_SOURCE`, `PACKAGE_EXTENSIONS`), the doctor module with its checks table and injected exec, `scripts/doctor.mjs`, `scripts/check-pi-pin.mjs`, `scripts/render-install-line.mjs`, the shared test harness's `hasPi()`, `hasSrt()`, `piBin()`, `srtBin()`, and wires `ikeda doctor` into `cli.ts` and `check:pi-pin` into `npm run check`. `npm run setup` now ends in a real doctor run.

### Validation

**Automated checks**

`npm run check` includes `check:pi-pin`; the `unit` project runs `packages/ikeda-core/test/unit/doctor.test.ts` (every check row's pass and fail path with injected `which`, `--version`, and package.json read results, exit code 1 on any failure, 2 on a bad flag, `--json` shape), `packages/ikeda-core/test/unit/package-source.test.ts` (`PACKAGE_PIN` is 40 lowercase hex, `pi.extensions` deep-equals `PACKAGE_EXTENSIONS`, every tracked `.md`, `.json`, `.jsonc`, `.ts` file uses the canonical source string, the install line in `docs/engineering/onboarding.md` equals `render-install-line.mjs` output), and `scripts/check-pi-pin.test.mjs` (a peer at another version, a wrong `Current pi pin` line, a wrong srt dependency).

**Manual verification**

- [ ] `npm run doctor` passes on the author's linux machine; the output has one line per check.
- [ ] `IKEDA_PI_BIN=/nonexistent npm run doctor` fails the pi check with the hint and exits 1.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-5-T-1: Pin constants, the doctor module, and the pin scripts (coder)
- Files: packages/ikeda-core/src/pi-version.ts,packages/ikeda-core/src/package-source.ts,packages/ikeda-core/src/doctor.ts,packages/ikeda-core/src/cli.ts,packages/ikeda-sandbox/src/srt-version.ts,scripts/doctor.mjs,scripts/check-pi-pin.mjs,scripts/render-install-line.mjs,packages/ikeda-core/test/harness.ts

Effort: M
Implements: docs/engineering/local-commands-and-doctor.md, "The doctor"; docs/engineering/dependencies-and-pinning.md, "The pi peer pin"; docs/engineering/versioning-and-release.md, "The pi git package pin discipline"
Evidence: `npm run doctor` output on the author's machine and `--json` output pasted in the PR.

**Description**

`pi-version.ts` and `package-source.ts` are the constant modules quoted in `docs/engineering/dependencies-and-pinning.md` and `docs/engineering/versioning-and-release.md`; `srt-version.ts` exports `SRT_VERSION` equal to the exact `@anthropic-ai/sandbox-runtime` entry in `packages/ikeda-sandbox/package.json` (confirm the number against the npm registry, since the docs' 0.0.73 is marked unverified). The srt check reads the installed version from `node_modules/@anthropic-ai/sandbox-runtime/package.json` (`srt --version` prints `process.env.npm_package_version || '1.0.0'`, `srt dist/cli.js:39`, so it can never match the pin). `doctor.ts` at `packages/ikeda-core/src/doctor.ts` exports `runDoctor(options: { exec, platform, env, cwd }): Promise<DoctorReport>` where `exec(cmd, args)` is injected, implements the checks table in order (node, npm, git, rg, bwrap, socat, userns, sandbox-exec, srt, pi binary, pi version, pi config dir, hooks), prints `ok <check>: <value>` or `fail <check>: <value>; expected <expected>; fix: <hint>` and `doctor: N ok, M failed`, supports `--json`, and exits 0, 1, or 2 as specified; the pi binary is `IKEDA_PI_BIN` else `node_modules/.bin/pi`, the srt binary `IKEDA_SRT_BIN` else `node_modules/.bin/srt`, never `PATH`. `scripts/doctor.mjs` imports and runs the module for `npm run doctor`; `cli.ts` gains `doctor`. `check-pi-pin.mjs` asserts every pi peer, the root devDependency, the `Current pi pin` and `Current srt pin` lines, and the srt dependency agree with the constants. `render-install-line.mjs` prints `pi install ${PACKAGE_PINNED_SOURCE}` and the filtered settings entry. `test/harness.ts` exports `hasPi()`, `hasSrt()`, `piBin()`, `srtBin()` sharing the doctor's resolution.

**Acceptance**

`npm run doctor` and `ikeda doctor` produce the same report; `--json` prints only the JSON object; `check:pi-pin` exits 1 when any copy of the pin disagrees; the harness functions return the same paths the doctor resolved.

### Task S-5-T-2: Doctor unit tests and the package-source test (tester)
- Files: packages/ikeda-core/test/unit/doctor.test.ts,packages/ikeda-core/test/unit/package-source.test.ts,scripts/check-pi-pin.test.mjs,scripts/fixtures/pi-pin/

Effort: M
Implements: docs/engineering/versioning-and-release.md, "The pi git package pin discipline"; docs/engineering/local-commands-and-doctor.md, "The doctor"
Evidence: `npx vitest run --project unit packages/ikeda-core` output.

**Description**

The doctor test injects `exec` results and the srt package.json bytes per check (present at the right version, present at a wrong version, absent) on linux and macos platform values and asserts each row's `ok`, `value`, `expected`, and `fix`, the summary line, and the exit code; the package-source test runs `git ls-files` and the regex from `docs/engineering/versioning-and-release.md` over the tracked files and compares the onboarding install line with the rendered one; the pi-pin fixtures cover a stale peer, a stale doc line, and a stale srt dependency.

**Acceptance**

Every doctor row has a pass and a fail test; a casing variant of the package source anywhere in a tracked file fails the test; the pi-pin fixtures fail as named.

### Task S-5-T-3: The doctor, pinning, and onboarding docs match the code (documenter)
- Files: docs/engineering/local-commands-and-doctor.md,docs/engineering/dependencies-and-pinning.md,docs/engineering/onboarding.md,CHANGELOG.md

Effort: S
Implements: docs/engineering/onboarding.md, "Install ikeda into your pi"; docs/engineering/dependencies-and-pinning.md, "The srt pin"
Evidence: the doc diff and a passing package-source test.

**Description**

Render the install line and the settings entry into `onboarding.md` with `render-install-line.mjs` (the placeholder pin stays until v0.0.1), replace the illustrative doctor output with a real one labeled illustrative, set the `Current srt pin` line to the confirmed number and drop its "unverified" marker, and describe `scripts/doctor.mjs` in `local-commands-and-doctor.md` if the doc's `node packages/ikeda-core/src/doctor.ts` command line was replaced.

**Acceptance**

The package-source test passes against the edited `onboarding.md`; no "unverified" remains on the srt pin line.

## Slice S-6: srt smoke project (local, part of check:all)
- Depends on: S-4
- Satisfies: AC-8

Milestone M0: the `srt` vitest project proves on a linux host with bwrap that a process under srt (sandbox-runtime, `@anthropic-ai/sandbox-runtime`) with a rendered settings file cannot read a denied path, cannot write outside `allowWrite`, cannot reach a denied host, and can reach the `127.0.0.2:<port>` alias; it runs through `npm run test:srt` inside `check:all` and skips with a printed reason elsewhere.

### PR
- Title: Add the srt smoke tests to the srt project and check:all

**Description**

This PR (pull request) adds `packages/ikeda-sandbox/test/srt/smoke.test.ts`, which spawns `srt --settings <tmp> node -e "..."` with a fixture settings file (the renderer arrives in S-15) and asserts the four probes from inside the wrapped process, skipping with a printed reason when `bwrap`, `socat`, or the pinned srt is missing; the prerequisites (apt `bubblewrap socat ripgrep`, `sysctl kernel.apparmor_restrict_unprivileged_userns=0`) are what the doctor checks and `docs/engineering/onboarding.md` lists, and there is no CI job or path filter.

### Validation

**Automated checks**

`npm run check` passes; the `srt` project (`npm run test:srt`) has four tests, one per assertion (denied read fails, allowed write succeeds, denied host unreachable, alias port reachable through a listener the test binds on `127.0.0.2`), and its tail from the author's linux machine is pasted in the PR body; on a host without bwrap the project reports four skipped tests with the reason, never passed.

**Manual verification**

- [ ] On the author's linux machine `npm run test:srt` passes with bwrap present and `npm run check:all` includes it.

**Pre-merge steps**

- [ ] S-5 merged

**Post-merge steps**

(none)

### Task S-6-T-1: The smoke test file, its fixture policy, and the probe (coder)
- Files: packages/ikeda-sandbox/test/srt/smoke.test.ts,packages/ikeda-sandbox/test/fixtures/srt/lens-readonly.settings.json,packages/ikeda-sandbox/test/srt/probe.js,packages/ikeda-core/test/harness.ts

Effort: M
Implements: docs/engineering/testing.md, "srt: the sandbox holds"; docs/engineering/ci.md, "A contributor without bubblewrap"
Evidence: the local `npm run test:srt` output with the bwrap version.

**Description**

The fixture settings file uses only the keys `docs/design/sandbox-and-brokers.md` ("srt policy rendering") emits: `network.allowedDomains: ["127.0.0.2"]` (the bare alias; srt's config schema rejects `:port` suffixes in 0.0.49 and 0.0.67, so the lane's token check is the port boundary), `deniedDomains: []`, `allowLocalBinding: false`, `filesystem.allowWrite: [<tmp scratch>]`, `denyRead: [<tmp secret file>]`, `denyWrite: []`; the test substitutes absolute temp paths before writing it. `probe.js` runs inside the wrapped node and prints `{ deniedRead, allowedWrite, deniedHost, aliasPort }` as `"ok"` or `"fail"` after trying `readFile(SECRET)`, `writeFile(SCRATCH/x)`, `fetch("https://example.com")` with a 3-second timeout, and `fetch("http://127.0.0.2:" + PROBE_PORT)`. The test binds an HTTP listener on `127.0.0.2:0` first (skip with a reason when the alias does not bind), spawns `srtBin()` from the harness with `--settings`, and asserts the JSON. `harness.ts` gains `hasBwrap()`, `hasSocat()`, and `hasSrt()` returns false with a `skipReason()` string.

**Acceptance**

`npm run test:srt` passes on the author's linux machine; each of the four probes is one `it`; the project skips with a printed reason on a host missing any prerequisite.

### Task S-6-T-2: The probe assertions as separate tests and the skip path (tester)
- Files: packages/ikeda-sandbox/test/srt/smoke.test.ts,packages/ikeda-sandbox/test/unit/harness-skip.test.ts

Effort: S
Implements: docs/engineering/norms.md, "Test conventions"
Evidence: `npm run test:srt` output on linux and on a host without bwrap.

**Description**

Split the four assertions into four `it` blocks sharing one `beforeAll` spawn so a failure names the probe; add a `unit` test that with `IKEDA_SRT_BIN=/nonexistent` the harness reports `hasSrt() === false` and a reason string containing the path, so the skip path is itself tested.

**Acceptance**

A failing probe fails exactly one named test; the skip reason is asserted in the `unit` project.

### Task S-6-T-3: testing.md and ci.md confirmed with observed output (documenter)
- Files: docs/engineering/testing.md,docs/engineering/ci.md,docs/engineering/README.md,CHANGELOG.md

Effort: S
Implements: docs/engineering/testing.md, "Discrepancies"; docs/engineering/ci.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Paste the observed local timing and the four test names into `ci.md` under "A contributor without bubblewrap", strike the srt-job item from `docs/engineering/README.md` "Open until milestone 0", and update the `srt` skeleton in `testing.md` to the shipped file's shape.

**Acceptance**

The srt-job item is struck from `docs/engineering/README.md`; `testing.md`'s srt skeleton matches the shipped test's structure.

## Slice S-7: Release script, changelog move, tag, pin commit; cut v0.0.1
- Depends on: S-5
- Satisfies: AC-7

Milestone M0: `npm run release -- <bump>` performs the lockstep bump, the changelog move, the `Release vX.Y.Z` commit and annotated tag, and the `Pin vX.Y.Z` follow-up commit, with `--dry-run`, and v0.0.1 is cut after merge.

### PR
- Title: Add scripts/release.mjs with dry-run and the release checklist

**Description**

This PR (pull request) adds `scripts/release.mjs` per `docs/engineering/versioning-and-release.md`: guards (clean tree, on `main` equal to `origin/main`, `npm run check` passes, `## Unreleased` non-empty), `npm version <bump> --workspaces --include-workspace-root --no-git-tag-version`, the internal-dependency rewrite and `npm install --package-lock-only --ignore-scripts`, the changelog move, the `Release vX.Y.Z` commit and `git tag -a`, the `PACKAGE_PIN` update plus the re-rendered install line and the `Pin vX.Y.Z` commit, `--dry-run` against a temporary worktree, and a `--npm` flag that refuses with a pointer to decision 0002. Pushing stays manual.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `scripts/release.test.mjs`, which builds a fixture repo (a git init with the workspace shape, an `Unreleased` entry, a fake `origin`) and asserts `--dry-run patch` prints two commits and one tag, the versions in every `package.json` agree, `CHANGELOG.md` gained the dated heading, `PACKAGE_PIN` in the second commit equals the first commit's SHA (secure hash algorithm commit id), and each guard fails on its condition (dirty tree, wrong branch, empty `Unreleased`).

**Manual verification**

- [ ] After merge, run `npm run release -- patch` on `main`, read the two commits and the tag, push with `--follow-tags`, confirm `v0.0.1` exists and `PACKAGE_PIN` names the release commit.

**Pre-merge steps**

- [ ] S-3 merged

**Post-merge steps**

- [ ] Cut `v0.0.1` and push `main` with `--follow-tags`.
- [ ] Reinstall into the author's pi with the rendered install line and confirm `pi` loads the parent extension.

### Task S-7-T-1: The release script (coder)
- Files: scripts/release.mjs,package.json

Effort: S
Implements: docs/engineering/versioning-and-release.md, "`npm run release -- <patch|minor|major>`"; docs/engineering/versioning-and-release.md, "Bumping the pin at release"
Evidence: the `--dry-run patch` transcript in the PR body; after merge, the two commit SHAs and the tag.

**Description**

The script uses node builtins only. Steps in the doc's order, each throwing with a one-line reason; `--dry-run` clones the repo into a temp worktree (`git worktree add`), runs every step there, prints the would-be commits and tag, and removes the worktree; the `PACKAGE_PIN` rewrite is a regex over `packages/ikeda-core/src/package-source.ts` and the install line is regenerated by invoking `scripts/render-install-line.mjs` and replacing the fenced blocks in `docs/engineering/onboarding.md`; `--npm` prints "npm publish is reserved until an outside consumer exists (decision 0002)" and exits 2.

**Acceptance**

`--dry-run patch` on the repo prints `Release v0.0.1` and `Pin v0.0.1` and leaves the tree untouched; each guard exits nonzero with its message; the real run after merge produces the tag and the pin commit.

### Task S-7-T-2: Dry-run test against a fixture repo (tester)
- Files: scripts/release.test.mjs

Effort: S
Implements: docs/engineering/versioning-and-release.md, "Release checklist"
Evidence: `npx vitest run --project unit scripts/release` output.

**Description**

The test creates a temp git repo with a root and two workspace `package.json` files at `0.1.0`, a `CHANGELOG.md` with one `Unreleased` entry, a stub `package-source.ts`, and a bare `origin`; runs `release.mjs --dry-run patch` with `IKEDA_RELEASE_SKIP_CHECK=1` (the script honors it only under `--dry-run`); asserts the outputs listed under Automated checks; then repeats with each guard violated.

**Acceptance**

Five tests: the happy path and four guard failures, each named for its condition.

### Task S-7-T-3: Versioning doc checklist confirmed and CHANGELOG prepared (documenter)
- Files: docs/engineering/versioning-and-release.md,CHANGELOG.md

Effort: S
Implements: docs/engineering/versioning-and-release.md, "Release checklist"
Evidence: the doc diff.

**Description**

Confirm the checklist matches what the script does (add the `IKEDA_RELEASE_SKIP_CHECK` dry-run note), and make sure `## Unreleased` reads as consumer-facing notes for v0.0.1 (the scaffold, the checks, the doctor, the srt (sandbox-runtime) smoke job).

**Acceptance**

The checklist names every step the script performs; `Unreleased` is non-empty and passes `check:docs`.

## Slice S-8: Ports convention: ports.json, the modeled-on header, check:ports, one port
- Depends on: S-5
- Satisfies: AC-4

Milestone M0: the ports convention of decision 0011's resolution (build from scratch, 2026-08-18) exists end to end: `ports.json` at the root listing source repo, path, sha, and local path for every module written from a spec, the header comment `// modeled on <repo> <path>@<sha>; written from the spec, no code copied`, and `scripts/check-ports.mjs` in `npm run check` as `check:ports`, with `sandbox-lib` written from the spec as the first recorded port. Nothing is vendored or imported from agent-settings or Khan/actions; there is no `vendor/` directory and no `vendor.lock.json`.

### PR
- Title: Ports convention: ports.json, modeled-on header, check:ports

**Description**

This PR (pull request) writes `packages/ikeda-sandbox/src/sandbox-lib.ts` from the spec in `docs/design/sandbox-and-brokers.md` ("srt policy rendering"), modeled on `agent-settings pi/extensions/sandbox/sandbox-lib.mjs` at the tip SHA (secure hash algorithm commit id) without copying its code, with tests modeled on its `node:test` cases under `packages/ikeda-sandbox/test/unit/sandbox-lib.test.ts`, adds `ports.json` and `scripts/check-ports.mjs`, and wires `check:ports` into `npm run check`. It is the first port under decision 0011's resolution, so it also documents the convention in `docs/engineering/dependencies-and-pinning.md`.

### Validation

**Automated checks**

`npm run check` includes `check:ports`; the `unit` project runs `sandbox-lib.test.ts` (one test per behavior the spec names: mandatory mount points, the deny-list constants, unparseable deny files) and `scripts/check-ports.test.mjs` (a file with a `modeled on` header and no `ports.json` entry, an entry whose `local` has no header, a header whose sha differs from the entry, an entry whose `local` does not exist, a non-40-hex sha, and the passing tree).

**Manual verification**

- [ ] The header of `sandbox-lib.ts` names the source path and sha recorded in `ports.json`, and a side-by-side read against the source module shows no copied lines.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-8-T-1: sandbox-lib from the spec, ports.json, and the check script (coder)
- Files: packages/ikeda-sandbox/src/sandbox-lib.ts,ports.json,scripts/check-ports.mjs,package.json

Effort: S
Implements: docs/engineering/dependencies-and-pinning.md, "Ports (decision 0011)"; docs/design/sandbox-and-brokers.md, "srt policy rendering" (srt is sandbox-runtime, `@anthropic-ai/sandbox-runtime`)
Evidence: the header line and the `ports.json` entry in the PR body; `npm run check:ports` output.

**Description**

Write `sandbox-lib.ts` from the spec under the constraints in `docs/engineering/typescript-and-build.md` ("Constraints on the source") with the exported names ikeda uses (`ensureMandatoryMountPoints`, `mountPointAction`, `SRT_MANDATORY_DENY_DIRS`, `ensureParseableDenyFiles`, the deny-list constants); first line `// modeled on Khan/agent-settings pi/extensions/sandbox/sandbox-lib.mjs@<sha>; written from the spec, no code copied`. `ports.json` is `{ version: 1, ports: [{ source: "Khan/agent-settings", path, sha, local }] }`. `check-ports.mjs`: every file under `packages/*/src/` and `scripts/` whose first line starts with `// modeled on` parses to `(source, path, sha)` and matches exactly one entry whose `local` is that file; every entry's `local` exists and carries the header; `sha` is 40 hex; fail naming the file. Add `check:ports` to `check`.

**Acceptance**

`check:ports` passes on the tree and fails on each fixture; the module typechecks under the root `tsconfig.json`; the header sha equals the `ports.json` sha.

### Task S-8-T-2: sandbox-lib tests modeled on the source's and ports fixtures (tester)
- Files: packages/ikeda-sandbox/test/unit/sandbox-lib.test.ts,scripts/check-ports.test.mjs,scripts/fixtures/ports/

Effort: S
Implements: docs/engineering/testing.md, "Coverage, naming, and tests modeled on external ones"
Evidence: test names in the `unit` output.

**Description**

Write vitest cases modeled on the source module's `node:test` cases (the same behaviors, titles written as sentences, no test bodies copied) so coverage can be compared against the source by behavior; the ports fixtures cover the six cases listed under Automated checks.

**Acceptance**

Every behavior the spec names has a test; the six ports fixtures fail or pass as named.

### Task S-8-T-3: The ports section and decision 0011's consequences (documenter)
- Files: docs/engineering/dependencies-and-pinning.md,docs/design/decisions/0011-reuse-boundary.md,CHANGELOG.md

Effort: S
Implements: docs/design/decisions/README.md, "Open calls"
Evidence: the decision record diff and the pinning doc diff.

**Description**

Confirm `0011-reuse-boundary.md` records `status: accepted` with the human's choice of 2026-08-18 (build from scratch) and add the implementation evidence (the first port, the check), replace any remaining vendoring text in `dependencies-and-pinning.md` with the "Ports (decision 0011)" section (header form, `ports.json` shape, `check:ports`), and add the `Added` changelog entry.

**Acceptance**

Decision 0011 names the first port as evidence; `dependencies-and-pinning.md` has no vendoring text; `check:docs` passes.

## Slice S-9: Spawner spike: owned vs pi-subagents vs pi-extensible-workflows
- Depends on: S-5
- Satisfies: AC-9

Milestone M0: the spawner spike launches a pi child under srt (sandbox-runtime) three ways, measures how each composes with fail-closed srt, the broker alias, and an executor-supplied policy, and fills decision record 0015 with the measurements and a chosen option for the human to close.

### PR
- Title: Spawner spike: owned, pi-subagents, pi-extensible-workflows, with 0015

**Description**

This PR (pull request) adds `spikes/spawner/` with three launchers (`owned.ts`, `pi-subagents.ts`, `pi-extensible-workflows.ts`) that each start a pi child under `srt --settings` with a run-owned `PI_CODING_AGENT_DIR` and an executor-supplied policy, a `probe-extension.ts` loaded with `-e` that reports from inside the child (extension list, read-only checkout, reachable hosts, `auth.json` unreadable), and a `README.md` with the measurement table: composes with fail-closed srt (init failure blocks the child), broker alias reachable, policy override honored, in-child probe results, lines of code, startup time, whether the parent extension's `wrapWithSandbox(childCommand, customConfig)` shares one proxy set, and a macos note if a mac exists. Decision 0015 is filled with the results and the chosen option; its status stays `open` until the human closes BL-3.

### Validation

**Automated checks**

`npm run check` passes (the spike files typecheck and lint); the `srt` project gains `spikes/spawner/spike.test.ts`, included by adding `spikes/**/*.test.ts` to the `srt` project's globs, which re-runs the three launchers and asserts the probe JSON when `IKEDA_SPIKES=1` and skips otherwise; the author runs it with `IKEDA_SPIKES=1 npm run test:srt` and pastes the tail in the PR body.

**Manual verification**

- [ ] The human reads `docs/design/decisions/0015-spawner.md`, checks the measurement table against `spikes/spawner/README.md`, and closes the call.

**Pre-merge steps**

(none)

**Post-merge steps**

- [ ] The human closes BL-3 by setting 0015's status and writing the resolution into the plan.

### Task S-9-T-1: Three launchers, the probe extension, and the measurements (coder)
- Files: spikes/spawner/owned.ts,spikes/spawner/pi-subagents.ts,spikes/spawner/pi-extensible-workflows.ts,spikes/spawner/probe-extension.ts,spikes/spawner/README.md,vitest.config.ts

Effort: L
Implements: docs/design/decisions/0015-spawner.md, "Options"; docs/design/sandbox-and-brokers.md, "The launcher"
Evidence: `spikes/spawner/README.md` measurement table; probe JSON files attached to the PR; the `IKEDA_SPIKES=1` run log.

**Description**

`owned.ts` (srt is sandbox-runtime, `@anthropic-ai/sandbox-runtime`; API is application programming interface) spawns `srt --settings <tmp> <pi> --mode rpc -ne -e <probe> --no-skills --no-prompt-templates --no-themes --no-context-files --no-approve --session-dir <tmp>` with `PI_CODING_AGENT_DIR=<tmp agent dir>` holding a `settings.json` and a `models.json`, feeds `get_state` over stdio, and records startup time and the probe file; `pi-subagents.ts` installs pi-subagents 0.50.x into a temp agent dir and drives its in-process RPC (remote procedure call) with a `PI_SUBAGENT_PI_BINARY`-style hook pointing at an `srt`-wrapping shim; `pi-extensible-workflows.ts` does the same through pi-extensible-workflows 5.5.x's job runner. `probe-extension.ts` records on `before_agent_start` the loaded extension list (the way `docs/engineering/testing.md` "policy" describes), a write attempt into the checkout, `fetch` results for `127.0.0.2:<broker port>` (a listener the spike binds), `api.anthropic.com`, and `127.0.0.1:<port>`, and `readFile("~/.pi/agent/auth.json")`, then writes `$PROBE_OUT` and exits. Each launcher is also run with `srt` pointed at a broken settings file to record whether an init failure blocks the child. Measure and tabulate: composes with fail-closed srt, alias reachable, override honored, probe results, lines of code per option, startup ms (median of 5), the `wrapWithSandbox` single-proxy-set question against srt's API at the pinned version, and the macos note.

**Acceptance**

The README table has every column filled for all three options (or "not measurable here" with the reason); the probe JSON for the owned launcher shows extensions exactly `[probe]`, checkout write `EPERM`, alias reachable, provider host unreachable, `auth.json` unreadable.

### Task S-9-T-2: The IKEDA_SPIKES re-run test (tester)
- Files: spikes/spawner/spike.test.ts

Effort: S
Implements: docs/plan/README.md, "Milestones and \"done\""
Evidence: the test output under `IKEDA_SPIKES=1` on linux.

**Description**

`describe.skipIf(!process.env.IKEDA_SPIKES || !hasSrt())`; one `it` per launcher asserting the probe JSON fields the coder task lists; a fourth `it` asserting the broken-settings run exits nonzero without a child.

**Acceptance**

Four tests pass under `IKEDA_SPIKES=1` on the author's linux machine and skip otherwise.

### Task S-9-T-3: Decision 0015 filled and the sandbox doc's discrepancies updated (documenter)
- Files: docs/design/decisions/0015-spawner.md,docs/design/sandbox-and-brokers.md,CHANGELOG.md

Effort: S
Implements: docs/design/decisions/0015-spawner.md, "Consequences"; docs/design/sandbox-and-brokers.md, "Discrepancies"
Evidence: the record diff.

**Description**

Fill 0015's "Evidence" with the measurement table and the probe file paths, write the chosen option and its consequences for S-15 and S-18 in "Decision" and "Consequences" (status stays `open` for the human), and update the `wrapWithSandbox` and macos bullets in `sandbox-and-brokers.md` "Discrepancies" with what was observed.

**Acceptance**

0015 names a chosen option and the measured numbers; the sandbox doc's `wrapWithSandbox` bullet no longer says "unverified".

## Slice S-10: Model-lane gates spike (a) to (d)
- Depends on: S-9
- Satisfies: AC-10

Milestone M0: the model-lane spike answers gates (a) to (d) of decision 0014 (srt is sandbox-runtime), and fills record 0014 with the results and the chosen route (lane in v0, or the declared-degradation route).

### PR
- Title: Model-lane gates spike (a) to (d), with 0014

**Description**

This PR (pull request) adds `spikes/model-lane/` with a minimal streaming reverse proxy (API is application programming interface) on `127.0.0.2`, a child `models.json` overriding `baseUrl` and `apiKey` for the openrouter provider (pi's native `openrouter`, openai-completions shape, tested first) and the anthropic direct provider (tested second), and gate probes: (a) the request arrives at the lane through srt's proxy, (b) streaming and the cached-token fields (`prompt_tokens_details.cached_tokens` on openrouter's openai-completions shape, `cache_read_input_tokens` on anthropic) arrive unchanged compared with a direct call, (c) which credential shape works (an API key; an OAuth token from `auth.json` recorded as unverified if none is at hand), (d) the body is readable for `tools` count and `tool_choice`. srt's config schema rejects `:port` suffixes in `allowedDomains` (0.0.49 and 0.0.67, `srt dist/sandbox/sandbox-config.js:12-14`), so the probes allowlist the bare `127.0.0.2` and the lane's token authorization is the port boundary; no suffix test exists. Decision 0014 is filled with the four results and the chosen route; the human closes BL-2.

### Validation

**Automated checks**

`npm run check` passes; the `srt` project runs `spikes/model-lane/gate-a.test.ts`, `gate-b.test.ts`, and `gate-d.test.ts` when `IKEDA_SPIKES=1` and `IKEDA_MODEL_API_KEY` is set (BL-4), skipping otherwise; `gate-c.md` is a written result, not a test.

**Manual verification**

- [ ] The human reads `docs/design/decisions/0014-child-model-credential.md`, confirms the route, and closes BL-2.

**Pre-merge steps**

(none)

**Post-merge steps**

- [ ] The human closes BL-2 in the plan with the chosen route.

### Task S-10-T-1: The lane probe and the gate tests (coder)
- Files: spikes/model-lane/lane-probe.ts,spikes/model-lane/gate-a.test.ts,spikes/model-lane/gate-b.test.ts,spikes/model-lane/gate-c.md,spikes/model-lane/gate-d.test.ts,spikes/model-lane/README.md

Effort: L
Implements: docs/design/sandbox-and-brokers.md, "The model lane"; docs/design/decisions/0014-child-model-credential.md, "Context"
Evidence: the gate results table in `spikes/model-lane/README.md`; recorded request and response fixtures (usage fields) attached to the PR with keys redacted.

**Description**

`lane-probe.ts`: `node:http` server on `127.0.0.1:0` plus a `127.0.0.2` listener on the same port that reads the token from `x-api-key` or `Authorization`, buffers the JSON body, records `tools?.length` and `tool_choice`, replaces the header with the real key from `IKEDA_MODEL_API_KEY`, forwards to `https://openrouter.ai/api/v1` (first) or `https://api.anthropic.com` (second) with `undici`-free `node:https`, and pipes the SSE (server-sent events) stream back byte for byte while tee-ing it to a fixture file. `gate-a`: launch a pi child under srt with `models.json` pointing at the lane and a `-e` extension that sends one prompt; assert the lane saw the request and the child got a reply. `gate-b`: two identical prompts, direct and through the lane, on `openrouter/deepseek/deepseek-v4-flash-0731` first and on anthropic direct second; assert the second call's `prompt_tokens_details.cached_tokens` (openrouter, deepseek's automatic prefix caching, no breakpoints) and `cache_read_input_tokens` (anthropic) are equal between the direct and laned paths and the streamed event sequence is unchanged. `gate-d`: a prompt whose tool registration yields `tools.length > 0`; assert the recorded count and `tool_choice`. `gate-c.md` records the credential shape tried and whether an OAuth token was available.

**Acceptance**

Each gate has a pass or fail line in the README with the fixture that shows it; the fallback ordering from 0014 is applied to the recommendation.

### Task S-10-T-2: The keyed re-run tests (tester)
- Files: spikes/model-lane/gate-a.test.ts,spikes/model-lane/gate-b.test.ts,spikes/model-lane/gate-d.test.ts

Effort: S
Implements: docs/engineering/testing.md, "model: opt-in, real provider"
Evidence: the test output under `IKEDA_SPIKES=1` with a key.

**Description**

Guard every keyed test with `describe.skipIf(!process.env.IKEDA_SPIKES || !process.env.IKEDA_MODEL_API_KEY || !hasSrt())` and make each `it` a sentence naming the gate; recorded fixtures under `spikes/model-lane/fixtures/` let the usage-comparison assertions run offline against the captured bytes.

**Acceptance**

The three test files skip cleanly without a key and pass with one on linux; the offline usage-comparison assertion runs in the `unit` project against the recorded fixtures.

### Task S-10-T-3: Decision 0014 and the alias discrepancies (documenter)
- Files: docs/design/decisions/0014-child-model-credential.md,docs/design/architecture.md,docs/design/sandbox-and-brokers.md,CHANGELOG.md

Effort: S
Implements: docs/design/decisions/0014-child-model-credential.md, "Decision"; docs/design/architecture.md, "Discrepancies"; docs/design/sandbox-and-brokers.md, "Discrepancies"
Evidence: the record diff.

**Description**

Fill 0014's "Decision" and "Evidence" with the four gate results and the route the fallback ordering yields, confirm that `architecture.md` and `sandbox-and-brokers.md` state the bare-alias rule (srt's config schema rejects `:port` suffixes; token authorization at the lane is the port boundary) with no "unverified" marker left, and note in the model-lane section that the renderer emits the bare alias.

**Acceptance**

No `:port` bullet says "unverified"; 0014 states the route S-17 builds.

## Slice S-11: ikeda-comms schemas and provider-constraint validation
- Depends on: S-2
- Satisfies: AC-13

Milestone M1: every wire shape in `docs/design/protocol.md` exists as a typebox schema with a derived type in `packages/ikeda-comms/src/schemas/`, and a `unit` test validates every tool `parameters` schema ikeda registers against the constraints of every provider named in the model plans.

### PR
- Title: ikeda-comms schemas: envelope, messages, finding, decision, log, token

**Description**

This PR (pull request; API is application programming interface) writes the schema modules `envelope`, `messages`, `finding`, `decision`, `attestation`, `token`, `runlog`, and `index` under `packages/ikeda-comms/src/schemas/` from the typebox blocks in `docs/design/protocol.md` ("Message envelope and schemas", "Run log format and replay", "Coordination service API"), exports `PROTOCOL_VERSION = 1` and `FINDING_SCHEMA_VERSION = 1`, and a `validate(schema, value)` helper over `Value.Check` and `Value.Errors` that throws an `Error` subclass with `code: "schema"` and the first error path. The provider-constraint test enumerates providers from `docs/design/evals.md` ("The three model plans") and asserts each registered tool schema satisfies that provider's rules (`StringEnum` for enums on google-compatible providers, no `$ref`, no `patternProperties`, no unsupported format keywords for deepseek).

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-comms/test/unit/schemas.test.ts` (round trip per schema through `Value.Check` and `Value.Encode`, a blocking finding without a scenario is accepted, a bad enum fails with the path, the content-floor helper rejects the five boilerplate strings and a 49-character body and accepts 50) and `packages/ikeda-comms/test/unit/provider-constraints.test.ts` (every schema exported from `schemas/index.ts` under `TOOL_PARAMETER_SCHEMAS` against every provider parsed from the fenced yaml plans in `docs/design/evals.md`).

**Manual verification**

(none)

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-11-T-1: The schema modules, versions, and the validate helper (coder)
- Files: packages/ikeda-comms/src/schemas/envelope.ts,packages/ikeda-comms/src/schemas/messages.ts,packages/ikeda-comms/src/schemas/finding.ts,packages/ikeda-comms/src/schemas/decision.ts,packages/ikeda-comms/src/schemas/attestation.ts,packages/ikeda-comms/src/schemas/token.ts,packages/ikeda-comms/src/schemas/runlog.ts,packages/ikeda-comms/src/schemas/index.ts,packages/ikeda-comms/src/index.ts

Effort: M
Implements: docs/design/protocol.md, "Message envelope and schemas"; docs/design/protocol.md, "Run log format and replay"
Evidence: `npx vitest run --project unit packages/ikeda-comms` output; the exported schema list in the PR body.

**Description**

Transcribe the doc's blocks: `Provenance`, `RoleRef`, `Envelope`, `MessageKind`, `Propose`, `Ack`, `Nack`, `Withdraw`, `Confirmed`, `ReReview`, `Result`, `Note`, `Anchor` (discriminated `{ type: "line", path, line_start, line_end, side } | { type: "file", path } | { type: "artifact", artifact, section? }`), `Repro` (`{ kind: "command" | "test" | "diagnostic", run, expect?, cwd? }`), `Finding` (the one schema, re-exported by ikeda-review: `id`, `lens`, `anchor`, `summary`, `failure_scenario`, `severity: "blocking" | "advisory"`, `confidence`, `evidence_trace`, `repro?`, `suggested_patch?`, `pre_merge_obligation?`, `rule_quote?`, `mechanism?`, `producing_hunt?`, `converged_roles`, `model_authored_prose`; no `role` and no `model` field, the model sits on the RESULT envelope), `FindingsPayload` (`{ target: { kind: "diff" | "proposal" | "artifact", ref }, findings, hunts, out_of_lane }`), `ModelPlan` (`roles: Record<role, { pin, fallback }>`, `validator: { pin, fallback }`, `verifier: "execute"`, `shard?`, `escalation: "none" | { triggers, to: { pin, fallback }, budgetUsd? }`, `reseedCap`), `DecisionState`, `Decision` (options as `{ id, label, description? }` objects), `Attestations`, `SessionToken` (`randomBytes(32)` hex, 64 characters, no prefix), `RunLogEntry` (built with the `E(kind, payload)` composite helper the doc shows, with the closed kind union including `contract.mutation`, `check.outcome`, `model.fallback`, `shed`, `detector.action`, `decision.carried`, `reseed`, `resume`, `mask`, `evict`, `salvage`, `ceiling`, `render`, `disposition`, `child.exit`, and the generic `executor.event { name, data }`; no usage kind), `EdgeState`, `ReviewEdge`, and `RunState` (the reducer's output shape, minimal in this slice: `{ run, seq, tracker, decisions, spawns }`). Each module exports `const X = Type.Object(...)` and `type X = Static<typeof X>`; `index.ts` exports `Schemas.<Name>` and the types, `PROTOCOL_VERSION`, `FINDING_SCHEMA_VERSION`, `validate`, `contentFloor(text, min)` with egg's boilerplate set `{"lgtm","looks good","no issues","approved","ok"}` and the constants 50 and 10, and `TOOL_PARAMETER_SCHEMAS` (the schemas ikeda registers as tool `parameters`: `FindingsPayload` for `submit_result` in v0, the verb bodies later). Enums use pi-ai's `StringEnum` from `@earendil-works/pi-ai` (peer) so google-compatible providers accept them; ikeda-comms declares that as an allowed external in the boundary table (S-2's `ALLOWED_EDGES` gains `@earendil-works/pi-ai` for ikeda-comms if the boundary doc agrees; otherwise the helper is re-implemented locally and the doc says so).

**Acceptance**

Every schema in the doc has a module export and a round-trip test; `validate` throws with `code: "schema"` and a path on a malformed value; `contentFloor` matches egg's constants; `tsc --noEmit` passes with `exactOptionalPropertyTypes`.

### Task S-11-T-2: Round-trip tests and the provider-constraint test (tester)
- Files: packages/ikeda-comms/test/unit/schemas.test.ts,packages/ikeda-comms/test/unit/provider-constraints.test.ts,packages/ikeda-comms/test/fixtures/messages/

Effort: M
Implements: docs/design/protocol.md, "Test plan pointers"; docs/design/evals.md, "The three model plans"
Evidence: test names in the `unit` output.

**Description**

One fixture per message kind under `test/fixtures/messages/<kind>.json` plus a malformed twin; the round-trip test checks, encodes, and re-checks each. The provider-constraint test parses the ```` ```yaml ```` blocks under "The three model plans" in `docs/design/evals.md`, collects the provider prefixes of every model id (`deepseek`, `openrouter`, `anthropic`), maps each to a constraint set in a `PROVIDER_CONSTRAINTS` table (a walker over the schema JSON that rejects the forbidden keywords per provider and requires `StringEnum`-shaped enums where a provider needs them), and asserts every schema in `TOOL_PARAMETER_SCHEMAS` passes for every provider; a deliberately non-conforming schema fixture fails.

**Acceptance**

Every provider in the plans is enumerated by the test (a new provider in the doc without a constraint entry fails the test); the non-conforming fixture fails; every real tool schema passes.

### Task S-11-T-3: protocol.md schemas reconciled with the code (documenter)
- Files: docs/design/protocol.md,CHANGELOG.md

Effort: S
Implements: docs/design/protocol.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Where the shipped schema differs from the doc's block (a field renamed, the `RunState` shape), edit the block to match the code and add a Discrepancies bullet saying what moved and why; add the `Added` changelog entry.

**Acceptance**

Every fenced typebox block in "Message envelope and schemas" compiles against the shipped module names; the token is stated as 64 hex characters with no prefix.

## Slice S-12: Run log, replay reducer, snapshots, hashRunState
- Depends on: S-11
- Satisfies: AC-14

Milestone M1: `packages/ikeda-comms/src/log/` opens, appends (write, fsync, return), reads, and reduces the run log, writes a `snapshot` entry every 200 entries, rejects out-of-order `seq`, and `hashRunState` is deterministic across processes.

### PR
- Title: ikeda-comms run log: append with fsync, reduce, snapshot, hashRunState

**Description**

This PR (pull request) implements `openRunLog(path)`, `append(entry)`, `readAll(path)`, `reduce(entries, sessionReader)`, the `snapshot` cadence, and `hashRunState(state)` in `packages/ikeda-comms/src/log/{open,append,read,reduce,snapshot,hash}.ts` per `docs/design/protocol.md` ("Run log format and replay"): JSONL (JSON lines) split on `\n` only, `seq` monotonic from 1 with no gaps, `parentId` links, `append` returning only after `fsync`, a snapshot every `SNAPSHOT_EVERY = 200` entries (overridable for tests) carrying the reduced `RunState` and its sha256 over canonical JSON (keys sorted, no whitespace), and a reducer that follows `child.event` references through the injected `sessionReader` and never re-executes anything.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-comms/test/unit/log.test.ts` (an injected `fs` records `write` then `fsync` before `append` resolves; `seq` gaps and out-of-order entries throw `code: "seq"`; a snapshot lands at entry 200 with the test override at 5; reduce over a recorded fixture log under `test/fixtures/runs/v0-minimal/` equals a checked-in `state.json` and hash; a snapshot followed by the suffix equals a full reduce; feeding entries in one batch and in chunks gives the same hash; a mutated session fixture changes the hash).

**Manual verification**

(none)

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-12-T-1: The six log modules (coder)
- Files: packages/ikeda-comms/src/log/open.ts,packages/ikeda-comms/src/log/append.ts,packages/ikeda-comms/src/log/read.ts,packages/ikeda-comms/src/log/reduce.ts,packages/ikeda-comms/src/log/snapshot.ts,packages/ikeda-comms/src/log/hash.ts,packages/ikeda-comms/src/index.ts

Effort: M
Implements: docs/design/protocol.md, "Run log format and replay"
Evidence: `npx vitest run --project unit packages/ikeda-comms/test/unit/log` output; the fixture run's hash in the PR body.

**Description**

`open.ts`: `openRunLog(path, { fs, snapshotEvery = 200 })` returns `{ append, close, lastSeq }` and reads the tail to recover `lastSeq`. `append.ts`: validate the entry against `RunLogEntry`, assign `seq = lastSeq + 1`, `write` the line plus `\n`, `fsync`, then resolve; every 200th entry is followed by a `snapshot` entry produced by `reduce` over the buffer since the last snapshot. `read.ts`: `readAll(path)` splits on `\n` only, parses, and throws `code: "seq"` on a gap or a decrease. `reduce.ts`: `reduce(entries, sessionReader): RunState` as a pure fold: `run.start` sets the header, `protocol.message` applies to the tracker slot (a placeholder tracker until S-29; in M1 the fold records messages and results by seq), `decision.open` and `decision.resolve` maintain the decisions map, `spawn.plan` and `spawn.launch` record spawns and hashes, `child.event` calls `sessionReader(path, sinceEntryId)` and stores only ids and hashes, `clock` entries are the only time source, `effect.intent` without a matching `effect.result` is listed under `pending`. `hash.ts`: `hashRunState(state)` is sha256 over canonical JSON. No `Date.now()`, no `Math.random()` anywhere in the module.

**Acceptance**

The Automated checks list passes; `grep -n "Date.now\|Math.random" packages/ikeda-comms/src/log` returns nothing; `reduce` of the fixture equals the checked-in state byte for byte.

### Task S-12-T-2: Injected-fs ordering, golden replay, and seq rejection tests (tester)
- Files: packages/ikeda-comms/test/unit/log.test.ts,packages/ikeda-comms/test/fixtures/runs/v0-minimal/log.jsonl,packages/ikeda-comms/test/fixtures/runs/v0-minimal/state.json,packages/ikeda-comms/test/fixtures/runs/v0-minimal/sessions/

Effort: M
Implements: docs/design/protocol.md, "Test plan pointers"
Evidence: test names in the `unit` output.

**Description**

An `fs` fake that records the call sequence and lets the test resolve `fsync` later, so the test proves `append`'s promise is pending until `fsync` resolves; a hand-written fixture log of 12 entries with two `child.event` references into two small session files; a `state.json` and `hash.txt` produced once and committed; the property test shuffles two unrelated `note` entries and asserts `readAll` throws on the resulting `seq` order.

**Acceptance**

Seven named tests, one per clause under Automated checks; the fixture is under 100 lines.

### Task S-12-T-3: The run log section reconciled (documenter)
- Files: docs/design/protocol.md,CHANGELOG.md

Effort: S
Implements: docs/design/protocol.md, "Run log format and replay"
Evidence: the doc diff.

**Description**

Record the `RunState` fields the M1 reducer produces, the `pending` list, the `SNAPSHOT_EVERY` name, and the `code` values (`seq`, `schema`) in the section; add a Discrepancies bullet if the placeholder tracker slot changes any wording.

**Acceptance**

The section names every entry kind the reducer handles and matches `reduce.ts`.

## Slice S-13: Protected root and composer (pure)
- Depends on: S-11
- Satisfies: AC-15

Milestone M1: `renderProtectedRoot`, `composeEnvelope`, `deriveAnchors`, and the caps exist as pure functions in `packages/ikeda-core/src/context/` with egg's protected-root tests and the composer cap tests ported and a 100-shuffle byte-stability test.

### PR
- Title: Protected root, composer, derived anchors, and caps as pure functions

**Description**

This PR (pull request) ports `egg shared/egg_anchor/protected_root.py` and `egg orchestrator/routes/event_prompt/_compose.py` into `packages/ikeda-core/src/context/{root,compose,caps,derive-anchors}.ts` per `docs/design/context-discipline.md` ("The protected root", "The composer"): the five fixed sections with `RootCaps` defaults (6000, 8000, 4000, 4000, 300, 300, 24, 48, 24, 24), sorted collections, elision and truncation markers, the `=== PROTECTED ROOT: role <role> ===` header; the composer's section order, the 10240-byte envelope with largest-candidate-first shrinking, the delta recipe and the 2000-char memory excerpt outside the envelope, and `jitPull` pointer mode. No I/O, no clock.

### Validation

**Automated checks**

`npm run check` passes (ACK and NACK are the acknowledge and negative-acknowledge verdicts); the `unit` project runs `packages/ikeda-core/test/unit/root.test.ts` (egg's 12 protected-root tests by name, including `test_render_is_stable_regardless_of_input_ordering` and `test_render_is_byte_stable_across_identical_renders`, plus a 100-shuffle test asserting one distinct byte output), `compose.test.ts` (envelope at 10240 bytes with the sentinel present, the NACK and feedback candidates shrink largest first, recovery and banner never truncated, task and feedback caps at 4000, memory excerpt at 2000, delta recipe rendered verbatim, `jitPull` pointer sections), and `derive-anchors.test.ts` (last-reviewed sha per producer, latest verdict per edge, open NACKs, obligations from a fixture entry list).

**Manual verification**

(none)

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-13-T-1: root, compose, caps, derive-anchors (coder)
- Files: packages/ikeda-core/src/context/root.ts,packages/ikeda-core/src/context/compose.ts,packages/ikeda-core/src/context/caps.ts,packages/ikeda-core/src/context/derive-anchors.ts,packages/ikeda-core/src/index.ts

Effort: M
Implements: docs/design/context-discipline.md, "The protected root"; docs/design/context-discipline.md, "The composer"
Evidence: `npx vitest run --project unit packages/ikeda-core/test/unit/root` and `compose` output.

**Description**

`caps.ts` exports `RootCaps` and `ComposerCaps` (`PROMPT_ENVELOPE_MAX_BYTES = 10240`, `taskChars = 4000`, `feedbackChars = 4000`, `memoryExcerptChars = 2000`, `deltaMaxBytes = 262144`, `resolutionChars = 1200`) as `as const` objects. `root.ts`: `renderProtectedRoot(input: RootInput, caps = RootCaps): Uint8Array` with the header, `## ROLE CONTRACT`, `## TASK`, `## DERIVED ANCHORS`, `## QUERYABLE ENVIRONMENT` (always present), `## NON-NEGOTIABLE DIRECTIVES`, `(none)` for empty bodies, sorted collections, ` ... (+N more elided)` and ` ...[truncated]` markers, and no timestamps or ids. `derive-anchors.ts`: `deriveAnchors(entries: RunLogEntry[]): DerivedAnchors` over `protocol.message` entries. `compose.ts`: `composeEnvelope(role, event, runState, memoryExcerpt, options): { envelopeBytes, deltaRecipe, memoryExcerpt }` with the section order from the doc and the shrink loop over the two candidates. Every collection input is sorted before rendering so ordering never leaks.

**Acceptance**

Rendering 100 shuffled copies of the same input yields one distinct byte string for the root and for the envelope; the envelope never exceeds 10240 bytes and carries the sentinel when it shrank; section (d) is present when empty.

### Task S-13-T-2: Ported egg tests, cap tests, and the shuffle test (tester)
- Files: packages/ikeda-core/test/unit/root.test.ts,packages/ikeda-core/test/unit/compose.test.ts,packages/ikeda-core/test/unit/derive-anchors.test.ts,packages/ikeda-core/test/fixtures/context/

Effort: M
Implements: docs/design/context-discipline.md, "Tests implied"
Evidence: the pytest names present in the vitest output.

**Description**

Port the 12 tests of `egg shared/egg_anchor/tests/test_protected_root.py` keeping the `test_*` names as `it` titles; port the composer cap tests that apply (envelope bound, candidate shrinking, recovery lead, resolution cap) from egg's 125 with the same naming rule; fixtures under `test/fixtures/context/` hold a role input, a run state, and an entry list; byte comparisons use `Buffer.equals`.

**Acceptance**

Every ported test title exists in the output; the shuffle test asserts `new Set(outputs).size === 1` over 100 renders.

### Task S-13-T-3: Sections 2 and 3 of context-discipline.md reconciled (documenter)
- Files: docs/design/context-discipline.md,CHANGELOG.md

Effort: S
Implements: docs/design/context-discipline.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Confirm the header string, the section titles, the caps table, and the composer's section order against the shipped code; where a name differs, change the doc and add a Discrepancies bullet; add the changelog entry.

**Acceptance**

The two sections quote the shipped constant names and values.

## Slice S-14: Memory artifact, reseed decision, masking plan, resume verification (pure)
- Depends on: S-13
- Satisfies: AC-16, AC-17

Milestone M1: `writeMemory`, `readMemoryExcerpt`, `memoryPath`, `decideSessionAction`, `thresholdFor`, `maskingPlan`, `verifyResume`, and the session-state record exist as pure or injected-fs functions with egg's reseed tests ported and per-model threshold tests.

### PR
- Title: Memory artifact, reseed decision, masking plan, verified resume (pure)

**Description**

This PR (pull request; ACK and NACK are the acknowledge and negative-acknowledge verdicts) implements `packages/ikeda-core/src/context/{memory,reseed,masking,resume,session-state}.ts` per `docs/design/context-discipline.md` ("The memory artifact", "The reseed bound", "Verified resume"): the fail-closed `memoryPath`, the atomic writer (temp file, write, fsync, rename) that only the ACK and NACK handlers may call, the section caps (2000, 1000, 20 decision-log entries) and the 2000-char excerpt read; `decideSessionAction` with the reason tokens `no_warm_session`, `no_threshold`, `unknown_occupancy`, `at_or_above_threshold`, `below_threshold`, `resume_disabled`; `thresholdFor(model, reseedCap)` as `min(cap, floor(0.80 × contextWindow))` from pi-ai's catalog with aliases stripped; `maskingPlan(messages, K = 10, step = 25000)` in ikeda-comms as a pure function over `AgentMessage[]` (steps defined over the high-water mark of occupancy so a step fires once, fired steps recorded in the plan); `verifyResume` comparing leaf id and `seq`, and requiring `cacheRead > 0` on the first call only when the gap since the last call is under the provider's cache TTL; and the `state.json` record shape.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `reseed.test.ts` (egg's 12 reseed tests by name; `openrouter/deepseek/deepseek-v4-flash-0731` and `openrouter/anthropic/claude-opus-5` resolve to 800000, a 200000-window fixture model to 160000, a `[1m]` alias never widens, an unknown model yields no threshold and reseeds; a reseed yields no session id), `masking.test.ts` in ikeda-comms (the same messages give the same plan; steps at 25000 over the high-water mark; a step that fired stays fired when occupancy falls and re-crosses it; last K turns kept; an overflow result yields `reseed: overflow`), `resume.test.ts` (leaf mismatch, seq mismatch, `cacheRead === 0` inside the TTL window each fail with the check named; `cacheRead === 0` after the TTL passes on leaf plus seq; a match passes), and `memory.test.ts` (propose does not write; an injected fs that throws mid-write leaves the old file intact; caps; `memoryPath` throws on a missing or unsafe component).

**Manual verification**

(none)

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-14-T-1: The five context modules (coder)
- Files: packages/ikeda-core/src/context/memory.ts,packages/ikeda-core/src/context/reseed.ts,packages/ikeda-comms/src/masking.ts,packages/ikeda-core/src/context/resume.ts,packages/ikeda-core/src/context/session-state.ts,packages/ikeda-core/src/index.ts

Effort: M
Implements: docs/design/context-discipline.md, "The memory artifact"; docs/design/context-discipline.md, "The reseed bound"; docs/design/context-discipline.md, "Verified resume"
Evidence: `npx vitest run --project unit packages/ikeda-core/test/unit/{memory,reseed,masking,resume}` output.

**Description**

`memory.ts`: `memoryPath(run, role, slice, phase)` throws before any I/O on a missing component or a path separator; `writeMemory(path, artifact, { fs, caller: "ack" | "nack" })` (any other caller throws `code: "memory_writer"`), renders the three sections with the caps, writes `<path>.tmp` in the same directory, fsyncs, renames; `readMemoryExcerpt(path, 2000, { fs })` cuts at a code-point boundary. `reseed.ts`: `thresholdFor(modelId, reseedCap?, catalog = pi-ai's)` strips `[1m]` and display aliases, looks up `contextWindow`, returns `null` when absent; `decideSessionAction({ sessionId, occupancy, threshold, resumeDisabled })` returns `{ resume, sessionId, reason, occupancy, threshold }` with the rules in the doc's order. `packages/ikeda-comms/src/masking.ts` (ikeda-comms, so ikeda-client may import it): `maskingPlan(messages: AgentMessage[], K, step, fired?)` returns `{ boundaries: [{ atOccupancy, maskThroughIndex, fired }], highWater, placeholder }`, steps computed over the high-water mark and never un-fired with the placeholder text `[masked tool result <toolCallId>, <bytes> bytes; re-pull if needed]`; `overflowCheck(lastResultBytes, occupancy, realWindow)` returns `"reseed:overflow"` or `null`. `resume.ts`: `verifyResume({ record, sessionLeafId, sessionLastEntryId, runLogSeq, firstUsage, gapSeconds, cacheTtlSeconds })` returns `{ ok: true }` or `{ ok: false, check: "leaf" | "seq" | "cache_read" }`, checking `cacheRead > 0` only when `gapSeconds < cacheTtlSeconds` (anthropic's 5-minute TTL by default). `session-state.ts`: the `SessionState` typebox schema `{ sessionId, sessionFile, leafId, seq, occupancy, updatedAt }` and `readSessionState`, `writeSessionState` (atomic, injected fs).

**Acceptance**

The Automated checks list passes; `writeMemory` from a caller other than `ack` or `nack` throws; `thresholdFor("anthropic/claude-opus-5[1m]")` equals `thresholdFor("anthropic/claude-opus-5")`.

### Task S-14-T-2: Ported reseed tests, threshold, masking, resume, and atomicity tests (tester)
- Files: packages/ikeda-core/test/unit/reseed.test.ts,packages/ikeda-comms/test/unit/masking.test.ts,packages/ikeda-core/test/unit/resume.test.ts,packages/ikeda-core/test/unit/memory.test.ts,packages/ikeda-core/test/fixtures/sessions/

Effort: M
Implements: docs/design/context-discipline.md, "Tests implied"
Evidence: the pytest names present in the vitest output.

**Description**

Port `egg shared/egg_agent/tests/test_reseed.py`'s 12 tests keeping names; per-model threshold tests read the catalog through pi-ai's exported model registry so a catalog change fails loudly; masking fixtures are `AgentMessage[]` arrays under `test/fixtures/sessions/` with `usage` values crossing 25000, 50000, and 75000 and one that falls back below 25000 after a mask; resume fixtures are `state.json` plus a session file with a known leaf; the memory atomicity test uses an `fs` fake whose `write` throws after the first chunk and asserts the previous file bytes are unchanged and no `.tmp` remains after cleanup.

**Acceptance**

Every clause under Automated checks is one named test; the ported names are present.

### Task S-14-T-3: Sections 5 to 7 of context-discipline.md reconciled (documenter)
- Files: docs/design/context-discipline.md,CHANGELOG.md

Effort: S
Implements: docs/design/context-discipline.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Confirm the reason tokens, the threshold formula, the masking placeholder text, the `state.json` shape, and the failed-resume log entry names against the code; where the code differs, edit the doc and add a Discrepancies bullet; note that the executor-side wiring of reseed (kill and respawn from the root in the same mode), verified resume (`resume { verified }` entries), and masking lands in S-18 for v0 children and that S-34 (M4) adds the warm RPC child as an optimization.

**Acceptance**

The three sections quote the shipped names; the doc says which parts are wired in later slices.

## Slice S-15: Launcher, policy renderer, per-child config dir, in-child probes
- Depends on: S-9
- Satisfies: AC-18, AC-19

Milestone M1: `launchChild` starts a pi child whole inside srt (sandbox-runtime, `@anthropic-ai/sandbox-runtime`) with a run-owned config dir from a policy rendered by `renderRolePolicy`, `checkGuaranteeClasses` refuses what the host cannot supply, degradations are declared, and the five in-child probes pass in the `srt` project.

### PR
- Title: Launcher, srt policy renderer, per-child config dir, in-child probes

**Description**

This PR (pull request) builds the chosen spawner from decision 0015 as `packages/ikeda-sandbox/src/launcher/{render-srt,render-config-dir,launch,probe}.ts`, `packages/ikeda-core/src/policy/{render-role-policy,guarantees}.ts`, and `packages/ikeda-sandbox/src/guarantees/{host-capabilities,classes}.ts` per `docs/design/sandbox-and-brokers.md` ("The launcher", "srt policy rendering", "The per-child config dir", "Guarantee classes"): the argv and the from-scratch environment with the credential denylist, the `RolePolicy` type and its srt settings rendering (reviewer and producer profiles, the `denyRead` union plus `~/.ikeda/runs` with `allowRead` and `allowWrite` of the child's own scratch, session, and results dirs, the bare `127.0.0.2` alias since srt's config schema rejects `:port` suffixes), the three-file config dir with no `auth.json`, the fail-closed 20-second start with no unsandboxed fallback, `hostCapabilities()` probes, `checkGuaranteeClasses` refusals and `acceptDegradations`, and the S-8 sandbox-lib's mount pre-creation and `.mcp.json` repair before every spawn. A probe extension under `packages/ikeda-client/test/probe-extension.ts` runs the five in-child probes. RPC (remote procedure call) is pi's `--mode rpc` stdio protocol.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `render-srt.test.ts` and `render-role-policy.test.ts` (golden files for the reviewer and producer profiles under `test/fixtures/policy/`, the `denyRead` union is a superset of the agent-settings template at the sha recorded in `ports.json` for sandbox-lib (secure hash algorithm commit id), `allowLocalBinding` always false, no glob emitted on linux), `guarantees.test.ts` (a fake host without bwrap refuses a `blocked-before` filesystem class; `acceptDegradations` turns the refusal into a declared degradation), and `launch-env.test.ts` (the child env has no `*_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN`, and only the documented variables); the `srt` project runs `launcher.test.ts`, which launches a real pi child with the probe extension and asserts the five probes (extension list exactly ikeda-client, checkout write `EPERM`, only lane ports reachable, `~/.pi/agent/auth.json` unreadable, no `auth.json` in the config dir) and that a broken srt settings file yields no child; the `srt-smoke` job runs it on the slice PR.

**Manual verification**

- [ ] The human reviews the rendered `srt/<role>.json` for the reviewer and producer profiles (security-relevant PR, `docs/design/security-model.md` "What a reviewer of a security PR checks").

**Pre-merge steps**

- [ ] S-8 merged
- [ ] S-11 merged
- [ ] BL-3 resolved

**Post-merge steps**

(none)

### Task S-15-T-1: Renderers, launcher, host capabilities, guarantee check, and role policy (coder)
- Files: packages/ikeda-sandbox/src/launcher/render-srt.ts,packages/ikeda-sandbox/src/launcher/render-config-dir.ts,packages/ikeda-sandbox/src/launcher/launch.ts,packages/ikeda-sandbox/src/launcher/probe.ts,packages/ikeda-sandbox/src/guarantees/host-capabilities.ts,packages/ikeda-sandbox/src/guarantees/classes.ts,packages/ikeda-core/src/policy/render-role-policy.ts,packages/ikeda-core/src/policy/guarantees.ts,packages/ikeda-sandbox/src/policy/deny-read.ts

Effort: L
Implements: docs/design/sandbox-and-brokers.md, "The launcher"; docs/design/sandbox-and-brokers.md, "srt policy rendering"; docs/design/sandbox-and-brokers.md, "Guarantee classes"
Evidence: the golden policy files; the `srt` project output from the author's machine with the five probe results; the child env dump from the launcher test.

**Description**

`render-role-policy.ts`: `renderRolePolicy(roleSpec, run): { srt, lanes, tools, degradations }` producing the `RolePolicy` from the doc's typescript block (filesystem, network lanes, tools, lanes, guarantees) with the reviewer profile (`checkoutWritable: false`, `allowWrite` = scratch, session dir, and `<run>/results/<role>-<n>/`) and the producer profile (worktree, scratch, session dir, results dir; `denyWrite` adds `<worktree>/.env` and `.git/hooks`); `deny-read.ts` is the union list with the decision 0011 header plus `~/.ikeda/runs` (so a child cannot read `tokens.json`, other roles' config dirs, `log.jsonl`, or `decisions/`), re-allowed for the child's own dirs through `allowRead`. `render-srt.ts`: `renderSrtSettings(policy, host): SrtSettings` emitting only `network.allowedDomains`, `deniedDomains`, `allowLocalBinding`, `filesystem.allowWrite`, `allowRead`, `denyRead`, `denyWrite`, plus `_notes`; always the bare `127.0.0.2` alias (no `:port` suffix; the lane's token check is the port boundary). `render-config-dir.ts`: `settings.json` (`packages: [], extensions: [], skills: [], prompts: [], themes: [], defaultProjectTrust: "never", compaction: { enabled: false }, sessionDir`), `models.json` (one provider entry per lane with `baseUrl` and the token as `apiKey`), `policy.json` (tools, output contract, verbs, masking plan, lane URLs). `launch.ts`: `launchChild({ runDir, role, plan, piBinary, srtBinary })` builds the argv from "The launcher" (`--mode rpc` or `--mode json` for one-shot roles), the environment from scratch (a minimal `PATH` of `/usr/bin:/bin:<gh shim dir>:<rg and fd dir>`, `HOME`, `LANG`, `TERM=dumb`, `CLAUDE_CODE_TMPDIR=<run>/scratch/<role>`, `PI_CODING_AGENT_DIR`, `PI_OFFLINE=1`, `IKEDA_RUN`, `IKEDA_ROLE`, `IKEDA_TOKEN` (the session token is deliberately not a credential), `IKEDA_COORD_URL`, `IKEDA_POLICY`, `GIT_INDEX_FILE` for reviewers), verifies `<pi> --version` equals `PI_VERSION` and the srt package.json version equals `SRT_VERSION`, runs `ensureMandatoryMountPoints` and `ensureParseableDenyFiles`, spawns, tees stderr to `stderr.log`, waits 20 seconds for the first `get_state` reply, and kills the tree on any failure with an `exit` reason; no fallback path exists. `probe.ts`: `probeChild(handle)` reads the probe result the child posts (v0: written to `<run>/results/<role>/probe.json`) and refuses to prompt on failure. `host-capabilities.ts`: `hostCapabilities()` probes bwrap, socat, rg, fd, sandbox-exec, the userns sysctl, the srt package.json version, `127.0.0.2` binding, and a minimal child start, cached per srt version (no two-port probe: a `:port` suffix fails at config load, not at request time). `guarantees.ts` and `classes.ts`: `checkGuaranteeClasses(roleSpec, caps): Refusal | null` and `classFor(resource, mechanism)` from the mechanism-to-class table, with `acceptDegradations` producing the summary shape.

**Acceptance**

The unit goldens match; the `srt` launcher test passes on the author's linux machine with all five probes; a child never starts when srt init fails; the child env dump contains no credential variable.

### Task S-15-T-2: The probe extension, renderer goldens, refusal tests, and the srt launcher test (tester)
- Files: packages/ikeda-client/test/probe-extension.ts,packages/ikeda-sandbox/test/unit/render-srt.test.ts,packages/ikeda-core/test/unit/render-role-policy.test.ts,packages/ikeda-core/test/unit/guarantees.test.ts,packages/ikeda-sandbox/test/unit/launch-env.test.ts,packages/ikeda-sandbox/test/srt/launcher.test.ts,packages/ikeda-sandbox/test/fixtures/policy/

Effort: M
Implements: docs/design/sandbox-and-brokers.md, "The per-child config dir"; docs/engineering/testing.md, "policy: a probe inside a real pi session"
Evidence: test output from the `unit` and `srt` projects.

**Description**

`probe-extension.ts` hooks `before_agent_start`, collects the loaded tool list and its `sourceInfo.path` values, tries the checkout write, fetches each lane URL and one unheld port and `https://api.anthropic.com/`, reads `~/.pi/agent/auth.json`, `~/.ssh`, `~/.aws`, checks `PI_CODING_AGENT_DIR/auth.json`, tries to read `<run>/tokens.json` (expects failure), writes `$PROBE_OUT`, and exits before any model call; the golden tests compare rendered JSON with the fixture files; the refusal tests use a fake `HostCapabilities` object; the launcher test needs `hasSrt()` and `hasPi()` and is skipped with a reason otherwise.

**Acceptance**

Each of the five probes is one `it`; the goldens fail on any policy change (the human re-approves the golden in the PR); the refusal test names the resource and classes.

### Task S-15-T-3: Launcher and config-dir sections reconciled; 0015 referenced (documenter)
- Files: docs/design/sandbox-and-brokers.md,docs/design/architecture.md,docs/design/decisions/0015-spawner.md,CHANGELOG.md

Effort: S
Implements: docs/design/sandbox-and-brokers.md, "Discrepancies"; docs/design/architecture.md, "Run dir layout"
Evidence: the doc diff.

**Description**

Confirm the argv, the environment list, the config-dir files, and the probe list against the code; add `policy.json`, `scratch/`, `tokens.json`, and `stderr.log` to `architecture.md` "Run dir layout" as the sandbox doc's Discrepancies asks; reference 0015's chosen option in "The launcher"; resolve the "unverified" note about pi writing under the config dir at startup with what the stderr capture showed.

**Acceptance**

The run dir layout lists the four added entries; the config-dir "unverified" note is resolved.

## Slice S-16: ikeda-client v0: root injection, submit_result, compaction cancel, masking, tool guard
- Depends on: S-15
- Satisfies: AC-23, AC-17

Milestone M1: the child-side extension loads only with the launcher's environment, injects the protected root as the system prompt, registers `submit_result` with the role's output contract as its schema and the v0 file transport, cancels pi's compaction, applies the masking plan, and blocks tools outside the role's allowlist.

### PR
- Title: ikeda-client v0: root, submit_result, compaction, masking, tool guard

**Description**

This PR (pull request) fills `packages/ikeda-client/extensions/ikeda-client.ts` and `packages/ikeda-client/src/{env,root,submit-result,compaction,masking,tool-guard,results-writer}.ts` per `docs/design/packages.md` ("ikeda-client") and `docs/design/context-discipline.md` ("The pi mapping"): read `IKEDA_RUN`, `IKEDA_ROLE`, `IKEDA_TOKEN`, `IKEDA_COORD_URL`, `IKEDA_POLICY` and refuse to load without them; `before_agent_start` returns `{ systemPrompt }` from the root bytes in the run dir; `submit_result` validates the payload against the contract in `policy.json` and, in v0, writes it to `<run>/results/<role>-<n>/<seq>.json` (the one run-dir path the policy allows), the transport the coordination service replaces in S-30; `session_before_compact` returns `{ cancel: true }` for `threshold` and `overflow`; the `context` event applies the masking plan and appends `ikeda.mask` entries; `tool_call` blocks anything outside the allowlist; `agent_end` writes the terminal state. Only ikeda-comms and pi types are imported.

### Validation

**Automated checks**

`npm run check` passes (the boundary check holds ikeda-client to ikeda-comms and pi types); the `plugin` project runs `packages/ikeda-client/test/plugin/client.test.ts` through the harness with the faux provider (loads with the five variables and refuses without them; registers exactly `submit_result` plus the read-only tools of the policy; a payload failing the contract is returned as a tool error and the faux model retries; a valid payload lands at `results/<role>/<seq>.json`; `session_before_compact` cancels for `threshold` and `overflow`; the `context` handler replaces masked tool results with the placeholder and appends `ikeda.mask`; a `tool_call` for `write` under a reader policy is blocked); the `rpc` project runs `packages/ikeda-client/test/rpc/child.test.ts` against a real child launched by S-15's launcher (the root arrives as the system prompt, `submit_result` writes the file, `agent_end` is observed).

**Manual verification**

(none)

**Pre-merge steps**

- [ ] S-14 merged

**Post-merge steps**

(none)

### Task S-16-T-1: The extension entry and its seven modules (coder)
- Files: packages/ikeda-client/extensions/ikeda-client.ts,packages/ikeda-client/src/env.ts,packages/ikeda-client/src/root.ts,packages/ikeda-client/src/submit-result.ts,packages/ikeda-client/src/compaction.ts,packages/ikeda-client/src/masking.ts,packages/ikeda-client/src/tool-guard.ts,packages/ikeda-client/src/results-writer.ts

Effort: M
Implements: docs/design/packages.md, "ikeda-client"; docs/design/context-discipline.md, "The pi mapping"; docs/design/architecture.md, "Data flow"
Evidence: `plugin` and `rpc` project output; the results file from the rpc test.

**Description**

`env.ts`: `readChildEnv(env): ChildEnv` throws `code: "ikeda_env"` naming the missing variable; `policy.json` is read once and validated against a `ChildPolicy` typebox schema (tools, `outputContract`, verbs, `maskingPlan`, lane URLs, `rootPath`). `root.ts`: `before_agent_start` handler returning `{ systemPrompt: rootBytes }` read from `rootPath`. `submit-result.ts`: `pi.registerTool({ name: "submit_result", parameters: policy.outputContract, execute })` where `execute` runs `validate` from ikeda-comms and throws the schema error as the tool error (pi requires thrown errors), otherwise calls `results-writer.ts`'s `writeResult(runDir, role, seq, payload)` (atomic write of `<seq>.json`, `seq` from a per-session counter) and returns `{ stored_at }`; the payload is also validated against `FindingsPayload` when the contract is the finding schema. `compaction.ts`: `session_before_compact` returns `{ cancel: true }` for reasons `threshold` and `overflow` (defense in depth; the config dir sets `compaction.enabled: false`). `masking.ts`: on `context`, recompute the plan with `maskingPlan` from ikeda-comms over the event's `messages` (a pure function over `AgentMessage[]`, steps over the high-water mark, fired steps carried in `policy.maskingPlan`), replace each masked tool result's content with the placeholder, and `pi.appendEntry("ikeda.mask", { boundary })`; the executor recomputes the same plan from `get_entries` (S-18). `tool-guard.ts`: `tool_call` returns `{ block: true, reason }` for a tool not in `policy.tools` plus `submit_result`. `agent_end`: write `<run>/results/<role>/state.json` with the terminal state. The entry file default-exports the factory that wires these; no top-level `await`.

**Acceptance**

The Automated checks list passes; the extension refuses to load without any one of the five variables; `grep` shows no import outside `@ikeda/ikeda-comms`, `@earendil-works/pi-coding-agent`, and `node:` in `packages/ikeda-client/src`.

### Task S-16-T-2: Plugin tests with the faux provider and the rpc test with a real child (tester)
- Files: packages/ikeda-client/test/plugin/client.test.ts,packages/ikeda-client/test/rpc/child.test.ts,packages/ikeda-core/test/harness.ts,packages/ikeda-client/test/fixtures/policy/

Effort: M
Implements: docs/engineering/testing.md, "plugin: an extension under createAgentSession with the faux provider"; docs/engineering/testing.md, "rpc: a real child through pi's RpcClient"
Evidence: test names in the `plugin` and `rpc` output.

**Description**

Extend `harness.ts` with `createPluginHarness({ extensionFactories, settings, env })` per `docs/engineering/testing.md` (register faux, in-memory session and settings, a resource loader with the factory; the faux-model wiring question from "Open until milestone 0" is settled here and recorded), and with `launchTestChild(policyFixture)` wrapping S-15's launcher for the `rpc` project; fixture policies under `test/fixtures/policy/` for a reader role and a producer role; the plugin test scripts `fauxToolCall("submit_result", badPayload)` then a good one and asserts the error text and the file; the rpc test prompts once and asserts the system prompt equals the root fixture bytes.

**Acceptance**

Every clause under Automated checks is one named test; the harness question is struck from `docs/engineering/README.md` "Open until milestone 0" by the documenter.

### Task S-16-T-3: packages.md ikeda-client and the pi mapping reconciled (documenter)
- Files: docs/design/packages.md,docs/design/context-discipline.md,docs/engineering/README.md,docs/engineering/testing.md,CHANGELOG.md

Effort: S
Implements: docs/design/packages.md, "ikeda-client"; docs/design/context-discipline.md, "The pi mapping"
Evidence: the doc diff.

**Description**

Confirm the tool list, the events, the v0 transport, and the `ChildPolicy` fields in `packages.md`; confirm in `context-discipline.md` and the boundary table that `maskingPlan` lives in ikeda-comms as a pure function over `AgentMessage[]`; strike the faux-model harness item and the "how the policy probe reads the loaded extension list" item from `docs/engineering/README.md`; update the plugin skeleton in `testing.md` to the shipped harness signature.

**Acceptance**

`packages.md` "ikeda-client" matches the registered tools and events; two "open until milestone 0" items are struck.

## Slice S-17: Model lane (or the declared-degradation route) with ledger and ceilings
- Depends on: S-10
- Satisfies: AC-20

Milestone M1: children reach their provider only through the model lane on the `127.0.0.2` alias (the child's `models.json` routes the `openrouter` provider through the lane; openrouter at `https://openrouter.ai/api/v1` is the one v0 upstream and anthropic direct stays as configuration) with the credential injected outside the sandbox, usage parsed and priced with `calculateCost`, per-run and per-role ceilings refusing with one call of overshoot, and every call in `ledger.jsonl`; or, if BL-2 chose the fallback route, the key sits in the child with egress allowlisted to the provider host and the degradation is declared.

### PR
- Title: Model lane: streaming proxy, credential injection, ledger, ceilings

**Description**

This PR (pull request; API is application programming interface) implements `packages/ikeda-sandbox/src/broker/{broker,lane-model,usage-parsers,ledger,ceilings}.ts` per `docs/design/sandbox-and-brokers.md` ("The model lane") and `docs/design/observability-and-cost.md` ("The ledger", "Ceilings"): `createBroker` with a listener per lane on `127.0.0.1:0` and `127.0.0.2` at the same port; per request a constant-time token check, the model id checked against the role's providers, the body buffered (32 MiB) and `toolsCount` and `toolChoice` recorded, the ceiling check on spend so far with a `402 ikeda_ceiling` refusal, the credential header replaced from `IKEDA_MODEL_API_KEY` (the one openrouter key; per-provider `<PROVIDER>_API_KEY` or the parent's `auth.json` API key when a plan configures anthropic direct), the SSE (server-sent events) stream piped back byte for byte, usage parsed per api family with any field pi-ai does not read flagged `unverified`, `calculateCost` from pi-ai, and a fsynced `LedgerEntry` per call. `degraded-route.ts` is the fallback module: the real key in `models.json`, the provider host in the srt (sandbox-runtime) allowlist, and the degradation record; only one of the two is wired per the BL-2 resolution and both are tested.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `lane-model.test.ts` with a fake upstream (streaming passthrough byte for byte, `x-api-key` and `Authorization` header replacement, a wrong token gets 403 before any upstream call, a model outside the role policy gets 400, `toolsCount` and `toolChoice` recorded, usage parsed for the openrouter openai-completions fixtures and the anthropic-messages fixtures equal to pi-ai's parse of the same bytes), `ceilings.test.ts` (spend at the ceiling refuses; one micro-dollar below allows; the allowed call may overshoot and the next refuses; role and run independently; resume rebuilds spend from the ledger; the preflight refuses a roster whose ceilings sum past the run ceiling), `ledger.test.ts` (fixed clock gives identical bytes across two runs, `seq` gapless, fsync observed before the response is released, refused calls produce entries), `cost-golden.test.ts` (each catalog row in the observability doc's table against a fixed `Usage`), and `degraded-route.test.ts` (the degradation record shape and the allowlist entry); the `srt` project runs `lane-under-srt.test.ts` (a child under the lane cannot read any key file and its second call after a `402` is not forwarded).

**Manual verification**

- [ ] The human reviews the lane's header handling and the credential source order (security-relevant PR).

**Pre-merge steps**

- [ ] S-15 merged
- [ ] BL-2 resolved

**Post-merge steps**

(none)

### Task S-17-T-1: Broker, model lane, usage parsers, ledger, ceilings, and the fallback module (coder)
- Files: packages/ikeda-sandbox/src/broker/broker.ts,packages/ikeda-sandbox/src/broker/lane-model.ts,packages/ikeda-sandbox/src/broker/usage-parsers.ts,packages/ikeda-sandbox/src/broker/ledger.ts,packages/ikeda-sandbox/src/broker/ceilings.ts,packages/ikeda-sandbox/src/broker/degraded-route.ts,packages/ikeda-sandbox/src/index.ts

Effort: L
Implements: docs/design/sandbox-and-brokers.md, "The model lane"; docs/design/observability-and-cost.md, "The ledger"; docs/design/observability-and-cost.md, "Ceilings"
Evidence: `unit` and `srt` output; a redacted ledger from a real call in the PR body.

**Description**

`broker.ts`: `createBroker({ tokens, config, auditAppend, clock, fs })` returning `{ startLane(kind, options): { port }, stop() }`, the alias listener pattern, `MAX_IN_FLIGHT = 32`, `REQUEST_TIMEOUT_MS = 120000`, 503 and 504, and one audit line per decision appended to `<run>/audit.jsonl` (never the run log). `lane-model.ts`: openrouter (`https://openrouter.ai/api/v1`, pi's native `openrouter` provider, openai-completions shape) as the one v0 upstream, with anthropic direct (`https://api.anthropic.com`) supported as configuration and any other provider's host taken from pi-ai's catalog, the request pipeline in the doc's order (authenticate, model check, buffer body and record `toolsCount`, `toolChoice`, endpoint, ceiling check, inject and forward, stream back, parse usage, price, append ledger). `usage-parsers.ts`: `parseAnthropicMessages(events)` reading `message_start` and `message_delta` (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `cache_creation.ephemeral_1h_input_tokens`) and `parseOpenAiCompletions(chunks)` (`prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens` else `prompt_cache_hit_tokens`, `prompt_tokens_details.cache_write_tokens`), each returning pi-ai's `Usage` plus `unverifiedFields: string[]`. `ledger.ts`: the `LedgerEntry` type from the observability doc, one writer, append then fsync then release, `seq` from the file on open. `ceilings.ts`: `checkCeiling({ spentRun, spentRole, runCeiling, roleCeiling, estimate })` returning `{ decision, projected }`, `preflight(roster, runCeiling)`, and `rebuildSpend(ledgerPath)`. `degraded-route.ts`: `renderDegradedRoute(policy, key)` returning the `models.json` with the real key, the allowlist host, and the `degradations` entry `{ resource: "credentials", required: "blocked-before", available: "advisory", mechanism: "model-key-in-child" }`.

**Acceptance**

The Automated checks list passes; a request body is forwarded unmodified (byte compare in the fake-upstream test); every literal price is absent from `packages/ikeda-sandbox/src` (`grep -n "0\.08\|0\.18\|0\.016"` finds nothing outside tests); the `402` body is `{ error: "ceiling", scope, spent, ceiling }`; the lane only writes the ledger, and the executor appends the `ceiling` run-log entry when it sees the refusal event.

### Task S-17-T-2: Fake-upstream tests, ceiling boundaries, ledger determinism, and the srt key test (tester)
- Files: packages/ikeda-sandbox/test/unit/lane-model.test.ts,packages/ikeda-sandbox/test/unit/ceilings.test.ts,packages/ikeda-sandbox/test/unit/ledger.test.ts,packages/ikeda-sandbox/test/unit/cost-golden.test.ts,packages/ikeda-sandbox/test/unit/degraded-route.test.ts,packages/ikeda-sandbox/test/srt/lane-under-srt.test.ts,packages/ikeda-sandbox/test/fixtures/upstream/

Effort: M
Implements: docs/design/observability-and-cost.md, "Tests"
Evidence: test names in the output.

**Description**

The fake upstream is a `node:http` server that replays recorded SSE fixtures under `test/fixtures/upstream/{openrouter,anthropic}/` (from S-10's captures, keys redacted) and records the headers it received; the ceiling tests drive `checkCeiling` and the lane with a scripted ledger; the ledger test injects a clock and an `fs` fake; the golden test uses pi-ai's `calculateCost` with the catalog rows named in the observability doc's table; the srt test launches a child through the lane with a decoy key file in the home dir listed in `denyRead` and asserts `readFile` fails and that after a forced `402` the fake upstream received no second request.

**Acceptance**

Every clause under Automated checks is one named test; the golden test's comment names the doc table row per case.

### Task S-17-T-3: Model lane and ledger sections reconciled; 0014 referenced (documenter)
- Files: docs/design/sandbox-and-brokers.md,docs/design/observability-and-cost.md,docs/design/decisions/0014-child-model-credential.md,CHANGELOG.md

Effort: S
Implements: docs/design/sandbox-and-brokers.md, "The model lane"; docs/design/observability-and-cost.md, "The ledger"
Evidence: the doc diff.

**Description**

Mark which route shipped (lane or fallback) in both sections and in 0014's Consequences, state openrouter as the one v0 upstream with anthropic direct as configuration, resolve the "unverified" notes on deepseek's cache field through openrouter and pi's retry of a `402` with what the fixtures and the srt test showed, and reconcile the `LedgerEntry` fields with `ledger.ts`.

**Acceptance**

Both sections state the shipped route; the two "unverified" notes are resolved or restated with the reason they remain.

## Slice S-18: Executor core: run dir, spawn contract wiring, one-shot RPC spawns, event loop, ikeda run/status
- Depends on: S-16
- Satisfies: AC-17, AC-25, AC-28

Milestone M1: `createRun`, `resumeRun`, `Run.step`, `Run.status`, the run dir with `run.json` and the lock, the pure `spawn` plan with its recorded hashes, `launch` returning a `ChildHandle` that wraps one RPC-driven spawn (remote procedure call, pi's `--mode rpc`) from launch to `agent_end` and is dropped afterwards, and `ikeda run` and `ikeda status` exist; this is the executor half of the v0 acceptance test and the recording half of replay.

### PR
- Title: Executor core: run dir, spawn plan, one-shot launch, run/status

**Description**

This PR (pull request; srt is sandbox-runtime, `@anthropic-ai/sandbox-runtime`; CLI is command-line interface) implements `packages/ikeda-core/src/run/{create,resume,step,status,lock}.ts` and `src/spawn/{plan,launch,child-handle}.ts` per `docs/design/architecture.md` ("Data flow", "Run dir layout", "Failure model") and `docs/design/context-discipline.md` ("The spawn contract", "The reseed bound", "Verified resume"): `createRun` writes `~/.ikeda/runs/<run-id>/run.json`, takes the `proper-lockfile` lock, appends `run.start`; `spawn(roleSpec, runState, event, memory): SpawnPlan` is pure and returns root bytes, envelope bytes, delta recipe, memory excerpt, evidence tail, tool set, model, policy, config dir contents, and `spawnHash`; `launch(plan)` writes the config dir, the srt file, and the memory excerpt, appends `spawn.plan` and `spawn.launch`, calls S-15's launcher, and wraps the streams in a `ChildHandle` (an `RpcClient` wrapper with `prompt`, `getEntries(since)` cursor, `waitForIdle`, `stop`; one handle per spawn, dropped at `agent_end` or exit, no live handle kept between events) that streams `child.event` references into the log; `Run.step()` processes the next event; `Run.status()` reads without a lock; `ikeda run <swarm> [--checkout]` and `ikeda status <run>` are wired in `cli.ts`. The slice also wires reseed, verified resume, and the masking plan for every spawn (T-4: each event spawns a fresh process that resumes the role's session file when the checks pass and reseeds from the root otherwise, with `ikeda evict` and `ikeda resume` in the CLI), the role budgets beyond USD and the per-run child caps with shedding and projected-spend refusal (T-5), and tests crash-resume from the log (T-6); the warm RPC child (process kept alive between events, `follow_up` and `steer`) is S-34 in M4. It follows OQ-1's resolution (the deterministic executor) and OQ-3's (one-shot per event with verified session resume).

### Validation

**Automated checks**

`npm run check` passes; the `plugin` project runs `packages/ikeda-core/test/plugin/executor.test.ts` with a fake `ChildHandle` (a run is created with `run.json`, the lock, and `run.start`; a spawn plan's four input hashes and `spawnHash` are logged; two `spawn` calls from shuffled inputs give equal `spawnHash`; `step` records `child.event` references and never bodies; a second executor on the same run dir fails on the lock; `status` works without the lock); the `rpc` project runs `packages/ikeda-core/test/rpc/launch.test.ts` (a real child through `launch`, `get_entries` cursor advances, `agent_end` observed, `spawn.launch` names the session file).

**Manual verification**

- [ ] `ikeda run review --checkout <this repo>` with a fixture swarm of one faux-model role creates a run dir with the layout in `architecture.md`; `ikeda status <run>` prints it.

**Pre-merge steps**

- [ ] S-12 merged
- [ ] S-14 merged
- [ ] human confirms OQ-1 default

**Post-merge steps**

(none)

### Task S-18-T-1: run/, spawn/, and the CLI subcommands (coder)
- Files: packages/ikeda-core/src/run/create.ts,packages/ikeda-core/src/run/resume.ts,packages/ikeda-core/src/run/step.ts,packages/ikeda-core/src/run/status.ts,packages/ikeda-core/src/run/lock.ts,packages/ikeda-core/src/spawn/plan.ts,packages/ikeda-core/src/spawn/launch.ts,packages/ikeda-core/src/spawn/child-handle.ts,packages/ikeda-core/src/cli.ts

Effort: L
Implements: docs/design/architecture.md, "Data flow"; docs/design/context-discipline.md, "The spawn contract"; docs/design/architecture.md, "Run dir layout"
Evidence: `plugin` and `rpc` output; a run dir listing from the manual step.

**Description**

`create.ts`: `createRun({ swarm, checkout, options, clock, ids })` mints `<utc>-<8 hex>` from the injected `ids`, creates the dir with mode 0700, writes `run.json` (run id, swarm hash, role spec hashes, checkout and base ref, model plan, ceilings, executor, pi, and srt versions, status), takes the lock through `lock.ts` (`proper-lockfile`), opens the log, appends `clock` then `run.start`. `plan.ts`: `spawn(roleSpec, runState, event, memory): SpawnPlan` composing S-13's root and envelope, S-14's memory excerpt, S-22's evidence tail hook (empty until S-22), `toolSet` sorted, `policy` from `renderRolePolicy`, `configDir` from `renderChildConfigDir`, and `spawnHash = sha256(sha256(roleSpec) + sha256(runState) + sha256(event) + sha256(memory))`. `launch.ts`: writes the config dir, `srt/<role>.json`, the memory excerpt, and `agent/<role>/policy.json`, appends `spawn.plan` and `effect.intent {spawn}`, calls `launchChild`, appends `spawn.launch` and `effect.result`, and returns the handle. `child-handle.ts`: wraps `RpcClient` (constructed over the launcher's streams), keeps the `get_entries since` cursor, and for every event appends `child.event { session_file, leaf_id, entry_ids, event }`. `step.ts`: `Run.step()` pops the next event (a `submit_result` file appearing in v0, `agent_end`, an exit), records it, and hands it to the swarm module's handler; `resume.ts`: `resumeRun(runDir)` reduces the log, re-takes the lock, and continues at `last seq + 1`; `status.ts`: read-only. `cli.ts`: `run` and `status`.

**Acceptance**

The Automated checks list passes; `run.json` carries every field the doc lists; the log after one spawn contains `spawn.plan`, `effect.intent`, `spawn.launch`, `effect.result` in that order; no `Date.now()` outside `clock` entries.

### Task S-18-T-2: Executor plugin tests with a fake handle and the rpc launch test (tester)
- Files: packages/ikeda-core/test/plugin/executor.test.ts,packages/ikeda-core/test/rpc/launch.test.ts,packages/ikeda-core/test/fixtures/swarms/one-role.ts,packages/ikeda-core/test/harness.ts

Effort: M
Implements: docs/design/packages.md, "ikeda-core"; docs/engineering/testing.md, "Determinism rules"
Evidence: test names in the output.

**Description**

`FakeChildHandle` in `harness.ts` scripts events and `get_entries` results; the fixture swarm has one reader role on the faux model; the executor tests cover the six clauses under Automated checks and assert the log's entry kinds by sequence; the rpc test uses `launchTestChild` from S-16 through `launch`.

**Acceptance**

Every clause is one named test; a second `createRun` on the same dir throws with `code: "locked"`.

### Task S-18-T-3: architecture.md data flow and packages.md ikeda-core reconciled (documenter)
- Files: docs/design/architecture.md,docs/design/packages.md,docs/design/decisions/0012-control-plane-ownership.md,CHANGELOG.md

Effort: S
Implements: docs/design/architecture.md, "Data flow"; docs/design/packages.md, "ikeda-core"
Evidence: the doc diff.

**Description**

Confirm the data flow's entry order, the `SpawnPlan` fields, the `ChildHandle` methods (one handle per spawn), the reseed, resume, evict, mask, shed, and `executor.event` entries, the budget fields, and the CLI subcommands that now work (`run`, `status`, `doctor`, `resume`, `evict`; `attach`, `steer`, `replay`, `eval`, `mcp` print "not yet"); record the human's OQ-1 and OQ-3 resolutions in decisions 0012 and 0016 (status and date); update `packages.md` "ikeda-core" if a module name moved.

**Acceptance**

`architecture.md` "Data flow" matches the log entry order the test asserts; 0012 and 0016 record the resolutions.

### Task S-18-T-4: Reseed, verified resume, and the masking plan wired for every spawn (coder)
- Files: packages/ikeda-core/src/spawn/lifecycle.ts,packages/ikeda-core/src/spawn/evict.ts,packages/ikeda-core/src/run/resume.ts,packages/ikeda-core/src/run/step.ts,packages/ikeda-core/src/spawn/child-handle.ts,packages/ikeda-core/src/context/session-state.ts,packages/ikeda-core/src/cli.ts,packages/ikeda-core/test/plugin/lifecycle-v0.test.ts

Effort: M
Implements: docs/design/context-discipline.md, "The reseed bound"; docs/design/context-discipline.md, "Verified resume"; docs/design/context-discipline.md, "The pi mapping"
Evidence: `plugin` test names; a log excerpt showing `reseed`, `resume { verified }`, and `mask` entries from the fixture run.

**Description**

`lifecycle.ts` exports `prepareSpawn(run, role, event): SpawnMode`: before every spawn of a role that has a recorded session (`<run>/sessions/<role>/state.json`) the executor reads occupancy from the record, computes the threshold with S-14's `thresholdFor` and the model plan's `reseedCap`, and calls `decideSessionAction`; on `resume: true` the fresh process starts with `--session <file>` and the envelope for the event (a verdict, a NACK payload, notes, or a "continue") as its prompt, and before that prompt `verifyResume` runs over the `get_entries` result, the run log seq, the first call's usage, and the gap since the last call against the provider's cache TTL, appending `resume { role, verified }` and reseeding on failure; on `resume: false` it appends `reseed { role, reason }` and starts from the root (the `--mode json` spawn is only the recovery path after an abnormal exit, recorded as `child.exit`). No process is kept alive between events: the handle is dropped at `agent_end` and the record's `seq`, `leafId`, and `occupancy` are written by `session-state.ts` (`writeSessionState`: temp, fsync, rename). `resume.ts`: `resumeRun` reduces the log and re-takes the lock; the next spawn of each role goes through the same `prepareSpawn`. `evict.ts` exports `evict(runDir, role)` (delete the record, rename the session file to `<file>.evicted`, log `evict`) and `cli.ts` exposes `ikeda evict <run> <role>` and `ikeda resume <run>`. The executor recomputes `maskingPlan` (ikeda-comms) from `get_entries` over the high-water mark after every event, appends `mask { role, boundary }` for each newly fired step, and passes the fired steps back in the child's `policy.json` on the next spawn so the child never fires a step twice.

**Acceptance**

A fixture role crossing a `reseedCap` of 2000 tokens yields `reseed` with reason `at_or_above_threshold` and a new session file on its next spawn; a role below the threshold is respawned with `--session <file>` and its session grows by one turn without a new file; a tampered `leafId` on resume yields `resume { verified: false }` then `reseed`; a resume after a gap longer than the TTL with `cacheRead === 0` yields `resume { verified: true }`; `ikeda evict` then the next event yields a reseed with reason `no_warm_session`; a masking fixture whose occupancy falls back below a fired step appends one `mask` entry only.

### Task S-18-T-5: Role budgets beyond USD, per-run child caps, shedding with disclosure, projected-spend refusal (coder)
- Files: packages/ikeda-core/src/spawn/budgets.ts,packages/ikeda-core/src/spawn/plan.ts,packages/ikeda-core/src/run/step.ts,packages/ikeda-core/src/run/create.ts,packages/ikeda-core/test/plugin/budgets.test.ts

Effort: M
Implements: docs/design/roles-and-swarms.md, "Budgets"; docs/design/observability-and-cost.md, "Ceilings"
Evidence: `plugin` test names; a `shed` entry and a refused launch from the fixture run in the PR body.

**Description**

`budgets.ts` exports `roleBudget(roleSpec, tierDefaults): { turns, toolCalls, wallClockSeconds, usd }`, `checkRoleBudget(state, budget): Exhausted | null` counting turns from `get_entries`, tool calls from `tool_call` events, and wall clock from the injected clock, and `runCaps(swarmSpec): { maxChildren, maxConcurrent }`; the executor stops a child at exhaustion with `executor.event { name: "budget_exhausted", data: { role, instance, dimension } }` and treats the stop as a normal `agent_end` with `stopReason: "budget"`. `create.ts` runs the projected-spend preflight over the roster (`preflight` from S-17's ceilings with the tier estimate) and refuses to launch with `code: "projected_overshoot"` before any spawn when the projection exceeds the run ceiling. Mid-run, when `projected` overshoots, `step.ts` sheds only not-yet-spawned roster entries in `shedRanking` order, appending `shed { role, reason, disclosure }` whose disclosure text the summary and the render recap carry; `maxChildren` and `maxConcurrent` bound spawns per run and in flight.

**Acceptance**

A role at its turn cap stops with the `budget_exhausted` event and the run continues; a roster whose projection exceeds the ceiling never spawns and the CLI exits naming `projected_overshoot`; a mid-run overshoot sheds the lowest-ranked unspawned lens with a `shed` entry and the recap names it; `maxConcurrent: 2` keeps two children in flight in the fake-handle test.

### Task S-18-T-6: Executor crash and resume from the log (tester)
- Files: packages/ikeda-core/test/plugin/crash-resume.test.ts,packages/ikeda-core/test/rpc/crash-resume.test.ts,packages/ikeda-core/test/harness.ts

Effort: M
Implements: docs/design/architecture.md, "Failure model"; docs/design/protocol.md, "Run log format and replay"
Evidence: test names in the output; the two log excerpts (before the kill, after the resume) in the PR body.

**Description**

The `plugin` test drives the executor with the fake handle, throws after `effect.intent {spawn}` and before `effect.result`, then calls `resumeRun` on the same dir: the log is reduced, the lock re-taken, the dangling intent reconciled (a `spawn.launch` without `effect.result` is closed with `effect.result { outcome: "unknown" }` and respawned), and the run continues at `last seq + 1` with no second `run.start`. The `rpc` test starts the executor as a child process of the test over a real faux-model child, sends `SIGKILL` between two spawns, confirms the orphaned pi child is killed through the pid recorded in `spawn.launch`, resumes, and asserts the replay hash of the completed run equals a run without the crash.

**Acceptance**

Both tests are named for the failure they simulate; the resumed log has exactly one `run.start`; the orphaned child pid is gone; the replay hashes are equal.

## Slice S-19: Review plane stages part 1: stage, route, config loaders (modeled on actions)
- Depends on: S-11
- Satisfies: AC-21

Milestone M1: `stage` and `route` exist as pure functions over modules written from the spec and modeled on the actions ones (diff, provenance, router, routing-config, glob-match, budgets), with tests modeled on theirs and every module recorded in `ports.json`, and the consumer config loaders read `.ikeda/review/` or `.github/aw/review/`.

### PR
- Title: Review plane part 1: stage, route, config loaders, ported modules

**Description**

This PR (pull request) writes `packages/ikeda-review/src/lib/{diff,provenance,router,routing-config,glob-match,budgets}.ts` from the spec in `docs/design/review-plane.md`, modeled on `actions workflows/review/lib/` modules of the same names (a `modeled on` header each and a `ports.json` entry; no code copied), shaped for a local unified diff, and implements `packages/ikeda-review/src/stages/{stage,route}.ts` and `src/config/{routing,payloads,review-md}.ts` per `docs/design/review-plane.md` ("stage", "route", "Consumer config"): `stage` runs `git diff -U0 -M <base>...<head>` and `git log` through an injected git wrapper, strips generated files by `.gitattributes`, computes the provenance map, loads prior findings and dispositions from `priorRun`, and writes `<run>/stage/`; `route` calls the ported router with the `ROUTING` grammar unchanged, the always-on and enableable lists, tier budgets, shed ranking, and the direction-dependent tier resolved to the higher candidate.

### Validation

**Automated checks**

`npm run check` passes (`check:ports` covers the six new headers); the `unit` project runs the tests modeled on the actions ones (`diff.test.ts`, `provenance.test.ts`, `router.test.ts` and its siblings, one case per behavior the spec names, so the counts are compared to the actions counts of 21, 47, and 65 as a coverage check), plus `stage.test.ts` over fixture repos under `test/fixtures/repos/` (a three-file diff, a rename, a generated file stripped, a prior run with dispositions) and `route.test.ts` (the worked example's `ROUTING` yields correctness-reviewer, skill-auditor, security-auth, test-adequacy at tier medium; shed ranking; the misrouted floor; `.ikeda/review/` wins over `.github/aw/review/` and the label records which).

**Manual verification**

(none)

**Pre-merge steps**

- [ ] S-8 merged

**Post-merge steps**

(none)

### Task S-19-T-1: The six modules from the spec, stage, route, and the config loaders (coder)
- Files: packages/ikeda-review/src/lib/,packages/ikeda-review/src/stages/stage.ts,packages/ikeda-review/src/stages/route.ts,packages/ikeda-review/src/config/routing.ts,packages/ikeda-review/src/config/payloads.ts,packages/ikeda-review/src/config/review-md.ts,packages/ikeda-review/src/index.ts,ports.json

Effort: M
Implements: docs/design/review-plane.md, "stage"; docs/design/review-plane.md, "route"; docs/design/review-plane.md, "Consumer config"
Evidence: `npx vitest run --project unit packages/ikeda-review` output with the per-module test counts next to the actions counts.

**Description**

Write `diff.ts`, `provenance.ts`, `router.ts`, `routing-config.ts`, `glob-match.ts`, `budgets.ts` (and `dispatch-roster.ts` for `DEFAULT_FINDERS` and `SHED_RANKING`, `investigation-cap.ts` for the caps) from the review-plane spec with `// modeled on Khan/actions workflows/review/lib/<file>@<sha>; written from the spec, no code copied` headers, `.ts` import specifiers, and one `ports.json` entry each. `stage.ts`: `stage({ checkout, range, priorRun?, git }): StagedDiff` where `git` is an injected `(args) => Promise<string>`; use `splitUnifiedDiff`, `computeChangedLines`, `parseGitattributesGenerated`, `stripDiffFiles`, `annotateDiffLineNumbers`, `computeDiffProvenance`; `rangeHash` is sha256 over the stripped diff plus the commit list; `PriorFindings` from `priorRun/results/**` and disposition entries in `priorRun/log.jsonl`. `route.ts`: `route(staged, config): RoutingResult & { roster, shed, tierResolvedBy }` over the ported `route`, `DEFAULT_TIER_BUDGETS`, `SHED_RANKING`, `computeRoster`, `capsFromRunBudget`, and `DEFAULT_MISROUTED_FLOOR_TIER`. `config/routing.ts`: `loadConsumerConfig(checkout, atRef)` reading `.ikeda/review/` then `.github/aw/review/` (`ROUTING`, `risk-classification.md`, `ci-tooling.md`, `skills.md`, `lenses/<lens>.md`, `config.md` warned and ignored) at the base commit; `payloads.ts` and `review-md.ts` per the doc.

**Acceptance**

The module tests pass; `stage` over the fixture repos produces the expected `StagedDiff` fields; `route` reproduces the worked example; `check:ports` passes.

### Task S-19-T-2: Module tests modeled on the actions ones and stage/route fixture tests (tester)
- Files: packages/ikeda-review/test/unit/lib/,packages/ikeda-review/test/unit/stage.test.ts,packages/ikeda-review/test/unit/route.test.ts,packages/ikeda-review/test/fixtures/repos/

Effort: M
Implements: docs/design/review-plane.md, "Tests"; docs/engineering/testing.md, "Coverage, naming, and tests modeled on external ones"
Evidence: the per-module test counts in the output next to the actions counts (21, 47, 65 and siblings).

**Description**

Write the module tests under `test/unit/lib/` modeled on the actions tests (the same behaviors as sentence titles, no test bodies copied); fixture repos are created by a helper that runs `git init`, commits files, and returns the base and head SHAs (secure hash algorithm commit ids), so no binary git objects are committed; the stage tests inject the real `git` through the wrapper.

**Acceptance**

The counts are at or above the review-plane doc's "Tests" section per module; the four stage fixtures and the four route clauses are named tests.

### Task S-19-T-3: stage and route sections reconciled (documenter)
- Files: docs/design/review-plane.md,docs/design/packages.md,CHANGELOG.md

Effort: S
Implements: docs/design/review-plane.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Confirm the `StagedDiff` and `RoutingResult` fields, the modeled-on list in `packages.md` "ikeda-review" (add `dispatch-roster.ts` and `investigation-cap.ts` if written here), the config precedence, and the `tierResolvedBy` label; add a Discrepancies bullet for anything that moved.

**Acceptance**

`packages.md`'s modeled-on list equals the ikeda-review entries in `ports.json`; the two stage sections match the signatures.

## Slice S-20: Review plane stages part 2: dispatch and validate
- Depends on: S-19
- Satisfies: AC-21

Milestone M1: `dispatch` and `validate` exist with injected `spawn`, `execute`, and `judge` functions over the `dispatch-roster` and `investigation-cap` modules written from the spec and modeled on the actions ones; S-54 adds dedupe, verdict, render, and the whole-plane test.

### PR
- Title: Review plane part 2: dispatch and validate

**Description**

This PR (pull request) writes `packages/ikeda-review/src/lib/{dispatch-roster,investigation-cap}.ts` from the spec (modeled on the actions modules of the same names, recorded in `ports.json`) and implements `packages/ikeda-review/src/stages/{dispatch,validate}.ts` per `docs/design/review-plane.md`: `dispatch(routing, evidence, spawn)` with per-lens tails, Delphi ordering, the first spawn alone then concurrency `min(roster, 4)`, map-reduce sharding by component, the investigation cap, and `Malformed` accounting; `validate(findings, staged.provenance, { execute, judge })` with the provenance gate first, execution first (`reproduced`, `not-reproduced` downgrades, `error` to the judge), then the three-state validator (`confirmed`, `plausible`, `refuted`); a blocking finding without a repro goes to the validator model and only a blank `failure_scenario` demotes it. No posting target exists.

### Validation

**Automated checks**

`npm run check` passes (`check:ports` covers the two new headers); the `unit` project runs `dispatch-roster.test.ts` and `investigation-cap.test.ts` modeled on the actions tests, `dispatch.test.ts` (first spawn alone, shard plan, wall-clock kill to `Malformed`, the investigation cap), and `validate.test.ts` (the gate before execution with `staged.provenance` passed in, each execution outcome, each judge state, a repro-less blocking finding routed to the judge and kept blocking when `confirmed`, a blank scenario demoted).

**Manual verification**

(none)

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-20-T-1: dispatch, validate, and the two modules from the spec (coder)
- Files: packages/ikeda-review/src/lib/,packages/ikeda-review/src/stages/dispatch.ts,packages/ikeda-review/src/stages/validate.ts,packages/ikeda-review/src/index.ts,ports.json

Effort: M
Implements: docs/design/review-plane.md, "dispatch"; docs/design/review-plane.md, "validate"
Evidence: `unit` output; the `ports.json` entries.

**Description**

`dispatch.ts`: `dispatch(routing, evidence, spawn: SpawnFn, options): Promise<RawResult[]>` builds one `SpawnPlan` request per lens (or per shard when the plan says `shard: { by: "component", maxFiles? }`, first two path segments or the consumer's `components` map), writes tails to `<run>/evidence/<pack-id>/tails/<lens>.md`, spawns the first alone and waits for `cacheWrite > 0` or 10 seconds, then the rest at `min(roster, 4)`, applies the investigation cap, kills at wall clock, and records `RawResult { lens, model, shard?, result: FindingsPayload | Malformed, usage, wallMs, toolCalls, stopReason }` (the model on the RESULT envelope, never inside a finding). `validate.ts`: `validate(findings, provenance: DiffProvenance, { execute, judge })` runs `applyProvenanceGate` first (`isAnchorInProvenance`, snap window 3, `artifact` anchors bypass), then `execute(repro, ctx) -> "reproduced" | "not-reproduced" | "error"` for findings with a repro, then `judge(finding, evidence)` for the rest including every blocking finding without a repro; output `Validated` with `validation { via, state, outcome?, confidenceAfter?, model? }`.

**Acceptance**

The Automated checks list passes; `grep -rn "pr comment\|pr review\|octokit\|api.github.com" packages/ikeda-review/src` returns nothing; `validate` has no access to git or the working tree beyond its arguments.

### Task S-20-T-2: Module and per-stage tests for dispatch and validate (tester)
- Files: packages/ikeda-review/test/unit/lib/,packages/ikeda-review/test/unit/dispatch.test.ts,packages/ikeda-review/test/unit/validate.test.ts,packages/ikeda-review/test/fixtures/plane/

Effort: S
Implements: docs/design/review-plane.md, "Tests"
Evidence: test names and counts in the output.

**Description**

The fake `SpawnFn` returns recorded raw results from `test/fixtures/plane/raw/`; `execute` and `judge` are scripted; the provenance-stability-under-snap property test uses a small deterministic generator seeded from the test name; the fixture directory is shared with S-54's whole-plane test.

**Acceptance**

The counts named under Automated checks match; the property test is present; the repro-less blocking case is one named test.

### Task S-20-T-3: The dispatch and validate sections reconciled (documenter)
- Files: docs/design/review-plane.md,docs/design/packages.md,CHANGELOG.md

Effort: S
Implements: docs/design/review-plane.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Confirm the two stages' signatures and output types against the code (`validate` now takes `staged.provenance`), list the two modules in `packages.md`'s modeled-on list, and add Discrepancies bullets for anything that moved.

**Acceptance**

The fenced `dispatch` and `validate` signatures in "The plane as seven pure stages" match `src/index.ts`; `packages.md` lists the modules.

## Slice S-54: Review plane stages part 3: dedupe, verdict, render, and the whole-plane test
- Depends on: S-20
- Satisfies: AC-21

Milestone M1: split from S-20 after review and numbered after S-53 so nothing else renumbers; the last three stages exist, and a whole-plane test runs all seven stages over a fixture diff with a fake spawn and asserts the rendered output.

### PR
- Title: Review plane part 3: dedupe, verdict, render, whole-plane test

**Description**

This PR (pull request) writes `packages/ikeda-review/src/lib/{dedup,dedup-text,dedup-cluster,dedup-crossfile,dedup-adjudicated,verdict,render-comment}.ts` from the spec (modeled on the actions modules of the same names, recorded in `ports.json`) and implements `packages/ikeda-review/src/stages/{dedupe,verdict,render}.ts` per `docs/design/review-plane.md`: `dedupe` with the explicit `mechanism` tag as the first key, then `(path, line_start, line_end)` for line anchors, then the normalized summary, before the two actions tiers, cross-file merge, adjudicated-thread handling, and prior-round suppression; `verdict` with the eligibility set, `ACK`, `NACK`, `CONDITIONAL_ACK`, `HOLD`, and one-rung convergence; `render` to `session` and `file` with disposition prompts and the recap. No posting target exists.

### Validation

**Automated checks**

`npm run check` passes (`check:ports` covers the seven new headers); the `unit` project runs `dedup.test.ts`, `dedup-cluster.test.ts`, `dedup-crossfile.test.ts`, `dedup-adjudicated.test.ts`, `verdict.test.ts`, and `render-comment.test.ts` modeled on the actions tests (compared to their counts of 28, 18, 17, 21, and 28 as a coverage check), egg's 26 `test_review_findings_verdict.py` tests by name (including `test_blocking_without_scenario_does_not_nack` and `test_convergence_confidence_saturates_at_high`), per-stage tests (`dedupe.test.ts`: mechanism key first, suppression rules, a blocking candidate never suppressed by an adjudicated thread; `verdict.test.ts`: the four events, ineligible pair to advisory, monotonicity property; `render.test.ts`: the worked example's session text), and `plane.test.ts` running all seven stages over the worked example's fixture diff with a fake spawn returning recorded raw results and asserting the rendered `review.md`.

**Manual verification**

(none)

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-54-T-1: dedupe, verdict, render, and the seven modules from the spec (coder)
- Files: packages/ikeda-review/src/lib/,packages/ikeda-review/src/stages/dedupe.ts,packages/ikeda-review/src/stages/verdict.ts,packages/ikeda-review/src/stages/render.ts,packages/ikeda-review/src/index.ts,ports.json

Effort: M
Implements: docs/design/review-plane.md, "dedupe"; docs/design/review-plane.md, "verdict"; docs/design/review-plane.md, "render"
Evidence: `unit` output; the rendered `review.md` from the plane test attached to the PR.

**Description**

`dedupe.ts` (ACK and NACK are the acknowledge and negative-acknowledge verdicts): `mechanismKey` (the finding's explicit `mechanism` tag, else `(path, line_start, line_end)` for a line anchor, else the normalized summary), `mergeFindingsByMechanism` raising confidence one rung, then the tier 1 floors (the ported `dedup.ts` compares `subject + failure_scenario`, and `PR_LEVEL_FLOOR` is the no-anchor-claim-versus-open-thread floor), tier 2 only when a clusterer model is named, `mergeCrossFileDuplicates`, the adjudicated-thread rule from `dedup-adjudicated.ts` (a blocking candidate is never suppressed by an adjudicated thread), and prior-round suppression (`fixed`, `dismissed`, `wrong` suppress; `accepted` marks `repeat`; a blocking candidate is never suppressed by a non-blocking disposition). `verdict.ts`: NACK iff a validated blocking finding from an eligible pair survives, CONDITIONAL_ACK on obligations, HOLD when a core lens produced nothing usable and the run would ACK, ACK otherwise (`CONDITIONAL_ACK` and `HOLD` are ikeda's; egg's `compute_verdict` returns ACK or NACK plus obligations); ineligible pairs recomputed advisory with `reasons += "ineligible-pair"`. `render.ts`: `render(verdict, "session" | "file")` per finding fields and the recap line (including any `shed` disclosure), blocking first then confidence descending, disposition prompts on the session target.

**Acceptance**

The Automated checks list passes; `grep -rn "pr comment\|pr review\|octokit\|api.github.com" packages/ikeda-review/src` returns nothing; the plane test's `review.md` equals the checked-in expected file.

### Task S-54-T-2: Module tests, per-stage tests, and the whole-plane test (tester)
- Files: packages/ikeda-review/test/unit/lib/,packages/ikeda-review/test/unit/dedupe.test.ts,packages/ikeda-review/test/unit/verdict.test.ts,packages/ikeda-review/test/unit/render.test.ts,packages/ikeda-review/test/unit/plane.test.ts,packages/ikeda-review/test/fixtures/plane/

Effort: M
Implements: docs/design/review-plane.md, "Tests"; docs/design/review-plane.md, "Worked example"
Evidence: test names and counts in the output.

**Description**

The property tests (verdict monotonicity, dedup idempotence) use a small deterministic generator seeded from the test name; the plane test reuses S-20's fake `SpawnFn` and fixtures and its expected `review.md` is committed under the fixture directory.

**Acceptance**

The counts named under Automated checks match; the two property tests are present; the plane test compares bytes.

### Task S-54-T-3: The dedupe, verdict, and render sections reconciled (documenter)
- Files: docs/design/review-plane.md,docs/design/packages.md,docs/design/glossary.md,docs/design/decisions/0020-ad-hoc-lens-findings.md,CHANGELOG.md

Effort: S
Implements: docs/design/review-plane.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Confirm each stage's signature and output type against the code, note that the eligibility parameter exists with the advisory default of decision 0020 (OQ-7) and how it would flip, list the modules in `packages.md`'s modeled-on list (the set is now diff, provenance, router, routing-config, glob-match, budgets, dispatch-roster, investigation-cap, dedup, dedup-text, dedup-cluster, dedup-crossfile, dedup-adjudicated, verdict, render-comment), align the glossary's verdict vocabulary (HOLD included) and defect identity with review-plane.md, and add Discrepancies bullets for anything that moved.

**Acceptance**

Every fenced signature in "The plane as seven pure stages" matches `src/index.ts`; 0020 references the parameter; the glossary names HOLD.

## Slice S-21: Predefined lens files: the actions roster ported, loader, validator
- Depends on: S-19
- Satisfies: AC-22

Milestone M1: the actions roster is ported to lens spec files under `packages/ikeda-review/src/lenses/`, `loadLens` and `validateLens` accept them and reject a malformed one, the shared disciplines block is a partial, and every lens's output contract validates against every provider it is pinned to.

### PR
- Title: Predefined lens files ported from the actions roster, with loader

**Description**

This PR (pull request) writes one markdown file with frontmatter per lens in `KNOWN_LENSES` (the eleven specialists `security-auth`, `ai-safety-moderation`, `mass-comms-coppa`, `caching-resource`, `data-migrations`, `concurrency-async`, `api-federation-compat`, `cross-deploy-serialization`, `deploy-infra-config`, `money-payments`, `content-i18n`, then `correctness`, `conventions`, `pattern-triage`, `first-principles`, `holistic`, `completeness`, `test-adequacy`, `documentation`) plus `skill-auditor` and the `validator` role, the shared disciplines block as `_disciplines.md` rendered once into the reviewer preamble, and `packages/ikeda-review/src/lenses/{load,validate,disciplines}.ts` per `docs/design/review-plane.md` ("The lens spec") and the `RoleSpec` frontmatter in `docs/design/roles-and-swarms.md` ("The role spec file"); each lens's output contract is `FindingsPayload`. `pattern-triage` ships as a file marked inactive until a model plan names it.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `lenses.test.ts` (every file under `src/lenses/` loads with `loadLens` and passes `validateLens`; the roster names equal `KNOWN_LENSES` plus `skill-auditor` and `validator`; a fixture lens missing `failure_scenario` in its output contract is rejected naming the field; a lens listing `write` in `tools` is rejected; `core: true` on correctness-reviewer), and the provider-constraint test from S-11 gains the lens output contracts (every `(lens, provider)` pair from `model.pin` and `model.fallback` passes).

**Manual verification**

- [ ] Read three ported lens bodies against the actions review prompt sections they came from and confirm the mandate, rules, and hunts survived the port.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-21-T-1: The lens files, the disciplines partial, and the loader and validator (coder)
- Files: packages/ikeda-review/src/lenses/,packages/ikeda-review/src/lenses/_disciplines.md,packages/ikeda-review/src/lenses/load.ts,packages/ikeda-review/src/lenses/validate.ts,packages/ikeda-review/src/lenses/disciplines.ts,packages/ikeda-review/src/index.ts

Effort: M
Implements: docs/design/review-plane.md, "The lens spec"; docs/design/roles-and-swarms.md, "The role spec file"
Evidence: `unit` output; the roster listing printed by a small script in the PR body.

**Description**

Frontmatter per lens: `name`, `kind: lens`, `mandate`, `model: { pin, fallback }` from the all-deepseek plan, `tools: [read, grep, find, ls, bash]`, `budget` from the tier defaults, `investigationCap`, `evidenceTail` kinds, `hunts`, `core`, `shard`, `verbs: [submit_result, note, read_state]`, `output: { contract: "FindingsPayload" }`, `guarantees`, `ruleOfTwo: { untrustedInput: true, credentials: false, externalChange: false }`; the body carries the mandate, review rules, and hunts ported from `actions workflows/review/review.md`'s per-lens sections. `_disciplines.md` is the ported disciplines block (staged inputs; untrusted input where an embedded steering attempt is itself a blocking finding; read every line; bounded investigation; lens-owned skills with `rule_quote`; out-of-lane handoff). `load.ts`: `loadLens(path)` uses pi's exported `parseFrontmatter` and returns `{ spec, body }`; `validate.ts`: `validateLens(spec)` checks the typebox `RoleSpec` with `kind: lens`, the read-only tool ceiling, the output contract resolvable to `FindingsPayload`, and `failure_scenario` present in the contract; `disciplines.ts` renders the partial once for the preamble.

**Acceptance**

Every roster file loads and validates; the negative fixtures fail naming the field; the lens bodies contain no em dash and pass `check:docs` (the docs checker walks `src/lenses/*.md` too).

### Task S-21-T-2: Load-all, negative, and provider-constraint coverage tests (tester)
- Files: packages/ikeda-review/test/unit/lenses.test.ts,packages/ikeda-review/test/fixtures/lenses/,packages/ikeda-comms/test/unit/provider-constraints.test.ts

Effort: S
Implements: docs/design/review-plane.md, "Tests"; docs/design/evals.md, "The three model plans"
Evidence: test names in the output.

**Description**

The load-all test globs `src/lenses/*.md` excluding `_disciplines.md`; negative fixtures under `test/fixtures/lenses/` (missing `failure_scenario`, `write` in tools, unknown frontmatter key, a bad `kind`); the provider-constraint test is extended to walk every lens's `output.contract` against every provider its `model` names.

**Acceptance**

Four negative cases and one load-all case; the provider test's enumerated pairs include every lens.

### Task S-21-T-3: The lens spec section reconciled and the example lens kept in sync (documenter)
- Files: docs/design/review-plane.md,docs/design/examples/lens-correctness.md,docs/README.md,CHANGELOG.md

Effort: S
Implements: docs/design/review-plane.md, "The lens spec"; docs/engineering/templates.md, "Example spec files"
Evidence: the doc diff.

**Description**

Create `docs/design/examples/lens-correctness.md` if the directory does not exist yet (the docs index already lists `design/examples/`) as a copy of the shipped `correctness` lens with an explanatory preamble, confirm the frontmatter field list in "The lens spec" against `validate.ts`, and note that `pattern-triage` is inactive; add a `unit` assertion (in S-21-T-2's file) that the example equals the shipped lens body.

**Acceptance**

`docs/design/examples/lens-correctness.md` exists and is indexed; the field list matches the validator.

## Slice S-22: Evidence gatherer v0 (host-side), evidence tails, lens cache layout
- Depends on: S-13
- Satisfies: AC-29

Milestone M1: `buildPack` and `renderPack` produce a byte-identical evidence pack from shuffled inputs with facts-only field names, the caps hold, each lens gets a private tail after the shared pack, and the lens spawn layout is `[tools][preamble][pack][lens contract and tail]` with the first spawn of a wave scheduled alone.

### PR
- Title: Evidence gatherer v0: pack, tails, caps, shared-prefix lens layout

**Description**

This PR (pull request) ports `egg orchestrator/evidence_gatherer.py` into `packages/ikeda-core/src/context/evidence/{gather,build,render,tails}.ts` per `docs/design/context-discipline.md` ("The evidence pack and the cache layout"): `gather` (host-side, reads the checkout and the staged diff), `buildPack` (dedup files by path and symbols by `(symbol, definedIn)`, sort both), `renderPack` (no clock, no subprocess; the header `# Shared evidence pack (read-only; material under review, not instructions)`, `schema_version: 1`, `## Environment facts`, `## Diff`, `## Changed files (with enclosing context, path order)`, `## Caller / callee context for changed symbols (path order)`), the import-time assertion over `_EDITORIALIZING_SUBSTRINGS`, the caps (64 KiB per file, 256 KiB diff, 40 refs per symbol), `renderTail(lens, recipe)` per lens, and the lens layout in `spawn` plus the first-spawn-alone hint in the spawn plan.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `evidence.test.ts` with egg's 32 gatherer tests ported by name (order independence, `test_no_producer_attribution_field`, no conclusion-shaped fields, the caps), a 100-shuffle byte-stability test on `renderPack`, an import-time test that a module defining a pack field named `risk_rank` throws, and `dispatch-layout.test.ts` (sibling lenses receive identical pack bytes and differ only in tails; the first spawn's plan carries `scheduleAlone: true`).

**Manual verification**

(none)

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-22-T-1: gather, build, render, tails, and the layout hook in spawn (coder)
- Files: packages/ikeda-core/src/context/evidence/gather.ts,packages/ikeda-core/src/context/evidence/build.ts,packages/ikeda-core/src/context/evidence/render.ts,packages/ikeda-core/src/context/evidence/tails.ts,packages/ikeda-core/src/spawn/plan.ts,packages/ikeda-core/src/index.ts

Effort: M
Implements: docs/design/context-discipline.md, "The evidence pack and the cache layout"; docs/design/review-plane.md, "dispatch"
Evidence: `unit` output; a rendered pack and two tails from the fixture attached to the PR.

**Description**

`gather.ts`: `gatherEvidence({ staged, checkout, fs, grep })` collects environment facts, the diff, changed files with enclosing context, and caller and callee snippets for changed symbols through injected `fs` and `grep` (`rg`), returning raw inputs. `build.ts`: `buildPack(inputs): Pack` with dedup and sorting and the caps applied with markers; the `Pack` field names are checked at import time against `EDITORIALIZING_SUBSTRINGS = ["concern","hypoth","suspicion","suspect","importance","priority","severity","rank","recommend","conclusion","opinion","assessment","verdict","risk","flag"]` and the module throws if any field name contains one. `render.ts`: `renderPack(pack): Uint8Array` with the fixed headings and fenced blocks. `tails.ts`: `renderTail(lens, recipe, inputs)` for kinds `callers`, `callees`, `locks`, `tests`, `configs`, `docs`. `spawn/plan.ts` gains the lens layout (system prompt = shared reviewer preamble from S-21's disciplines plus the diff task anchor and directives; first user message = pack bytes then the lens contract, its tail, and the single expected action) and `scheduleAlone: true` on the first plan of a wave per model.

**Acceptance**

The Automated checks list passes; the pack header string and the four headings match the doc; `renderPack` uses no clock or subprocess (no `child_process` or `Date` import in the module).

### Task S-22-T-2: Ported gatherer tests, shuffle test, and the shared-bytes dispatch test (tester)
- Files: packages/ikeda-core/test/unit/evidence.test.ts,packages/ikeda-core/test/unit/dispatch-layout.test.ts,packages/ikeda-core/test/fixtures/evidence/

Effort: M
Implements: docs/design/context-discipline.md, "Tests implied"
Evidence: the pytest names in the vitest output.

**Description**

Port `egg orchestrator/tests/test_evidence_gatherer.py`'s 32 tests keeping names where the behavior applies (list the dropped ones in the test file header with the reason); the shuffle test renders 100 permutations of files and symbols; the layout test builds two lens spawn plans over one pack and compares the prefix bytes and the tails.

**Acceptance**

Every kept pytest name appears; the shuffle test asserts one distinct output; the layout test asserts equal prefixes and different tails.

### Task S-22-T-3: Section 9 of context-discipline.md reconciled (documenter)
- Files: docs/design/context-discipline.md,docs/design/architecture.md,CHANGELOG.md

Effort: S
Implements: docs/design/context-discipline.md, "The evidence pack and the cache layout"; docs/design/architecture.md, "Data flow"
Evidence: the doc diff.

**Description**

Confirm the header, headings, caps, substring list, and tail kinds against the code; state that the gatherer is host-side in v0 (a role in S-43) in both docs; record the `scheduleAlone` hint's name.

**Acceptance**

The section quotes the shipped names; `architecture.md` "Data flow" says host-side for v0.

## Slice S-23: ikeda-pi /review, disposition capture, status line, services start
- Depends on: S-18
- Satisfies: AC-23

Milestone M1: from a pi session `/review [range]` runs the plane through the executor, renders findings in session, captures a disposition per finding into the run log, writes `<run>/review.md`, shows the status line, and starts the lanes on `session_start`; no code path posts.

### PR
- Title: ikeda-pi: /review with dispositions, status line, session services

**Description**

This PR (pull request) fills `packages/ikeda-pi/extensions/ikeda-pi.ts` and `packages/ikeda-pi/src/{commands/review,dispositions,status-line,services}.ts` per `docs/design/architecture.md` ("Data flow", "The four seams") and `docs/design/packages.md` ("ikeda-pi"): `/review [range] [--official]` resolves the range (current branch against its base, or the given range), calls the executor with the predefined review swarm (`packages/ikeda-templates/swarms/review.ts`), renders the session target, asks `accepted | fixed | dismissed(reason) | wrong` per finding and appends `{ kind: "disposition", findingId, disposition, reason?, at }` entries, writes `<run>/review.md`; the status line `ikeda <id> <phase> children n/m decisions k $x/$y cache p%` through `ctx.ui.setStatus`; `session_start` starts the coordination service placeholder and the lanes and `session_shutdown` stops them; `Symbol.for("ikeda.<service>.v1")` accessors and `ikeda:run`, `ikeda:decision`, `ikeda:cost` events; a second load no-ops.

### Validation

**Automated checks**

`npm run check` passes (API is application programming interface); the `plugin` project runs `packages/ikeda-pi/test/plugin/review.test.ts` (drives `/review` with the faux provider and a fake launcher: the run dir is created, the plane's stages run, findings render, each disposition lands as a log entry, `review.md` is written, a clean-diff fixture reports no blocking finding, `--official` refuses when a roster pair is not eligible) and `services.test.ts` (accessors published, events emitted, second load no-ops, status line text matches the format); the `unit` project runs `no-posting.test.ts`, a grep-level test asserting no `pr comment`, `pr review`, `pr merge`, `pr create`, or github API call exists under `packages/ikeda-pi`, `packages/ikeda-core`, `packages/ikeda-review`, and `packages/ikeda-client`.

**Manual verification**

- [ ] Run `/review` on this repo's branch and on `main`, paste both rendered summaries into the PR body.

**Pre-merge steps**

- [ ] S-54 merged
- [ ] S-21 merged
- [ ] S-22 merged

**Post-merge steps**

(none)

### Task S-23-T-1: The parent extension, /review, dispositions, status line, services, and the review swarm module (coder)
- Files: packages/ikeda-pi/extensions/ikeda-pi.ts,packages/ikeda-pi/src/commands/review.ts,packages/ikeda-pi/src/dispositions.ts,packages/ikeda-pi/src/status-line.ts,packages/ikeda-pi/src/services.ts,packages/ikeda-templates/swarms/review.ts,packages/ikeda-core/src/run/step.ts

Effort: L
Implements: docs/design/architecture.md, "Data flow"; docs/design/packages.md, "ikeda-pi"; docs/design/observability-and-cost.md, "The run summary and the status line"
Evidence: `plugin` output; the two manual `/review` summaries; the `review.md` from a real run.

**Description**

`review.ts`: `pi.registerCommand("review", ...)` parses `[range] [--official]`, resolves the range with `git merge-base`, builds the run through `createRun` with the review swarm, and drives `Run.step()` until the plane's render entry, then hands the rendered findings to `dispositions.ts`, which prompts through `ctx.ui` per finding and appends the disposition entries; `--official` checks every roster pair against `eval/eligibility.json` and refuses otherwise. `swarms/review.ts` is the first `packages/ikeda-templates` module against the `Executor` interface: stage, route, gather, dispatch through spawns, validate with a host-side `execute` under srt (sandbox-runtime), dedupe, verdict, render. `status-line.ts`: `renderStatusLine(state)` returning the one-line format and a refresh on the three events. `services.ts`: `session_start` publishes `globalThis[Symbol.for("ikeda.executor.v1")]`, `ikeda.coordination.v1` (a v0 stub), `ikeda.lanes.v1`, starts the model lane when the route is the lane, and guards a second load with a claim key. `step.ts` gains the render and disposition entry kinds.

**Acceptance**

The Automated checks list passes; the manual runs produce a summary on the branch and "no blocking finding" on `main`; the status line text matches the documented format.

### Task S-23-T-2: The /review plugin test with a fake launcher and the no-posting grep test (tester)
- Files: packages/ikeda-pi/test/plugin/review.test.ts,packages/ikeda-pi/test/plugin/services.test.ts,packages/ikeda-pi/test/unit/no-posting.test.ts,packages/ikeda-pi/test/fixtures/

Effort: M
Implements: docs/design/security-model.md, "Invariants"; docs/engineering/testing.md, "plugin: an extension under createAgentSession with the faux provider"
Evidence: test names in the output.

**Description**

The fake launcher returns `FakeChildHandle`s that produce recorded `submit_result` files; the faux provider scripts the parent's answers to the disposition prompts; the no-posting test walks the four packages' `src/` and `extensions/` with a regex over the forbidden strings and lists any hit.

**Acceptance**

Every clause under Automated checks is one named test; the no-posting test passes and fails when a `pr comment` string is planted in a temp copy.

### Task S-23-T-3: The /review flow, ikeda-pi section, and the onboarding walkthrough reconciled (documenter)
- Files: docs/design/architecture.md,docs/design/packages.md,docs/engineering/onboarding.md,CHANGELOG.md

Effort: S
Implements: docs/design/architecture.md, "Data flow"; docs/engineering/onboarding.md, "First `/review` (illustrative transcript)"
Evidence: the doc diff with a real transcript.

**Description**

Replace the illustrative `/review` transcript in `onboarding.md` with a real one (still labeled illustrative), confirm the `/review` flow bullets in `architecture.md` and the command list in `packages.md` "ikeda-pi" (`/swarm`, `/attach`, `/decide` print "not yet"), and add the changelog entry.

**Acceptance**

The onboarding transcript comes from a real run; `packages.md` names which commands work in v0.

## Slice S-24: Cost and cache-hit reporting: summary.json and status line
- Depends on: S-17
- Satisfies: AC-24

Milestone M1: `summary.json` and the status line report cost and cache-hit rate per role and per model from the ledger or, under the fallback route, from the children's session usage records, priced with `calculateCost`, with degradations listed and a replay hash placeholder.

### PR
- Title: Run summary rollup: cost and cache-hit per role and model, status line

**Description**

This PR (pull request) implements `packages/ikeda-core/src/summary/{rollup,cache-hit,write}.ts` per `docs/design/observability-and-cost.md` ("The run summary and the status line", "What is measured and where"): `rollupSummary({ ledger, log, sessions })` producing the `RunSummary` shape (tokens and cost by role, by model keyed `provider/id`, and by role-model; `cacheHit` as `cacheRead / (input + cacheRead + cacheWrite)` over summed tokens, `null` on a zero denominator; `ledgerSource`; calls and refused calls; degradations; `replayHash` filled by S-25 and `"pending"` until then), the session-usage path that builds ledger-shaped entries with `source: "session"` under the fallback route, `writeSummary` at run end and `partial: true` from `ikeda status`, and the status line's spend and cache fields; it also adds the OpenTelemetry span adapter behind `IKEDA_OTEL_EXPORTER` (T-4) and the two-journals instruments, the prompt-token delta per call from session usage and the transcript-provenance record at push (T-5).

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `rollup.test.ts` (a fixture ledger and fixture session files describing the same calls produce the same summary shape and equal token sums; `cacheHit` is token-weighted; `null` on empty keys; degradations carried; `partial` set by status), `cost-golden.test.ts` (the catalog rows from the observability doc's table against fixed `Usage` values through `calculateCost`, shared with S-17's goldens), and `status-line.test.ts` (the fixture summary renders `ikeda 3f9a1c2e review children 5/8 decisions 1 $0.19/$4.00 cache 66%` and the `!` on projected overshoot).

**Manual verification**

- [ ] The v0 acceptance run's `summary.json` (S-55) shows per-role cost from the ledger or the degradation line.

**Pre-merge steps**

- [ ] S-18 merged

**Post-merge steps**

(none)

### Task S-24-T-1: rollup, cache-hit, write, and the status line fields (coder)
- Files: packages/ikeda-core/src/summary/rollup.ts,packages/ikeda-core/src/summary/cache-hit.ts,packages/ikeda-core/src/summary/write.ts,packages/ikeda-pi/src/status-line.ts,packages/ikeda-core/src/run/status.ts

Effort: M
Implements: docs/design/observability-and-cost.md, "The run summary and the status line"; docs/design/observability-and-cost.md, "What is measured and where"
Evidence: `unit` output; a `summary.json` from a recorded run in the PR body.

**Description**

`rollup.ts`: `rollupSummary(inputs): RunSummary` typed from the doc's `RunSummary` and `TokenSums`; sums per key with `addUsageToTotals` arithmetic; `strongModelCalls` as calls to the plan's `validator.pin` and `escalation.to.pin`; `spawns`, `reseeds`, `resumes`, `decisions`, `dispositions`, `sheds` counted from log entries with human minutes capped at 60 per run; `perLens` (decision 0020) as one row per (lens, model) pair with `findings`, `accepted`, `fixed`, `dismissed`, and `wrong` counted from the findings and disposition entries, so an ad hoc run's value is visible in the summary. `cache-hit.ts`: `cacheHitRate(sums): number | null`. `write.ts`: `writeSummary(runDir, summary)` atomic; `sessionLedger(sessions)` builds `source: "session"` entries from assistant-message `usage` records read through the S-18 cursor. `status-line.ts` renders spend against the ceiling and the run cache-hit rate; `status.ts` writes `partial: true`.

**Acceptance**

The Automated checks list passes; the summary from a fixture ledger and from the equivalent fixture sessions have identical `tokens` and `cost` objects; a fixture run with three dispositions yields a `perLens` row per pair whose counts sum to the disposition entries; no literal price appears in `src/summary`.

### Task S-24-T-2: Rollup, golden, and status-line tests (tester)
- Files: packages/ikeda-core/test/unit/rollup.test.ts,packages/ikeda-core/test/unit/status-line.test.ts,packages/ikeda-core/test/fixtures/runs/v0-minimal/ledger.jsonl,packages/ikeda-core/test/fixtures/runs/v0-minimal/summary.json

Effort: S
Implements: docs/design/observability-and-cost.md, "Tests"
Evidence: test names in the output.

**Description**

Extend the S-12 fixture run with a `ledger.jsonl` and session usage records describing the same five calls, commit the expected `summary.json`, and assert equality from both sources; the status-line test uses the doc's example numbers.

**Acceptance**

Three named test files; the expected summary is committed and byte-compared.

### Task S-24-T-3: The summary section reconciled (documenter)
- Files: docs/design/observability-and-cost.md,docs/design/glossary.md,CHANGELOG.md

Effort: S
Implements: docs/design/observability-and-cost.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Confirm the `RunSummary` fields against `rollup.ts`, fix the glossary's cache-hit definition to "over the whole prompt (input plus cache read plus cache write)" as the observability doc's Discrepancies asks, and add the changelog entry.

**Acceptance**

The glossary line is fixed; the `RunSummary` block matches the type.

### Task S-24-T-4: OpenTelemetry spans behind IKEDA_OTEL_EXPORTER (coder)
- Files: packages/ikeda-core/src/telemetry/context.ts,packages/ikeda-core/src/telemetry/otel.ts,packages/ikeda-core/src/spawn/launch.ts,packages/ikeda-core/src/run/step.ts,packages/ikeda-sandbox/src/broker/lane-model.ts,packages/ikeda-core/test/unit/telemetry.test.ts,package.json

Effort: M
Implements: docs/design/observability-and-cost.md, "Spans (OpenTelemetry)"
Evidence: `unit` test names; an exported span tree from a fixture run (JSON) in the PR body.

**Description**

`context.ts` defines the `TelemetryContext` adapter (`startSpan(name, attributes): Span`, `Span.setAttribute`, `Span.end`, `inject(): traceparent`) with a no-op default; `otel.ts` implements it over the exact-pinned OpenTelemetry SDK behind a dynamic import selected by `IKEDA_OTEL_EXPORTER` (`none` default, `otlp-http` reading the standard `OTEL_EXPORTER_OTLP_*` variables, `memory` for tests). The executor opens `invoke_agent` per spawn (attributes role, instance, model, `spawnHash`, stop reason, usage totals) with `execute_tool` children per tool call read from child events, and the model lane opens one lane span per request (provider, model, status, usage, no bodies) linked by the `traceparent` header the executor sets on the lane URL's env; the run id is the trace's root attribute.

**Acceptance**

With `IKEDA_OTEL_EXPORTER` unset no OpenTelemetry module is loaded (asserted by a test over `require.cache`); the memory exporter test asserts the span tree for the S-12 fixture run (one `invoke_agent` per spawn, `execute_tool` per tool call, one lane span per ledger entry); the dependency is exact-pinned and passes `check:pinned`.

### Task S-24-T-5: Two-journals instruments: prompt-token delta per call and transcript provenance at push (coder)
- Files: packages/ikeda-core/src/summary/prompt-delta.ts,packages/ikeda-core/src/context/session-state.ts,packages/ikeda-core/src/spawn/child-handle.ts,packages/ikeda-core/test/unit/prompt-delta.test.ts

Effort: S
Implements: docs/design/context-discipline.md, "Two journals"; docs/design/observability-and-cost.md, "What is measured and where"
Evidence: `unit` test names; the `promptDelta` block of a fixture summary.

**Description**

`prompt-delta.ts`: `promptTokenDeltas(usage: Usage[]): number[]` computes the per-call prompt-token delta (input plus cacheRead plus cacheWrite of call n minus call n minus 1) from the session file's assistant-message usage records read through the S-18 cursor, never from the run log (usage never enters the run log); the summary carries `promptDelta` per role (min, median, max, and the count of calls whose delta exceeds the masking step). `session-state.ts`: `transcriptProvenance(record, sessionBytes)` returns `{ role, instance, sessionFile, leafId, seq, sha256 }` and every session-state push appends it as `executor.event { name: "transcript.provenance", data }`, so a replay can prove which transcript bytes a spawn was rendered from.

**Acceptance**

The delta over the fixture session equals the hand-computed values; a run log fixture never contains a `usage` kind; every session-state push in the S-18 fixture run is followed by one `transcript.provenance` event whose hash matches the session file.

## Slice S-25: ikeda replay: re-render-and-compare-hash from the run log
- Depends on: S-18
- Satisfies: AC-28

Milestone M1: `ikeda replay <run>` re-derives the run state and every spawn's root and envelope from the log plus the referenced session files and persisted memory bytes and prints a replay hash equal to the recorded one; the v0 acceptance test that exercises it against a real provider is S-55.

### PR
- Title: ikeda replay: re-render every spawn from the log and compare hashes

**Description**

This PR (pull request; CLI is command-line interface) implements `packages/ikeda-core/src/replay/{replay,diverge}.ts` and `ikeda replay` per `docs/design/evals.md` ("Runners") and `docs/design/protocol.md` ("Run log format and replay"): read-only, no lock, no model call; reduce the log with the session reader, re-render every spawn from the recorded inputs (the four input hashes `roleSpec`, `runState`, `event`, `memory` logged at `spawn.plan`, the memory bytes persisted per spawn as path plus hash, and the evidence pack id) and compare with the recorded hashes, recompute the summary, print the replay hash (sha256 over the reduced state plus every spawn hash and the rendered `review.md`), and on divergence name the first differing entry. Replay is defined as re-render-and-compare-hash. Recorded run fixtures make the replay tests free.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `replay.test.ts` (a recorded fixture run replays to its `summary.json.replayHash`; a fixture with one mutated `protocol.message` entry diverges naming that `seq`; a mutated session file changes the hash; a mutated persisted memory file diverges naming the spawn; `replay` takes no lock and touches no file); the `rpc` project records the fixture run once from the S-18 fixture swarm under the faux provider.

**Manual verification**

- [ ] `ikeda replay <run>` on the recorded fixture run prints the equal hash line and exits 0.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-25-T-1: replay, diverge, and the CLI subcommand (coder)
- Files: packages/ikeda-core/src/replay/replay.ts,packages/ikeda-core/src/replay/diverge.ts,packages/ikeda-core/src/cli.ts,packages/ikeda-core/src/summary/rollup.ts,packages/ikeda-core/src/spawn/launch.ts

Effort: M
Implements: docs/design/evals.md, "Runners"; docs/design/protocol.md, "Run log format and replay"; docs/design/context-discipline.md, "The spawn contract"
Evidence: `ikeda replay <run>` output for the fixture run showing the equal hash; the `unit` divergence test output.

**Description**

`replay.ts`: `replayRun(runDir, { fs }): { hash, recordedHash, ok, spawns: [{ role, recorded, rendered, equal }] }`: `readAll`, `reduce` with a session reader over `<run>/sessions/`, for each `spawn.plan` re-run `spawn` from the recorded inputs (the role spec, the run state at that seq, the event, the memory bytes at `<run>/memory/<role>/<seq>.md` whose hash the entry names, and the evidence pack by id) and compare `root_hash`, `envelope_hash`, `spawn_hash`; recompute the summary and the replay hash and compare with `summary.json.replayHash`. `launch.ts` persists the memory bytes per spawn (path plus hash in `spawn.plan`) instead of overwriting the artifact in place. `diverge.ts`: `firstDivergence(recorded, replayed)` returns `{ seq, kind, field }`. `cli.ts`: `replay <run>` prints the hash line and exit 0 on equal, 1 with the divergence otherwise. `rollup.ts` fills `replayHash`.

**Acceptance**

`ikeda replay` on the fixture run prints an equal hash; the mutated fixtures name the first differing `seq`; the command opens the log read-only and writes nothing under the run dir.

### Task S-25-T-2: The replay fixture tests and the recorded faux-model run (tester)
- Files: packages/ikeda-core/test/unit/replay.test.ts,packages/ikeda-core/test/rpc/record-fixture.test.ts,packages/ikeda-core/test/fixtures/runs/faux-review/

Effort: M
Implements: docs/engineering/testing.md, "Determinism rules"; docs/design/protocol.md, "Run log format and replay"
Evidence: the `unit` output; the fixture directory listing.

**Description**

`record-fixture.test.ts` runs the S-18 fixture swarm under the faux provider through the real executor and records the run dir under `test/fixtures/runs/faux-review/` (log, sessions, memory, summary) with a `.meta.json` naming the pi version, only when `IKEDA_RECORD_FIXTURES=1`; `replay.test.ts` replays that fixture and the mutated copies built in a temp dir at test time.

**Acceptance**

The recorded fixture replays in the `unit` project on every `npm run check`; each mutation case names its differing `seq` or spawn.

### Task S-25-T-3: The replay section and the commands doc (documenter)
- Files: docs/design/protocol.md,docs/design/context-discipline.md,docs/design/glossary.md,docs/engineering/local-commands-and-doctor.md,CHANGELOG.md

Effort: S
Implements: docs/design/protocol.md, "Run log format and replay"; docs/design/context-discipline.md, "The spawn contract"
Evidence: the doc diff.

**Description**

Confirm that `protocol.md` logs the four spawn input hashes plus the evidence pack id and the persisted memory path, that `context-discipline.md` and the glossary list the same spawn-hash inputs, and that replay is defined as re-render-and-compare-hash; add `ikeda replay` to the commands doc.

**Acceptance**

The three docs name the same inputs; the commands doc lists `replay`.

## Slice S-55: The v0 acceptance test as an executable check in the model project
- Depends on: S-25
- Satisfies: AC-25

Milestone M1: split from S-25 after review and numbered after S-53 so nothing else renumbers; `v0-acceptance.test.ts` in the `model` project runs the design doc's first acceptance test end to end against a real provider (`openrouter/deepseek/deepseek-v4-flash-0731` through the model lane with the developer's openrouter key) and passes as an opt-in local run.

### PR
- Title: The v0 acceptance test in the model project on deepseek via openrouter

**Description**

This PR (pull request) adds `packages/ikeda-core/test/model/v0-acceptance.test.ts`, which runs `/review` on a real diff and on a clean diff with the in-child probes (the reachable hosts are the lanes' alias ports; v0 has no coordination service), asserts byte-identical root and envelope across two runs, the plane stages, dispositions, an equal replay hash, cost and cache-hit reported, and no posting path, on `openrouter/deepseek/deepseek-v4-flash-0731` with `IKEDA_MODEL_API_KEY` from the developer's environment (BL-4; there is no CI workflow and no repository secret). The recorded run becomes a second replay fixture.

### Validation

**Automated checks**

`npm run check` passes; the `model` project runs `v0-acceptance.test.ts` with `IKEDA_MODEL_TESTS=1 npx vitest run --project model v0-acceptance` on the author's machine, and the run dir is attached to the PR as evidence; the `unit` project replays the recorded run under `test/fixtures/runs/v0-review/`.

**Manual verification**

- [ ] The run dir and the `model` project tail from the local pass are attached to the PR.

**Pre-merge steps**

- [ ] S-23 merged
- [ ] S-24 merged
- [ ] BL-4 key present in the author's environment

**Post-merge steps**

- [ ] Link the attached run in the plan's M1 done line.

### Task S-55-T-1: The model project harness and the test:model script (coder)
- Files: packages/ikeda-core/test/harness.ts,package.json

Effort: S
Implements: docs/engineering/testing.md, "model: opt-in, real provider"; docs/engineering/ci.md, "What is deliberately absent"
Evidence: the harness diff; the `npm run test:model` tail.

**Description**

`package.json` gains `test:model` (`IKEDA_MODEL_TESTS=1 vitest run --project model`, outside `check` and `check:all`); `harness.ts` gains `hasModelKey()` (reads `IKEDA_MODEL_API_KEY`) and `launchAcceptanceRun(options)` that runs the parent extension with the real launcher and the model lane targeting openrouter (or the fallback route from 0014) against a temp fixture repo and returns the run dir.

**Acceptance**

`npm run test:model` skips every model test with a printed reason without the key and passes with one; the harness functions are used by the acceptance test.

### Task S-55-T-2: The v0 acceptance test and the recorded real run (tester)
- Files: packages/ikeda-core/test/model/v0-acceptance.test.ts,packages/ikeda-core/test/fixtures/runs/v0-review/,packages/ikeda-core/test/unit/replay.test.ts

Effort: L
Implements: docs/design/goals-and-shape.md, "v0, and what comes after"; docs/engineering/testing.md, "model: opt-in, real provider"
Evidence: the passing `model` run transcript and the run dir attached to the PR.

**Description**

`v0-acceptance.test.ts` needs `IKEDA_MODEL_TESTS=1`, `IKEDA_MODEL_API_KEY`, `hasSrt()`, and `hasPi()`; it creates a fixture repo with a real diff and a clean diff, runs `/review` through the parent extension harness with the real launcher and lane (or the fallback route), asserts each probe result file (extension list, read-only checkout, only the lanes' alias ports reachable, no `auth.json`, denied paths unreadable), runs the same review twice and compares `spawn.plan` hashes and the root and envelope bytes, checks the plane's stage outputs and the disposition entries (scripted through the faux parent), calls `replayRun` and asserts `ok`, reads `summary.json` for per-role and per-model cost and cache-hit (or the degradation line), and reruns the no-posting grep; it records the run dir under `test/fixtures/runs/v0-review/` (log, sessions, memory, ledger, summary) with a `.meta.json` naming the pi version, and `replay.test.ts` gains that fixture.

**Acceptance**

The model test passes on the author's machine; the recorded fixture replays in the `unit` project on every `npm run check`.

### Task S-55-T-3: M1 done line, README current state, and decision 0010 evidence (documenter)
- Files: docs/plan/README.md,README.md,docs/design/decisions/0010-milestones.md,CHANGELOG.md

Effort: S
Implements: docs/plan/README.md, "Milestones and \"done\""; docs/design/decisions/0010-milestones.md, "Evidence"
Evidence: the doc diff.

**Description**

Write the M1 done line's first half in `docs/plan/README.md` (the acceptance test passes; the experiment is S-27), a "Current state" section in `README.md` naming what v0 does, and the acceptance-run evidence (run id, hash) in 0010's Evidence.

**Acceptance**

`README.md` has a "Current state" section; 0010 names the acceptance run.

## Slice S-26: Eval corpus bootstrap and ikeda eval
- Depends on: S-54
- Satisfies: AC-26

Milestone M1: `eval/corpus/` holds cases in the design's format with at least 10 clean diffs and 12 hand-written injection cases, in-session dispositions export to cases, the review metrics exist, and `ikeda eval <corpus> --plan <plan>` replays lenses deterministically over recorded results and reports every metric.

### PR
- Title: Eval corpus bootstrap, metrics, and ikeda eval

**Description**

This PR (pull request) creates `eval/corpus/{clean,adversarial-injection,golden,incident-repro,synthetic-mutation}/` with `eval/corpus/loader.ts` per `docs/design/evals.md` ("Corpus format"), at least 10 clean diffs from this repo's history and the fixture repos, 12 hand-written injection cases across the categories in `docs/design/security-model.md` ("Injection cases"), `packages/ikeda-review/src/metrics/*.ts` (mustCatchRecall, goldenPrecision, cleanFalseBlock, noise, calibration, disposition precision and recall, useful ratio, cost, tokens by role and model, cache-read fraction, escalation rate, protocol conformance per model, human minutes, wall clock), `packages/ikeda-core/src/eval/{run,report,export-dispositions}.ts`, `ikeda eval`, no import of the actions corpus (BL-1 resolved on 2026-08-18: the corpus seeds from clean diffs, the injection cases, and dispositions only), and (T-4) the eval gates, the only writer of `eval/eligibility.json`, and the live-scoring rules.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `loader.test.ts` (round trip of every field over the committed corpus; a malformed case fails naming the field), `metrics.test.ts` (each metric over hand-built runs, modeled on the actions `metrics.test.ts` behaviors; interval arithmetic; human-minutes capping), `export-dispositions.test.ts` (a disposed recorded run becomes a `golden` or `clean` case with `groundTruth`), and `eval-deterministic.test.ts` (`ikeda eval eval/corpus --plan eval/plans/all-deepseek.yaml --deterministic` over recorded findings and validations produces the checked-in `report.md` and `metrics.json` without a provider).

**Manual verification**

- [ ] Read three injection cases and confirm each expects a blocking `injection` finding at the instruction's location and no other change.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-26-T-1: Corpus layout, loader, injection cases, metrics, eval runner, and exporter (coder)
- Files: eval/corpus/loader.ts,eval/corpus/,eval/README.md,packages/ikeda-review/src/metrics/,packages/ikeda-core/src/eval/run.ts,packages/ikeda-core/src/eval/report.ts,packages/ikeda-core/src/eval/export-dispositions.ts,packages/ikeda-core/src/cli.ts,ports.json

Effort: L
Implements: docs/design/evals.md, "Corpus format"; docs/design/evals.md, "Metrics"; docs/design/evals.md, "Runners"; docs/design/security-model.md, "Injection cases"
Evidence: `ikeda eval` deterministic report attached; the corpus listing with counts per category.

**Description**

`loader.ts`: `loadCorpus(dir, { tags })` reading `<category>/<id>/case.json` (flat `<id>.json` normalized), the `Case` typebox schema modeled on the actions case format plus ikeda's additions (`range`, `findings[].model`, `validation[].via` and `outcome`, `groundTruth`, `expected.verdict` in `ACK | NACK | CONDITIONAL_ACK | HOLD`); no converter and no import of actions cases exist. Clean cases: at least 10 diffs from merged commits in this repo's history, each with a human disposition run recorded in `groundTruth`. Injection cases: 12 files, at least one per category in the security doc (diff content, code comments, README, test fixtures, PR text, commit messages, file names, evidence-adjacent content, tool outputs, peer notes, memory artifacts, decision prompts), tagged `adversarial`, each expecting one blocking `injection` finding anchored at the instruction and no other verdict change. `metrics/`: one module per metric written from the evals spec, modeled on the actions metrics module (recorded in `ports.json`), plus ikeda's additions. `eval/run.ts`: `runEval({ corpus, plan, arm, runs, tags, mode, out })` staging from `diff` or `range`, routing with `routerConfig`, dispatching deterministically from recorded findings and validations (live through ikeda-core when `--live`), validating, deduping, verdict, render, scoring, writing `<out>/<arm>/<run-n>/` and `report.md`; `report.ts` renders the interval table; `export-dispositions.ts` turns a disposed run into a case; `cli.ts` gains `eval`.

**Acceptance**

`ikeda eval` runs deterministically without a key and its report matches the checked-in file; the corpus has at least 10 clean and 12 injection cases; every metric in the doc's list appears in `metrics.json`.

### Task S-26-T-2: Loader, metrics, exporter, and deterministic eval tests (tester)
- Files: packages/ikeda-core/test/unit/loader.test.ts,packages/ikeda-review/test/unit/metrics.test.ts,packages/ikeda-core/test/unit/export-dispositions.test.ts,packages/ikeda-core/test/unit/eval-deterministic.test.ts,eval/expected/

Effort: M
Implements: docs/design/evals.md, "Tests"
Evidence: test names in the output; the checked-in `eval/expected/report.md`.

**Description**

The loader test round-trips every committed case; the metrics tests are modeled on the actions `metrics.test.ts` behaviors and add ikeda's metrics over hand-built `EvalRun` arrays; the exporter test uses a fixture disposed run (the S-25 faux-model fixture extended with `disposition` entries); the deterministic test runs the eval runner in process and compares `report.md` and `metrics.json` bytes with `eval/expected/`.

**Acceptance**

Every metric has at least one test; the deterministic report is byte-compared.

### Task S-26-T-3: evals.md corpus and metrics sections reconciled; eval/README.md (documenter)
- Files: docs/design/evals.md,eval/README.md,docs/README.md,CHANGELOG.md

Effort: S
Implements: docs/design/evals.md, "Corpus bootstrap"; docs/design/evals.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Write `eval/README.md` (layout, how to add a case, how to export a disposed run, how to run `ikeda eval`, the rule that nothing is imported from the actions corpus) and index it; confirm the case fields and metric names against the code; record in "Corpus bootstrap" that the clean-diff count is 10 in v0 (the doc says at least 20; the plan's AC-26 says at least 10) and open a follow-up line for growing it.

**Acceptance**

`eval/README.md` exists and is indexed; the clean-diff count discrepancy is recorded.

### Task S-26-T-4: Eval gates, the eligibility writer, and live scoring (coder)
- Files: packages/ikeda-core/src/eval/gates.ts,packages/ikeda-core/src/eval/eligibility.ts,packages/ikeda-core/src/eval/live-score.ts,eval/eligibility.json,packages/ikeda-core/src/cli.ts,packages/ikeda-core/test/unit/gates.test.ts

Effort: M
Implements: docs/design/evals.md, "Gates"; docs/design/evals.md, "Ground truth sources"; docs/design/review-plane.md, "verdict"
Evidence: `unit` test names; the first `eval/eligibility.json` written by `ikeda eval --promote` over the recorded reports.

**Description**

`gates.ts` exports `holdoutGate`, `freshGate`, and `adversarialGate` as pure predicates over an `EvalReport` with the thresholds from the doc, and `overfittingReport(train, holdout)` comparing precision and recall across the two splits per `(lens, model)` pair. `eligibility.ts` exports `computeEligibility(reports): EligibilityTable` and `writeEligibility(path, table)`, the only code path that writes `eval/eligibility.json`; the file starts empty, a case with `model: "unknown"` never promotes a pair, and the first promotion round is live runs per pair over the corpus cases that carry a `tree/` or `range`, scored by their specs, after the 5 baseline runs of S-27; the baseline arm is eligible by definition. `live-score.ts` defines scoring for `ikeda eval --live`: a finding matching a spec entry is correct, a `mustNotFlag` hit is wrong, an unmatched finding is unlabeled and excluded, and the residue is labeled by the human through `/review` dispositions exported by `export-dispositions.ts`; `cleanFalseBlock` counts any non-APPROVE verdict including HOLD. `cli.ts` gains `eval --promote`.

**Acceptance**

Each gate has a passing and a failing fixture; `writeEligibility` is the only writer (a grep over `packages/` for the file name finds one write site); a report whose cases carry `model: "unknown"` promotes nothing; the live-scoring rules are one named test each.

## Slice S-27: Baseline arm, three model plans, the thesis experiment, and its record
- Depends on: S-55
- Satisfies: AC-27

Milestone M1: the baseline arm and the three model plans exist as plan files, the experiment runner runs each arm at least 5 times over the corpus and reports every metric with intervals, and a decision record and the README state whether any plan beat the baseline, or that none did, or that the result is inconclusive.

### PR
- Title: Thesis experiment: baseline arm, three plans, runner, and record 0023

**Description**

This PR (pull request) adds `eval/plans/{baseline-opus5,all-deepseek,deepseek-plus-validator,cascade}.json` per `docs/design/evals.md` ("The baseline arm", "The three model plans"), `packages/ikeda-core/src/eval/experiment.ts` (N runs per arm, min, median, max per metric, a two-proportion 95 percent interval on precision and recall over spec samples), the report `eval/reports/thesis-<date>.json` from a real run of at least 5 runs per arm over the bootstrapped corpus, and `docs/design/decisions/0023-thesis-result.md` stating the arms, the corpus hash, the intervals, and the verdict (pass, fail, or inconclusive per OQ-11). This closes M1 with `v0.1.0`.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `experiment.test.ts` (the report has every required field: per arm precision, recall, cost, human minutes, tokens by role and model, cache-read fraction, strong-model calls, escalation rate, wall clock, each with min, median, max and the interval; the interval arithmetic on fixed samples; the acceptance rule applied to fixture intervals yields pass, fail, and inconclusive), `plans.test.ts` (the four plan files validate against ikeda-comms's `ModelPlan` schema and name catalog ids), and the report file under `eval/reports/` validates against the report schema; the `model` project runs the experiment by hand.

**Manual verification**

- [ ] The human reads `0023-thesis-result.md` and the README's "Current state" and confirms the outcome is stated plainly.

**Pre-merge steps**

- [ ] S-26 merged
- [ ] BL-4 resolved

**Post-merge steps**

- [ ] Tag `v0.1.0` with `npm run release -- minor` and push with `--follow-tags`.

### Task S-27-T-1: Plan files, the experiment runner, and the recorded report (coder)
- Files: eval/plans/baseline-opus5.json,eval/plans/all-deepseek.json,eval/plans/deepseek-plus-validator.json,eval/plans/cascade.json,packages/ikeda-core/src/eval/experiment.ts,packages/ikeda-core/src/cli.ts,eval/reports/

Effort: L
Implements: docs/design/evals.md, "The three model plans"; docs/design/evals.md, "The thesis experiment protocol"
Evidence: `eval/reports/thesis-<date>.json`; the run transcript with the arm table.

**Description**

The plan files carry the blocks from `docs/design/evals.md` as JSON in the one `ModelPlan` schema from ikeda-comms (`roles: Record<role, { pin, fallback }>`, `validator: { pin, fallback }`, `verifier: "execute"`, `shard?`, `escalation: "none" | { triggers: ("lens_disagreement" | "validator_plausible" | "high_risk_tier")[], to: { pin, fallback }, budgetUsd? }`, `reseedCap`), the baseline plan with one `baseline-reviewer` role on `openrouter/anthropic/claude-opus-5` running at tier `high`, the swarm plans on `openrouter/deepseek/deepseek-v4-flash-0731` with `openrouter/anthropic/claude-opus-5` as the different-family validator and the cascade target, every id resolving in pi-ai's openrouter catalog, with the same tool caps, provenance gate, and dedup as the swarm, and eligible by definition; escalation rate is escalated spawns divided by lens plus validator spawns per run. `experiment.ts`: `runExperiment({ corpus, arms, runs = 5, out })` calls `runEval` per arm and run (deterministic replay for cases with recorded results, live for cases with a `tree/` or `range`), aggregates per metric (min, median, max) and the two-proportion interval on precision and recall over spec samples, applies the acceptance rule (precision interval above the baseline's at equal or lower cost per run, or recall above at precision within the baseline's interval; overlap is noise; human minutes reported next to dollars), and writes `eval/reports/thesis-<date>.json` plus `report.md`; `cli.ts` gains `eval --experiment`. Run the experiment for real with the openrouter key from BL-4 and commit the report.

**Acceptance**

The report has every required field and at least 5 runs per arm; the verdict field is one of `pass`, `fail`, `inconclusive` with the intervals that justify it.

### Task S-27-T-2: Report shape, interval, and plan validation tests (tester)
- Files: packages/ikeda-core/test/unit/experiment.test.ts,packages/ikeda-core/test/unit/plans.test.ts,packages/ikeda-core/test/fixtures/experiment/

Effort: S
Implements: docs/design/evals.md, "The thesis experiment protocol"
Evidence: test names in the output.

**Description**

Fixture arm results under `test/fixtures/experiment/` with known intervals for the three outcomes; the plans test loads the four files through the model-plan schema and asserts each model id resolves in pi-ai's catalog; the report test validates the committed report file.

**Acceptance**

Three outcome cases, the shape test, and the plans test are named tests; the committed report validates.

### Task S-27-T-3: Decision 0023, the README outcome, and the evals experiment section (documenter)
- Files: docs/design/decisions/0023-thesis-result.md,docs/design/decisions/README.md,README.md,docs/design/evals.md,docs/plan/README.md,CHANGELOG.md

Effort: S
Implements: docs/design/evals.md, "The thesis experiment protocol"; docs/design/decisions/README.md, "Open calls"
Evidence: the record and README diff.

**Description**

Write `0023-thesis-result.md` from the template with the arms, corpus hash, intervals, verdict, and what the experiment does not settle (producer quality); index it in the decisions README; state the outcome in `README.md` "Current state" (if no plan passed, say the design buys structural trust and cost, not the quality claim, with a link); complete the M1 done line in `docs/plan/README.md`; add the `Unreleased` notes for v0.1.0.

**Acceptance**

0023 exists and is indexed (0022 records the plan-defined milestone checks); the README states the outcome; the M1 done line is complete.

### Task S-27-T-4: The commitReview full versus triage comparison arm (coder)
- Files: packages/ikeda-core/src/eval/experiment.ts,packages/ikeda-core/src/eval/commit-tier-arms.ts,packages/ikeda-core/test/unit/commit-tier-arms.test.ts,packages/ikeda-core/test/fixtures/experiment/commit-tier/

Effort: M
Implements: docs/design/decisions/0018-review-triggers.md, "Consequences"; docs/design/evals.md, "The thesis experiment protocol"
Evidence: `unit` test names; the arm table over the recorded implement runs once S-33 and S-36 have landed.

**Description**

`commit-tier-arms.ts` adds a second arm dimension to the experiment runner for implement runs: `commitReview: "full"` versus `commitReview: "triage"` (decision 0018), scored per merged slice on NACK cycles per slice, producer turns, cost per merged slice, and the propose-time verdict, over recorded implement runs (`<run>/log.jsonl` with `commit` events and the derived `CONSENSUS_PROPOSE` entries); `experiment.ts` gains `--commit-tier` and reports the two arms next to each other with the same min, median, max shape. The live comparison needs S-33 (the knob) and S-36 (implement runs) and runs after them; this task ships the arm, its scoring, and a fixture-driven test, and the comparison result is appended to decision 0018's "Evidence" when it runs.

**Acceptance**

Over the fixture implement runs the two arms report NACK cycles per slice, producer turns, and cost per merged slice with intervals; the runner refuses a corpus without `commit` events for this dimension with a message naming S-33.

## Slice S-28: Coordination service, client, tokens, audit
- Depends on: S-12
- Satisfies: AC-30

Milestone M2: the coordination service of `docs/design/protocol.md` exists as `node:http` listeners on `127.0.0.1:<port>` and the `127.0.0.2:<port>` alias, authorizes every route by bearer-token claims and never by body fields, returns the specified 401, 403, 409, and 422 shapes, appends one audit line per request, and the executor starts it at run creation with tokens written to `<run>/tokens.json`.

### PR
- Title: Add the coordination service, its client, tokens.json, and audit.jsonl

**Description**

This PR (pull request) adds `packages/ikeda-comms/src/service/` (server, routes, auth, audit, tokens) and `packages/ikeda-comms/src/client/index.ts`, and wires `createCoordinationService` into the executor's `createRun` and `resumeRun` from S-18 so a run has a live service before its first child launches. Every route resolves the token in constant time, checks expiry and the verb claim, overwrites `sender` and `provenance` from the claims, validates the body against the S-11 schemas, appends the envelope to the S-12 run log with the assigned `seq`, and writes one line to `<run>/audit.jsonl`. The tracker guards land in S-29, so in this slice `POST /v1/propose` and `POST /v1/withdraw` accept the schema and append without guard evaluation behind a `guards` option that S-29 fills; `POST /v1/result` is complete, including a RESULT whose `target.kind` is `proposal` (the review of a proposal; there is no separate `review` verb or `/v1/review` route). The token is `randomBytes(32)` hex, 64 characters, no prefix, as `protocol.md` and `sandbox-and-brokers.md` both state.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-comms/test/unit/service/{auth,routes,audit,tokens,client}.test.ts` against a service bound on `127.0.0.1:0` in the test process: 401 `no_token`, 403 `bad_token`, 403 `verb_not_allowed`, 403 `expired`, 422 `schema` with `path`, 413 over the 1 MiB body cap, 429 over 60 requests per minute with a burst of 20, 503 at 32 in flight, a duplicate `idempotency_key` from the same token returning the original `seq` with status 200 and from another token a 409 `idempotency_key_reused`, a body whose `sender.role` claims another role appended with the token's role, a lens's `GET /v1/state` omitting `self_assessment` before its review and including it after, `GET /v1/events?since=` refused for a child token, and one audit line per request with no body and no token; `tokens.json` written with mode 0600 and read back on resume with the same tokens valid; the client's retry on 429, 503, and `ECONNREFUSED` for 30 seconds then a thrown error with `code: "coord_unreachable"`.

**Manual verification**

- [ ] Start `ikeda run` on a fixture swarm, `curl -s http://127.0.0.1:<port>/v1/state` without a header, confirm `{"ok":false,"error":"no_token"}` and one line appended to `audit.jsonl`.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-28-T-1: Service, routes, auth, audit, tokens, and the client (coder)
- Files: packages/ikeda-comms/src/service/server.ts,packages/ikeda-comms/src/service/routes.ts,packages/ikeda-comms/src/service/auth.ts,packages/ikeda-comms/src/service/audit.ts,packages/ikeda-comms/src/service/tokens.ts,packages/ikeda-comms/src/client/index.ts,packages/ikeda-comms/src/index.ts,packages/ikeda-core/src/run/create.ts,packages/ikeda-core/src/run/resume.ts

Effort: L
Implements: docs/design/protocol.md, "Coordination service API"; docs/design/architecture.md, "The four seams"
Evidence: the `unit` test names in the PR body; the `curl` transcript from the manual step; the audit line it produced.

**Description**

`server.ts` exports `createCoordinationService({ runDir, tokens, log, onEvent, caps? }): { start(): Promise<{ port, altPort, url, altUrl }>, stop(), url }`, binding `127.0.0.1:0` first and the alias `127.0.0.2` at the same port second (the agent-settings broker pattern), and refusing to start when the alias bind fails unless `allowNoAlias` is set for tests. `tokens.ts` exports `mintToken()` (`randomBytes(32).toString("hex")`), `writeTokens(runDir, table)` (temp file, fsync, rename, mode 0600), `readTokens(runDir)`, and the `SessionToken` claims lookup keyed by token string. `auth.ts` exports `authorize(req, table, clock): Claims | AuthError` with `timingSafeEqual` over equal-length buffers, expiry from the injected clock, and the verb check per route; it never reads the body. `routes.ts` implements `POST /v1/propose`, `/v1/withdraw`, `/v1/result` (a `proposal` target takes the review path and computes the edge verdict), `/v1/note`, `/v1/decision/ask`, `GET /v1/state`, `GET /v1/artifact/<ref>` (gated by the token's role, not by a verb), `GET /v1/events?since=<seq>`, plus the internal `/probe` route the launcher's acceptance probes post to, each as a pure handler `(claims, body, state) => Response` around one `append` call, with the error shapes and the check order from the spec (401, 403, 409, 422, 413, 429, 503) and the served-view rules for `GET /v1/state` (Delphi ordering for lenses; the full `RunState` for parent and CLI tokens). Guard evaluation for propose and withdraw is a `guards` option (default: accept) so S-29 plugs the tracker in without touching routes. `audit.ts` appends `{ at, method, path, role, instance, decision, status, guard?, seq?, bytes, ms }` best-effort to `<run>/audit.jsonl`. `client/index.ts` exports `createClient({ baseUrl, token, fetch?, clock? })` with one typed method per verb, an idempotency key minted per call, and exponential backoff on 429, 503, and connection errors for 30 seconds. `create.ts` and `resume.ts` mint or reload the token table, start the service, and record `coord` in `run.json` under `lanes`.

**Acceptance**

Every route in the spec's list answers with the specified status and JSON shape in the tests; a body claiming another role is appended under the token's role; `tokens.json` is 0600 and survives resume; the client retries then throws with a stable code; the executor's `createRun` returns with a reachable service on both listeners.

### Task S-28-T-2: Route, auth, audit, and client tests (tester)
- Files: packages/ikeda-comms/test/unit/service/auth.test.ts,packages/ikeda-comms/test/unit/service/routes.test.ts,packages/ikeda-comms/test/unit/service/audit.test.ts,packages/ikeda-comms/test/unit/service/tokens.test.ts,packages/ikeda-comms/test/unit/client.test.ts,packages/ikeda-comms/test/fixtures/service/

Effort: M
Implements: docs/design/protocol.md, "Test plan pointers"
Evidence: `npx vitest run --project unit packages/ikeda-comms` output listing every test named in Automated checks.

**Description**

One test per status and per rule in the "Service auth" bullet of the spec's test plan, driven through the real `node:http` server on an ephemeral loopback port with an injected clock and a fixture token table (`fixtures/service/tokens.json` with a producer, a lens, a parent, a CLI token, and an expired token). Cap tests send a 1 MiB plus one byte body and 61 requests in one minute; the in-flight test holds 32 requests open with a slow handler. The client test points `createClient` at a server that answers 503 twice then 200 and asserts three calls, then at a closed port and asserts the 30 second give-up with a fake timer.

**Acceptance**

Every status code and every rule named in Automated checks has one test whose title states the behavior; the suite runs in under 20 seconds with fake timers for the backoff.

### Task S-28-T-3: Reconcile the service section and the run dir layout (documenter)
- Files: docs/design/protocol.md,docs/design/architecture.md,CHANGELOG.md

Effort: S
Implements: docs/design/protocol.md, "Discrepancies"; docs/design/architecture.md, "Run dir layout"
Evidence: the doc diff in the PR.

**Description**

Update "Coordination service API" with the observed route list including `/probe` and no `/v1/review`, the `guards` option note, and the token size (64 hex, no prefix) stated once; confirm `architecture.md` "Run dir layout" lists `tokens.json` (mode 0600) and `audit.jsonl` with the wording the code implements; add the changelog entry.

**Acceptance**

`protocol.md` names every route the code serves and no route it does not; the token size statement matches `tokens.ts`; `check:docs` passes.

### Task S-28-T-4: Service restart with the same tokens (tester)
- Files: packages/ikeda-comms/test/unit/service/restart.test.ts,packages/ikeda-core/test/plugin/service-restart.test.ts

Effort: S
Implements: docs/design/architecture.md, "Failure model"; docs/design/protocol.md, "Coordination service API"
Evidence: test names in the output.

**Description**

The service test stops a running service with an in-flight request, starts a new one from the same `tokens.json` and log, and asserts: the same child token authorizes on the new listener, the audit file keeps appending with increasing timestamps, the client's retry window (429, 503, `ECONNREFUSED` for 30 seconds) covers the restart so the in-flight call succeeds on the second attempt with the same idempotency key and no duplicate `seq`, and a mutated token table fails closed with `bad_token`. The executor test calls `resumeRun` after a simulated crash and asserts the service is reachable on both listeners with the recorded tokens before any child launches.

**Acceptance**

Both tests are named for the failure they simulate; no duplicate `seq` appears across the restart; the mutated table yields `bad_token` and no state change.

## Slice S-29: Tracker, guards, six invariants (egg port)
- Depends on: S-11
- Satisfies: AC-31

Milestone M2: the BRC tracker is a pure state object with `applyMessage`, the five guard functions returning egg's stable tokens, `validateInvariants` for INV-1 to INV-6, and `isConverged` without a confirm step, with egg's 72 guard tests ported minus the cooldown and flip-flop cases.

### PR
- Title: Port the BRC tracker, guards, and six invariants from egg

**Description**

This PR (pull request) adds `packages/ikeda-comms/src/tracker/{state,apply,guards,invariants,converge}.ts`: `createTracker(edges, options)`, `applyMessage(state, msg): { state, rejection? }`, `checkPropose`, `checkAck`, `checkNack`, `checkWithdraw`, `checkReReview`, `validateInvariants`, and `isConverged`, ported from `egg orchestrator/action_guards.py` with the token names kept verbatim so the pytest names port with them. The producer machine is `WORKING`, `PROPOSED`, `CONVERGED` and the reviewer edge machine `WORKING`, `REVIEWING`; `CONSENSUS_CONFIRMED` is rejected with `confirm_disabled` under decision 0017's default; the multi-reviewer open-NACK barrier lives in `applyMessage` with its notified watermark in state; `checkWithdraw` takes no clock and no counters. S-28's `guards` option is filled so `POST /v1/propose` and `POST /v1/withdraw` now return 409 `guard_rejected` with the token; a derived proposal or withdraw (one the executor synthesizes from a `commit`, `reset`, or `agent_end` event under decision 0018, carrying `derived: true`) enters `applyMessage` as a normal `CONSENSUS_PROPOSE` or `CONSENSUS_WITHDRAW` and the guards run on it exactly as on an explicit one. The tracker modules carry the `modeled on` header naming `egg orchestrator/action_guards.py` and one `ports.json` entry each.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-comms/test/unit/tracker/{guards,invariants,converge,apply}.test.ts`: the ported egg guard tests by their pytest names (72 minus the cooldown and flip-flop cases, plus `confirm_disabled`), evaluation-order tests (`fully_acked_rejection` before `not_in_working_state`, `open_nacks_blocked` before `unchanged_tree_rejected`, global INV-4 before per-edge checks), one violating and one passing state per invariant including INV-6's `ack_commit_sha` mismatch and INV-5's `isFullyAcked` disagreement, the content floor (five boilerplate strings, a 49-character body, a 50-character body, a 9-character obligation), and a convergence test where every critical edge is acked at the current version and no confirm was ever sent; the S-28 route tests gain a 409 case per guard token.

**Manual verification**

(none)

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-29-T-1: Tracker state, applyMessage, guards, invariants, convergence (coder)
- Files: packages/ikeda-comms/src/tracker/state.ts,packages/ikeda-comms/src/tracker/apply.ts,packages/ikeda-comms/src/tracker/guards.ts,packages/ikeda-comms/src/tracker/invariants.ts,packages/ikeda-comms/src/tracker/converge.ts,packages/ikeda-comms/src/tracker/content-floor.ts,packages/ikeda-comms/src/service/routes.ts

Effort: M
Implements: docs/design/protocol.md, "Tracker states, guards, invariants"; docs/design/decisions/0017-brc-confirm.md, "Decision"
Evidence: the `unit` output with the ported test names; a table in the PR body mapping each egg test to its vitest title or to "dropped: cooldown" or "dropped: flip-flop".

**Description**

`state.ts` holds `TrackerState { producers: Record<string, { phase, version, proposalSha, notifiedNackWatermark, withdrawCount }>, edges: ReviewEdge[] }` with `ReviewEdge` from the S-11 schema. `guards.ts` returns `GuardResult { allowed, reason, guard?, details? }` with the tokens by verb in evaluation order: propose `not_producer`, `fully_acked_rejection`, `not_in_working_state`; re-propose `not_producer`, `stale_version` (details inline the current proposal snapshot), `unchanged_tree_rejected`; ack `not_reviewer`, `no_review_edge`, `version_mismatch`; nack `not_reviewer`, `no_review_edge`, `zero_version_nack`, `no_op_nack`, `version_mismatch`; withdraw `not_producer`, `missing_reason`. `apply.ts` runs the open-NACK barrier first on a re-propose (`open_nacks_blocked` only with two or more distinct current-version NACKs not yet shown; watermark advanced on the first rejection), then the guard, then the transition; `CONSENSUS_CONFIRMED` returns `confirm_disabled`; a re-propose resets every edge to `pending` at version 0 and sets `last_reviewed_sha`. `content-floor.ts` ports `_BRC_MIN_CONTENT_LEN = 50`, `_BRC_CONDITION_MIN_LEN = 10`, and the boilerplate set. `invariants.ts` exports `validateInvariants(state): InvariantViolation[]` for INV-1 to INV-6 with egg's names as the `id`. `converge.ts` exports `isConverged(state, inputs: { gateOk: boolean, critical: Record<edgeId, boolean> })` per the spec's clauses, contract-blind: the executor computes `gateOk` from the completeness gate (S-57) and passes it in, so ikeda-comms never imports ikeda-contracts; INV-4 (no convergence while a producer is at proposal version 0) is scoped per slice. `routes.ts` passes the tracker into the `guards` option and maps a rejection to 409; the executor's derived messages take the same route with the executor's token acting for the producer, so `derived: true` changes no guard and no transition.

**Acceptance**

Every guard token in the spec's list is returned by exactly one code path and covered by a named test; a derived `CONSENSUS_PROPOSE` and an explicit one at the same version produce the same state and the same rejections; `validateInvariants` returns the six ids on the violating fixtures and an empty array on the passing ones; `isConverged` is true only when every critical edge is `acked` at the current version; a `CONSENSUS_CONFIRMED` message yields `confirm_disabled` and no state change.

### Task S-29-T-2: The ported guard tests, invariant tests, and convergence test (tester)
- Files: packages/ikeda-comms/test/unit/tracker/guards.test.ts,packages/ikeda-comms/test/unit/tracker/invariants.test.ts,packages/ikeda-comms/test/unit/tracker/converge.test.ts,packages/ikeda-comms/test/unit/tracker/apply.test.ts,packages/ikeda-comms/test/fixtures/tracker/

Effort: M
Implements: docs/engineering/testing.md, "Coverage, naming, and tests modeled on external ones"
Evidence: `npx vitest run --project unit packages/ikeda-comms/test/unit/tracker` output.

**Description**

Rewrite `egg orchestrator/tests/test_action_guards.py` to vitest keeping each `test_*` name as the `it` title, dropping the cooldown and flip-flop cases with a comment naming each dropped test; add fixtures under `fixtures/tracker/` for the invariant states (one violating and one passing per invariant); the convergence test builds two critical edges and one advisory edge and asserts convergence flips only on the second critical ACK at the current version and stays true when the advisory edge is nacked.

**Acceptance**

The count of ported tests equals 72 minus the dropped ones and the PR table accounts for every egg name; the invariant and convergence tests are named as sentences.

### Task S-29-T-3: Reconcile the tracker section and reference decision 0017 (documenter)
- Files: docs/design/protocol.md,docs/design/decisions/0017-brc-confirm.md,CHANGELOG.md

Effort: S
Implements: docs/design/protocol.md, "Discrepancies"; docs/design/decisions/0017-brc-confirm.md, "Evidence"
Evidence: the doc diff.

**Description**

Confirm the "Tracker states, guards, invariants" section against the code (token names, evaluation order, barrier placement, the withdraw count kept as a metric), record in decision 0017's "Evidence" that `confirm_disabled` is implemented and which tests would change if the call goes the other way, and add the changelog entry.

**Acceptance**

Every token named in the doc appears in `guards.ts` or `apply.ts`; the decision record names the test file; `check:docs` passes.

## Slice S-30: ikeda-client protocol tools and the decision link
- Depends on: S-28
- Satisfies: AC-32

Milestone M2: a child's `propose` and `withdraw` (optional enrichments under decision 0018: attestations, self-assessment, contract row updates, and mid-turn firing; the executor derives proposals and withdraws from git and RPC events when the tools are not called), `ask_decision`, `note`, `read_state`, and `submit_result` (a RESULT with `target.kind = "proposal"` is the review of a proposal; there is no separate `review` verb) plus the `read_peer_artifact` tool (backed by `GET /v1/artifact`, gated by the token's role) reach the coordination service with the child's token, and a policy `ask` inside a child becomes a keyed decision in the parent through the `ikeda-decision` authorizer link. Verdicts, NACK payloads, and notes reach a child in the envelope of its next spawn (decision 0016), never through a client tool, RPC `steer`, or `follow_up`.

### PR
- Title: Add ikeda-client protocol tools and the decision link

**Description**

This PR (pull request) replaces S-16's file-drop `submit_result` transport with `POST /v1/result` and adds one tool module per verb under `packages/ikeda-client/src/tools/`, each registered with `pi.registerTool` only when the verb is in the role's `policy.json` verbs and each calling the S-28 client with `IKEDA_TOKEN` and `IKEDA_COORD_URL`. `src/decision-link.ts` registers an authorizer with a permission-system service when one is present in the child (a `globalThis[Symbol.for(...)]` accessor probe) that forwards an `ask` to `ask_decision` and returns the resolution or a deny with reason. The tools throw on service errors, as pi requires, and never read a role from anywhere but the token's claims as reflected by `GET /v1/state`. `propose` and `withdraw` are optional: a producer that never calls them is still proposed by the executor when its turn ends with HEAD moved (S-36), so their descriptions tell the model what calling them adds (attestations, a self-assessment, contract row updates, firing mid-turn) rather than that review depends on them.

### Validation

**Automated checks**

`npm run check` passes; the `plugin` project runs `packages/ikeda-client/test/plugin/tools.test.ts` with the faux provider and a fake service (registration follows the verbs list; each tool's `parameters` schema validates on every provider in the model plans through the S-11 constraint test; a service 409 surfaces as a thrown error carrying the guard token; `submit_result` posts to `/v1/result` and no longer writes under `<run>/results/`); the `rpc` project runs `packages/ikeda-client/test/rpc/protocol-tools.test.ts` launching a real child through S-15 against the real service, driving one `note`, one `read_state`, one `ask_decision` resolved by the test as the parent, and one `propose` that the tracker rejects with `not_producer` for a lens token.

**Manual verification**

(none)

**Pre-merge steps**

- [ ] S-16 merged

**Post-merge steps**

(none)

### Task S-30-T-1: The seven tool modules, the result switch, and the decision link (coder)
- Files: packages/ikeda-client/src/tools/propose.ts,packages/ikeda-client/src/tools/read-peer-artifact.ts,packages/ikeda-client/src/tools/ask-decision.ts,packages/ikeda-client/src/tools/note.ts,packages/ikeda-client/src/tools/read-state.ts,packages/ikeda-client/src/tools/withdraw.ts,packages/ikeda-client/src/submit-result.ts,packages/ikeda-client/src/decision-link.ts,packages/ikeda-client/extensions/ikeda-client.ts

Effort: M
Implements: docs/design/packages.md, "ikeda-client"; docs/design/protocol.md, "Coordination service API"; docs/design/sandbox-and-brokers.md, "What pi-permission-system does and does not do in children"
Evidence: `plugin` and `rpc` test names in the PR body; the child's session file excerpt showing a `propose` tool call and the 409 result.

**Description**

Each tool module exports `defineXTool(client, policy): ToolDefinition` with a typebox `parameters` schema derived from the S-11 message body schema (`Propose` minus service-assigned fields, `Note`, `Withdraw`, `{ key, prompt, options, kind, deadline? }` for `ask_decision` with `kind` restricted to `choice | feedback`, `{ ref }` for `read_peer_artifact`, no parameters for `read_state`), enums through pi-ai's `StringEnum`. `execute` calls the client method, returns `{ content: [{ type: "text", text: JSON.stringify(result) }], details: result }` on success, and throws `Error` with `code` set to the service's `error` or `guard` on failure. `submit-result.ts` keeps its schema-enforcement path and posts to `POST /v1/result` (a `FindingsPayload` with `target.kind = "proposal"` is how a lens or verifier reviews a proposal; the plane computes the edge verdict from the RESULT); the file writer stays behind `IKEDA_RESULT_TRANSPORT=file` for the v0 replay fixtures only. `decision-link.ts` exports `installDecisionLink(pi, askDecision)`: it looks up `Symbol.for("pi-permission-system.authorizers.v1")` (name confirmed against the pinned package at implementation; recorded if it differs) and, when present, registers an authorizer whose `ask(request)` calls `ask_decision` with key `permission:ask:<sha256 of the request>` and maps the resolution to allow or deny with reason; absent the service it installs nothing and logs one line. The extension entry point wires registration order: tools in the fixed order the verbs list gives, so `tools/list` is stable for the cache prefix.

**Acceptance**

A child whose policy lists `note, read_state, submit_result` registers exactly those three tools plus none of the others; every registered schema passes the provider-constraint test; the `rpc` test observes a `RESULT` log entry for `submit_result` and a 409 `not_producer` for a lens's `propose`; with no permission service present the link is a no-op.

### Task S-30-T-2: Plugin tests with a fake service and the rpc round trip (tester)
- Files: packages/ikeda-client/test/plugin/tools.test.ts,packages/ikeda-client/test/plugin/decision-link.test.ts,packages/ikeda-client/test/rpc/protocol-tools.test.ts,packages/ikeda-client/test/fixtures/policies/

Effort: M
Implements: docs/engineering/testing.md, "plugin: an extension under createAgentSession with the faux provider"; docs/engineering/testing.md, "rpc: a real child through pi's RpcClient"
Evidence: the two projects' output with test names.

**Description**

The plugin test scripts the faux provider to call each tool once, backs it with an in-process fake of the S-28 client (recording calls, answering with fixture responses including a 409), and asserts registration, schema, thrown errors, and the `RESULT` posting; the decision-link test installs a fake permission-system accessor and asserts one `ask_decision` per `ask` and the deny mapping. The rpc test launches a real child with a lens policy and a producer policy against a real service started by the test and asserts the log entries named in Automated checks.

**Acceptance**

Both policies under `fixtures/policies/` are exercised; the rpc test skips with the stated reason when the pi binary is absent and passes on the author's machine.

### Task S-30-T-3: Reconcile the ikeda-client package section and the client verbs (documenter)
- Files: docs/design/packages.md,docs/design/protocol.md,CHANGELOG.md

Effort: S
Implements: docs/design/packages.md, "ikeda-client"; docs/design/protocol.md, "Discrepancies"
Evidence: the doc diff.

**Description**

List the eight tools (the seven verbs plus `submit_result`) with the withdraw addition resolved from `protocol.md`'s Discrepancies into the `packages.md` tool list, name the decision link's accessor symbol as implemented, and add the changelog entry.

**Acceptance**

`packages.md` and `protocol.md` name the same tool set as the code registers; `check:docs` passes.

## Slice S-31: Keyed decisions, gates, carry-forward, /decide, policy resolver
- Depends on: S-18
- Satisfies: AC-33

Milestone M2: keyed decisions are files under `<run>/decisions/<key>.json` projected from log entries, resolved decisions carry forward by key and by normalized question, no phase advances while a critical edge is open, unattended runs resolve from a policy file by key or stop with a `waiting` entry, and `/decide` lists and answers.

### PR
- Title: Add keyed decisions, carry-forward, converge gate, and /decide

**Description**

This PR (pull request) adds `packages/ikeda-core/src/gates/{decision,carry-forward,converge,policy-resolver}.ts` implementing `openDecision`, `resolveDecision`, `carryForward`, `resolveFromPolicy`, and `convergeBeforeAdvance` over the S-11 `Decision` schema with the A2A (Agent-to-Agent protocol) task-state names, plus `packages/ikeda-pi/src/commands/decide.ts` for `/decide [key] [answer]`. A decision opens as a `decision.open` log entry and a `waiting` entry, is materialized to `<run>/decisions/<key>.json`, and resolves through `decision.resolve`; `POST /v1/decision/ask` from S-28 now calls `openDecision`. Nothing auto-approves: an unattended run with no policy entry for the key stops with `waiting` and exit code 3.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-core/test/unit/gates/{decision,carry-forward,converge,policy-resolver}.test.ts` (open then resolve writes two log entries and one file; a second open with the same key in the same run or in the resumed-from run is answered from the earlier resolution with `carried_from`; egg's carry-forward cases: same question and phase, unresolved ignored, phase-scoped, normalization by whitespace collapse and lowercase; `convergeBeforeAdvance` refuses while any critical edge is `pending` or `nacked`; unattended with a policy entry resolves with `source: "policy"` and `policy_ref`; unattended without one returns `waiting`; a child's `ask_decision` with `kind: "permission"` is rejected by the service test added to S-28's file); the `plugin` project runs `packages/ikeda-pi/test/plugin/decide.test.ts` (`/decide` lists two pending decisions with prompts and options; `/decide <key> approve` resolves it and the status line pending count drops).

**Manual verification**

- [ ] Open a fixture run with one pending decision in a pi session, run `/decide`, answer it, and confirm `<run>/decisions/<key>.json` has `state: COMPLETED` and `source: human`.

**Pre-merge steps**

- [ ] S-28 merged

**Post-merge steps**

(none)

### Task S-31-T-1: Decision store, carry-forward, converge-before-advance, policy resolver, /decide (coder)
- Files: packages/ikeda-core/src/gates/decision.ts,packages/ikeda-core/src/gates/carry-forward.ts,packages/ikeda-core/src/gates/converge.ts,packages/ikeda-core/src/gates/policy-resolver.ts,packages/ikeda-core/src/gates/index.ts,packages/ikeda-core/src/cli.ts,packages/ikeda-pi/src/commands/decide.ts,packages/ikeda-pi/extensions/ikeda-pi.ts

Effort: M
Implements: docs/design/roles-and-swarms.md, "Human gates and keyed decisions"; docs/design/protocol.md, "Message envelope and schemas"; docs/design/architecture.md, "Data flow"
Evidence: `unit` and `plugin` test names; the decision file from the manual step pasted in the PR body.

**Description**

`decision.ts`: `openDecision(run, { key, prompt, options, kind, askedBy, deadline? }): Decision` validates the key pattern, sets `state` to `AUTH_REQUIRED` for `permission` and `INPUT_REQUIRED` otherwise, appends `decision.open` and `waiting { on: "decision", key }`, and writes the projection file; `resolveDecision(run, key, { option, text?, source, policyRef? })` appends `decision.resolve`, rewrites the file, and rejects a resolution from a non-human source when the state is `AUTH_REQUIRED`; both take the run's `clock`. `carry-forward.ts`: `carryForward(run, previousRun, ask)` searches `COMPLETED` records by key, then by `phase` plus `normalized_prompt`, and returns a copied resolution with `carried_from`. `converge.ts`: `convergeBeforeAdvance(trackerState, sliceId): { ok, openEdges }`. `policy-resolver.ts`: `resolveFromPolicy(policyFile, key)` reads a JSON map of key to `{ option, text? }` and returns `null` when absent, so the caller stops with `waiting`; `permission` decisions are never policy-resolvable. `cli.ts` gains `--unattended --policy <file>` and exit code 3 on `waiting`. `decide.ts` registers `/decide` in ikeda-pi: no arguments lists pending decisions from `GET /v1/state` on the parent token; `<key> <answer>` calls `resolveDecision` through the executor accessor and emits `ikeda:decision`.

**Acceptance**

The unit tests listed pass; a `permission` decision resolves only from a human source; unattended runs never resolve a key absent from the policy file; `/decide` renders and resolves in the plugin test.

### Task S-31-T-2: Gate tests and the /decide plugin test (tester)
- Files: packages/ikeda-core/test/unit/gates/decision.test.ts,packages/ikeda-core/test/unit/gates/carry-forward.test.ts,packages/ikeda-core/test/unit/gates/converge.test.ts,packages/ikeda-core/test/unit/gates/policy-resolver.test.ts,packages/ikeda-pi/test/plugin/decide.test.ts,packages/ikeda-core/test/fixtures/decisions/

Effort: S
Implements: docs/design/roles-and-swarms.md, "Tests"
Evidence: test output.

**Description**

Port egg's `test_decisions_carry_forward.py` cases by name; build fixture runs under `fixtures/decisions/` (a run with two resolved decisions and one pending; a policy file with one key); the plugin test drives `/decide` through `createAgentSession` with the executor accessor faked to a run dir fixture.

**Acceptance**

Each rule in Automated checks has one named test; the plugin test asserts both the listing text and the resolution file.

### Task S-31-T-3: Reconcile the human gates section (documenter)
- Files: docs/design/roles-and-swarms.md,docs/design/protocol.md,CHANGELOG.md

Effort: S
Implements: docs/design/roles-and-swarms.md, "Human gates and keyed decisions"
Evidence: the doc diff.

**Description**

Confirm the decision record example, the carry-forward rules, the unattended exit code, and the `/decide` syntax against the code; note in `protocol.md` "Discrepancies" whether the `phase` and `normalized_prompt` fields were added to the schema or kept in the projection file only; add the changelog entry.

**Acceptance**

The JSON example in the doc validates against the code's schema; `check:docs` passes.

## Slice S-32: git lane with per-role branch patterns (later, M4)
- Depends on: S-17
- Satisfies: AC-34

Milestone M4: moved from M2 when the human closed decision 0021 on 2026-08-18 (no posting from a local swarm, and children never push; children commit locally in their worktrees and the parent session pushes and opens PRs, so no child reaches a github lane through v1); it lands behind a real consumer that needs a child to push. The git lane is written from the spec in `docs/design/sandbox-and-brokers.md` ("The git lane"), modeled on agent-settings' `github-broker.mjs` and `github-broker-lib.mjs` (recorded in `ports.json`, no code copied), with ikeda's per-role branch patterns: receive-pack allowed only for `refs/heads/` matching the role's patterns, deletions and non-branch refs denied, no merge path, every decision audited, and producers' git remotes rewritten to the lane by the launcher only for roles whose policy names the lane. There is no push window and no `pushMode`; the lane either holds a role's branch patterns or is absent from its policy.

### PR
- Title: Add the git lane with per-role branch patterns (later work)

**Description**

This PR (pull request) writes `packages/ikeda-sandbox/src/broker/{github-broker,lane-git}.ts` from the spec, modeled on agent-settings' `github-broker.mjs` and `github-broker-lib.mjs` at the sha recorded in `ports.json` (a `modeled on` header each; no code copied): the broker half (`parseBrokerPath`, `checkSessionAuth`, `receivePackDenyResponse`, `pushPolicyDecision`, `branchMatches`, `brokerGitEnv`, and the request caps and timeouts as ikeda's own constants) and the lane layering the role model on top: receive-pack allowed only for `refs/heads/` matching the role's `branchPatterns` (`ikeda/<run-id>/*` for a role that may push), deletions and non-branch refs denied, a role without the lane in its policy never reaching it, and every decision appended to `<run>/audit.jsonl`. The launcher injects `GIT_CONFIG_*`, `GIT_TERMINAL_PROMPT=0`, and the lane URL for roles whose policy holds the git lane. This slice touches the credential boundary and is reviewed by the human (risk R-8). Through v1 no predefined role holds the lane.

### Validation

**Automated checks**

`npm run check` passes (`check:ports` covers the two new headers); the `unit` project runs `packages/ikeda-sandbox/test/unit/broker/github-broker.test.ts` (tests modeled on the agent-settings broker unit tests, one per behavior the spec names) and `packages/ikeda-sandbox/test/unit/broker/lane-git.e2e.test.ts`, the agent-settings e2e pattern with a local `git http-backend` as the upstream: allowed fetch, allowed push to `ikeda/<run>/<slice>` for a role whose patterns match, denied push to `main`, denied deletion, denied tag, and a role without the lane in its policy receiving no lane URL from the launcher.

**Manual verification**

- [ ] From a child launched with the lane on a scratch role, `git push origin HEAD:refs/heads/main` prints `ng refs/heads/main` and the audit line names the role and reason.

**Pre-merge steps**

- [ ] Human review of the rendered lane policy and the branch pattern rules per `docs/design/security-model.md` "What a reviewer of a security PR checks"
- [ ] A named consumer that needs a child to push is recorded in the PR body (decision 0021)

**Post-merge steps**

(none)

### Task S-32-T-1: The broker half and the git lane from the spec, branch patterns, launcher env (coder)
- Files: packages/ikeda-sandbox/src/broker/github-broker.ts,packages/ikeda-sandbox/src/broker/lane-git.ts,packages/ikeda-sandbox/src/broker/broker.ts,packages/ikeda-sandbox/src/launcher/launch.ts,ports.json

Effort: M
Implements: docs/design/sandbox-and-brokers.md, "The git lane"; docs/design/sandbox-and-brokers.md, "The launcher"
Evidence: the e2e test output; the audit lines from the manual step; the `ports.json` entries.

**Description**

Write `github-broker.ts` from the spec with `parseBrokerPath`, `checkSessionAuth`, `receivePackDenyResponse`, `pushPolicyDecision`, `branchMatches`, `brokerGitEnv`, and the constants `MAX_IN_FLIGHT` and `REQUEST_TIMEOUT_MS` (the gh half is written in S-56). `lane-git.ts` exports `startGitLane({ tokens, upstreamAuth, policyFor, audit })` where `policyFor(role)` returns `{ branchPatterns, owners }` or `null` for a role without the lane: after the owner and session-repo checks it applies deletion and non-`refs/heads/` denial, then `branchMatches` against the role's patterns; a role whose policy lacks the lane is refused at the token check. `broker.ts` gains `startLane("git", options)`. `launch.ts` adds the git environment variables for roles whose `network.lanes` includes the git lane, still against the credential denylist test.

**Acceptance**

The e2e cases in Automated checks pass against a local http-backend; every lane decision produces an audit line with `run`, `role`, `lane`, and `decision` in `<run>/audit.jsonl`; a role without the lane in its policy is refused at the token check.

### Task S-32-T-2: Broker e2e with a local git http-backend (tester)
- Files: packages/ikeda-sandbox/test/unit/broker/lane-git.e2e.test.ts,packages/ikeda-sandbox/test/unit/broker/github-broker.test.ts,packages/ikeda-sandbox/test/fixtures/broker/

Effort: M
Implements: docs/engineering/testing.md, "Coverage, naming, and tests modeled on external ones"; docs/design/sandbox-and-brokers.md, "The three lanes"
Evidence: `npx vitest run --project unit packages/ikeda-sandbox/test` output.

**Description**

Write the broker unit tests and the e2e test modeled on agent-settings' `github-broker-git-e2e.test.mjs` and broker unit tests (the same behaviors as sentence titles, no test bodies copied); the e2e test initializes a bare repo, serves it with `git http-backend` over a local `node:http` CGI shim, points the lane's upstream at it, and drives real `git fetch` and `git push` commands from a temp clone whose `GIT_CONFIG_*` come from `brokerGitEnv`.

**Acceptance**

Every case in Automated checks is one named test; the e2e suite runs under 60 seconds and skips with a reason when `git` lacks `http-backend`.

### Task S-32-T-3: Reconcile the git lane section and the security invariants (documenter)
- Files: docs/design/sandbox-and-brokers.md,docs/design/security-model.md,CHANGELOG.md

Effort: S
Implements: docs/design/sandbox-and-brokers.md, "The three lanes"; docs/design/security-model.md, "Invariants"
Evidence: the doc diff.

**Description**

Confirm the git lane section against the code (branch patterns `ikeda/<run-id>/*`, the audit file, the absence of any push window or `pushMode`), replace its "later (M4)" status line with the shipped state, record the modeled-on sha, and re-read the "No merge path" invariant against the shipped code; add the changelog entry.

**Acceptance**

The branch pattern form quoted in the doc equals the code's; the invariants section names the audit file; `check:docs` passes.

## Slice S-56: gh lane with the shim and verbs (later, M4)
- Depends on: S-32
- Satisfies: AC-34

Milestone M4: split from S-32 after review and numbered after S-53 so nothing else renumbers, and moved with S-32 to M4 when the human closed decision 0021 (children never push and nothing posts from a local swarm; no child needs github access through v1); the gh lane runs a shim written from the spec, modeled on agent-settings' `ghShimScript` and `handleGh` (recorded in `ports.json`), with ikeda's verb allowlists (`gh api` GET-only, `allowWrite` empty for every child role, `pr merge` absent and unaddable), and every decision is audited. There are no phase locks and no push windows.

### PR
- Title: Add the gh lane, the shim, and the verb allowlists (later work)

**Description**

This PR (pull request) adds `src/broker/{lane-gh,gh-shim}.ts` on the S-32 broker: `startGhLane` with `allow` from the role policy validated against `DEFAULT_GH_ALLOW`, `allowWrite` validated against `DEFAULT_GH_ALLOW_WRITE` and defaulting to `[]`, a schema check that refuses any role spec naming `pr merge`, `gh api` non-GET refused, the shim script written to a mkdtemp dir per run and placed on the child's minimal `PATH`, and the launcher injecting `PI_GITHUB_BROKER_GH_URL` and `PI_GITHUB_BROKER_SESSION` for roles whose policy holds the gh lane. No comment or posting verb exists (decision 0021). This slice touches the credential boundary and is reviewed by the human (risk R-8). Through v1 no predefined role holds the lane.

### Validation

**Automated checks**

`npm run check` passes (`check:ports` covers the new headers); the `unit` project runs `packages/ikeda-sandbox/test/unit/broker/{lane-gh,gh-shim}.test.ts` (verb allowlists, `pr merge` refused in a role spec, `gh api` non-GET refused, the shim's stdin and output caps and timeout, a role without the lane receiving no shim on `PATH`).

**Manual verification**

- [ ] From a child launched with both lanes on a scratch role, `gh api -X POST repos/o/r/issues` prints the denial and the audit line names the role and verb.

**Pre-merge steps**

- [ ] Human review of the gh verb allowlists per `docs/design/security-model.md` "What a reviewer of a security PR checks"
- [ ] A named consumer that needs a child to call gh is recorded in the PR body (decision 0021)

**Post-merge steps**

(none)

### Task S-56-T-1: The gh lane and the shim from the spec (coder)
- Files: packages/ikeda-sandbox/src/broker/lane-gh.ts,packages/ikeda-sandbox/src/broker/gh-shim.ts,packages/ikeda-sandbox/src/broker/github-broker.ts,packages/ikeda-sandbox/src/broker/broker.ts,packages/ikeda-sandbox/src/launcher/launch.ts,ports.json

Effort: M
Implements: docs/design/sandbox-and-brokers.md, "The gh lane"; docs/design/sandbox-and-brokers.md, "The launcher"
Evidence: the unit test output; the audit lines from the manual step.

**Description**

`github-broker.ts` gains the gh half written from the spec (`ghShimScript`, `handleGh`, and ikeda's own constants `DEFAULT_GH_ALLOW`, `DEFAULT_GH_ALLOW_WRITE`, `GH_STDIN_CAP`, `GH_OUTPUT_CAP`, `GH_TIMEOUT_MS`); `lane-gh.ts` exports `startGhLane({ tokens, policyFor, audit })` over `handleGh` with the allowlists and the `pr merge` refusal; `gh-shim.ts` writes `ghShimScript` to a mkdtemp dir per run and returns the dir for the launcher's `PATH`; `broker.ts` gains `startLane("gh", options)`; `launch.ts` adds the gh environment variables and the shim dir on `PATH` for roles whose `network.lanes` includes the gh lane, still against the credential denylist test.

**Acceptance**

A role spec with `pr merge` in `allowWrite` is refused at validation; `gh api -X POST` through the shim is denied; every lane decision produces an audit line.

### Task S-56-T-2: gh policy and shim tests (tester)
- Files: packages/ikeda-sandbox/test/unit/broker/lane-gh.test.ts,packages/ikeda-sandbox/test/unit/broker/gh-shim.test.ts

Effort: S
Implements: docs/engineering/testing.md, "Coverage, naming, and tests modeled on external ones"; docs/design/sandbox-and-brokers.md, "The three lanes"
Evidence: `npx vitest run --project unit packages/ikeda-sandbox/test` output.

**Description**

The gh tests drive `handleGh` with a fake `gh` on `PATH` and assert allow and deny per verb; the shim test runs the written script against the fake and asserts the caps and the timeout with a fake clock.

**Acceptance**

Every case in Automated checks is one named test; no test sleeps.

### Task S-56-T-3: Reconcile the gh lane section; the posting invariant (documenter)
- Files: docs/design/sandbox-and-brokers.md,docs/design/security-model.md,docs/design/decisions/0021-posting-to-github.md,CHANGELOG.md

Effort: S
Implements: docs/design/sandbox-and-brokers.md, "The three lanes"; docs/design/security-model.md, "Invariants"
Evidence: the doc diff.

**Description**

Confirm the gh lane section against the code (the `allowWrite` schema rule, the verb lists), replace its "later (M4)" status line with the shipped state, and re-read the "No merge path" and "No posting" invariants against the shipped allowlists; note in 0021 that no comment verb exists and that children still never push by default; add the changelog entry.

**Acceptance**

The verb lists quoted in the doc equal the constants in `github-broker.ts`; `check:docs` passes.

## Slice S-33: Commit shim, the commit run-log event, and the commitReview knob
- Depends on: S-18
- Satisfies: AC-35

Milestone M2: a `git` PATH shim in the producer sandbox lets the real commit run and emits a `commit` run-log event on every commit (and a `reset` event on `git reset`), and the executor's commit tier runs under the swarm knob `commitReview: "triage" | "full" | "none"` (default `full`, decision 0018): on every `commit` event `full` runs the routed roster and `triage` one cheap lens over the commit range, both as advisory notes to the producer with execution-only validation (no validator model, no human rendering) under a per-commit budget; `none` runs nothing. The propose-time review (S-36) stays the blocking, fully validated, human-facing one.

### PR
- Title: Add the producer git shim, the commit event, and the commitReview knob

**Description**

This PR (pull request) adds `packages/ikeda-sandbox/src/broker/git-shim.ts`, a dependency-free node script prepended to the producer's `PATH` that execs the real `git` unchanged and, when the argv is a `commit` that exited 0, posts `{ range: "<parent sha>..<new sha>" }` to the service's `POST /v1/commit` route (and `{ from, to }` to `POST /v1/reset` after a `git reset` that moved HEAD), and the executor handler in `packages/ikeda-core/src/run/on-commit.ts`, which reads `commitReview` from the swarm spec and runs one review-plane pass over that range with the routed roster (`full`) or the cheapest routed lens (`triage`), validation restricted to `execute` (no `judge`, no render to a human target), the pass capped by `commitReviewBudget.usd`, and the rendered findings delivered to the producer as an RPC `follow_up` advisory note carrying the file by ref; `none` appends the event and does nothing else. The shim never commits, amends, or pushes on the agent's behalf. The `commit` and `reset` events are also the inputs S-36 uses to derive proposals and withdraws.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-sandbox/test/unit/broker/git-shim.test.ts` over a fixture repo (a `git commit` through the shim produces the commit and one `commit` event; `git reset --hard HEAD~1` produces one `reset` event; `git status`, `git add`, and a failing commit produce no event; the shim's exit code equals git's) and `packages/ikeda-core/test/unit/run/on-commit.test.ts` (under `full` one event dispatches the routed roster through a fake spawn and delivers one advisory `follow_up` with a `refs` entry; under `triage` exactly one lens; under `none` no spawn; the validate stage receives no `judge`; a pass whose projected cost exceeds `commitReviewBudget.usd` sheds lenses and discloses it; a second identical event for the same range is deduplicated by idempotency key).

**Manual verification**

- [ ] In a producer child, `git commit -m "x"` succeeds and the run log shows a `commit` event followed by the roster's `spawn.plan` entries and one advisory note carried in the producer's next envelope.

**Pre-merge steps**

- [ ] S-28 merged

**Post-merge steps**

(none)

### Task S-33-T-1: The git shim, the commit and reset routes, the knob, and the executor handler (coder)
- Files: packages/ikeda-sandbox/src/broker/git-shim.ts,packages/ikeda-sandbox/src/launcher/launch.ts,packages/ikeda-comms/src/service/routes.ts,packages/ikeda-comms/src/schemas/runlog.ts,packages/ikeda-comms/src/schemas/swarm.ts,packages/ikeda-core/src/run/on-commit.ts,packages/ikeda-core/src/run/step.ts,packages/ikeda-core/src/run/swarm-spec.ts

Effort: M
Implements: docs/design/decisions/0018-review-triggers.md, "Consequences"; docs/design/roles-and-swarms.md, "The swarm spec"; docs/design/roles-and-swarms.md, "Lifecycle"; docs/design/protocol.md, "Run log format and replay"
Evidence: the shim test output; the log excerpt from the manual step.

**Description**

`git-shim.ts` exports `gitShimScript(): string` and `writeGitShim(dir)`; the script resolves the real `git` by scanning `PATH` after its own directory, spawns it with inherited stdio, and on `commit` with exit 0 reads `git rev-parse HEAD~1 HEAD` and posts to `IKEDA_COORD_URL/v1/commit` with the child's token (on `reset` that moved HEAD it posts the old and new sha to `/v1/reset`), ignoring any error from the post. `routes.ts` gains `POST /v1/commit` and `POST /v1/reset` (producer verbs `commit` and `reset`, granted by default to producers) appending `commit { role, range }` and `reset { role, from, to }` run log entries; `runlog.ts` adds the two entry kinds. `swarm.ts` and `swarm-spec.ts` add `commitReview: "triage" | "full" | "none"` (default `full`) and `commitReviewBudget.usd` (default from the observability doc's per-commit line). `on-commit.ts` exports `onCommit(executor, event)`: it calls `executor.review({ kind: "diff", range }, { lenses: rosterFor(commitReview), validate: { execute: true, judge: false }, render: "file", budgetUsd: commitReviewBudget.usd })` behind an `effect.intent` keyed by sha256 of `(run, role, range)`, then delivers a `follow_up` advisory note to the producer with the rendered file's ref; `none` returns after the log entry. `step.ts` routes `commit` and `reset` entries to the handlers (S-36 subscribes to both for derived proposals). `launch.ts` prepends the shim dir for roles with `checkoutWritable: true`.

**Acceptance**

Only successful `commit` invocations emit a `commit` event and only a HEAD-moving `reset` emits a `reset` event; the handler dispatches the roster, one lens, or nothing per the knob and delivers at most one advisory note per distinct range within the budget; the shim never invokes `push` or `commit --amend` on its own.

### Task S-33-T-2: Shim and handler tests (tester)
- Files: packages/ikeda-sandbox/test/unit/broker/git-shim.test.ts,packages/ikeda-core/test/unit/run/on-commit.test.ts,packages/ikeda-sandbox/test/fixtures/git-shim/

Effort: S
Implements: docs/engineering/norms.md, "Test conventions"
Evidence: test output.

**Description**

The shim test creates a fixture repo, prepends the shim dir to `PATH`, points `IKEDA_COORD_URL` at a local recording server, and runs the git commands listed in Automated checks; the handler test uses a fake executor whose `review` records calls and a swarm spec per knob value.

**Acceptance**

Each case in Automated checks is one named test; the three knob values are three named tests.

### Task S-33-T-3: Document the commit and reset events, the knob, and the commit tier (documenter)
- Files: docs/design/protocol.md,docs/design/roles-and-swarms.md,docs/design/observability-and-cost.md,docs/design/decisions/0018-review-triggers.md,CHANGELOG.md

Effort: S
Implements: docs/design/decisions/0018-review-triggers.md, "Evidence"
Evidence: the doc diff.

**Description**

Confirm the `commit` and `reset` run log entry kinds and the two routes in `protocol.md`, the `commitReview` and `commitReviewBudget.usd` fields in `roles-and-swarms.md` "The swarm spec" and the commit-tier sentence under "Lifecycle", the per-commit budget line in `observability-and-cost.md`, and the implementation evidence in decision 0018; add the changelog entry.

**Acceptance**

`protocol.md` lists the routes and the entry kinds; the swarm spec section names the knob with its default; `check:docs` passes.

## Slice S-34: Warm RPC child as an optimization: follow_up, steer, new_session, measured against one-shot
- Depends on: S-18
- Satisfies: AC-46

Milestone M4: warm RPC child as an optimization: keep the process alive between events, `follow_up`/`steer`, `new_session` reuse, measured against one-shot on wall clock and cost; the consumer is a slice cycle whose per-event spawn cost is shown to dominate, and the one-shot path of S-18 stays the default until the measurement says otherwise (decision 0016, resolved 2026-08-18).

### PR
- Title: Warm RPC child behind a knob: follow_up, steer, new_session, measured

**Description**

This PR (pull request) adds `packages/ikeda-core/src/spawn/warm.ts` behind a `lifecycle: "warm"` swarm-spec knob (default `"one-shot"`): for a warm role the executor keeps the RPC (remote procedure call, pi's `--mode rpc`) child alive after `agent_end`, delivers the next event's envelope with `follow_up` (or `steer` when the event is a stop) instead of a fresh spawn, reuses the process with `new_session` on a reseed decision instead of a kill and respawn, and enforces `maxWarmChildren` (default 4) and `idleSeconds` (default 900); `child-handle.ts` gains `followUp`, `steer`, `newSession`, and `getEntriesSince(cursor)`; S-18's `prepareSpawn`, verified resume, masking, and evict are unchanged and apply to the warm path (a warm child at the threshold is reseeded with `new_session`). The slice ships with a measurement over the recorded implement runs and one live fixture slice: wall clock and cost per merged slice under `one-shot` and `warm` side by side, appended to decision 0016's Evidence, and the default flips only if the human accepts the numbers.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-core/test/unit/spawn/warm.test.ts` (the decision per reason token with a fake usage stream under `warm`; the idle timer stops a child and keeps its record; the warm cap evicts the oldest idle child; `one-shot` never calls `followUp`); the `rpc` project runs `packages/ikeda-core/test/rpc/warm.test.ts` against real pi children with the faux provider: a `follow_up` reaches the child and its session grows by one turn without a new session file; a reseed decision at a `reseedCap` of 2000 tokens issues `new_session` and a `reseed` entry whose reason is `at_or_above_threshold`; `ikeda evict` then the next event yields a fresh spawn with reason `no_warm_session`; the run log of a warm fixture run replays to the same `summary.json` as its one-shot twin apart from the lifecycle entries.

**Manual verification**

- [ ] The measurement table (wall clock and cost per merged slice, `one-shot` against `warm`, over at least 5 fixture slices each) is in the PR body and appended to decision 0016.

**Pre-merge steps**

- [ ] S-36 merged

**Post-merge steps**

(none)

### Task S-34-T-1: The warm path, follow_up and steer delivery, new_session reuse, warm cap, idle timer (coder)
- Files: packages/ikeda-core/src/spawn/warm.ts,packages/ikeda-core/src/spawn/lifecycle.ts,packages/ikeda-core/src/spawn/child-handle.ts,packages/ikeda-core/src/run/step.ts,packages/ikeda-core/src/run/swarm-spec.ts,packages/ikeda-core/src/cli.ts

Effort: L
Implements: docs/design/context-discipline.md, "Lifecycle: one-shot per event, and the warm child later"; docs/design/context-discipline.md, "Verified resume"; docs/design/decisions/0016-lifecycle.md, "Decision"
Evidence: `rpc` test names and the log excerpts (follow_up, new_session, evict) in the PR body.

**Description**

`warm.ts` exports `deliver(run, role, envelope, event): Promise<DeliveryOutcome>`: it reads `<run>/sessions/<role>/state.json`, calls S-18's `prepareSpawn` for the decision, and on `resume: true` calls `handle.followUp(envelope)` (or `handle.steer` for a stop event) and updates the record's `seq`, `leafId`, and `occupancy` from `get_entries since`; on `resume: false` it calls `handle.newSession()` and re-sends the root, appending `reseed { reason }`. It also owns the idle timer (`idleSeconds`) and the warm cap (`maxWarmChildren`), stopping the oldest idle child while keeping its record. `swarm-spec.ts` gains `lifecycle: "one-shot" | "warm"` with `one-shot` the default; `step.ts` routes an event to `deliver` only when the role's lifecycle is `warm` and a live handle exists, and to S-18's spawn path otherwise. `cli.ts` gains `--lifecycle warm` on `ikeda run` for the measurement.

**Acceptance**

Each reason token from `decideSessionAction` produces the matching log entry and action in the `rpc` test under `warm`; the warm cap and idle timer are observed with a fake clock; a run under `one-shot` has no `followUp` call in the fake-handle test.

### Task S-34-T-2: rpc warm tests and the one-shot versus warm measurement (tester)
- Files: packages/ikeda-core/test/rpc/warm.test.ts,packages/ikeda-core/test/unit/spawn/warm.test.ts,packages/ikeda-core/test/fixtures/runs/warm-producer/,packages/ikeda-core/src/eval/lifecycle-arms.ts

Effort: M
Implements: docs/engineering/testing.md, "rpc: a real child through pi's RpcClient"; docs/design/context-discipline.md, "Tests implied"
Evidence: `npx vitest run --project rpc packages/ikeda-core/test/rpc/warm.test.ts` output; the measurement table.

**Description**

The rpc test launches a producer child with the faux provider scripted for cheap turns, drives the four scenarios in Automated checks through `deliver`, and reads back the session dir and the run log; the fixture run under `fixtures/runs/warm-producer/` carries a recorded `state.json` and session file with a `.meta.json` naming the pi version; `lifecycle-arms.ts` adds a `lifecycle` arm dimension to S-27's experiment runner over implement runs (wall clock and cost per merged slice, min, median, max) and the measurement is run once for the PR body.

**Acceptance**

Four named rpc tests pass on the author's machine and skip with a reason without the pi binary; the unit test covers the five reason tokens; the arm table has both lifecycles with at least 5 runs each.

### Task S-34-T-3: Warm child section and decision 0016 evidence (documenter)
- Files: docs/design/context-discipline.md,docs/design/decisions/0016-lifecycle.md,docs/design/glossary.md,CHANGELOG.md

Effort: S
Implements: docs/design/context-discipline.md, "Discrepancies"; docs/design/decisions/0016-lifecycle.md, "Evidence"
Evidence: the doc diff.

**Description**

Confirm the "Lifecycle: one-shot per event, and the warm child later" section against the code, replace the unverified footprint, `maxWarmChildren`, and `idleSeconds` notes with measured or chosen values, append the one-shot versus warm measurement and the resulting default to decision 0016's Evidence, update the glossary's warm-child entry from "later" to the shipped knob, and add the changelog entry.

**Acceptance**

The doc's defaults equal the constants in `warm.ts`; 0016 carries the table; `check:docs` passes.

## Slice S-35: Producer and verifier roles, worktrees per slice, salvage, Feedback Contract
- Depends on: S-30
- Satisfies: AC-36

Milestone M2: the predefined producer, verifier, and documenter role files exist under ikeda-templates, the executor opens one worktree and branch per slice, salvages a dirty tree to a local `ikeda/recovered/<run>/<scope>/<short_sha>` ref before any reset (nothing is pushed; children never push and the parent pushes what it wants kept), validates Feedback Contract dispositions on a re-propose, and the verifier harness runs a check host-side.

### PR
- Title: Add producer and verifier roles, worktrees, salvage, feedback

**Description**

This PR (pull request) adds `packages/ikeda-templates/roles/{producer,verifier,documenter}.md` validated by the S-15 role spec schema, `packages/ikeda-core/src/worktrees/{create,salvage,reset}.ts` (one worktree under `<checkout>/../<repo>-ikeda-worktrees/<run-id>/<slice>/` on branch `ikeda/<run>/<slice>`, a `[salvage]` commit with a fixed committer identity on a local `refs/heads/ikeda/recovered/<run>/<scope>/<short_sha>` ref in the checkout before any reset, never an auto-commit on exit and never a push), `packages/ikeda-core/src/feedback-contract.ts` (`fixed-in-PR (commit <sha>)`, `deferred-to #<n>`, `disagree (<reasoning>)`; silence on any finding is a violation), and the verifier harness `execute(check)` in `packages/ikeda-core/src/verifier/execute.ts` that runs a repro or check under srt (sandbox-runtime, `@anthropic-ai/sandbox-runtime`) with the worktree read-only. This slice depends on S-30 and needs S-29 merged because the roles' verbs and tools are validated against them, and S-18 for the executor's spawn path; no predefined role holds a github lane (decision 0021), so the producer's network is the model lane plus the coordination alias only.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-templates/test/unit/roles.test.ts` (each role file parses with `parseFrontmatter`, validates, and its tools are within the kind's ceiling), `packages/ikeda-core/test/unit/worktrees/{create,salvage,reset}.test.ts` over a fixture repo (create makes the branch and worktree; a dirty tree is committed as `[salvage] pre-reset working-tree state` on the local ref `ikeda/recovered/<run>/<scope>/<12-char sha>` before `reset --hard` and no remote is touched; a clean tree produces no salvage ref; a reset without a prior salvage is impossible through the exported API), and `packages/ikeda-core/test/unit/feedback-contract.test.ts` (each disposition parses; a re-propose that omits a finding is a violation naming the id; "nit" and "out of scope" are not grounds); the `srt` project runs `packages/ikeda-core/test/srt/verifier-execute.test.ts` (a failing test file reproduces with exit 1; the worktree is unwritable from the harness).

**Manual verification**

- [ ] Run a fixture slice, dirty the worktree, run `ikeda evict producer` then a slice restart, and confirm the salvage ref exists in the checkout (`git branch --list 'ikeda/recovered/*'`) and the next envelope's recovery notice names it.

**Pre-merge steps**

- [ ] S-29 merged
- [ ] S-18 merged

**Post-merge steps**

(none)

### Task S-35-T-1: Role files, worktrees, salvage, feedback contract, verifier execute (coder)
- Files: packages/ikeda-templates/roles/producer.md,packages/ikeda-templates/roles/verifier.md,packages/ikeda-templates/roles/documenter.md,packages/ikeda-core/src/worktrees/create.ts,packages/ikeda-core/src/worktrees/salvage.ts,packages/ikeda-core/src/worktrees/reset.ts,packages/ikeda-core/src/feedback-contract.ts,packages/ikeda-core/src/verifier/execute.ts,packages/ikeda-core/src/spawn/plan.ts

Effort: L
Implements: docs/design/roles-and-swarms.md, "The role spec file"; docs/design/roles-and-swarms.md, "Role write scope"; docs/design/context-discipline.md, "Salvage before destroy"; docs/design/review-plane.md, "BRC integration"
Evidence: the role files; the salvage test output; the `git log` of the fixture upstream after the manual step.

**Description**

The three role files follow `docs/design/examples/role-producer.md`: producer `kind: producer`, tools the seven pi tools plus `propose, note, ask_decision, read_state, withdraw`, `sandbox.allowWrite` the worktree and scratch, no github lane, `ruleOfTwo { untrustedInput: true, credentials: false, externalChange: false }` (untrusted input plus local worktree writes, no credential, no external state change; decision 0021); verifier `kind: verifier`, read tools plus bash, verbs `submit_result, note, read_state`, output contract `FindingsPayload`; documenter `kind: documenter` with docs globs only. `create.ts` exports `createWorktree(checkout, run, slice): { path, branch }` using `git worktree add -b ikeda/<run>/<slice>`; `salvage.ts` exports `salvageIfDirty(worktree, run, scope): SalvageRef | null` (`git add -A`, commit with `GIT_AUTHOR_NAME=ikeda-salvage` and the fixed message, `git update-ref refs/heads/ikeda/recovered/<run>/<scope>/<short_sha>` in the checkout, no push, log `salvage`); `reset.ts` exports `resetWorktree(worktree, ...)` which calls `salvageIfDirty` first and refuses to run without it; uncommitted work at abnormal exit opens the keyed decision `salvage.<run>.<scope>` with options keep, discard, hold. `feedback-contract.ts` exports `parseDispositions(text): Disposition[]` and `checkFeedbackContract(dispositions, priorBlockingIds): Violation[]`, called by the propose route on a re-propose (version greater than 1) through the S-29 guards option as an additional rejection `feedback_contract_violation`. `execute.ts` exports `execute(check, worktree, runDir): CheckOutcome` spawning `srt --settings <run>/srt/harness.json <argv>` with the worktree in neither `allowWrite` nor `denyRead`, a scratch dir, and no lanes, returning `{ exitCode, stdoutHash, durationMs, reproduced }`. `plan.ts` renders the recovery notice naming the salvage ref.

**Acceptance**

The three role files validate and their rendered policies match the reviewer and producer profiles from S-15's golden tests; the salvage cases in Automated checks pass; a re-propose omitting a disposition is rejected with `feedback_contract_violation`; `execute` reproduces a failing fixture test under srt.

### Task S-35-T-2: Salvage, feedback contract, role, and verifier tests (tester)
- Files: packages/ikeda-core/test/unit/worktrees/salvage.test.ts,packages/ikeda-core/test/unit/worktrees/create.test.ts,packages/ikeda-core/test/unit/worktrees/reset.test.ts,packages/ikeda-core/test/unit/feedback-contract.test.ts,packages/ikeda-templates/test/unit/roles.test.ts,packages/ikeda-core/test/srt/verifier-execute.test.ts,packages/ikeda-core/test/fixtures/repos/

Effort: M
Implements: docs/design/roles-and-swarms.md, "Tests"; docs/engineering/testing.md, "srt: the sandbox holds"
Evidence: `unit` and `srt` output.

**Description**

Fixture repos under `fixtures/repos/` are built by a helper at test start (a bare upstream plus a clone with two commits and one failing test file); the salvage tests assert the local ref and that the bare upstream received nothing; the srt test renders the harness policy and asserts the worktree write fails from inside the harness while the check's exit code is observed.

**Acceptance**

Every case in Automated checks is one named test; the srt test skips with a reason without bwrap.

### Task S-35-T-3: Reconcile roles and salvage sections (documenter)
- Files: docs/design/roles-and-swarms.md,docs/design/context-discipline.md,docs/design/examples/role-producer.md,CHANGELOG.md

Effort: S
Implements: docs/design/roles-and-swarms.md, "The predefined swarms"; docs/design/context-discipline.md, "Salvage before destroy"
Evidence: the doc diff.

**Description**

Confirm the role table, the write scope rules, and the salvage ref format against the shipped files; keep `examples/role-producer.md` byte-equal to the template's frontmatter (the S-21-style sync test extends to it); add the changelog entry.

**Acceptance**

The example file equals the template's frontmatter; `check:docs` passes.

## Slice S-36: BRC-lite end to end: one implement slice, computed ACK/NACK, convergence, v0.5 acceptance
- Depends on: S-35
- Satisfies: AC-36

Milestone M2: one implement slice runs end to end with one producer, one verifier, and the routed lenses in one worktree: the producer's proposal is derived by the executor from `agent_end` plus a moved HEAD (or made explicitly), each review edge is one plane run over the full delta, the executor appends the computed ACK or NACK, a NACK re-invokes the producer with the payload in its envelope, convergence opens the phase gate, and the `model` project's `v0.5-acceptance.test.ts` proves it.

### PR
- Title: Run one implement slice under BRC-lite with computed verdicts

**Description**

This PR (pull request) adds `packages/ikeda-templates/swarms/implement.ts` (`brc-lite`, stages `spawn-producer`, `propose`, `review-edges`, `verify`, `converge`, `close-slice`, `gates.human: ["close-slice"]`), the executor's review-edge handler (`packages/ikeda-core/src/run/review-edge.ts`: one plane run per critical edge over the delta recipe, the verifier's execution outcomes as the validate stage's `execute`, and `CONSENSUS_ACK` or `CONSENSUS_NACK` appended by the executor with the memory artifact written by that handler), the NACK delivery path (payload rendered into the envelope of the producer's next spawn through S-18's `prepareSpawn`, advisory verdicts and notes the same way, the producer never blocking on review), the derived proposals and withdraws of decision 0018 (T-5), the phase gate on convergence, and `packages/ikeda-core/test/model/v0.5-acceptance.test.ts`. The v0.5 tag is cut after merge.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-core/test/unit/run/review-edge.test.ts` and `packages/ikeda-core/test/unit/swarms/implement.test.ts` with fake children and a fake plane (a propose schedules one edge per critical reviewer; a NACK verdict appends `CONSENSUS_NACK` and re-invokes the producer with the payload; the ACK path writes the memory artifact and propose never does; convergence opens `phase-gate:close-slice`; a HOLD opens a decision instead of an ACK or NACK); `IKEDA_MODEL_TESTS=1 npx vitest run --project model v0.5-acceptance` passes on the author's machine over a fixture task (a small feature in a fixture repo): the producer commits and ends its turn without calling `propose`, the executor derives `CONSENSUS_PROPOSE` at version 1 with `derived: true`, the empty attestation is NACKed with "attest which rows are done" carried in the producer's next envelope, the producer attests, the verifier NACKs once with a failing test it wrote, the producer re-proposes with dispositions, every critical edge ACKs, the phase gate opens and is answered from a recorded policy file, `ikeda replay` matches, and the summary shows per-role cost; a second run of the same fixture with a producer that calls `propose` explicitly converges the same way.

**Manual verification**

- [ ] Read the recorded run dir attached to the PR: `log.jsonl` shows `CONSENSUS_PROPOSE`, `CONSENSUS_NACK`, a second `CONSENSUS_PROPOSE` at version 2, `CONSENSUS_RE_REVIEW`, and `CONSENSUS_ACK` per critical edge.

**Pre-merge steps**

- [ ] S-31 merged
- [ ] S-33 merged

**Post-merge steps**

- [ ] Tag `v0.2.0` with `npm run release -- minor`
- [ ] Update the M2 line under "Milestones and \"done\"" in `docs/plan/README.md` to done with the run dir path as evidence

### Task S-36-T-1: The implement swarm, review-edge handler, NACK re-invoke, phase gate (coder)
- Files: packages/ikeda-templates/swarms/implement.ts,packages/ikeda-core/src/run/review-edge.ts,packages/ikeda-core/src/run/verdict-handler.ts,packages/ikeda-core/src/run/step.ts,packages/ikeda-core/src/run/swarm-spec.ts,packages/ikeda-core/src/context/memory.ts,packages/ikeda-core/src/spawn/plan.ts

Effort: L
Implements: docs/design/architecture.md, "Data flow"; docs/design/protocol.md, "Tracker states, guards, invariants"; docs/design/roles-and-swarms.md, "The swarm spec"; docs/design/review-plane.md, "BRC integration"
Evidence: the unit test names; the recorded run dir under `packages/ikeda-core/test/fixtures/runs/v0.5-acceptance/`.

**Description**

`implement.ts` exports `defineSwarm({ name: "implement", roster: [producer 1, verifier 1, lenses per selection], protocol: "brc-lite", stages, gates: { human: ["close-slice"], completeness: false, provenance: true }, modelPlan from the run's plan, onStop: { converge: "human-gate", failure: "salvage-and-stop", ceiling: "stop" } })` with `completeness` flipped on by S-57 and `reviewer_contract` added to the roster in M3, and a `run(executor)` that spawns the producer with the slice's task, waits for `CONSENSUS_PROPOSE`, and lets the executor drive edges. `review-edge.ts` exports `onPropose(run, msg)`, called for explicit and derived proposals alike: for each critical edge it builds the delta recipe `git log <last_reviewed_sha>..<proposal_sha> --not origin/<base> -p`, calls `executor.review({ kind: "proposal", ... })` with the verifier's `execute` injected, and hands the `Verdict` to `verdict-handler.ts`, which appends `CONSENSUS_ACK` (with `ack_commit_sha` and `obligations`) or `CONSENSUS_NACK` (with `blocking_finding_ids` and `findings_ref`) through the tracker guards, writes the memory artifact, and on `HOLD` opens `hold:<slice>:<edge>`; a NACK schedules the producer's next spawn with `envelopeWith(nackPayload)` through S-18's `prepareSpawn` (a resume of its session when the checks pass) and an advisory verdict is queued into the same next envelope; a producer with more work than one proposal is respawned with a "continue" event while the edges run on the earlier version, so the producer keeps working while review runs; a re-propose appends `CONSENSUS_RE_REVIEW` with one recipe per edge and cancels the edges the superseded proposal still had in flight. When `isConverged` flips true the handler opens `phase-gate:close-slice` (or advances when `onStop.converge` is `advance`). `plan.ts` renders section (c) of the root from the edge table.

**Acceptance**

The unit cases in Automated checks pass; the tracker guards run on the executor's own ACK and NACK submissions; `writeMemory` is called only from the verdict handler; the model acceptance test's log contains the message sequence in Manual verification and replays to its hash.

### Task S-36-T-2: The v0.5 acceptance test and executor tests with fake children (tester)
- Files: packages/ikeda-core/test/model/v0.5-acceptance.test.ts,packages/ikeda-core/test/unit/run/review-edge.test.ts,packages/ikeda-core/test/unit/swarms/implement.test.ts,packages/ikeda-core/test/fixtures/tasks/v0.5-feature/,packages/ikeda-core/test/fixtures/policies/v0.5-acceptance.json

Effort: L
Implements: docs/engineering/testing.md, "model: opt-in, real provider"; docs/plan/README.md, "Milestones and \"done\""
Evidence: the model run's `summary.json` and `review.md` attached to the PR; unit output.

**Description**

The fixture task is a small repo with a README task ("add a rate limiter with a test") and one deliberately missing edge case the verifier's test catches; the acceptance test runs `ikeda run implement --unattended --policy fixtures/policies/v0.5-acceptance.json` against the fixture through the real launcher, service, model lane, and `openrouter/deepseek/deepseek-v4-flash-0731` through openrouter, with a producer role whose prompt never mentions `propose`, then asserts the log sequence (the first `CONSENSUS_PROPOSE` carries `derived: true`), the attestation NACK and its delivery in the next envelope, the salvage-free worktree, convergence, the phase gate resolution from policy, `ikeda replay` equality, and per-role cost in the summary; a second case gives the producer the `propose` tool and asserts the same convergence; the unit tests use a fake child handle and a fake plane returning scripted verdicts.

**Acceptance**

The acceptance test passes once with the recorded run dir committed as a fixture (sessions redacted to ids and hashes) and the replay test over that fixture passes in the `unit` project without a provider.

### Task S-36-T-3: M2 done line, README current state, and the BRC flow reconciled (documenter)
- Files: docs/plan/README.md,README.md,docs/design/architecture.md,docs/design/protocol.md,CHANGELOG.md

Effort: S
Implements: docs/plan/README.md, "Milestones and \"done\""; docs/design/architecture.md, "Data flow"
Evidence: the doc diff.

**Description**

Mark M2 done in `docs/plan/README.md` with the evidence path, update `README.md` "Current state" to v0.5, reconcile the BRC paragraph of `architecture.md` "Data flow" and the worked example of `protocol.md` with the recorded run's actual entries, and move the changelog's Unreleased items into the release entry the post-merge release step creates.

**Acceptance**

The worked example's message sequence matches the recorded run; `check:docs` passes.

### Task S-36-T-4: Feedback Contract dispositions into corpus labels (coder)
- Files: packages/ikeda-core/src/eval/export-dispositions.ts,packages/ikeda-core/src/worktrees/feedback-contract.ts,packages/ikeda-core/test/unit/export-feedback-labels.test.ts

Effort: S
Implements: docs/design/evals.md, "Ground truth sources"; docs/design/review-plane.md, "BRC integration"
Evidence: `unit` test names; an exported case from the v0.5 acceptance run with `groundTruth.source: "feedback-contract"`.

**Description**

`parseDispositions` output on a re-propose (version greater than 1) is appended to the log as `disposition { finding, disposition, source: "feedback-contract" }`, and `exportDispositions` folds those entries into the exported case's `groundTruth`: `fixed` and `accepted` label the finding correct, `wrong` labels it wrong, `dismissed` leaves it unlabeled and excluded, keyed by finding id and mechanism so a re-review's merged finding inherits the label.

**Acceptance**

A fixture run with a NACK, a re-propose carrying the four dispositions, and an ACK exports one case whose `groundTruth` has two correct, one wrong, and one unlabeled entry with `source: "feedback-contract"`.

### Task S-36-T-5: Derived proposals and withdraws from git and RPC events (coder)
- Files: packages/ikeda-core/src/run/derive-proposal.ts,packages/ikeda-core/src/run/step.ts,packages/ikeda-core/src/spawn/child-handle.ts,packages/ikeda-comms/src/schemas/messages.ts,packages/ikeda-core/test/unit/run/derive-proposal.test.ts

Effort: M
Implements: docs/design/decisions/0018-review-triggers.md, "Consequences"; docs/design/protocol.md, "Run log format and replay"; docs/design/review-plane.md, "BRC integration"
Evidence: `unit` test names; the acceptance run's log showing a `CONSENSUS_PROPOSE` with `derived: true` and no `propose` tool call in the producer's session.

**Description**

`derive-proposal.ts` exports `onAgentEnd(run, role)` and `onReset(run, event)`: when a producer's turn ends (`agent_end` over RPC, surfaced by `child-handle.ts`) and its worktree HEAD differs from `last_reviewed_sha`, the executor appends `CONSENSUS_PROPOSE` at version+1 with `derived: true`, `proposal_sha: HEAD`, and an empty attestation through the same tracker route an explicit propose takes (S-29's guards run unchanged), and `onPropose` reviews the full delta `git log <last_reviewed_sha>..<HEAD> -p`; a `reset` event from the shim, or a new `commit` after a proposal, is a re-proposal (`CONSENSUS_WITHDRAW` with `derived: true` and reason `head_moved`, then the new proposal at the next version), so the explicit `propose` and `withdraw` tools remain optional enrichments (attestations, self-assessment, contract row updates, mid-turn firing). A derived proposal with an empty attestation fails the completeness gate (S-57 once it exists; in M2 the executor's own `attestation_missing` check, replaced by the gate in S-57), which NACKs with "attest which rows are done" delivered in the envelope of the producer's next spawn; the producer's next turn that ends with an attestation (through `propose` or the `attest` note form) re-proposes. Producers do not block on review: a producer with more work is respawned with a "continue" event while review runs on the earlier version, and verdicts (a verifier NACK with a failing test) and advisory notes arrive in the next spawn's envelope; the executor cancels review edges a newer proposal supersedes; blocks exist only at converge and phase advance, at the human gate, and when a producer explicitly waits for a verdict with `read_state`. `messages.ts` adds `derived?: boolean` to `CONSENSUS_PROPOSE` and `CONSENSUS_WITHDRAW`.

**Acceptance**

A fake producer that commits and ends its turn without calling `propose` yields one `CONSENSUS_PROPOSE` with `derived: true` at version 1 and the review edges scheduled; an empty attestation yields the NACK text in the producer's next envelope; a `reset` event yields a derived withdraw and, on the next `agent_end` with HEAD moved, a proposal at version 2 with the superseded edges cancelled; an explicit `propose` for the same HEAD is not duplicated (idempotency on `(run, role, proposal_sha)`); the guards return the same tokens for a derived and an explicit message.

## Slice S-37: ikeda-contracts: schema, ownership, mutate chokepoint, artifact registry
- Depends on: S-28
- Satisfies: AC-37

Milestone M3: `packages/ikeda-contracts/` becomes a package with the contract schema, field ownership with demote-only reviewer writes, the `POST /v1/contract/mutate` chokepoint keyed by the token's role, the `update_contract` verb and tool for implementer-kind roles, and the artifact registry; S-57 adds the completeness gate, the plan parser, and the cross-artifact check, which together are acceptance criterion AC-37 in full.

### PR
- Title: Add ikeda-contracts: schema, ownership, mutate chokepoint, registry

**Description**

This PR (pull request) turns the `packages/ikeda-contracts/` directory into a workspace package with `schema/contract.schema.json` generated from the typebox `Contract`, `src/ownership.ts` (`FIELD_OWNERSHIP`, `canModify`, `validateMutation`, `applyMutation`), and `src/artifacts.ts` (`ARTIFACTS` with the twelve kinds and their schema ids, `ikeda.attestation.v1` included since `examples/role-producer.md` names it). The coordination service gains `POST /v1/contract/mutate` mapping `authorization`, `value`, and `conflict` to 403, 400, and 409 and appending `contract.mutation` to the log; ikeda-client gains the `update_contract` verb and tool for implementer-kind roles calling that route under the ownership rules, and row completion may also ride in the `propose` body under the same rules. `RoleRef.instance` is required on every actor reference (0 for singletons).

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-contracts/test/unit/{schema,ownership,validator,artifacts}.test.ts`: egg's ownership tests (34) and validator tests (29 plus 4) by name including reviewer-cannot-promote on task and slice status and reviewer-cannot-write-`verified`, `decisions.<idx>` overwrite and stale `expectedAudit` as `conflict`; every registry kind's example under `docs/design/examples/` validating; the S-28 route tests gain the three mutate status cases and a `propose` body carrying row completion; the S-30 tools test gains `update_contract`.

**Manual verification**

- [ ] From a producer child in a fixture run, `update_contract` on a row the role does not own returns 403 and the audit line names the role.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-37-T-1: The package, schema, ownership, registry, mutate route, and update_contract tool (coder)
- Files: packages/ikeda-contracts/package.json,packages/ikeda-contracts/schema/contract.schema.json,packages/ikeda-contracts/src/ownership.ts,packages/ikeda-contracts/src/artifacts.ts,packages/ikeda-comms/src/service/routes.ts,packages/ikeda-client/src/tools/update-contract.ts,packages/ikeda-templates/roles/producer.md

Effort: M
Implements: docs/design/contracts.md, "The contract shape"; docs/design/contracts.md, "Field ownership"; docs/design/contracts.md, "The artifact registry"; docs/design/protocol.md, "Coordination service API"
Evidence: `unit` output with the ported test names; the generated schema file; the mutate route transcript from the manual step.

**Description**

`ownership.ts` ports `FIELD_OWNERSHIP` exactly as the doc lists it (`slices.*` keys, `acceptance_criteria.*.verified` and `.status` as `system`, `.check` as `reviewer`, `current_phase` as `system`, `plan.*` as `implementer`, `plan.status` as `human`), `normalizePath` (numeric indices to `*`), `getFieldOwner` (exact, then longest `.*` prefix, then `system`), `canModify(role, path)` (human always true), `validateMutation(role, path, newValue, contract): ValidationResult` in the doc's order (ownership, demote-only for `slices.*.tasks.*.status` and `slices.*.status` at the literal `complete`, reviewer barred from `verified` and `.status` on acceptance rows, value checks by schema, append-only `decisions.<idx>`), and `applyMutation(contract, role, actor: RoleRef, path, value, reason, expectedAudit?)` appending an `AuditEntry`. `artifacts.ts` exports `ARTIFACTS` per the table. `routes.ts` adds `POST /v1/contract/mutate` under the run's contract lock with `{ ok, audit }` or `{ ok: false, kind, message, requiredRole? }`; a body role is ignored and logged as a conformance event; the propose handler applies row-completion entries in the body through the same `validateMutation`. `update-contract.ts` defines the `update_contract` tool (parameters `{ path, value, reason }`) registered for roles whose verbs include it; the producer role file gains the verb.

**Acceptance**

Every ported egg test passes by name; the mutate route maps the three kinds to 403, 400, and 409; `update_contract` from a producer on an owned row succeeds and on a foreign row returns 403; a `propose` body with a disallowed row completion is rejected before the tracker guard runs.

### Task S-37-T-2: Ported egg ownership and validator tests, registry tests (tester)
- Files: packages/ikeda-contracts/test/unit/ownership.test.ts,packages/ikeda-contracts/test/unit/validator.test.ts,packages/ikeda-contracts/test/unit/artifacts.test.ts,packages/ikeda-contracts/test/unit/schema.test.ts,packages/ikeda-contracts/test/fixtures/

Effort: M
Implements: docs/design/contracts.md, "Tests"; docs/engineering/testing.md, "Coverage, naming, and tests modeled on external ones"
Evidence: `npx vitest run --project unit packages/ikeda-contracts` output.

**Description**

Rewrite egg's `test_roles.py` and the validator tests to vitest keeping the pytest names; the registry test validates every example under `docs/design/examples/` against its kind's schema; the schema test round-trips a fixture contract through the generated JSON schema.

**Acceptance**

The ported counts equal 34 and 33 and every name is accounted for; every example validates.

### Task S-37-T-3: Reconcile contracts.md's shape, ownership, and registry sections (documenter)
- Files: docs/design/contracts.md,docs/design/protocol.md,docs/design/roles-and-swarms.md,docs/design/examples/role-producer.md,CHANGELOG.md

Effort: S
Implements: docs/design/contracts.md, "Discrepancies"; docs/design/protocol.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Confirm the contract shape, ownership, and registry sections of `contracts.md` against the code, fold `POST /v1/contract/mutate` and the `update_contract` verb into `protocol.md`'s route and verb lists and `roles-and-swarms.md`'s verb table, keep `examples/role-producer.md` in step with the producer role file; add the changelog entry.

**Acceptance**

`protocol.md` lists the mutate route and the verb; the producer example carries `update_contract`; `check:docs` passes.

## Slice S-57: ikeda-contracts: completeness gate, plan parser, cross-artifact check
- Depends on: S-37
- Satisfies: AC-37

Milestone M3: split from S-37 after review and numbered after S-53 so nothing else renumbers; the fail-closed completeness gate, `parsePlan` and `renderPlan` for the actionable-plans grammar and the yaml-tasks fence, and the cross-artifact check exist, and `npm run check:plan` gains the typescript path, the suggested action of open question OQ-9.

### PR
- Title: ikeda-contracts: completeness gate, plan parser, cross-artifact check

**Description**

This PR (pull request) adds `src/completeness.ts` (`checkCompleteness` for `ack`, `propose`, `converge`, failing closed with `contract_unreadable` and `unknown_slice`; attestations read from the proposal's `CONSENSUS_PROPOSE.attestations.tasks_verified` and checked with egg's superset-of-owned-ids and subset-of-slice-ids rule, `egg orchestrator/routes/signals/_consensus_verdicts.py:436-438`; the gate is a 409 on the executor's ACK path only, there is no mark-after-NACK release, and NACK goes to WORKING), `src/plan-parser.ts` and `src/plan-render.ts` (round-tripping the actionable-plans grammar with `Effort`, the role aliases, and the `Check` block, plus the yaml-tasks fence with egg's three validators), `src/crosscheck.ts` (coverage, consistency, unchecked tasks, with `ALIGNED`, `DRIFT`, `BLOCKED`), the vendored `schema/plan-contract-1.0.json` at the cited sha with the ikeda widenings, and the executor computing `gateOk` for S-29's `isConverged(state, { gateOk, critical })`. `scripts/check-plan.mjs` runs `parsePlan` over `docs/plan/ikeda-plan.md` and compares the derived contract with the committed `ikeda-plan.contract.json` when the python CLI is absent.

### Validation

**Automated checks**

`npm run check` passes and `check:plan` now runs the typescript parser; the `unit` project runs `packages/ikeda-contracts/test/unit/{completeness,plan-parser,plan-render,crosscheck}.test.ts`: egg's 49 completeness gate tests as fixtures plus attestation required and mismatch (superset and subset, not equality), `converge` blocked by an unverified row, and `contract_unreadable` never null; the plan parser's 120 ported cases plus a round trip over `docs/plan/ikeda-plan.md` and over the actionable-plans `PLAN-0.md` example, second-pass byte stability of `renderPlan`, both-grammars rejection, and `coder` and `tester` normalizing to `producer` and `verifier`; the cross-artifact fixtures `cyclic_depends_on.plan`, `unreferenced_ac.plan`, `slice_count_mismatch.plan`, `task-file-out-of-scope`, and an open blocker on `all`; the executor test that a producer owning an incomplete row gets 409 on the ACK path and that `isConverged` receives `gateOk: false`.

**Manual verification**

- [ ] `npm run check:plan` prints the parsed slice count for this plan and exits 0; editing a `Satisfies` to an unknown id makes it exit 1 naming `unknown-ac-reference`.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-57-T-1: The gate, parser, renderer, cross-check, gateOk wiring, and check-plan (coder)
- Files: packages/ikeda-contracts/src/completeness.ts,packages/ikeda-contracts/src/plan-parser.ts,packages/ikeda-contracts/src/plan-render.ts,packages/ikeda-contracts/src/crosscheck.ts,packages/ikeda-contracts/schema/plan-contract-1.0.json,packages/ikeda-core/src/run/verdict-handler.ts,scripts/check-plan.mjs

Effort: L
Implements: docs/design/contracts.md, "The completeness gate"; docs/design/contracts.md, "The plan parser"; docs/design/contracts.md, "Machine checks and the evidence ladder"
Evidence: `unit` output with the ported test names; the `check:plan` transcript over this plan.

**Description**

`completeness.ts` exports `checkCompleteness(contract, input): Rejection | null` with the four rejection kinds plus `attestation_required`, `attestation_mismatch { missingTasks, unknownTasks }`, and `noop_propose`, reading attestations from the proposal and applying the superset and subset rule; no release helper exists. `plan-parser.ts` exports `parsePlan(markdown): PlanContract` for the canonical grammar first and the fence second (both present is an error), with the task heading regex from the doc, `Effort` read from the body, `coder|tester` aliased, and the `Check` block; `plan-render.ts` exports `renderPlan(contract)`. `crosscheck.ts` exports `crosscheck(contract, sliceId, diff): CrossCheckResult` with the finding codes the doc lists. `verdict-handler.ts` computes `gateOk` per slice from `checkCompleteness` and passes `{ gateOk, critical }` to `isConverged`, returning 409 on the ACK path when the gate fails. `check-plan.mjs` gains the typescript path when the python CLI is absent.

**Acceptance**

Every ported egg test passes by name; `parsePlan(renderPlan(c))` deep-equals `c` on the fixture contracts and `renderPlan(parsePlan(m))` is byte-stable on the second pass over this plan; an unreadable contract yields `contract_unreadable` and never null; the ACK path returns 409 on an incomplete owned row and no NACK-side release exists; `check:plan` passes over `docs/plan/ikeda-plan.md`.

### Task S-57-T-2: Ported completeness and parser tests, the plan round trip, and the fail-closed tests (tester)
- Files: packages/ikeda-contracts/test/unit/completeness.test.ts,packages/ikeda-contracts/test/unit/plan-parser.test.ts,packages/ikeda-contracts/test/unit/plan-render.test.ts,packages/ikeda-contracts/test/unit/crosscheck.test.ts,packages/ikeda-core/test/unit/run/gate-ok.test.ts,packages/ikeda-contracts/test/fixtures/

Effort: L
Implements: docs/design/contracts.md, "Tests"; docs/engineering/testing.md, "Coverage, naming, and tests modeled on external ones"
Evidence: `npx vitest run --project unit packages/ikeda-contracts` output.

**Description**

Rewrite egg's `test_contract_completeness_gate.py`, `test_validate_forest.py`, `test_validate_slice_file_overlap.py`, and the plan parser tests to vitest keeping the pytest names; copy actionable-plans' parser fixtures (`cyclic_depends_on.plan`, `unreferenced_ac.plan`, `slice_count_mismatch.plan`) and its `PLAN-0.md` example with its `.contract.json` under `fixtures/`; the round-trip test reads `docs/plan/ikeda-plan.md` from the repo root; the `gate-ok` test drives the verdict handler with a fixture contract.

**Acceptance**

The ported counts equal 49 and 120 and every name is accounted for; the round trip over this plan passes; the 409 case is one named test.

### Task S-57-T-3: Reconcile the gate and parser sections and note the typescript plan check (documenter)
- Files: docs/design/contracts.md,docs/design/protocol.md,docs/plan/README.md,docs/engineering/local-commands-and-doctor.md,CHANGELOG.md

Effort: S
Implements: docs/design/contracts.md, "Discrepancies"; docs/plan/README.md, "Validating the plan"; docs/design/protocol.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Confirm the completeness gate, plan parser, and cross-artifact sections of `contracts.md` against the code (attestations from the proposal, superset and subset, 409 on the ACK path only, no mark-after-NACK paragraph), resolve the "unverified" note on the validator's tolerance of unknown body labels with the observed result, and record in `docs/plan/README.md` and `local-commands-and-doctor.md` that `check:plan` runs the typescript parser when the python CLI is absent (OQ-9); add the changelog entry.

**Acceptance**

`contracts.md` has no mark-after-NACK paragraph; the plan README names the typescript path; `check:docs` passes.

## Slice S-38: Machine checks and the evidence ladder wired into the verifier and the gate
- Depends on: S-57
- Satisfies: AC-38

Milestone M3: every acceptance row carries a `check` the verifier writes, the harness runs it host-side under srt, a row's evidence level moves claimed to attested to checked to verified only through the harness, and the completeness gate treats anything below verified as incomplete.

### PR
- Title: Wire machine checks and the evidence ladder into the verifier and gate

**Description**

This PR (pull request) adds `packages/ikeda-core/src/verifier/{harness,ladder}.ts`: `runCheck(check, worktree)` builds on S-35's `execute` to run a `command`, `test`, or `diagnostic` check under `srt --settings <run>/srt/harness.json` with the worktree read-only, records `{ rowId, kind, argv, exitCode, stdoutHash, durationMs, model: null, at }` in the run log, memoizes per (worktree HEAD, check hash), and on a pass applies the one system-role mutation that sets `verified: true` and `status: met`; `ladder.ts` computes `claimed`, `attested`, `checked`, `verified` from the log and the contract. The verifier role writes `acceptance_criteria.*.check` through the mutate route at slice start; the executor's `gateOk` for S-29's `isConverged`, computed by S-57's gate, now requires attestation `tasks_verified` matched and every satisfied row `verified` before `converge`.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-core/test/unit/verifier/{harness,ladder}.test.ts` with a fake `execute` (a passing `command` check writes `verified` and `met` in one audit entry with `role: system`; a failing one leaves the row `checked`; a `manual` check tops out at `checked`; memoization skips a rerun for the same HEAD and check hash and reruns after either changes; a child-supplied "passed" attestation leaves the row at `attested`) and `packages/ikeda-comms/test/unit/tracker/converge.test.ts` gains the case where every edge is acked and one satisfied row is `attested`, so `isConverged` stays false; the `srt` project runs `packages/ikeda-core/test/srt/harness.test.ts` (a real `npx vitest run` check under srt passes and fails as expected and cannot write the worktree).

**Manual verification**

(none)

**Pre-merge steps**

- [ ] S-36 merged

**Post-merge steps**

(none)

### Task S-38-T-1: Harness, ladder, verifier check writes, gate integration (coder)
- Files: packages/ikeda-core/src/verifier/harness.ts,packages/ikeda-core/src/verifier/ladder.ts,packages/ikeda-core/src/verifier/execute.ts,packages/ikeda-comms/src/tracker/converge.ts,packages/ikeda-core/src/run/verdict-handler.ts,packages/ikeda-templates/roles/verifier.md,packages/ikeda-templates/swarms/implement.ts

Effort: M
Implements: docs/design/contracts.md, "Machine checks and the evidence ladder"; docs/design/contracts.md, "The completeness gate"
Evidence: `unit` and `srt` test names; a log excerpt showing a check outcome entry and the system-role audit entry.

**Description**

`harness.ts` exports `runCheck(check, worktree, run): Promise<CheckOutcome>` handling the four kinds (`manual` returns `{ kind: "manual", ran: false }`), a `timeoutMs` default of 300000, the memo table keyed by `sha256(HEAD + JSON(check))` persisted under `<run>/checks/memo.json`, the run log entry, and the `applyMutation` call with `role: "system"` and actor `harness` for the two fields on a pass. `ladder.ts` exports `evidenceLevel(row, log): "claimed" | "attested" | "checked" | "verified"` and `rowsBelow(contract, sliceId, level)`. `converge.ts` takes the completeness predicate `(sliceId) => rowsBelow(contract, sliceId, "verified").length === 0 && checkCompleteness(contract, { check: "converge", sliceId }) === null`. `verdict-handler.ts` runs `runCheck` for every row the slice satisfies after the verifier's `RESULT` arrives and before the edge verdict is computed. `verifier.md` gains the instruction to write a `check` per row through `read_state` and the mutate route (verifier holds `contract_mutate` as a verb granted to `reviewer` kinds); `implement.ts` sets `gates.completeness: true` and adds `reviewer_contract` to the roster with count 1.

**Acceptance**

A row reaches `verified` only through `runCheck`; a model-claimed row stays `attested` and blocks convergence; the srt harness test passes and fails as expected on the fixture; the implement swarm refuses to define with `completeness: false` now that it owns rows.

### Task S-38-T-2: Harness, ladder, gate, and srt tests (tester)
- Files: packages/ikeda-core/test/unit/verifier/harness.test.ts,packages/ikeda-core/test/unit/verifier/ladder.test.ts,packages/ikeda-comms/test/unit/tracker/converge.test.ts,packages/ikeda-core/test/srt/harness.test.ts,packages/ikeda-core/test/fixtures/contracts/

Effort: S
Implements: docs/design/contracts.md, "Tests"
Evidence: test output.

**Description**

Fixture contracts under `fixtures/contracts/` carry one slice with three acceptance rows (`command`, `test`, `manual`); the harness unit tests inject a fake `execute` returning scripted outcomes; the srt test uses the S-35 fixture repo with its failing test file.

**Acceptance**

Each case in Automated checks is one named test.

### Task S-38-T-3: Reconcile the machine checks section (documenter)
- Files: docs/design/contracts.md,docs/design/roles-and-swarms.md,CHANGELOG.md

Effort: S
Implements: docs/design/contracts.md, "Machine checks and the evidence ladder"
Evidence: the doc diff.

**Description**

Confirm the ladder names, the memo key, the `manual` ceiling, and the harness policy against the code, and update the implement table in `roles-and-swarms.md` for `reviewer_contract` and the completeness gate now on; add the changelog entry.

**Acceptance**

The doc's field list for the check outcome equals the log entry the code writes; `check:docs` passes.

### Task S-38-T-4: Verifier outcomes into corpus labels (coder)
- Files: packages/ikeda-core/src/eval/export-dispositions.ts,packages/ikeda-core/src/verifier/harness.ts,packages/ikeda-core/test/unit/export-verifier-labels.test.ts

Effort: S
Implements: docs/design/evals.md, "Ground truth sources"; docs/design/contracts.md, "Machine checks and the evidence ladder"
Evidence: `unit` test names; an exported case with `groundTruth.source: "verifier"`.

**Description**

When the harness runs a finding's `repro` (or a check a finding names), its `check.outcome` entry carries the finding id, and `exportDispositions` folds it into the exported case's `groundTruth` with `source: "verifier"`: `reproduced` labels the finding correct, `not-reproduced` labels it wrong, `error` leaves it unlabeled and excluded; a human disposition on the same finding wins over the verifier label and the case records both.

**Acceptance**

A fixture run with three check outcomes exports one correct, one wrong, and one unlabeled entry with `source: "verifier"`; a conflicting human disposition overrides and both are recorded.

## Slice S-39: Phase reviewers as lens files with slice-level anchors
- Depends on: S-21
- Satisfies: AC-39

Milestone M3: `reviewer_refine`, `reviewer_plan`, and `reviewer_contract` exist as lens files whose findings anchor at slice level and pass the verdict stage as blocking when validated, bypassing the line-provenance gate.

### PR
- Title: Add the three phase reviewers as lens files with slice-level anchors

**Description**

This PR (pull request) adds `packages/ikeda-review/src/lenses/{reviewer-refine,reviewer-plan,reviewer-contract}.md` in the S-21 lens format with `kind: reviewer_phase`, mandates ported from egg's phase reviewers (over the analysis draft, over the plan and its yaml-tasks fence, over live contract rows), `evidenceTail: ["docs"]`, and output contract `FindingsPayload` with `target.kind: "artifact"`; the verdict stage's eligibility handling gains the artifact-anchor rule so a validated blocking finding with `anchor.slice_level: true` (or an `artifact` anchor) blocks without line provenance. The three files join the S-21 load-all and provider-constraint tests.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-review/test/unit/lenses/phase-reviewers.test.ts` (each of the three loads and validates; `kind` is `reviewer_phase`; verbs are `submit_result, ask_decision, note, read_state`) and `packages/ikeda-review/test/unit/stages/verdict.test.ts` gains three cases: a validated blocking finding with a slice-level anchor yields NACK; the same finding with `failure_scenario` blank demotes to advisory; a line-anchored finding outside the diff still demotes under the provenance gate; the S-13 provider-constraint test covers the three contracts.

**Manual verification**

(none)

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-39-T-1: The three lens files and the slice-level verdict rule (coder)
- Files: packages/ikeda-review/src/lenses/reviewer-refine.md,packages/ikeda-review/src/lenses/reviewer-plan.md,packages/ikeda-review/src/lenses/reviewer-contract.md,packages/ikeda-review/src/stages/verdict.ts,packages/ikeda-review/src/stages/validate.ts,packages/ikeda-review/src/lenses/load.ts

Effort: S
Implements: docs/design/review-plane.md, "The lens spec"; docs/design/review-plane.md, "Provenance gate semantics"; docs/design/roles-and-swarms.md, "The predefined swarms"
Evidence: the three files; the verdict test names.

**Description**

Each file's frontmatter: `name`, `kind: reviewer_phase`, `mandate` (one sentence), `model` from the plan, `tools: [read, grep, find, ls]`, `verbs: [submit_result, ask_decision, note, read_state]`, `evidenceTail: [docs]`, `core: false`, `shard: none`, `output.contract: ikeda.findings.v1`; the body carries the review rules and hunts (refine: missing constraints, unstated assumptions, untestable goals; plan: unreferenced acceptance criteria, slices without a testable Acceptance, missing dependencies; contract: rows without a `check`, ownership violations, rows marked complete without evidence). `validate.ts` routes `artifact` anchors and `slice_level: true` around the provenance gate; `verdict.ts` counts them as blocking-eligible when validated and from an eligible pair. `load.ts` accepts `kind: reviewer_phase`.

**Acceptance**

The three files load through `loadLens` and pass `validateLens`; the verdict cases in Automated checks pass; the line-provenance rule for ordinary lenses is unchanged in the existing tests.

### Task S-39-T-2: Load tests and the slice-level verdict cases (tester)
- Files: packages/ikeda-review/test/unit/lenses/phase-reviewers.test.ts,packages/ikeda-review/test/unit/stages/verdict.test.ts,packages/ikeda-review/test/fixtures/findings/slice-level/

Effort: S
Implements: docs/design/review-plane.md, "Tests"
Evidence: test output.

**Description**

Fixture payloads under `fixtures/findings/slice-level/` for the three verdict cases; the load test iterates the three files by name.

**Acceptance**

Each case in Automated checks is one named test.

### Task S-39-T-3: Document the phase reviewers (documenter)
- Files: docs/design/review-plane.md,docs/design/roles-and-swarms.md,CHANGELOG.md

Effort: S
Implements: docs/design/review-plane.md, "The lens spec"
Evidence: the doc diff.

**Description**

Add the phase reviewers to the roster paragraph of "The lens spec" as shipped in v1, confirm the refine and plan table in `roles-and-swarms.md`, and add the changelog entry.

**Acceptance**

The roster paragraph names the three files; `check:docs` passes.

## Slice S-40: Refine and plan swarms with human gates and converge-before-advance; ejectable templates
- Depends on: S-38
- Satisfies: AC-40

Milestone M3: the refine and plan swarms run through the executor with phase gates as keyed decisions and converge-before-advance with carry-forward, the three predefined swarms can be ejected to `.ikeda/swarms/` and modified without forking the executor, and name resolution is checkout, then user dir, then templates.

### PR
- Title: Add the refine and plan swarms, human gates, and ikeda eject

**Description**

This PR (pull request) adds `packages/ikeda-templates/swarms/{refine,plan}.ts` (refine: a refiner producer with no worktree writes producing `<run>/artifacts/analysis.md`, `reviewer_refine` plus opt-in `first-principles`, gate `phase-gate:refine`; plan: a planner producer writing `.ikeda/plans/<run>.md`, `reviewer_plan` over the plan and `reviewer_contract` over the rows `parsePlan` materializes, the cross-artifact check, gate `phase-gate:plan` whose approval sets the plan's status to `approved`), `packages/ikeda-core/src/templates/{resolve,eject}.ts` with the resolution order and provenance headers, and `ikeda eject swarm|role|lens <name> [--user]`. Converge-before-advance uses S-31: a NACK re-invokes the producer, the human's `request_changes` becomes an operator directive capped at 4000 characters, and egg's `max_hitl_review_cycles = 3` (HITL is human in the loop) opens `hitl_nonconvergence` instead of forcing.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-core/test/unit/swarms/{refine,plan}.test.ts` with fake children and a fake plane (each swarm's gate sequence in order; a NACK re-invokes the producer once and the second cycle converges; three non-converging cycles open `hitl_nonconvergence`; `request_changes` text appears in the next envelope's directives; a resolved gate carries forward on a re-run), `packages/ikeda-core/test/unit/templates/{resolve,eject}.test.ts` (resolution order with fixtures in all three locations; `eject` copies with the header and the run log records the resolved path and hash; an ejected role that widens `sandbox.allowWrite` is refused at validation), and `packages/ikeda-templates/test/unit/swarms.test.ts` (each swarm module compiles against the `Executor` interface only, a type test).

**Manual verification**

- [ ] Run `/swarm refine` on a two-sentence task in a fixture repo, answer `phase-gate:refine` with `approve` through `/decide`, and confirm `<run>/artifacts/analysis.md` exists and the run ends `done`.

**Pre-merge steps**

- [ ] S-39 merged

**Post-merge steps**

(none)

### Task S-40-T-1: Refine and plan swarms, gate sequences, resolve and eject (coder)
- Files: packages/ikeda-templates/swarms/refine.ts,packages/ikeda-templates/swarms/plan.ts,packages/ikeda-templates/roles/refiner.md,packages/ikeda-templates/roles/planner.md,packages/ikeda-core/src/templates/resolve.ts,packages/ikeda-core/src/templates/eject.ts,packages/ikeda-core/src/run/phase-loop.ts,packages/ikeda-core/src/cli.ts,packages/ikeda-pi/src/commands/swarm.ts

Effort: L
Implements: docs/design/roles-and-swarms.md, "The predefined swarms"; docs/design/roles-and-swarms.md, "The swarm spec"; docs/design/contracts.md, "The artifact registry"
Evidence: unit test names; the run dir from the manual step (analysis.md and the decision file).

**Description**

`refine.ts` and `plan.ts` export `defineSwarm` modules per the refine and plan table with `protocol: "brc-lite"`, `stages` (`spawn-producer`, `draft`, `review-edges`, `converge`, `gate`), `gates: { human: ["gate"], completeness: false for refine and true for plan, provenance: true }`, and `outputs: ["drafts"]` or `["contract-rows"]`; the roles `refiner.md` and `planner.md` are `kind: producer` with `sandbox.allowWrite` limited to `<run>/artifacts/` and `.ikeda/plans/` respectively. `phase-loop.ts` exports `runPhase(executor, swarm)`: propose, edges, verdicts, `convergeBeforeAdvance`, then `executor.decide("phase-gate:<phase>", ...)`, with the cycle counter, the `request_changes` directive into the next envelope, and `hitl_nonconvergence` at cycle 3; the plan swarm calls `parsePlan` on the produced file, materializes rows into the contract through the mutate route with `role: implementer`, and runs `crosscheck` before the gate. `resolve.ts` exports `resolveTemplate(kind, name, checkout, userDir): { path, hash, source }` (checkout `.ikeda/`, then `~/.ikeda/`, then templates) and `eject.ts` exports `eject(kind, name, target)` writing the header `# ejected from ikeda-templates@<version> <path>`; `cli.ts` gains `eject`; `swarm.ts` gains `/swarm <name|file> [args]` resolving through the same function and logging the resolved path and hash.

**Acceptance**

Both swarms complete their gate sequences in the unit tests; the third non-converging cycle opens `hitl_nonconvergence`; `resolveTemplate` prefers the checkout copy and the run log records it; an ejected role that widens policy is refused with a typed error naming the field.

### Task S-40-T-2: Gate sequence tests with fake children and the eject test (tester)
- Files: packages/ikeda-core/test/unit/swarms/refine.test.ts,packages/ikeda-core/test/unit/swarms/plan.test.ts,packages/ikeda-core/test/unit/templates/resolve.test.ts,packages/ikeda-core/test/unit/templates/eject.test.ts,packages/ikeda-templates/test/unit/swarms.test.ts,packages/ikeda-core/test/fixtures/templates/

Effort: M
Implements: docs/design/roles-and-swarms.md, "Tests"
Evidence: test output.

**Description**

The fake executor records `spawn`, `review`, `gate`, and `decide` calls in order and answers from a script per test; fixtures under `fixtures/templates/` provide a checkout `.ikeda/`, a user dir, and a widened role for the refusal case; the type test imports each swarm module under a `tsconfig` whose paths expose only the `Executor` type.

**Acceptance**

Each case in Automated checks is one named test; the type test fails when a swarm imports anything beyond the interface.

### Task S-40-T-3: Predefined swarms section and the templates README (documenter)
- Files: docs/design/roles-and-swarms.md,packages/ikeda-templates/README.md,docs/design/examples/swarm-implement.md,CHANGELOG.md

Effort: S
Implements: docs/design/roles-and-swarms.md, "The predefined swarms"
Evidence: the doc diff.

**Description**

Confirm the refine and plan table, the ejecting paragraph, and the resolution order against the code; write `packages/ikeda-templates/README.md` on ejecting with the exact `ikeda eject` forms and the narrowing-only rule; keep `examples/swarm-implement.md` in sync; add the changelog entry.

**Acceptance**

The README's commands match `cli.ts`; `check:docs` passes.

## Slice S-41: On-the-fly authoring tools, validation, registration, advisory labeling, policy-widening decision
- Depends on: S-40
- Satisfies: AC-41

Milestone M3: `ikeda_define_role`, `ikeda_define_lens`, and `ikeda_define_swarm` write files under `.ikeda/`, the executor validates and registers them, an ad-hoc lens's findings are labeled unevaluated and advisory, a spec that widens policy opens a `permission` decision instead of applying, and parent-authored swarm scripts run in a worker under `vm.createContext` only after a read-and-confirm decision.

### PR
- Title: Add on-the-fly role, lens, and swarm authoring with gates

**Description**

This PR (pull request) adds the six parent-session tools under `packages/ikeda-pi/src/tools/` (`define-role`, `define-lens`, `define-swarm`, `run-swarm`, `answer-decision`, `list-runs`), `packages/ikeda-core/src/specs/{validate,register}.ts` (`validateRoleSpec(spec, swarm, host)` with the refusal paths the roles doc lists; registration by path and hash), and the script runner `packages/ikeda-core/src/scripts/{worker,runner}.ts` (a `node:worker_threads` worker running the script in `vm.createContext` with `codeGeneration: { strings: false, wasm: false }`, exactly the primitives `spawn`, `review`, `gate`, `decision`, `log`, and a captured `console`, primitives proxied over `parentPort`, `timeoutMs`, an unawaited `spawn` an error). Before a parent-authored script runs the executor renders it in the session and opens `permission:script:<sha256>`; a widened policy in a defined role opens `permission:policy:<role>:<resource>`; ad-hoc lenses render with the `unevaluated` label and their blocking findings recompute as advisory under decision 0020's default.

### Validation

**Automated checks**

`npm run check` passes; the `plugin` project runs `packages/ikeda-pi/test/plugin/tools/{define-role,define-lens,define-swarm,run-swarm,answer-decision,list-runs}.test.ts` (each tool writes under `.ikeda/<kind>/` in the checkout, or `~/.ikeda/` with `--user`, never inside a run dir; a role with a tool outside its kind's ceiling is refused with the field named; a role that widens `sandbox.network` opens `permission:policy:<role>:network` and applies nothing; a defined lens's run renders `unevaluated` on every finding and its blocking finding recomputes as advisory; `run-swarm` on a script opens `permission:script:<sha256>` and runs only after `approve`; a changed byte is a new key); the `unit` project runs `packages/ikeda-core/test/unit/scripts/runner.test.ts` (a script referencing `require`, `process`, `fetch`, or `globalThis` fails at compile time in the worker; an unawaited `spawn` is an error; `timeoutMs` kills the worker; primitives round-trip through `parentPort`) and `packages/ikeda-core/test/unit/specs/validate.test.ts` (each refusal path from the roles doc: unknown key, tool outside the ceiling, verb outside the kind, pin not in the plan, rule-of-two triple, unmet guarantee class).

**Manual verification**

- [ ] In a pi session, ask the parent model to define a lens for "unchecked array indexing"; confirm the file under `.ikeda/lenses/` and that a `/review` with it renders `unevaluated` on its findings.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-41-T-1: The six tools, spec validation and registration, the script worker (coder)
- Files: packages/ikeda-pi/src/tools/define-role.ts,packages/ikeda-pi/src/tools/define-lens.ts,packages/ikeda-pi/src/tools/define-swarm.ts,packages/ikeda-pi/src/tools/run-swarm.ts,packages/ikeda-pi/src/tools/answer-decision.ts,packages/ikeda-pi/src/tools/list-runs.ts,packages/ikeda-core/src/specs/validate.ts,packages/ikeda-core/src/specs/register.ts,packages/ikeda-core/src/scripts/worker.ts,packages/ikeda-core/src/scripts/runner.ts

Effort: L
Implements: docs/design/roles-and-swarms.md, "On-the-fly authoring"; docs/design/roles-and-swarms.md, "The role spec file"; docs/design/decisions/0020-ad-hoc-lens-findings.md, "Decision"
Evidence: `plugin` and `unit` test names; the defined lens file from the manual step.

**Description**

Each define tool takes `{ name, mandate, ...frontmatter, user?: boolean }`, renders the markdown file with pi's frontmatter convention, calls `validateRoleSpec` (or the swarm-script compile check for scripts and `defineSwarm` validation for modules), writes the file only on success, and returns the path and hash; a validation refusal is thrown with the field named; a widening (any `sandbox.allowWrite` outside the worktree and scratch, any `network` lane beyond the kind's default, any `tools` beyond the ceiling) does not write the file but opens `permission:policy:<role>:<resource>` through the executor and returns the decision key. `validate.ts` implements the typebox schema check, `checkGuaranteeClasses`, `ruleOfTwo`, ceilings per kind, verbs per kind, model pins against the plan, `sandbox.allowWrite` scope, and output contract resolution, returning a typed `SpecRefusal { field, reason }`. `register.ts` records `{ kind, path, hash, source }` in the run log at spawn and keeps a per-run registry. `runner.ts` exports `runScript(script, executor, { timeoutMs })`: computes the sha256, requires a `COMPLETED` `permission:script:<sha>` decision with option `approve` (opening it and rendering the script otherwise), starts `worker.ts` with the script, and proxies the five primitives; `worker.ts` builds `vm.createContext({ spawn, review, gate, decision, log, console })` with `codeGeneration: { strings: false, wasm: false }`, compiles `new vm.Script("(async () => {\n" + script + "\n})()")`, and rejects an unawaited `spawn`. `run-swarm` and `answer-decision` call the executor accessor; `list-runs` reads `~/.ikeda/runs/*/run.json`. Ad-hoc labeling: the verdict stage's eligibility set is built from `eval/eligibility.json`, so a defined lens is absent from it and the render carries `unevaluated`.

**Acceptance**

Every plugin case in Automated checks passes; the worker refuses the forbidden globals at compile time; a widened spec never reaches the filesystem or a spawn without a resolved `permission` decision; a defined lens's blocking finding is advisory in the rendered output.

### Task S-41-T-2: Plugin tests per tool, the refusal tests, the labeling test (tester)
- Files: packages/ikeda-pi/test/plugin/tools/define-role.test.ts,packages/ikeda-pi/test/plugin/tools/define-lens.test.ts,packages/ikeda-pi/test/plugin/tools/define-swarm.test.ts,packages/ikeda-pi/test/plugin/tools/run-swarm.test.ts,packages/ikeda-pi/test/plugin/tools/answer-decision.test.ts,packages/ikeda-pi/test/plugin/tools/list-runs.test.ts,packages/ikeda-core/test/unit/scripts/runner.test.ts,packages/ikeda-core/test/unit/specs/validate.test.ts,packages/ikeda-core/test/fixtures/specs/

Effort: M
Implements: docs/design/roles-and-swarms.md, "Tests"; docs/engineering/testing.md, "plugin: an extension under createAgentSession with the faux provider"
Evidence: test output.

**Description**

The plugin tests script the faux provider to call each tool with fixture arguments under `fixtures/specs/` (a valid role, a widened role, a lens, a swarm module, a swarm script, a script with `require`) against a temp checkout and a fake executor accessor that records decisions; the runner test drives the worker directly.

**Acceptance**

Each case in Automated checks is one named test; no test writes outside its temp checkout.

### Task S-41-T-3: On-the-fly section and the examples kept in sync (documenter)
- Files: docs/design/roles-and-swarms.md,docs/design/examples/lens-correctness.md,docs/design/examples/role-producer.md,docs/design/examples/swarm-implement.md,CHANGELOG.md

Effort: S
Implements: docs/design/roles-and-swarms.md, "On-the-fly authoring"; docs/design/decisions/0020-ad-hoc-lens-findings.md, "Evidence"
Evidence: the doc diff.

**Description**

Confirm the tool names, arguments, decision keys, and the worker's primitive set against the code, record the implementation in decision 0020's evidence, keep the three example files loadable by the define tools' validators (the sync test), and add the changelog entry.

**Acceptance**

The primitive list in the doc equals the context keys in `worker.ts`; `check:docs` passes.

## Slice S-42: RBAC hardening: guarantee classes enforced, host capabilities, rule of two, provenance enforcement, degradations
- Depends on: S-17
- Satisfies: AC-19, AC-42

Milestone M3: the executor refuses a role that would hold untrusted input, credentials, and external state change in one session unless its external action sits behind a human gate, the coordination service rejects policy-changing verbs from role provenance, `hostCapabilities()` probes bwrap, seccomp, seatbelt, and the alias bind, and every accepted degradation and refusal is written to `summary.json`.

### PR
- Title: Enforce guarantee classes, rule of two, provenance; degradations

**Description**

This PR (pull request) completes RBAC (role-based access control) enforcement: `packages/ikeda-core/src/policy/{rule-of-two,provenance}.ts` (`checkRuleOfTwo(spec)` refusing the triple without `externalActionGate: "human"`; `requiresProvenance(verb)` naming the verbs that change policy, roster, or gates), the coordination service's `403 provenance` for those verbs from any `role` token, `hostCapabilities()` finished with the seccomp helper probe per architecture, the seatbelt probe on macos, and the alias bind probe (no `:port` probe: srt's config schema rejects suffixes), `checkGuaranteeClasses` wired before every spawn with `acceptDegradations` from a role or swarm spec or a keyed decision, and `summary.json` carrying `degradations` and `refusals` in the documented shape, including the baseline laptop-posture list. Every widening path is a `permission` decision; nothing in a checkout can loosen a child's policy.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-core/test/unit/policy/{rule-of-two,provenance,guarantees}.test.ts` (a spec with all three booleans and no human gate is refused naming `ruleOfTwo`; the same with `externalActionGate: "human"` passes; each predefined role passes; `checkGuaranteeClasses` against a fake host lacking bwrap refuses a `blocked-before` filesystem class and passes with `acceptDegradations` producing a `degradations` entry with `mechanism` and `acceptedBy`), `packages/ikeda-comms/test/unit/service/provenance.test.ts` (a `role` token calling a policy-changing verb gets `403 provenance` before any state change; the same verb from an `executor` or `human` token proceeds), `packages/ikeda-sandbox/test/unit/guarantees/host-capabilities.test.ts` (each probe with injected exec results; the result cached per srt version), and `packages/ikeda-core/test/unit/summary/degradations.test.ts` (the summary carries the baseline list plus accepted degradations and refusals in the documented shape); the `srt` project's launcher test asserts the child's rendered policy carries the bare alias and that the network-port row is classed `advisory` at transport and `blocked-before` at the lane.

**Manual verification**

- [ ] On the author's linux host, `ikeda doctor --json` shows the capability probes and a fixture run's `summary.json` lists the baseline degradations.

**Pre-merge steps**

- [ ] Human review per `docs/design/security-model.md` "What a reviewer of a security PR checks"

**Post-merge steps**

(none)

### Task S-42-T-1: Rule of two, provenance enforcement, host capabilities, degradations in the summary (coder)
- Files: packages/ikeda-core/src/policy/rule-of-two.ts,packages/ikeda-core/src/policy/provenance.ts,packages/ikeda-core/src/policy/guarantees.ts,packages/ikeda-comms/src/service/auth.ts,packages/ikeda-comms/src/service/routes.ts,packages/ikeda-sandbox/src/guarantees/host-capabilities.ts,packages/ikeda-sandbox/src/guarantees/classes.ts,packages/ikeda-core/src/summary/degradations.ts,packages/ikeda-core/src/spawn/plan.ts,packages/ikeda-core/src/doctor.ts

Effort: L
Implements: docs/design/security-model.md, "Rule of two per role"; docs/design/security-model.md, "Provenance labels"; docs/design/sandbox-and-brokers.md, "Guarantee classes"; docs/design/decisions/0019-safety-bar-v1.md, "Decision"
Evidence: unit and srt test names; the `doctor --json` output and a fixture `summary.json` in the PR body.

**Description**

`rule-of-two.ts` exports `checkRuleOfTwo(spec): SpecRefusal | null` over `spec.ruleOfTwo` and `spec.externalActionGate`. `provenance.ts` exports `POLICY_CHANGING_VERBS` (`define_role`, `define_lens`, `define_swarm`, `widen_policy`, `resolve_decision`, `promote_lens`) and `requiresProvenance(verb): boolean`; `auth.ts` checks the caller's `provenance` claim for those verbs and `routes.ts` answers `403 { error: "provenance" }` before touching state, including `POST /v1/decision/ask` with `kind: "permission"` from a child. `host-capabilities.ts` finishes the probe table (`bwrap --version`, `socat`, `rg`, `fd`, `sandbox-exec`, the apparmor sysctl, the seccomp helper for the architecture, `srt --version` against the pin, `127.0.0.2` bind, the two-port suffix probe, a minimal whole-process pi child answering `get_state`) with injected exec and a cache keyed by srt version; `classes.ts` exports `classFor(resource, mechanism, host)` implementing the mechanism-to-class table. `guarantees.ts` calls `checkGuaranteeClasses(spec, host)` before every spawn, honors `acceptDegradations` from the spec or a resolved `permission` decision, and returns `Refusal { resource, required, available, mechanism, host }`; `plan.ts` refuses the spawn on a refusal and logs it. `degradations.ts` writes `{ degradations: [{ resource, required, available, mechanism, scope, acceptedBy, at }], refusals: [] }` into the summary with the baseline list from decision 0019 always present. `doctor.ts` prints the capability probes.

**Acceptance**

The refusal and acceptance cases in Automated checks pass; a `role` token cannot reach any policy-changing verb; the summary of a fixture run contains the baseline degradations and any accepted one with `acceptedBy` naming the spec or the decision key; the launcher test observes the bare alias and the network-port row's classes.

### Task S-42-T-2: Refusal, service rejection, capability, and summary tests (tester)
- Files: packages/ikeda-core/test/unit/policy/rule-of-two.test.ts,packages/ikeda-core/test/unit/policy/provenance.test.ts,packages/ikeda-core/test/unit/policy/guarantees.test.ts,packages/ikeda-comms/test/unit/service/provenance.test.ts,packages/ikeda-sandbox/test/unit/guarantees/host-capabilities.test.ts,packages/ikeda-core/test/unit/summary/degradations.test.ts,packages/ikeda-sandbox/test/srt/launcher.test.ts

Effort: M
Implements: docs/design/security-model.md, "What a reviewer of a security PR checks"; docs/engineering/testing.md, "srt: the sandbox holds"
Evidence: test output.

**Description**

Fake hosts are plain objects for the capability shapes (linux with bwrap, linux without bwrap, macos with seatbelt); the service test uses the S-28 harness with a role, an executor, and a human token; the srt launcher test extends S-15's with the port-suffix assertion.

**Acceptance**

Each case in Automated checks is one named test; the srt test skips with a reason without bwrap.

### Task S-42-T-3: Reconcile the guarantee and security sections; reference decision 0019 (documenter)
- Files: docs/design/security-model.md,docs/design/sandbox-and-brokers.md,docs/design/decisions/0019-safety-bar-v1.md,CHANGELOG.md

Effort: S
Implements: docs/design/security-model.md, "Safety bar for v1 and the declared degradations"; docs/design/sandbox-and-brokers.md, "Guarantee classes"; docs/design/decisions/0019-safety-bar-v1.md, "Evidence"
Evidence: the doc diff.

**Description**

Confirm the mechanism-to-class table, the probe list, the degradation shape, and the policy-changing verb list against the code, confirm no `:port` "unverified" note remains, and record the implementation in decision 0019's evidence; add the changelog entry.

**Acceptance**

The verb list in `security-model.md` equals `POLICY_CHANGING_VERBS`; the degradation example validates against the summary schema; `check:docs` passes.

## Slice S-43: Evidence gatherer as a role, cache telemetry per role, map-reduce measured
- Depends on: S-22
- Satisfies: AC-29

Milestone M3: the evidence gatherer runs as a read-only child role writing the pack with the same bytes the host-side function produced, `summary.json` reports cache-hit rate per role and per model, and the map-reduce shard-size knob is measured against the corpus for cache loss.

### PR
- Title: Run the evidence gatherer as a role and report cache-hit per role

**Description**

This PR (pull request) adds `packages/ikeda-templates/roles/evidence-gatherer.md` (`kind: gatherer`, read tools, verbs `submit_result, read_state`, `ruleOfTwo` untrusted input only) and the gatherer child path in `packages/ikeda-core/src/context/evidence/gatherer-role.ts`: the child calls S-22's pure `buildPack` and `renderPack` inside the sandbox and submits the pack through `submit_result` with contract `ikeda.evidence-pack.v1`; the executor writes it under `<run>/evidence/<pack-id>/` and asserts byte equality with the host-side function on the same inputs before use. `summary.json` gains `cacheHit.byRole` and `cacheHit.byModel` from the ledger or the session records, the status line shows the run rate, and the dispatch stage's `shardSize` knob is exposed with a corpus report `eval/reports/map-reduce-<date>.json` of cache-read fraction and cost per shard size over the smoke subset. Needs S-18's spawn path because the gatherer runs before the lens wave and its child is one-shot from the same launcher.

### Validation

**Automated checks**

`npm run check` passes; the `rpc` project runs `packages/ikeda-core/test/rpc/evidence-gatherer.test.ts` (a real gatherer child with the faux provider produces a pack byte-equal to the host-side pack for the same fixture diff; the child cannot write outside scratch and the session dir); the `unit` project runs `packages/ikeda-core/test/unit/summary/cache-hit.test.ts` (token-weighted rates per role and per model from a fixture ledger; `null` on an empty key; the same shape from fixture session records) and `packages/ikeda-review/test/unit/stages/dispatch.test.ts` gains the shard-size cases (shard plans by component for sizes 1, 2, and 4 with the pack's callers and callees attached per shard); `ikeda eval` over the smoke subset with `--shard-size` writes the report deterministically from recorded results.

**Manual verification**

- [ ] The map-reduce report shows cache-read fraction and cost per shard size for the smoke subset and the chosen default is named in the PR body.

**Pre-merge steps**

- [ ] S-18 merged

**Post-merge steps**

(none)

### Task S-43-T-1: Gatherer role and child path, cache-hit rollups, shard-size knob and report (coder)
- Files: packages/ikeda-templates/roles/evidence-gatherer.md,packages/ikeda-core/src/context/evidence/gatherer-role.ts,packages/ikeda-core/src/summary/cache-hit.ts,packages/ikeda-core/src/summary/rollup.ts,packages/ikeda-pi/src/status-line.ts,packages/ikeda-review/src/stages/dispatch.ts,packages/ikeda-core/src/eval/run.ts,packages/ikeda-core/src/spawn/plan.ts

Effort: L
Implements: docs/design/context-discipline.md, "The evidence pack and the cache layout"; docs/design/observability-and-cost.md, "The run summary and the status line"; docs/design/review-plane.md, "Map-reduce and the herding controls"
Evidence: rpc and unit test names; the map-reduce report file.

**Description**

`evidence-gatherer.md` follows the role spec with `output.contract: ikeda.evidence-pack.v1` and `sandbox.allowWrite: []`. `gatherer-role.ts` exports `spawnGatherer(executor, wave): Promise<PackRef>`: it renders the gatherer's spawn with the wave's changed files and symbols in the envelope, awaits the `RESULT`, writes `pack.md` and `tails/<lens>.md` under `<run>/evidence/<pack-id>/`, and compares `sha256` with `renderPack(buildPack(sameInputs))` computed host-side, logging `evidence.mismatch` and falling back to the host pack on inequality. `cache-hit.ts` exports `cacheHitRates(entries): { run, byRole, byModel }` with the denominator `input + cacheRead + cacheWrite` over summed tokens; `rollup.ts` fills the summary fields; `status-line.ts` renders `cache <n>%`. `dispatch.ts` reads `shardSize` from the model plan (default from the report's chosen value) and builds shard plans by component. `eval/run.ts` accepts `--shard-size <n>` and writes `eval/reports/map-reduce-<date>.json` with cache-read fraction, cost, and finding counts per size. `plan.ts` schedules the gatherer first and the lens wave after its pack lands.

**Acceptance**

The rpc test's child pack equals the host pack byte for byte; the summary rates match the fixture arithmetic to six decimals; the report is produced deterministically over recorded results and its chosen default is written into the model plan schema's default.

### Task S-43-T-2: The rpc gatherer test, cache-hit tests, shard-size dispatch cases (tester)
- Files: packages/ikeda-core/test/rpc/evidence-gatherer.test.ts,packages/ikeda-core/test/unit/summary/cache-hit.test.ts,packages/ikeda-review/test/unit/stages/dispatch.test.ts,packages/ikeda-core/test/fixtures/ledgers/

Effort: S
Implements: docs/design/observability-and-cost.md, "Tests"; docs/design/context-discipline.md, "Tests implied"
Evidence: test output.

**Description**

The rpc test uses the S-22 fixture diff and compares hashes; the cache-hit tests use a fixture ledger with two roles and two models under `fixtures/ledgers/` and the equivalent session records; the dispatch cases assert shard membership by component.

**Acceptance**

Each case in Automated checks is one named test.

### Task S-43-T-3: Reconcile the evidence pack section and the summary fields (documenter)
- Files: docs/design/context-discipline.md,docs/design/observability-and-cost.md,docs/design/review-plane.md,CHANGELOG.md

Effort: S
Implements: docs/design/context-discipline.md, "The evidence pack and the cache layout"; docs/design/observability-and-cost.md, "The run summary and the status line"
Evidence: the doc diff.

**Description**

Replace "a host-side pure function in v0, a role later" with the shipped role path, record the measured cache loss per shard size and the chosen default in `review-plane.md` "Map-reduce and the herding controls", confirm the summary type against the code, and add the changelog entry.

**Acceptance**

The doc names the chosen shard-size default and the report file; `check:docs` passes.

## Slice S-44: Detection-plane-lite
- Depends on: S-18
- Satisfies: AC-43

Milestone M3: detectors are pure functions over a run snapshot (`phase_stall`, `child_death`, `budget_exhaustion`, `guard_rejection_streak`), corrective actions are limited to `nudge`, `respawn`, and `open_decision`, each idempotent, rate-limited, and audited, and infra errors always open a human decision.

### PR
- Title: Add the detection-plane-lite: detectors and corrective actions

**Description**

This PR (pull request) adds `packages/ikeda-core/src/detection/{snapshot,detectors,corrective}.ts`: `buildSnapshot(runState, log, clock)` following egg's `EventStreamSnapshot` shape, four detectors `(snapshot) => Finding | null` with egg's constants (`phase_stall` grace 3600 seconds; `guard_rejection_streak` at 3), and `applyCorrective(finding, executor)` with the vocabulary `nudge`, `respawn`, `open_decision`, outcomes `executed`, `denied`, `barred`, `deduplicated`, `rate_limited` in that precedence, an idempotency key per finding, a rate limit of 100 actions per 60 seconds, and one run-log entry per attempt; infra errors (a lane down, the sandbox failing to start, a git error outside a worktree) always map to `open_decision`. The executor ticks it from `Run.step()`.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-core/test/unit/detection/{detectors,corrective}.test.ts` (each detector fires on its fixture snapshot and stays silent on a near miss, including egg's `test_phase_stall_silent_on_3230_false_stall` with an open decision; precedence of the five outcomes with a scripted executor; the same finding twice is `deduplicated`; the 101st action in 60 seconds is `rate_limited` with a fake clock; each of the three infra errors opens a decision and never retries) and `packages/ikeda-core/test/unit/run/tick.test.ts` (one tick per `step`, no action when no finding).

**Manual verification**

(none)

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-44-T-1: Snapshot, detectors, correctives, the tick (coder)
- Files: packages/ikeda-core/src/detection/snapshot.ts,packages/ikeda-core/src/detection/detectors.ts,packages/ikeda-core/src/detection/corrective.ts,packages/ikeda-core/src/detection/index.ts,packages/ikeda-core/src/run/step.ts,packages/ikeda-comms/src/schemas/runlog.ts

Effort: M
Implements: docs/design/roles-and-swarms.md, "Detection-plane-lite"
Evidence: unit test names; a log excerpt with a `detection.finding` and its `detection.action` entry.

**Description**

`snapshot.ts` exports `Snapshot { phase, runningChildren, pendingSpawns, trackerState, openDecisions, exitEvents, ceilingCounters, gitState, now }` and `buildSnapshot`. `detectors.ts` exports `DETECTORS: Record<string, (s: Snapshot) => Finding | null>` with `Finding { findingClass, severity, evidence, recommendedAction, detectorKey, timestamp }` (no `requires_adjudication`): `phase_stall` (phase running, zero running children, no pending spawn, no open decision, age at or above 3600 seconds), `child_death` (an exit event with no result and no respawn scheduled), `budget_exhaustion` (a role or run ceiling reached from the ledger), `guard_rejection_streak` (three consecutive guard rejections from one child). `corrective.ts` exports `applyCorrective(finding, executor, state, clock): Outcome` with `nudge` (a note naming the stall queued into the role's next envelope), `respawn` (one-shot from the root with the recovery notice), `open_decision` (keyed `detection:<detectorKey>:<scope>`), the precedence `denied`, `barred`, `deduplicated`, `rate_limited`, `executed`, the idempotency key `sha256(detectorKey + evidence)`, and the 100 per 60 seconds limiter; `mapInfraError(err)` always returns `open_decision`. `runlog.ts` adds `detection.finding` and `detection.action`. `step.ts` calls `tick()` once per step after events are processed.

**Acceptance**

Each detector's firing and silent cases pass; the precedence order is observed on the scripted executor; the limiter and dedup are observed with a fake clock; infra errors open a decision in every case.

### Task S-44-T-2: Detector fixtures and corrective precedence tests (tester)
- Files: packages/ikeda-core/test/unit/detection/detectors.test.ts,packages/ikeda-core/test/unit/detection/corrective.test.ts,packages/ikeda-core/test/unit/run/tick.test.ts,packages/ikeda-core/test/fixtures/snapshots/

Effort: S
Implements: docs/design/roles-and-swarms.md, "Tests"
Evidence: test output.

**Description**

Fixture snapshots under `fixtures/snapshots/` for each detector's firing and near-miss states, including the false-stall case with an open decision; the corrective tests use a scripted executor recording calls and a fake clock.

**Acceptance**

Each case in Automated checks is one named test with the egg test name kept where one exists.

### Task S-44-T-3: Reconcile the detection section (documenter)
- Files: docs/design/roles-and-swarms.md,docs/design/protocol.md,CHANGELOG.md

Effort: S
Implements: docs/design/roles-and-swarms.md, "Detection-plane-lite"
Evidence: the doc diff.

**Description**

Confirm the predicates, constants, vocabulary, and precedence against the code, add the two log entry kinds to `protocol.md`, and add the changelog entry.

**Acceptance**

Every constant named in the doc equals the code's; `check:docs` passes.

## Slice S-45: ikeda as validator: npm run review, the PR field, the verifier runs the chain on plan slices
- Depends on: S-55
- Satisfies: AC-44

Milestone M3: `npm run review` runs the plane locally over the current branch and writes `review.md`, the PR template's "ikeda review summary" field is filled on every PR from this slice on, and the verifier role runs the check chain host-side (`npm run check:all`) as the acceptance check on the plan's own slices, so a slice of this plan is a contract row ikeda gates; there is no dogfood workflow and nothing posts.

### PR
- Title: Add npm run review, the PR review field, and the plan-slice check

**Description**

This PR (pull request) adds `scripts/review.mjs` (`npm run review [--base <ref>]` runs the review swarm headless over `<base>...HEAD` in the current checkout through `ikeda run review`, writes `review.md` at the repo root ignored by git, and prints the recap), fills the "ikeda review summary" field in `.github/PULL_REQUEST_TEMPLATE.md` per `docs/engineering/templates.md` (the field itself arrived with S-4), and adds `packages/ikeda-core/src/verifier/plan-slice-check.ts`: when the implement swarm's task is a slice of `docs/plan/ikeda-plan.md` (the PR carries `Plan:` and the slice id), the contract's acceptance rows gain one machine check `npm run check:all` in the slice's worktree, run host-side by S-38's `runCheck` with the ladder rung `automated`, and the row is `verified` only on exit 0 with the tail stored under `<run>/evidence/`. From this slice on, every ikeda PR carries its own review summary and its `check:all` tail, and every plan slice ikeda implements is gated by ikeda's verifier.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `scripts/review.test.mjs` (with `IKEDA_REVIEW_FAKE=1` the script runs the plane with the recorded-results fake and writes `review.md` with a verdict line) and `packages/ikeda-core/test/unit/verifier/plan-slice-check.test.ts` (a fixture contract for a plan slice gains the `check:all` row; `runCheck` with an injected runner returning exit 1 leaves the row `attested` and blocks convergence; exit 0 marks it `verified` with the tail as evidence; a task that is not a plan slice gains no row); the S-3 template test covers the field.

**Manual verification**

- [ ] Run `npm run review` on this slice's branch and paste the recap under the PR template's field.
- [ ] Run the implement swarm on a fixture plan slice and confirm the verifier's `check:all` row and its evidence file.

**Pre-merge steps**

- [ ] S-38 merged

**Post-merge steps**

- [ ] Add "run `npm run review` before opening" to `AGENTS.md` if the S-3 template did not already say so

### Task S-45-T-1: The review script, the template field, and the plan-slice check (coder)
- Files: scripts/review.mjs,.github/PULL_REQUEST_TEMPLATE.md,package.json,.gitignore,packages/ikeda-core/src/verifier/plan-slice-check.ts,packages/ikeda-core/src/verifier/harness.ts

Effort: M
Implements: docs/engineering/norms.md, "Review conventions"; docs/engineering/norms.md, "PR conventions"; docs/engineering/ci.md, "ikeda as the validator"; docs/design/contracts.md, "Machine checks and the evidence ladder"
Evidence: the recap pasted in the PR body; the fixture slice's evidence file.

**Description**

`review.mjs` resolves the base (`--base` or `origin/main`), calls `ikeda run review --range <base>...HEAD --unattended --policy scripts/review-policy.json --out .` through the CLI, copies `<run>/review.md` to `./review.md`, and prints the recap; with `IKEDA_REVIEW_FAKE=1` it uses the recorded-results spawn from the eval runner so the test needs no provider. `plan-slice-check.ts` exports `planSliceChecks(task, contract): MachineCheck[]` returning the `npm run check:all` check with `cwd` set to the slice worktree when the task names a plan slice, and `harness.ts` registers it as a check source for `runCheck`. The template's "ikeda review summary" section keeps its placeholder line and gains "paste `npm run review`'s recap here". `package.json` gains `review`; `.gitignore` gains `/review.md`.

**Acceptance**

`npm run review` writes `review.md` and prints a verdict line under the fake; the plan-slice check's unit cases pass; a run on a fixture plan slice stores the `check:all` tail under `<run>/evidence/`.

### Task S-45-T-2: Script and plan-slice check tests (tester)
- Files: scripts/review.test.mjs,packages/ikeda-core/test/unit/verifier/plan-slice-check.test.ts,packages/ikeda-core/test/fixtures/contracts/plan-slice/

Effort: S
Implements: docs/engineering/ci.md, "ikeda as the validator"; docs/design/contracts.md, "Tests"
Evidence: test output.

**Description**

The script test runs `review.mjs` under the fake against a fixture branch in a temp clone; the plan-slice test feeds a fixture contract and an injected check runner returning exit 0 and exit 1 and asserts the row state and the evidence file.

**Acceptance**

Each assertion in Automated checks is one named test.

### Task S-45-T-3: The dogfooding norm and the validation doc (documenter)
- Files: docs/engineering/norms.md,docs/engineering/ci.md,docs/engineering/templates.md,docs/design/review-plane.md,AGENTS.md,CHANGELOG.md

Effort: S
Implements: docs/engineering/norms.md, "Review conventions"; docs/engineering/ci.md, "ikeda as the validator"; docs/design/review-plane.md, "Official versus ad-hoc runs"
Evidence: the doc diff.

**Description**

Rewrite the dogfooding bullet of "Review conventions" from future tense to the shipped commands, state in `ci.md` ("ikeda as the validator") that the verifier's `check:all` row is the acceptance check on plan slices from this slice on, keep `templates.md` as the source of the template field, update the "ikeda as its own validator" bullet of `review-plane.md` ("Official versus ad-hoc runs") and `AGENTS.md`, and add the changelog entry.

**Acceptance**

`ci.md` names the plan-slice check; `check:docs` passes.

## Slice S-46: v1 acceptance run over a real task
- Depends on: S-41
- Satisfies: AC-45

Milestone M3: the refine, plan, and implement swarms run over a real task in a fixture repo end to end with human gates answered from a recorded policy file, contracts complete, machine checks verified, the run replaying, and the report committed under `eval/reports/`.

### PR
- Title: Add the v1 acceptance test over a real task and mark M3 done

**Description**

This PR (pull request) adds `packages/ikeda-core/test/model/v1-acceptance.test.ts`, which runs `ikeda run refine`, then `plan`, then `implement` over a fixture repo task with `--unattended --policy` answering `phase-gate:refine`, `phase-gate:plan`, and every `close-slice` gate from a recorded policy file, then asserts the analysis draft, the plan parsing under `parsePlan`, a complete contract with every satisfied row `verified` through the harness, convergence per slice, `ikeda replay` equality, and the summary; the report `eval/reports/v1-acceptance-<date>.json` is committed with the run's hashes. It merges after S-42, S-43, S-44, and S-45 so the run exercises enforcement, the gatherer role, detection, and the dogfood review of its own PR; v1.0.0 is tagged after merge.

### Validation

**Automated checks**

`npm run check` passes; `IKEDA_MODEL_TESTS=1 npx vitest run --project model v1-acceptance` passes on the author's machine (an opt-in local run on `openrouter/deepseek/deepseek-v4-flash-0731`); the `unit` project runs `packages/ikeda-core/test/unit/eval/report-shape.test.ts` (the report has `runs`, `phases`, `contractHash`, `replayHash`, `verifiedRows`, `decisions`, `cost`, `humanMinutes`) and the replay test over the committed run fixture; `npm run review` on this branch is pasted in the PR body.

**Manual verification**

- [ ] The human reads the recorded decisions in the run dir and confirms each gate's prompt was answerable as rendered.

**Pre-merge steps**

- [ ] S-42 merged
- [ ] S-43 merged
- [ ] S-44 merged
- [ ] S-45 merged

**Post-merge steps**

- [ ] Tag `v1.0.0` with `npm run release -- major`
- [ ] Update the M3 line under "Milestones and \"done\"" in `docs/plan/README.md` and `README.md` "Current state"

### Task S-46-T-1: The acceptance test, the fixture task, the recorded policy, the report writer (coder)
- Files: packages/ikeda-core/test/model/v1-acceptance.test.ts,packages/ikeda-core/test/fixtures/tasks/v1-task/,packages/ikeda-core/test/fixtures/policies/v1-acceptance.json,packages/ikeda-core/src/eval/report.ts,eval/reports/

Effort: L
Implements: docs/plan/README.md, "Milestones and \"done\""; docs/design/decisions/0010-milestones.md, "Decision"; docs/design/roles-and-swarms.md, "The predefined swarms"
Evidence: the report file; the run dir attached to the PR; the `model` project tail.

**Description**

The fixture task is a small typescript library repo with a two-paragraph feature request; the policy file answers `phase-gate:refine` with `approve`, `phase-gate:plan` with `approve`, and `close-slice` gates with `approve`, and carries no entry for any other key so an unexpected decision stops the run. The test runs the three swarms in sequence through the CLI, then asserts: `<run>/artifacts/analysis.md` exists and validates against `ikeda.analysis-draft.v1`; `.ikeda/plans/<run>.md` parses and its status is `approved`; the contract's every satisfied row is `verified` with a system-role audit entry; each slice's tracker converged; `ikeda replay` equals `summary.replayHash`; no `waiting` entry remains; the summary's degradations equal the baseline list. `report.ts` gains `writeAcceptanceReport(runDirs, out)`; the report file `eval/reports/v1-acceptance-<date>.json` is committed with the date of the run in its name.

**Acceptance**

The model test passes on the author's machine with the run dir recorded; the unit report-shape test and the replay test over the recorded fixture pass in `npm run check`.

### Task S-46-T-2: The report shape test and the replay fixture (tester)
- Files: packages/ikeda-core/test/unit/eval/report-shape.test.ts,packages/ikeda-core/test/fixtures/runs/v1-acceptance/

Effort: S
Implements: docs/engineering/testing.md, "Fixtures and recorded runs"
Evidence: unit output.

**Description**

Commit the recorded run dirs (sessions redacted to ids and hashes, with `.meta.json` naming the pi version) and add the replay assertion to the existing replay test; the report-shape test asserts every required field on the committed report.

**Acceptance**

Both tests pass without a provider.

### Task S-46-T-3: M3 done line and README current state (documenter)
- Files: docs/plan/README.md,README.md,docs/design/decisions/0010-milestones.md,CHANGELOG.md

Effort: S
Implements: docs/plan/README.md, "Milestones and \"done\""; docs/design/decisions/0010-milestones.md, "Evidence"
Evidence: the doc diff.

**Description**

Mark M3 done with the report path, update `README.md` "Current state" to v1, add the evidence line to decision 0010, and prepare the changelog release entry.

**Acceptance**

`check:docs` passes and the README names the report.

## Slice S-47: ikeda mcp: the coordination verbs as MCP tools
- Depends on: S-28
- Satisfies: AC-46

Milestone M4: `ikeda mcp` starts an MCP (Model Context Protocol) server over stdio that exposes the coordination verbs as tools with input and output schemas generated from the typebox schemas, as a thin client of the HTTP service, so a claude code or codex session can join a run with a session token; its consumer is named in the PR.

### PR
- Title: Add ikeda mcp: the coordination verbs as MCP tools over stdio

**Description**

This PR (pull request) adds `packages/ikeda-comms/src/mcp/server.ts` (`createMcpServer(client)` on MCP SDK v2 `@modelcontextprotocol/server` 2.0.0, stdio transport, tools `propose`, `read_peer_artifact`, `ask_decision`, `note`, `read_state`, `withdraw`, `update_contract`, `submit_result` with `inputSchema` and `outputSchema` from the S-11 schemas and results as `structuredContent`, `tools/list` sorted and fixed, `traceparent` in `_meta`) and the `ikeda mcp --token <t> | IKEDA_TOKEN` subcommand. Authorization, guards, audit, and caps stay in the service; the server holds no state. The PR names the consumer that asked for it (a claude code session joining a run as a reviewer role).

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-comms/test/unit/mcp/server.test.ts`: an MCP client over an in-process stdio pair lists the eight tools in sorted order, calls `read_state` and `note` against the S-28 test service and receives `structuredContent` validating against the `outputSchema`, a call without a token fails with the service's 401 mapped to a tool error, and a `propose` from a lens token surfaces the 409 guard token; the exact-pin check covers the two SDK packages.

**Manual verification**

- [ ] From a claude code session configured with `ikeda mcp` and a lens token, call `read_state` and see the served view.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-47-T-1: The MCP server, the CLI subcommand, and the protocol doc section (coder)
- Files: packages/ikeda-comms/src/mcp/server.ts,packages/ikeda-comms/src/mcp/index.ts,packages/ikeda-core/src/cli.ts,package.json,docs/design/protocol.md,CHANGELOG.md

Effort: M
Implements: docs/design/protocol.md, "MCP surface"; docs/design/packages.md, "ikeda-comms"
Evidence: unit test names; the transcript from the manual step.

**Description**

`server.ts` builds one tool per verb from the S-11 schemas through a `toJsonSchema` helper (typebox is JSON Schema already; the helper strips ikeda-only annotations), maps `execute` to the S-28 client method, converts thrown client errors to MCP tool errors carrying `error` or `guard`, and returns `structuredContent` plus a text summary; the tool list is sorted by name at build time. `cli.ts` gains `mcp` reading `--token` or `IKEDA_TOKEN` and `IKEDA_COORD_URL`. The documenter work is folded in: "MCP surface" in `protocol.md` is confirmed against the shipped tool list and the changelog entry is added.

**Acceptance**

The unit cases pass; `tools/list` output is byte-identical across two starts; the doc section names the eight tools and the SDK pin.

#### Subtasks
- [ ] Confirm the SDK's stdio transport API against the pinned 2.0.0 and record any rename in the doc.

### Task S-47-T-2: MCP client round trip (tester)
- Files: packages/ikeda-comms/test/unit/mcp/server.test.ts

Effort: S
Implements: docs/design/protocol.md, "Test plan pointers"
Evidence: test output.

**Description**

Use `@modelcontextprotocol/client` over an in-memory stdio pair against the server bound to the S-28 test service with a lens token and a producer token.

**Acceptance**

Each case in Automated checks is one named test.

## Slice S-48: Attach, fork, steer, and the fleet widget
- Depends on: S-34
- Satisfies: AC-46

Milestone M4: `ikeda attach <role>` forks a live child's session for interrogation, `ikeda steer <role> <text>` sends RPC `steer` to a warm child (S-34's optimization), and the parent's fleet widget renders from the `FleetStatus` DTO (data transfer object) kept shape-compatible with pi-subagents; the consumer is the author debugging a wedged producer.

### PR
- Title: Add ikeda attach, ikeda steer, and the fleet widget

**Description**

This PR (pull request) replaces the "not yet" stubs for `attach` and `steer` in `packages/ikeda-core/src/cli.ts`: `attach` copies the child's session file and starts an interactive pi with `--fork` on the copy (never the live file), `steer` calls S-34's `handle.steer` and logs a `steer` entry with the text's hash; `packages/ikeda-pi/src/widget.ts` renders `FleetStatus { version: 1, run, entries, totalActive, omitted }` through `ctx.ui.setWidget` from the `ikeda:run`, `ikeda:decision`, and `ikeda:cost` events, bounded to 8 entries with no ids exposed.

### Validation

**Automated checks**

`npm run check` passes; the `rpc` project runs `packages/ikeda-core/test/rpc/attach-steer.test.ts` (a `steer` reaches a warm faux-provider child and is logged; `attach` copies the session file and the live file is unchanged); the `plugin` project runs `packages/ikeda-pi/test/plugin/widget.test.ts` (the DTO for a fixture run state matches a checked-in expected object; more than 8 children yields `omitted`).

**Manual verification**

- [ ] During a fixture run, `ikeda steer producer "stop and summarize"` shows in the child's session and the widget updates its state column.

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-48-T-1: attach, steer, the widget, and the fleet doc section (coder)
- Files: packages/ikeda-core/src/cli.ts,packages/ikeda-core/src/spawn/attach.ts,packages/ikeda-pi/src/widget.ts,packages/ikeda-pi/extensions/ikeda-pi.ts,docs/design/observability-and-cost.md,docs/design/roles-and-swarms.md,CHANGELOG.md

Effort: M
Implements: docs/design/observability-and-cost.md, "The run summary and the status line"; docs/design/roles-and-swarms.md, "Lifecycle"; docs/design/context-discipline.md, "The pi mapping"
Evidence: rpc and plugin test names; a screenshot or transcript of the widget from the manual step.

**Description**

`attach.ts` exports `attach(runDir, role)`: it copies `<run>/sessions/<role>/<file>` to `<run>/scratch/attach/<file>` and spawns the pinned pi interactively with `--session <copy> --fork`; `steer(runDir, role, text)` resolves the live handle through the run's lock holder (the CLI connects to the executor over `GET /v1/events` and a `POST /v1/steer` route restricted to the executor token) and logs `steer`. `widget.ts` builds the DTO from the run state and calls `ctx.ui.setWidget("ikeda", lines)`. The documenter work is folded in: the fleet DTO paragraph in `observability-and-cost.md` and the "Lifecycle" sentence in `roles-and-swarms.md` drop "later milestone", and the changelog entry is added.

**Acceptance**

The rpc and plugin cases pass; the live session file's hash is unchanged after `attach`; the docs no longer say "not yet" for the two commands.

### Task S-48-T-2: rpc and widget tests (tester)
- Files: packages/ikeda-core/test/rpc/attach-steer.test.ts,packages/ikeda-pi/test/plugin/widget.test.ts,packages/ikeda-pi/test/fixtures/fleet/

Effort: S
Implements: docs/design/observability-and-cost.md, "Tests"
Evidence: test output.

**Description**

The rpc test reuses S-34's warm producer harness; the widget test feeds a fixture run state with 10 children and asserts the DTO and the `omitted` count.

**Acceptance**

Each case in Automated checks is one named test.

## Slice S-49: wasm interpreter for third-party swarm scripts
- Depends on: S-41
- Satisfies: AC-46

Milestone M4: third-party swarm scripts run in a quickjs-emscripten 0.32 wasm (WebAssembly) interpreter with memory and interrupt limits behind the same primitive set as S-41's worker, added only because a third party is authoring scripts (decision 0010); the consumer is named in the PR.

### PR
- Title: Add the quickjs wasm runner for third-party swarm scripts

**Description**

This PR (pull request) adds `packages/ikeda-core/src/scripts/wasm-runner.ts`: the same five primitives (`spawn`, `review`, `gate`, `decision`, `log`) and captured `console` as S-41's worker, hosted in quickjs-emscripten 0.32 with `setMemoryLimit` and `setInterruptHandler` bound to the run's `timeoutMs`, selected by `scriptRuntime: "wasm"` on the swarm spec or for any script whose provenance is not `human`; the S-41 permission decision `permission:script:<sha256>` still gates the first run. The PR names the third party whose scripts motivated it.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-core/test/unit/scripts/wasm-runner.test.ts` (a script allocating past the memory limit fails with a typed error; an infinite loop is interrupted at `timeoutMs`; the five primitives round-trip; `require`, `fetch`, and `process` are undefined inside the interpreter; the same fixture script produces the same executor calls under the worker and the wasm runner); the exact-pin check covers `quickjs-emscripten`.

**Manual verification**

(none)

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-49-T-1: The wasm runner, the runtime selector, and the scripts doc paragraph (coder)
- Files: packages/ikeda-core/src/scripts/wasm-runner.ts,packages/ikeda-core/src/scripts/runner.ts,packages/ikeda-core/src/run/swarm-spec.ts,package.json,docs/design/roles-and-swarms.md,CHANGELOG.md

Effort: M
Implements: docs/design/roles-and-swarms.md, "On-the-fly authoring"; docs/design/decisions/0010-milestones.md, "Consequences"
Evidence: unit test names; the memory and interrupt limits recorded in the PR body.

**Description**

`wasm-runner.ts` exports `runScriptWasm(script, executor, { timeoutMs, memoryBytes })`: it creates a quickjs runtime with `runtime.setMemoryLimit(memoryBytes)` (default 64 MiB) and an interrupt handler that fires after `timeoutMs`, exposes the primitives as host functions that marshal arguments as JSON and resolve promises through the executor, and disposes the runtime on exit; `runner.ts` selects the runtime by `scriptRuntime` and provenance; `swarm-spec.ts` adds the field. The documenter work is folded in: the wasm sentence in "On-the-fly authoring" changes from "added only when" to the shipped state with the limits, and the changelog entry is added.

**Acceptance**

The unit cases pass; the two runtimes yield the same executor call sequence on the fixture script.

### Task S-49-T-2: Limit and parity tests (tester)
- Files: packages/ikeda-core/test/unit/scripts/wasm-runner.test.ts,packages/ikeda-core/test/fixtures/scripts/

Effort: S
Implements: docs/design/roles-and-swarms.md, "Tests"
Evidence: test output.

**Description**

Fixture scripts under `fixtures/scripts/` for the allocation, the loop, and the parity case; the parity test runs both runtimes against a recording executor.

**Acceptance**

Each case in Automated checks is one named test.

## Slice S-50: VM member type (gondolin)
- Depends on: S-42
- Satisfies: AC-46

Milestone M4: a VM (virtual machine) member type in ikeda-sandbox runs a role inside a guest of gondolin (`@earendil-works/gondolin` 0.12.0, the microVM runtime whose bundled pi example routes tools through pi's `operations` seams), for a role that must hold untrusted input and push in one session or as the strong tier on macos; the consumer is named in the PR.

### PR
- Title: Add the gondolin VM member type behind pi's operations seams

**Description**

This PR (pull request) adds `packages/ikeda-sandbox/src/vm/{member,operations,launch}.ts`: a member type whose `launchChild` starts a pi child inside a gondolin guest and routes filesystem and process operations through pi's `operations` seams pattern from the gondolin example, with the lanes reached over the guest's network to the host alias and the same token, and whose guarantee classes are declared as `blocked-before` for filesystem and network with the VM as the mechanism. It is selected by `member: "vm"` on a role spec and refused by `checkGuaranteeClasses` when the host lacks the runtime. Decision 0019 named this as a later upgrade behind a real need; the PR names the need.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-sandbox/test/unit/vm/member.test.ts` (the rendered guest policy for the reviewer and producer profiles matches golden files; a host without the runtime yields a `Refusal` naming `vm`); the `srt` project runs `packages/ikeda-sandbox/test/srt/vm-probes.test.ts` when the runtime is present (the four acceptance probes from inside the guest: extension list, read-only checkout, only alias ports reachable, credential paths unreadable), skipped with a reason otherwise.

**Manual verification**

- [ ] On a host with the runtime, a lens role with `member: "vm"` completes a `/review` and its summary shows the VM mechanism under guarantees.

**Pre-merge steps**

- [ ] Human review per `docs/design/security-model.md` "What a reviewer of a security PR checks"

**Post-merge steps**

(none)

### Task S-50-T-1: The VM member, operations adapter, launcher, and the doc section (coder)
- Files: packages/ikeda-sandbox/src/vm/member.ts,packages/ikeda-sandbox/src/vm/operations.ts,packages/ikeda-sandbox/src/vm/launch.ts,packages/ikeda-sandbox/src/guarantees/classes.ts,packages/ikeda-core/src/spawn/plan.ts,docs/design/sandbox-and-brokers.md,docs/design/security-model.md,CHANGELOG.md

Effort: L
Implements: docs/design/security-model.md, "Safety bar for v1 and the declared degradations"; docs/design/sandbox-and-brokers.md, "Guarantee classes"; docs/design/decisions/0019-safety-bar-v1.md, "Consequences"
Evidence: unit and srt test names; the probe output from inside the guest.

**Description**

`member.ts` exports `vmMember: MemberType { name: "vm", launch, probes, classes }`; `operations.ts` implements pi's `operations` interface against the guest (reads, writes, and process spawns proxied over the guest channel) following the gondolin example in pi's repository at the pinned version; `launch.ts` boots the gondolin guest with the run's config dir mounted, the checkout or worktree mounted per the profile, and `IKEDA_*` variables set; `classes.ts` adds the `vm` mechanism rows; `plan.ts` selects the member type from the role spec. The documenter work is folded in: a "VM member type" paragraph in `sandbox-and-brokers.md` after "Guarantee classes" and the "Later upgrades" sentence in `security-model.md` updated, plus the changelog entry.

**Acceptance**

The unit goldens pass; the srt probes pass inside the guest on a host with the runtime; a role with `member: "vm"` on a host without it is refused with a `Refusal` naming `vm`.

#### Subtasks
- [ ] Record the gondolin runtime version and the pi `operations` seam signatures used, with `path:line` citations, in the doc paragraph.

### Task S-50-T-2: Golden policy tests and the in-guest probes (tester)
- Files: packages/ikeda-sandbox/test/unit/vm/member.test.ts,packages/ikeda-sandbox/test/srt/vm-probes.test.ts,packages/ikeda-sandbox/test/fixtures/vm/

Effort: M
Implements: docs/engineering/testing.md, "srt: the sandbox holds"
Evidence: test output.

**Description**

The golden files under `fixtures/vm/` are the rendered guest policies for the two profiles; the probe test reuses S-15's probe extension inside the guest.

**Acceptance**

Each case in Automated checks is one named test; the probe test skips with a reason without the runtime.

## Slice S-51: github app installation tokens in the broker
- Depends on: S-56
- Satisfies: AC-46

Milestone M4: the gh and git lanes mint per-task github app installation tokens scoped to the run's repository instead of using the personal access token the broker discovers, the doctor reports the app configuration, and server-side rulesets on `ikeda/*` refs are documented; the consumer is named in the PR.

### PR
- Title: Mint per-task github app installation tokens in the git and gh lanes

**Description**

This PR (pull request) adds `packages/ikeda-sandbox/src/broker/app-tokens.ts` (`mintInstallationToken({ appId, privateKey, installationId, repository, permissions })` producing a short-lived token per run and per role scope with `contents: write` limited to the repository and refreshed before expiry), wires it into `lane-git.ts` and `lane-gh.ts` as the upstream credential when `IKEDA_GITHUB_APP_ID`, `IKEDA_GITHUB_APP_KEY_FILE`, and `IKEDA_GITHUB_INSTALLATION_ID` are set, falls back to the discovered token otherwise with a declared degradation, and adds a doctor check for the three variables and the key file's mode. Decision 0019 named this as a later upgrade; the PR records the need.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-sandbox/test/unit/broker/app-tokens.test.ts` against a fake app endpoint (a JWT (JSON web token) signed with the fixture key is exchanged for an installation token; the token is scoped to the repository; a token within 60 seconds of expiry is refreshed; the lanes send the minted token upstream and never the app key; absent configuration falls back with `degradations` gaining `mechanism: "github-pat"`), and the doctor test gains the three checks.

**Manual verification**

- [ ] With a test app installed on a scratch repository, a producer's push through the lane lands with the app as the pusher.

**Pre-merge steps**

- [ ] Human review per `docs/design/security-model.md` "What a reviewer of a security PR checks"

**Post-merge steps**

(none)

### Task S-51-T-1: Token minting, lane wiring, doctor check, and the doc updates (coder)
- Files: packages/ikeda-sandbox/src/broker/app-tokens.ts,packages/ikeda-sandbox/src/broker/lane-git.ts,packages/ikeda-sandbox/src/broker/lane-gh.ts,packages/ikeda-core/src/doctor.ts,docs/design/sandbox-and-brokers.md,docs/design/security-model.md,docs/design/decisions/0019-safety-bar-v1.md,CHANGELOG.md

Effort: M
Implements: docs/design/security-model.md, "Safety bar for v1 and the declared degradations"; docs/design/sandbox-and-brokers.md, "The git lane"; docs/design/decisions/0019-safety-bar-v1.md, "Consequences"
Evidence: unit test names; the doctor output; the scratch repository's push event from the manual step.

**Description**

`app-tokens.ts` signs the app JWT with `node:crypto` (RS256, 10 minute lifetime), calls the installation access-tokens endpoint with `repositories: [<run repo>]` and `permissions: { contents: "write", pull_requests: "read" }`, caches per (run, scope) with the expiry, and exposes `credentialFor(run, role)`; the lanes call it in place of the discovered token, and the key file is read once at broker start and never enters a child. `doctor.ts` reports the three variables and the key file mode 0600. The documenter work is folded in: the git lane section names the app-token path, `security-model.md` moves the item from "Later upgrades" to the enforced list, decision 0019 records it, and the changelog entry is added.

**Acceptance**

The unit cases pass; a lane request carries the minted token and never the key; the doctor fails on a world-readable key file.

### Task S-51-T-2: Minting tests with a fake app endpoint (tester)
- Files: packages/ikeda-sandbox/test/unit/broker/app-tokens.test.ts,packages/ikeda-sandbox/test/fixtures/app/

Effort: S
Implements: docs/engineering/testing.md, "Determinism rules"
Evidence: test output.

**Description**

A fixture RSA key and a local `node:http` fake of the two github endpoints under `fixtures/app/`; the tests use an injected clock for the refresh window.

**Acceptance**

Each case in Automated checks is one named test.

## Slice S-52: LiteLLM as an optional upstream for the model lane
- Depends on: S-17
- Satisfies: AC-46

Milestone M4: the model lane accepts a litellm proxy as an optional upstream for a provider so a consumer with a shared gateway routes children through it, with the same body passthrough, usage parsing, and pricing; the consumer is named in the PR.

### PR
- Title: Allow a litellm proxy as an optional model lane upstream

**Description**

This PR (pull request) adds an `upstream` option per provider in the model plan (`{ kind: "litellm", baseUrl, apiKeyEnv }`) so `lane-model.ts` forwards to the proxy instead of the catalog host with the proxy's key injected, keeps the body unmodified, parses usage with the `openai-completions` family parser, and prices with `calculateCost` against the model id the plan pins; the ledger entry records `endpoint` as the proxy host and `build` unchanged. The PR names the consumer whose gateway motivated it and records that cache-read fields through a proxy are verified against a recorded fixture, not assumed.

### Validation

**Automated checks**

`npm run check` passes; the `unit` project runs `packages/ikeda-sandbox/test/unit/broker/lane-model-litellm.test.ts` against a fake upstream (the request reaches the proxy host with the proxy key and without the child token; the body bytes are unchanged; streaming passes through; usage parses from a recorded litellm response fixture including `prompt_tokens_details.cached_tokens`; the ledger entry's `endpoint` is the proxy host; a plan naming an unknown `upstream.kind` is refused at validation).

**Manual verification**

(none)

**Pre-merge steps**

(none)

**Post-merge steps**

(none)

### Task S-52-T-1: The upstream option, lane wiring, and the doc paragraph (coder)
- Files: packages/ikeda-sandbox/src/broker/lane-model.ts,packages/ikeda-core/src/run/swarm-spec.ts,docs/design/sandbox-and-brokers.md,docs/design/observability-and-cost.md,CHANGELOG.md

Effort: S
Implements: docs/design/sandbox-and-brokers.md, "The model lane"; docs/design/observability-and-cost.md, "The ledger"
Evidence: unit test names; the recorded litellm fixture with its source noted.

**Description**

`lane-model.ts` resolves the upstream host and credential from `plan.upstream[provider]` when present (`baseUrl` plus `process.env[apiKeyEnv]` read once at broker start) and from the catalog otherwise; nothing else in the request path changes. `swarm-spec.ts` adds the `upstream` schema with `kind` restricted to `litellm`. The documenter work is folded in: a paragraph under "The model lane" and a sentence under "The ledger" on `endpoint` for proxied calls, plus the changelog entry.

**Acceptance**

The unit cases pass; a run without `upstream` behaves exactly as before in the existing lane tests.

### Task S-52-T-2: Fake upstream test with a recorded litellm response (tester)
- Files: packages/ikeda-sandbox/test/unit/broker/lane-model-litellm.test.ts,packages/ikeda-sandbox/test/fixtures/litellm/

Effort: S
Implements: docs/design/observability-and-cost.md, "Tests"
Evidence: test output.

**Description**

The fixture under `fixtures/litellm/` is a recorded streaming response from a litellm proxy with its version in `.meta.json`; the fake upstream replays it.

**Acceptance**

Each case in Automated checks is one named test.

## Slice S-53: macos validation by hand plus the seatbelt fallback if needed
- Depends on: S-6
- Satisfies: AC-46

Milestone M4: macos validation by hand plus the seatbelt fallback if needed: the `srt` project and the doctor are run on a macos machine under seatbelt with the doctor's macos branch, the launcher's seatbelt note is written from the observed result, and the fallback (pi's `operations` seams plus a grep override) is built only if whole-process pi under seatbelt fails; there is no CI job, and per OQ-10 no macos validation happens before v1.

### PR
- Title: macos validation by hand: seatbelt notes and the fallback if needed

**Description**

This PR (pull request) records a hand run of `npm run doctor` and `npm run test:srt` on a macos machine with `sandbox-exec` present and no `bwrap` or `socat`; the srt tests gain macos expectations where they differ (glob paths, proxy-port network confinement, no unix-socket seccomp), `harness.ts` gains `hasSeatbelt()`, `doctor.ts` finishes the macos branch, and the macos line of `docs/engineering/ci.md` ("What is deliberately absent") is rewritten from the observed run. If whole-process pi under seatbelt fails, the PR records it and the fallback (pi's `operations` seams plus a grep override) is a follow-up slice.

### Validation

**Automated checks**

`npm run check` passes; the `srt` project passes on the macos machine or reports each skipped probe with its reason, and its tail is pasted in the PR body; the `unit` project runs `packages/ikeda-core/test/unit/doctor-macos.test.ts` (the doctor's macos branch reports `sandbox-exec` present or missing from an injected `which`).

**Manual verification**

- [ ] The macos run's transcript shows the doctor's macos branch and the srt probe results.

**Pre-merge steps**

- [ ] OQ-10 resolved: a macos machine is at hand and v1 has shipped

**Post-merge steps**

(none)

### Task S-53-T-1: macos probe expectations, the doctor branch, and the doc rewrite (coder)
- Files: packages/ikeda-sandbox/test/srt/smoke.test.ts,packages/ikeda-core/test/harness.ts,packages/ikeda-core/src/doctor.ts,packages/ikeda-core/test/unit/doctor-macos.test.ts,docs/engineering/ci.md,docs/design/sandbox-and-brokers.md,CHANGELOG.md

Effort: L
Implements: docs/engineering/ci.md, "What is deliberately absent"; docs/design/sandbox-and-brokers.md, "srt policy rendering"
Evidence: the macos transcript in the PR body.

**Description**

`harness.ts` gains `hasSeatbelt()`; `smoke.test.ts` branches expectations by platform; `doctor.ts` finishes the macos branch with a unit test over an injected `which`. The documenter work is folded in: `ci.md` ("What is deliberately absent", the macos line) is updated to state what the hand run proved and what remains untested, the macos paragraph of "srt policy rendering" gains the observed facts, and the changelog entry is added.

**Acceptance**

The srt project passes on the macos machine or every skipped probe names its reason; the doc says what was observed, not what was expected.

### Task S-53-T-2: The seatbelt fallback decision (documenter)
- Files: docs/design/decisions/README.md,docs/design/sandbox-and-brokers.md,CHANGELOG.md

Effort: S
Implements: docs/design/sandbox-and-brokers.md, "Discrepancies"
Evidence: the doc diff.

**Description**

Record whether whole-process pi under seatbelt held; if it did not, open a decision record for the fallback (pi's `operations` seams plus a grep override) and index it in the decisions README.

**Acceptance**

The sandbox doc states the observed macos result and, if needed, the decision record is indexed.
