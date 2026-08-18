---
title: "0017: BRC confirm in v0"
status: accepted
date: 2026-08-18
call: "BRC confirm"
---

# 0017: BRC confirm in v0

## Context

Fixed as part of `0007-one-producer-verifier-lenses.md`; with code-computed verdicts and the completeness gate the tracker already knows when a proposal is fully ACKed (`../goals-and-shape.md`, "Patterns questioned", "BRC confirm and unanimity").

## Options

- Drop confirm (chosen); add it back only if agents are observed acting on stale state.
- Keep confirm.

## Decision

Dropped; the human decided on 2026-08-18. The reasoning: completeness is three code-checked facts, every critical edge ACKed at the current version by a computed verdict, the completeness gate with host-run verified checks and a matching attestation, and converge-before-advance with the human phase gate; a confirm round would add a model's claim on top of facts code already holds.

## Consequences

- `CONSENSUS_CONFIRMED` stays in the message alphabet for wire compatibility with egg and `applyMessage` rejects it with `confirm_disabled`; convergence is "every critical edge ACKed at the current version and `gateOk`" (`../protocol.md`, "Tracker states, guards, invariants"); ikeda-client registers no `confirm` tool.
- If confirm is ever added back (agents observed acting on stale state): the tracker gains the confirm state and INV checks from egg, ikeda-client gains a `confirm` verb, and the BRC-lite slice grows by one state and its tests; this record is superseded.
- Plan tasks that depend on it: v0.5's tracker slice implements the confirm-less shape.

## Evidence

The human's decision of 2026-08-18; egg `action_guards.py` (cited in `../protocol.md`); the conformity studies in the design doc.
