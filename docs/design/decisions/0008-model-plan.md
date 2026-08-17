---
title: "0008: the model plan"
status: accepted
date: 2026-08-17
call: settled
---

# 0008: the model plan

## Context

The thesis is that cheap capable child models can beat one strong model on quality when trust is structural; same-family ensembles share blind spots (`../goals-and-shape.md`, "Thesis" and "Heterogeneous models with an escalation cascade").

## Options

- A cheap capable model for producers and lenses, a different-family model for validation and escalation, the verifier executes; an escalation cascade on lens disagreement, unsettleable findings, or high-risk diffs; mixed models within a run with the stated consequences; pricing from pi-ai's `calculateCost`; a provider-generic model lane.
- Fixed tiers with anthropic-only defaults.

## Decision

The first option; the test-time model is opus 5. Settled before the repo existed.

## Consequences

- Role specs carry a model pin and a fallback list; swarm specs carry a model plan and an escalation rule (`../roles-and-swarms.md`).
- The lane is per provider; cost and cache metrics are per model (`../observability-and-cost.md`).
- Every output contract is validated in CI against every provider it is pinned to.

## Evidence

pi-ai's catalog entries for deepseek-v4-flash and the anthropic models (`../observability-and-cost.md` cites the files); arXiv 2608.02827 and 2606.15689 (`../references.md`).
