---
title: "0016: lifecycle, warm child versus strict one-shot"
status: open
date: 2026-08-17
call: "Lifecycle"
---

# 0016: lifecycle, warm child versus strict one-shot

## Context

Fixed as part of `0006-context-discipline.md`; egg's one-shot came from kubernetes pods, and a pi RPC child idles for free and can be steered (`../goals-and-shape.md`, "Patterns questioned", "egg's one-shot-per-event lifecycle").

## Options

- Warm child within a slice cycle plus threshold reseed (default); one-shot as the recovery path.
- Strict one-shot per event.

## Decision

Open for confirmation; not discussed when the other ten calls were closed on 2026-08-18, so it stays on the default 0006 fixes and the plan starts on it. Under decision 0018 the warm child is also what receives verdicts by `steer` and `follow_up` without blocking, which strict one-shot could not do.

## Consequences

- Default: RPC children, `follow_up` and `steer`, eviction, reseed kills and respawns. If strict one-shot: every event is a `--mode json` spawn from the root, the warm-resume checks and eviction are dropped from v0, occupancy never accumulates so the masking cadence is unused, and per-slice cost rises by the root re-read per event; the review plane is unaffected because lenses are one-shot in both options.
- Blocked on the call: none for v0's lenses; v0.5's producer slice depends on it.

## Evidence

egg #3537 (stale conclusion replay) and #3278 (resumes that cold-started), as cited in the design doc.
