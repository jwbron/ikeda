---
title: "0013: runner, pi in pi versus the actions engine"
status: open
date: 2026-08-17
call: "Runner"
---

# 0013: runner, pi in pi versus the actions engine

## Context

Fixed as a founding decision in `0004-pi-in-pi.md`; this record exists so the human's confirmation of that call is written down where the other ten calls are.

## Options

- Pi in pi for every role (default): owning an eval corpus and the whole-process launcher.
- The actions engine as the reviewer runner: a dependency on Khan/actions PR #305 and two execution planes.

## Decision

Open for confirmation; the plan starts on the default.

## Consequences

- Default: as in 0004. If the engine is chosen: ikeda-review's dispatch stage gains an engine adapter that runs the engine as a subprocess with its hermeticity contract, the lens files stay ikeda's, the v0 acceptance test's in-child probes apply only to producers, and the plan adds a task to consume #305 at a pin; the sandbox and context-discipline slices are unchanged because producers still run pi in pi.
- Blocked on the call: none; the engine option can be added later as the "optional external member" the design already allows.

## Evidence

`~/khan/plans/reviewer-migration/engine-and-hosts.md` gates H and I (local, not in this repo); the design doc's "Patterns questioned", first bullet.
