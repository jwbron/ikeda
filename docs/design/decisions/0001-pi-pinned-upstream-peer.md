---
title: "0001: pi is a pinned upstream release consumed as a peer"
status: accepted
date: 2026-08-17
call: settled
---

# 0001: pi is a pinned upstream release consumed as a peer

## Context

The author's daily pi is a patched local build (`~/khan/pi-mono`, 0.84.1 plus a display-filter patch that adds `message_start` returning `display: false` and `message_end` returning `displayContent`). Building on it would make nothing bisectable and every test result machine-specific (`../goals-and-shape.md`, "Patterns questioned", "A patched pi as the platform").

## Options

- Pin an upstream release of `@earendil-works/pi-coding-agent` (0.84.1 or 0.84.2) as a peer dependency, launch children from an explicit binary and version, and upstream or carry as an explicit patch series anything ikeda ever needs.
- Build on the local snapshot and its hooks.

## Decision

Pin upstream; never depend on the local patch or its hooks; the doctor command checks the pin; children are launched from an explicit pi binary and version. Settled before the repo existed.

## Consequences

- `@earendil-works/pi-coding-agent` (and pi-ai, pi-agent-core, pi-tui, typebox) are `peerDependencies` per pi's package rules; the launcher resolves the pi binary from an explicit path and verifies `--version` against the pin (`../sandbox-and-brokers.md`).
- Any pi behavior cited in these docs is cited against the upstream tag; the two display-filter hooks are never used.
- Plan: milestone 0 bootstraps the pin and the doctor check; every later slice runs against the pinned version, which the local check chain's pi-pin check (`npm run check`, run by the git hooks; the repo runs no CI) enforces.

## Evidence

`../../research/pi-084-api-and-pi-subagents.md` (event list note on the display-filter patch); `~/khan/pi-display-filter-v0.84.1.patch` (local, not in this repo).
