---
title: "0015: spawner, owned versus pi-subagents versus pi-extensible-workflows"
status: open
date: 2026-08-17
call: "Spawner"
---

# 0015: spawner, owned versus pi-subagents versus pi-extensible-workflows

## Context

A thin owned spawner is a few hundred lines launching `pi --mode rpc` or `--mode json` inside srt with executor-supplied policy; pi-subagents 0.50.0 overlaps heavily but is single-maintainer with 112 releases since january; pi-extensible-workflows 5.5.0 has deterministic jobs with approval pauses (`../goals-and-shape.md`, "Open calls", "Spawner"). srt plus the broker stay ikeda's either way.

## Options

- Owned spawner (the plan's working assumption).
- pi-subagents as the spawner, with ikeda's launcher underneath.
- pi-extensible-workflows as the spawner.

## Decision

Open; a one-day spike measures how each composes with fail-closed srt, the broker, and the executor-supplied policy override, and produces the record. Whichever loses, pi-subagents' agent frontmatter, `MEMORY.md`, and handoff-manifest conventions stay compatible so roles are portable.

## Consequences

- Owned: ikeda-core's spawn contract calls ikeda-sandbox's launcher directly. pi-subagents: ikeda-core drives pi-subagents' in-process RPC (`subagents:rpc:v1:*`) and the launcher becomes a `PI_SUBAGENT_PI_BINARY`-style hook; the context discipline still runs in ikeda-core, and the isolation pi-subagents provides is not counted as a security boundary. pi-extensible-workflows: the executor's job runner is theirs and the run log references their persistence; replay depends on their exports.
- Blocked on the call: v0's spawner slice starts after the spike; the context-discipline slice (pure functions) and the review-plane stages do not wait.

## Evidence

`../../research/pi-084-api-and-pi-subagents.md`, section 8; the spike's record when it lands.
