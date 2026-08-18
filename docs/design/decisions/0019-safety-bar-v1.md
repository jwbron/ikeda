---
title: "0019: safety bar for v1"
status: accepted
date: 2026-08-18
call: "Safety bar for v1"
---

# 0019: safety bar for v1

## Context

The laptop posture with declared degradations: srt around the whole child, fail closed, the broker's three lanes plus url-gate and permission-system in the parent, no namespace isolation on macos, localhost brokers with per-child tokens, guarantee classes per role; v0 is srt only, no VM tier (`../goals-and-shape.md`, "Open calls", "Safety bar for v1"). One addition to decide now or later: per-task github app installation tokens instead of a personal access token.

## Options

- Laptop posture as stated, app tokens later (chosen).
- Laptop posture plus app tokens in v1 (needs a github app on the account).
- A stronger tier (VM member type) in v1 (this record's addition; the founding doc's call names only the laptop posture and the app-token question).

## Decision

The laptop posture with declared degradations; the human decided on 2026-08-18. A personal access token is fine for now; github app installation tokens stay S-51 (later); no VM tier before a role needs untrusted input plus push without a human gate, which under decision 0021 no role has through v1.

## Consequences

- v1's RBAC-hardening slice implements guarantee classes and declared degradations (`../sandbox-and-brokers.md`, `../security-model.md`); the personal access token stays in the parent's broker, and since children never push or reach github through v1 (0021) no child token carries it anywhere.
- App tokens (S-51, later): when the gh lane arrives (M4) it may gain an installation-token minting path and the doctor a check of the app config. VM tier: a new member type in ikeda-sandbox (gondolin or docker sandboxes), pulled forward only when a role needs untrusted input plus push without a human gate.
- Plan tasks that depend on it: none before v1; S-51 stays where it is.

## Evidence

The human's decision of 2026-08-18; `~/khan/plans/reviewer-migration/pi-credential-broker.md` (local); the sandbox research report.
