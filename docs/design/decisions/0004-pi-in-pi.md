---
title: "0004: pi in pi, whole-process srt, run-owned config, no exec-seam patch, no VM tier in v0"
status: accepted
date: 2026-08-17
call: settled
---

# 0004: pi in pi, whole-process srt, run-owned config, no exec-seam patch, no VM tier in v0

## Context

Draft 2 adopted both whole-process wrap and an exec-seam patch; the review showed the patch redundant once children run whole inside srt (`../reviews/00-goals-and-shape.draft2.review.md`, finding 1). Children launched with the default `~/.pi/agent` would load the user's packages, including the agent-settings sandbox extension that would fail closed inside the wrapped child (`../reviews/00-goals-and-shape.draft3.review.md`, gap 1).

## Options

- Every role is a pi child launched as `srt --settings <policy> pi --mode rpc ...` with `PI_CODING_AGENT_DIR` pointing at a run-owned config dir (no packages, a `models.json` routing the provider through the model lane with a per-child token, no `auth.json`), project trust off, policy from the executor. The actions review engine is an optional external member.
- The actions engine as the reviewer runner, or an exec-seam patch to pi, or a VM tier in v0.

## Decision

The first option. Settled before the repo existed; the open call `0013-runner.md` records the human's confirmation.

## Consequences

- ikeda-sandbox owns the launcher, the config-dir renderer, and the srt policy renderer (`../sandbox-and-brokers.md`).
- If whole-process wrap fails on a host (macos seatbelt plus extension loading is the likely place), the fallback is pi's `operations` seams plus a grep override, still no patch.
- The v0 acceptance test probes from inside the child that only ikeda-client is loaded, the checkout is read-only, only the alias ports are reachable, and no `auth.json` is readable.

## Evidence

srt's readme on wrapping arbitrary processes; pi's `PI_CODING_AGENT_DIR`, `-ne`, `-e`, `--no-skills`, `--session-dir`, and the models.json provider override (`../sandbox-and-brokers.md` cites the files).
