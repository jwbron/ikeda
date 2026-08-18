---
title: "0016: lifecycle, one-shot per event with verified session resume"
status: accepted
date: 2026-08-18
call: "Lifecycle"
---

# 0016: lifecycle, one-shot per event with verified session resume

## Context

Fixed as part of `0006-context-discipline.md`; egg's one-shot came from kubernetes pods, and a pi RPC child idles for free and can be steered (`../goals-and-shape.md`, "Patterns questioned", "egg's one-shot-per-event lifecycle"). Not discussed when the other ten calls were closed on 2026-08-18; decided in the second batch the same day.

## Options

- Warm child within a slice cycle plus threshold reseed (the 0006 default); one-shot as the recovery path; verdicts by RPC `steer` and `follow_up`.
- Strict one-shot per event from the root every time (no resume).
- One-shot per event with verified session resume: a fresh process per event that continues the role's session file when the resume checks pass.

## Decision

The third option; the human decided on 2026-08-18. Every spawn is a fresh pi process driven in RPC mode (`--mode rpc`: the envelope as the first `prompt`, `get_entries` for the leaf id and occupancy, `agent_end` as the turn end) that resumes the role's session file (`--session <file>`) when the session-state record says so and the verified-resume checks pass (leaf id, seq, and the first-call cache read only when the gap since the last call is inside the provider's cache TTL) and reseeds from the root otherwise; the executor keeps no live child handle between events. Verdicts, NACK payloads, and notes are delivered in the next spawn's envelope, not by RPC `steer` or `follow_up`. A producer that has more work than one proposal is respawned with a `continue` event while review of the earlier version runs, so asynchronous review is preserved and a later proposal still supersedes and cancels the stale edges. Mid-turn interruption does not exist in v0.5. Lenses were one-shot already. `--mode json` remains the recovery path after an abnormal exit only where the specs already say so. The warm RPC child (process kept alive across the slice cycle, `follow_up` and `steer` delivery, `new_session` reuse) is the later optimization (M4) the design doc already names, measured against one-shot on wall clock and cost before it is adopted.

## Consequences

- The reasoning: one process per event keeps the executor's state entirely in the run log and the session files (a crash loses no live handle, replay and `ikeda resume` see the same thing the executor saw), keeps the delivery path single (every input a role sees is an envelope the composer rendered and hashed, so `spawn.plan` covers every turn), and removes the idle-child footprint, `idleSeconds`, `maxWarmChildren`, and the mid-turn `steer` from v0.5; verified resume keeps the session's cache prefix and history across spawns, so occupancy still accumulates, the reseed threshold and masking cadence still apply, and the root re-read costs only when a spawn reseeds; the price is a process start per event and a resume check per spawn, which the warm child (M4) is measured against.
- `../context-discipline.md`'s lifecycle section, `../roles-and-swarms.md`'s lifecycle, `../architecture.md`'s process list and BRC flow, and `../protocol.md`'s delivery paragraph say verdicts ride in the next spawn's envelope and that `steer` and `follow_up` are unused in v0.5; `../glossary.md` marks the warm child as later. Decisions 0006 and 0018 stand with their `steer` and `follow_up` wording read as the M4 warm-child variant.
- Plan tasks that depend on it: the session resume and reseed task keeps resume and reseed and drops the live-handle wording; the warm-child task becomes the M4 optimization measured against one-shot; the producer and verdict-delivery tasks drop `steer` and `follow_up` delivery.
- If reversed toward the warm child: the composer, resume checks, reseed rule, and masking cadence are unchanged; delivery gains `follow_up` and `steer` and the process cap and idle stop return, which is the M4 measurement.

## Evidence

The human's decision of 2026-08-18; egg #3537 (stale conclusion replay) and #3278 (resumes that cold-started), as cited in the design doc; pi's `--session` resume and RPC `get_entries` (`pi-mono packages/coding-agent/src/main.ts:340-342,393-399`; `pi-mono packages/coding-agent/src/modes/rpc/rpc-client.ts:404`).
