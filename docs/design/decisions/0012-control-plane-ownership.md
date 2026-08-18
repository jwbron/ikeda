---
title: "0012: control-plane ownership"
status: accepted
date: 2026-08-18
call: "Control-plane ownership"
---

# 0012: control-plane ownership

## Context

The skeleton is a deterministic executor plus a local coordination service; agents propose, code advances state, humans or policy resolve decisions (`../goals-and-shape.md`, "Architecture skeleton", "Control"). A parent model driving children turn by turn (claude code Task style) is a simpler, weaker system.

## Options

- The executor (chosen): deterministic code spawns on events, enforces gates, keeps the run dir; the parent session authors specs through tools.
- A parent model in the loop: the interactive session's model calls spawn tools and decides what happens next.

## Decision

The executor; the human confirmed the skeleton on 2026-08-18. The plan continues on it unchanged.

## Consequences

- ikeda-core is the control plane; ikeda-pi is UI and tools; every executor decision is a pure function of the run log, and replay of a whole run is the v0 acceptance test's "replays byte-identically" clause (`../protocol.md`, "Run log format and replay"). Under decisions 0018 and 0021 the executor also derives proposals and withdraws from git and RPC events, which is only possible because the control plane is code.
- If the other option is ever chosen: ikeda-core shrinks to a spawn library, the run log loses its pure-function property, whole-run replay becomes impossible (only per-spawn replay survives), the v0 acceptance test's replay clause is dropped, and the coordination-service and BRC-lite slices leave v0.5.
- Plan tasks that depend on it: v0's executor slice and everything under ikeda-core.

## Evidence

egg's rule against model-held control flow and the reviewer's 07-21 conformance failure (`../goals-and-shape.md`, "Architecture skeleton"); the human's decision of 2026-08-18.
