---
title: "orchestration state"
status: working file for the orchestrating agent, updated at every step. docs/status.md is the human-facing summary
---

# orchestration state

## Standing instructions from the human

The orchestrator drives the plan forward and makes sure it is done correctly. Builder agents write code, separate agents review it, the cycle repeats until the review is clean, another agent verifies the result against the plan, and agents test the real pi setup. Continue until the human's input is needed.

A documentation agent keeps the docs up to date, human digestible, and in sync with the implementation.

Do not block on macos. The macos kit (`spikes/macos-p0a`) runs when the human chooses, and macos results do not gate the linux phases.

The machine may be unattended: avoid actions that need a permission prompt or trip the auto-mode classifier. Commit to main locally, do not push, no force operations, no sudo, no global installs, no changes to the human's system or running pi.

Questions the human parks for after the build go under "For the human after the build" in `docs/status.md`.

Keep the repository presentable: the README and the GitHub About (description and topics, set with `gh repo edit`) stay accurate as the build progresses. The docs keeper updates the README at each phase end.

Agents can stall on a permission prompt while the human is away. Check a running agent's transcript modification time when it has been quiet for 30 minutes, stop a stalled one, and relaunch it once with instructions to avoid prompts. If it stalls again, do the step directly and record that it was not independently reviewed.

Keep `docs/ledger.md` current: every deviation from the plan or design and everything built that the plan does not cover gets an entry when it happens (id, phase, kind, security effect, source, decider, status), and loosenings are called out plainly. Builders, reviewers, and plan verifiers report deviations and extras, the orchestrator records them, and the docs keeper folds them into the docs and marks them folded.

Keep this file current, including these instructions.

## Process per unit of work

A builder writes the code and tests (no commits). An independent reviewer reruns and attacks it. Findings go back to the builder, and the loop repeats until the review is clean. The orchestrator appends the review and any decision to the evidence file, then commits with explicit paths (the pre-commit hook runs `npm run check` over the whole working tree, so commits wait until in-progress work in the tree passes). At each phase end: a plan verifier checks the gate's criteria against the evidence, the docs keeper folds results into the docs, and for runtime phases an agent tests the real pi setup.

## Current state (2026-12-03)

Committed through `982fd02` (P0 linux, P1, P2a, P2b, the real pi fixes, P2c and the macos file worker in `3336de0`, the pi 1.8.0 pin bump in `cf1288f`, the macos P0a, P2c, pi 1.8.0, and macos vfs docs fold in `bf6f745`, P3a Unit 1 in `86a69a5`, and the P3a Unit 1 docs fold in `982fd02`). Not pushed.

In the working tree, uncommitted: P3a Unit 2 (`src/scan/scan.ts`, `src/scan/dirindex.ts`, `src/scan/git-host.ts`, `src/scan/node-fs.ts`, `src/scan/quarantine.ts`, `src/scan/walk-worker.ts`, updates in `src/paths/denies.ts`, `src/paths/gitdirs.ts`, `src/paths/index.ts`, `src/pi/commands.ts`, `src/pi/deps.ts`, `src/pi/extension.ts`, `src/pi/sandbox.ts`, `src/sandbox/bash.ts`, `src/sandbox/profiles.ts`, `src/sandbox/session.ts`, `src/scan/hostfs.ts`, and tests `test/unit/scan.test.ts`, `test/plugin/scan.test.ts`, `test/srt/scan.test.ts`, plus updates to existing test files) plus this docs pass (`docs/ledger.md` L-116 to L-120 and updated L-018, L-043, and L-061, `docs/design.md` revision 19, `docs/plan.md` revision 13, `docs/status.md`, `README.md`, and this file).

P3a code complete and reviewed: Unit 1 (`86a69a5`) and Unit 2 were both approved with notes by `gpt-6.2-sol`. On macos, `npm run check` passes (1,181 tests across `unit` and `plugin`) and `rpc` passes (35 tests). Three P2 review notes stay open: `findGitDirs` accepts repeated interior separators (`/w//r`) after trimming trailing slashes (L-114), `test/unit/hostfs.test.ts` lacks direct quarantine cleanup assertions on destination-close and source-revalidation failures (L-115), and directory restore in `/ikeda restore <id>` (`src/scan/quarantine.ts`) uses `lstat` plus rename, which is not atomic against a competing empty directory created after `lstat` (L-120). unverified: the linux `hostfs.ts` paths (`/proc/self/fd`), the linux `srt` gates (G-2c.1 and G-3a.1), and the G-2c.2 and G-3a.2 dogfood days on linux.

