---
title: "0021: posting from a local swarm to github"
status: open
date: 2026-08-17
call: "Posting from a local swarm to github"
---

# 0021: posting from a local swarm to github

## Context

v0's acceptance test says no code path can post anywhere; posting later would go through the gh lane behind a keyed human decision (`../goals-and-shape.md`, "Open calls", last bullet).

## Options

- No posting by default (default); if ever allowed, through the broker's gh verbs behind a keyed decision.
- Posting allowed for official runs.

## Decision

Open; the plan starts on the default.

## Consequences

- Default: no render target other than session and file exists in v0; the gh lane's verb allowlist has no comment verb. Otherwise: v0.5 or later adds a `post` render target, a gh verb, and a decision key; the official-run rule applies.
- Blocked on the call: none before v0.5.

## Evidence

The design doc's "Two run kinds" paragraph.
