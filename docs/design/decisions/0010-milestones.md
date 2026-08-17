---
title: "0010: v0, v0.5, v1, later"
status: accepted
date: 2026-08-17
call: settled
---

# 0010: v0, v0.5, v1, later

## Context

Scope was wide for a project with no code; the draft 2 review asked for a named v0 with an acceptance test and staged remainder (`../goals-and-shape.md`, "v0, and what comes after").

## Options

- v0 is "review a local diff with a swarm" with the acceptance test in the design doc, plus the thesis experiment as the second acceptance test; v0.5 adds writers, the coordination service, BRC-lite, and the git and gh lanes; v1 is egg's shape; the rest is later, each behind a real consumer.
- Build the full shape first.

## Decision

The first option. Settled before the repo existed.

## Consequences

- The plan's milestones are M0 bootstrap, M1 v0, M2 v0.5, M3 v1, M4 later, with "done" per milestone stated in `../../plan/ikeda-plan.md`.
- Context discipline sits in v0 on purpose.

## Evidence

The design doc's v0 acceptance test text; the reviews.
