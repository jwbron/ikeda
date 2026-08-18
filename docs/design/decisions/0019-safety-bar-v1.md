---
title: "0019: safety bar for v1"
status: open
date: 2026-08-17
call: "Safety bar for v1"
---

# 0019: safety bar for v1

## Context

The laptop posture with declared degradations: srt around the whole child, fail closed, the broker's three lanes plus url-gate and permission-system in the parent, no namespace isolation on macos, localhost brokers with per-child tokens, guarantee classes per role; v0 is srt only, no VM tier (`../goals-and-shape.md`, "Open calls", "Safety bar for v1"). One addition to decide now or later: per-task github app installation tokens instead of a personal access token.

## Options

- Laptop posture as stated, app tokens later (default).
- Laptop posture plus app tokens in v1 (needs a github app on the account).
- A stronger tier (VM member type) in v1 (this record's addition; the founding doc's call names only the laptop posture and the app-token question).

## Decision

Open; the plan starts on the default.

## Consequences

- Default: v1's RBAC-hardening slice implements guarantee classes and declared degradations; the gh lane uses the broker's existing token. App tokens in v1: the gh lane gains an installation-token minting path and the doctor checks the app config; a milestone-3 task moves up from later. VM tier: a new member type in ikeda-sandbox with gondolin, a milestone-4 item pulled forward.
- Blocked on the call: none before v1.

## Evidence

`~/khan/plans/reviewer-migration/pi-credential-broker.md` (local); the sandbox research report.