P2c review: approved with notes by `gpt-6.2-sol` after two fix rounds by `claude-opus-5-5`, and committed in `3336de0`. The review note on the `privateDir` mask is closed (L-084, L-104). unverified: the `srt` project and G-2c.1 on linux (`npm run check:all` and `npm run check:pi` with pi 1.8.0), which also re-verify every P2a network refusal against a working proxy (L-083).

macos P0a ran on the work Mac on 2026-12-03: G-0.5, G-0.5a, and G-0.7 macos passed, G-0.1 passed with the profile edit, and G-0.2, G-0.3, G-0.4, and G-0.15 macos failed (ledger L-092 to L-096). A follow-up probe found `(deny process-info-pidinfo)` blocks G-0.2's leak under srt's narrow `sysctl-read` list, reproduced by the docs pass with a reduced profile. The human decided every macos point on 2026-12-03: the profile edit with the full deny list, `(deny process-info-pidinfo)`, and a per-wrap assertion (G-0.1, G-0.2), a 150 ms reaper budget (G-0.3), pip and brew out of the macos must-pass set (G-0.4), `allowLocalBinding: false` with the own-port edit for the `background` tool (G-0.15), and the local openat addon for the macos worker. All are folded into the design, plan, status, and ledger.

The pi 1.8.0 pin bump, approved by the human on 2026-12-03, is committed in `cf1288f` (L-090). 4 of the 6 audit exceptions dropped, 2 remain. unverified: `npm run check:all` and `npm run check:pi` on linux with 1.8.0.

## Next steps

Next: commit P3a Unit 2 and this docs pass with explicit paths, then start P3b (approval lane, background tool, stub sweep, and macos platform interfaces).

On linux: run `npm run check`, `npm run check:all`, and `npm run check:pi` with pi 1.8.0 for G-2c.1 (including the L-083 proxy re-verification) and G-3a.1 (P3a's linux `hostfs.ts` and `srt` tests), followed by the plan verifiers, a real pi test on 1.8.0, and the G-2c.2 and G-3a.2 dogfood days.

macos: add the `(deny process-info-pidinfo)` rule to the kit's ikeda variant for the human's G-0.2 rerun, and have requests and certifi installed for the G-0.4 rerun. P3b builds the per-wrap assertion of the inserted denies, the 150 ms reaper, the own-port edit for the `background` tool, and the macos swap tests under srt.

## Orchestrator decisions not yet in the docs

P2a review decisions: any relative PATH entry closes startup (for the human to know: fix PATH, the message names the entry). Each session gets its own anchor directory, and files pi leaves there (/export) move to the launch dir at shutdown. The whole pi agent dir is denied to the sandbox. Toolchain caches stay shared across sessions, with their behavior-changing config files write-denied (residual risk to record in design.md). Widening refuses paths that are or contain persistence surfaces. srt's launch-dir stubs: chdir pi to an empty anchor dir, if pi tolerates it.

G-0.11 and G-0.12: clients passing `certifi.where()` directly as `cafile` are unsupported under TLS termination. `XDG_RUNTIME_DIR` is per session under `${sessionTmp}`. `PNPM_STORE_DIR` is replaced by `pnpm_config_store_dir`, and `XDG_DATA_HOME` points under `${userState}`.

## Waiting on the human

The macos kit reruns for G-0.2 (with the new rule) and G-0.4 (python with certifi). The macos halves of G-0.12, G-0.13, and G-0.14 have not run. About 240 orphaned srt socat processes from killed spike runs (started 2026-12-02 21:48, sockets /tmp/claude-http-*.sock, parent systemd --user), left for the human. gitleaks, cargo, and go are installed now. After the build: the dev-server port forward and the typed-text source (in `docs/status.md`).
