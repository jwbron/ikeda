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

Keep this file current, including these instructions.

## Process per unit of work

A builder writes the code and tests (no commits). An independent reviewer reruns and attacks it. Findings go back to the builder, and the loop repeats until the review is clean. The orchestrator appends the review and any decision to the evidence file, then commits with explicit paths (the pre-commit hook runs `npm run check` over the whole working tree, so commits wait until in-progress work in the tree passes). At each phase end: a plan verifier checks the gate's criteria against the evidence, the docs keeper folds results into the docs, and for runtime phases an agent tests the real pi setup.

## Current state (2026-12-03)

Committed through `92daf8a` (P0 linux spikes, P1 tooling, skeleton, fixtures, macos kit). Not pushed.

In the working tree, uncommitted: `AGENTS.md` (the "Picking up the work" section), `docs/orchestration.md` (this file), `docs/status.md` (the "For the human after the build" section, staged), the audit exceptions check (`audit-exceptions.json`, `scripts/check-audit.mjs`, `test/unit/check-audit.test.ts`, `test/fixtures/check-audit/`, the `check:all` change in `package.json`), G-0.11 and G-0.12 evidence and spikes, and the P2a work in progress (`src/sandbox/`, `src/paths/`).

Running: the G-0.11 and G-0.12 reviewer, and two P2a reviewers (security, correctness). The P2a builder finished (373 tests in check, 46 srt and rpc), and it is the agent to send findings back to.

## Next steps

After the G-0.11 and G-0.12 review: append it with the decisions below, commit those evidence files and spikes.

After the P2a builder: independent security review, fix loop, then commit P2a together with the audit check and the status update. Then the docs keeper pass (G-0.8 P2b conditions, G-0.11 and G-0.12 results, the audit exceptions, the P2a result), the plan verifier for G-2a.1, and a real pi test on linux.

Then P2b (file worker, with the G-0.8 review conditions: nonblocking regular-file opens, denied names in grep and find, a fixed soak harness), then P2c.

## Orchestrator decisions not yet in the docs

G-0.11 and G-0.12: clients passing `certifi.where()` directly as `cafile` are unsupported under TLS termination. `XDG_RUNTIME_DIR` is per session under `${sessionTmp}`. `PNPM_STORE_DIR` is replaced by `pnpm_config_store_dir`, and `XDG_DATA_HOME` points under `${userState}`.

## Waiting on the human

The macos kit run and its two decisions (keychain approach, loopback parity). Installing gitleaks, cargo, and go (the human started `sudo dnf install`). After the build: the dev-server port forward and the typed-text source (in `docs/status.md`).
