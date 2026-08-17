---
title: "0020: ad-hoc lens findings"
status: open
date: 2026-08-17
call: "Ad-hoc lens findings"
---

# 0020: ad-hoc lens findings

## Context

An ad-hoc lens has no corpus; the reviewer program's standing rule is that the eval suite decides (`../goals-and-shape.md`, "Open calls", "Ad-hoc lens findings").

## Options

- Advisory by default (default); a lens may block only when it has a replay corpus or the human promotes it per swarm.
- Ad-hoc lenses may block.

## Decision

Open; the plan starts on the default.

## Consequences

- Default: the verdict stage takes an eligibility set (lens, model) pairs and treats findings from ineligible pairs as advisory; the run label says unevaluated. Otherwise: the eligibility set defaults to all, and the label is informational only.
- Blocked on the call: none; the verdict stage carries the eligibility parameter either way.

## Evidence

The actions "eval suite decides, config enables" rule (cited in `../review-plane.md`).
