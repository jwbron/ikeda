---
title: "0020: ad-hoc lens findings"
status: accepted
date: 2026-08-18
call: "Ad-hoc lens findings"
---

# 0020: ad-hoc lens findings

## Context

An ad-hoc lens has no corpus; the reviewer program's standing rule is that the eval suite decides (`../goals-and-shape.md`, "Open calls", "Ad-hoc lens findings").

## Options

- Advisory by default (chosen); a lens may block only when it has a replay corpus or the human promotes it per swarm.
- Ad-hoc lenses may block.

## Decision

Advisory by default; the human decided on 2026-08-18. Every finding is tagged (lens, model) with an in-session disposition, the run summary carries a per-lens tally (findings, accepted, fixed, dismissed, wrong) as a first-class output so the immediate value of any ad hoc run is visible, and the eval gates only the right to block.

## Consequences

- The verdict stage takes an eligibility set of (lens, model) pairs and treats findings from ineligible pairs as advisory; the run label says unevaluated (`../review-plane.md`, "verdict").
- The run summary gains `perLens` (`../review-plane.md`, "render"; `../observability-and-cost.md`): per lens and model, findings rendered and the count of each disposition, shown in the session recap and written to `summary.json`; the tally is what a human reads to judge an ad hoc lens before any corpus exists.
- If ad hoc lenses are ever allowed to block: the eligibility set defaults to all and the label is informational only; the tally stays.
- Plan tasks that depend on it: the verdict stage carries the eligibility parameter; the render and summary tasks add `perLens`.

## Evidence

The human's decision of 2026-08-18; the actions "eval suite decides, config enables" rule (cited in `../review-plane.md`).
