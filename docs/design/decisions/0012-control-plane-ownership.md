---
title: "0012: control-plane ownership"
status: open
date: 2026-08-17
call: "Control-plane ownership"
---

# 0012: control-plane ownership

## Context

The skeleton is a deterministic executor plus a local coordination service; agents propose, code advances state, humans or policy resolve decisions (`../goals-and-shape.md`, "Architecture skeleton", "Control"). A parent model driving children turn by turn (claude code Task style) is a simpler, weaker system.

## Options

- The executor (default): deterministic code spawns on events, enforces gates, keeps the run dir; the parent session authors specs through tools.
- A parent model in the loop: the interactive session's model calls spawn tools and decides what happens next.

## Decision

Open; the human confirms the skeleton. The plan starts on the default.

## Consequences

- Default: ikeda-core is the control plane; ikeda-pi is UI and tools. If the other option is chosen: ikeda-core shrinks to a spawn library, the run log loses its "every executor decision is a pure function of the log" property, replay of a whole run becomes impossible (only per-spawn replay survives), and the v0 acceptance test's "replays byte-identically" clause is dropped; the plan would remove the coordination-service and BRC-lite slices from v0.5.
- Blocked on the call: nothing in milestone 0; v0's executor slice assumes the default and is the first thing that would change.

## Evidence

egg's rule against model-held control flow and the reviewer's 07-21 conformance failure (`../goals-and-shape.md`, "Architecture skeleton").
