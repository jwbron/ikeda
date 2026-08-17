---
title: "0017: BRC confirm in v0"
status: open
date: 2026-08-17
call: "BRC confirm"
---

# 0017: BRC confirm in v0

## Context

Fixed as part of `0007-one-producer-verifier-lenses.md`; with code-computed verdicts and the completeness gate the tracker already knows when a proposal is fully ACKed (`../goals-and-shape.md`, "Patterns questioned", "BRC confirm and unanimity").

## Options

- Drop confirm in v0 (default); add it back only if agents are observed acting on stale state.
- Keep confirm.

## Decision

Open for confirmation; the plan starts on the default.

## Consequences

- Default: CONFIRMED stays in the message alphabet for wire compatibility with egg but no guard requires it; convergence is "every critical lens ACKed at the current version". If kept: the tracker gains the confirm state and INV checks from egg, ikeda-client gains a `confirm` verb, and v0.5's BRC-lite slice grows by one state and its tests.
- Blocked on the call: none in v0; v0.5's tracker slice implements the chosen shape.

## Evidence

egg `action_guards.py` (cited in `../protocol.md`); the conformity studies in the design doc.
