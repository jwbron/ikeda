---
title: "0007: one producer per slice, a verifier, parallel lenses, no BRC confirm in v0, human gates as keyed decisions"
status: accepted
date: 2026-08-17
call: settled
---

# 0007: one producer per slice, a verifier, parallel lenses, no BRC confirm in v0, human gates as keyed decisions

## Context

egg's three concurrent producers per slice produced replica-drift incidents, and the external evidence rates sequential decomposition of one artifact poorly and the verification-subagent pattern well (`../goals-and-shape.md`, "Patterns questioned", "Three concurrent producers per slice" and "BRC confirm and unanimity").

## Options

- One producer per slice writes code, tests, and docs in one worktree; a verifier runs tests and probes with host-run evidence; lenses review in parallel, read-only; concurrency lives across slices via worktrees; BRC confirm dropped for v0; every critical lens must ACK; human gates are keyed decisions on disk with converge-before-advance and carry-forward; unattended means resolve-from-policy or stop.
- egg's coder, tester, documenter with harness sync and the confirm step.

## Decision

The first option. Settled before the repo existed; confirm is also open call `0017-brc-confirm.md`.

## Consequences

- The implement swarm template has roles producer, verifier, and lenses; documenter is opt-in (`../roles-and-swarms.md`).
- The tracker treats "fully ACKed at the current version" as convergence without CONFIRMED (`../protocol.md`).
- Decisions are files in the run dir; the executor never auto-approves.

## Evidence

egg `action_guards.py` and the concept map; the design doc's cited studies on parallelism and conformity.
