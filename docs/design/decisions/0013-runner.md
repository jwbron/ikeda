---
title: "0013: runner, pi in pi versus the actions engine"
status: accepted
date: 2026-08-18
call: "Runner"
---

# 0013: runner, pi in pi versus the actions engine

## Context

Fixed as a founding decision in `0004-pi-in-pi.md`; this record exists so the human's confirmation of that call is written down where the other ten calls are.

## Options

- Pi in pi for every role (chosen): owning an eval corpus and the whole-process launcher.
- The actions engine as the reviewer runner: a dependency on Khan/actions PR #305 and two execution planes.

## Decision

Pi in pi for every role; the human confirmed 0004 on 2026-08-18.

## Consequences

- As in 0004: every role is a pi child launched whole inside srt with a run-owned config dir and executor-supplied policy; the actions engine stays the "optional external member" the design allows and is not consumed. With decision 0011 the eval corpus is ikeda's own from the start.
- If the engine is ever chosen: ikeda-review's dispatch stage gains an engine adapter that runs the engine as a subprocess with its hermeticity contract, the lens files stay ikeda's, the v0 acceptance test's in-child probes apply only to producers, and the plan adds a task to consume #305 at a pin; the sandbox and context-discipline slices are unchanged because producers still run pi in pi.
- Plan tasks that depend on it: none are blocked; the engine option can be added later without reopening this record.

## Evidence

`~/khan/plans/reviewer-migration/engine-and-hosts.md` gates H and I (local, not in this repo); the design doc's "Patterns questioned", first bullet; the human's decision of 2026-08-18.
