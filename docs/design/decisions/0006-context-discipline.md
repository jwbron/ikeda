---
title: "0006: the context discipline, as specified"
status: accepted
date: 2026-08-17
call: settled
---

# 0006: the context discipline, as specified

## Context

egg's context work has the most measured lessons and the least deployment coupling; it is cheapest to build before the first swarm exists and impossible to retrofit consistently after (`../goals-and-shape.md`, "Context discipline").

## Options

- Byte-stable protected root; composer caps of 4000 chars task and feedback, 2000 chars memory excerpt, a 10240-byte envelope with the full delta outside it; per-role memory written by ack and nack handlers; reseed at 0.8 × the real window per model (700K to 800K on the 1M targets); observation masking in 25K-token batches; overflow is a reseed; verified resume (leaf id, sequence, first-call cache read); eviction; warm RPC child within a slice cycle; two journals with distinct jobs.
- pi's own compaction, or ad-hoc prompts per role.

## Decision

The first option, in v0. Settled before the repo existed; the lifecycle half was open call `0016-lifecycle.md`, accepted on 2026-08-18 as one-shot per event with verified session resume, so "warm RPC child within a slice cycle" above reads as the M4 optimization and everything else in the option stands.

## Consequences

- ikeda-core owns root, composer, memory, reseed, resume, eviction; ikeda-client cancels pi compaction and masks through the `context` event (`../context-discipline.md`).
- Every spawn is a pure function of (role spec, run state, event, memory), which is what makes replay possible.

## Evidence

egg's `protected_root.py`, `_compose.py`, `_caps.py`, `reseed.py`, and the brc handlers, cited in `../context-discipline.md`; egg's measured 0.996 warm and 0.972 cold root-cache hits on opus.
