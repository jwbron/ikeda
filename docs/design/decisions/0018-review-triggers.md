---
title: "0018: review triggers"
status: open
date: 2026-08-17
call: "Review triggers"
---

# 0018: review triggers

## Context

Two tiers were proposed: a commit-time advisory lens through a `git` PATH shim in the producer sandbox, and push-time full BRC at the broker's receive-pack (`../goals-and-shape.md`, "The goals, mapped", "Commit wrapper").

## Options

- Both tiers (default): the shim emits a post-commit event, the executor dispatches one cheap lens over the commit range and returns findings as a served message; push stays the hard gate.
- Push-time only (this record's addition; the founding doc's call carries only the two-tier proposal).

## Decision

Open; the plan starts on the default with the commit tier in v0.5 after the push gate.

## Consequences

- Default: v0.5 adds the shim and the post-commit event; the executor's event set gains `commit`. Push-time only: the shim task is dropped and the event set is smaller; nothing else changes.
- Blocked on the call: the commit-shim task in v0.5.

## Evidence

egg #1481 via PR #1494 (auto-commit removed because it bypassed BRC), as cited in the design doc.
