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

Committed through `27976fb` (P0 linux, P1, P2a, P2b, the real pi fixes, the ledger, docs passes). Not pushed.

In the working tree, uncommitted: P2c (src/gate, src/broker, src/state tree, branches and files, sandbox and pi changes, tests), 549 tests in check, 119 srt and rpc, and ledger entries L-083 to L-090.

Running: two P2c reviewers (security, which re-verifies every network refusal now that the proxy works per L-083, and correctness), and the pi 1.8.0 pin bump in an isolated git worktree off 27976fb, approved by the human on 2026-12-03. The P2c builder is the agent to send findings back to.

## Next steps

Next: P2c fix loop and commit, then merge the pi 1.8.0 bump branch onto main (rerun everything after the merge), then the G-2c.1 plan verifier, a real pi test on 1.8.0, and a docs pass. Then P3a.

Then P2b (file worker, with the G-0.8 review conditions: nonblocking regular-file opens, denied names in grep and find, a fixed soak harness), then P2c.

## Orchestrator decisions not yet in the docs

P2a review decisions: any relative PATH entry closes startup (for the human to know: fix PATH, the message names the entry). Each session gets its own anchor directory, and files pi leaves there (/export) move to the launch dir at shutdown. The whole pi agent dir is denied to the sandbox. Toolchain caches stay shared across sessions, with their behavior-changing config files write-denied (residual risk to record in design.md). Widening refuses paths that are or contain persistence surfaces. srt's launch-dir stubs: chdir pi to an empty anchor dir, if pi tolerates it.

G-0.11 and G-0.12: clients passing `certifi.where()` directly as `cafile` are unsupported under TLS termination. `XDG_RUNTIME_DIR` is per session under `${sessionTmp}`. `PNPM_STORE_DIR` is replaced by `pnpm_config_store_dir`, and `XDG_DATA_HOME` points under `${userState}`.

## Waiting on the human

The macos kit run and its two decisions (keychain approach, loopback parity). About 240 orphaned srt socat processes from killed spike runs (started 2026-12-02 21:48, sockets /tmp/claude-http-*.sock, parent systemd --user), left for the human. gitleaks, cargo, and go are installed now. After the build: the dev-server port forward and the typed-text source (in `docs/status.md`).
