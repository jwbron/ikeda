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

The first option; the test-time model is opus 5 in the founding doc's wording. Settled before the repo existed; see the discrepancy under Consequences for the test model as decided on 2026-08-18.

## Consequences

- Role specs carry a model pin and a fallback list; swarm specs carry a model plan and an escalation rule (`../roles-and-swarms.md`).
- The lane is per provider; cost and cache metrics are per model (`../observability-and-cost.md`).
- Every output contract is validated against every provider it is pinned to by the local model project (`npm run check:all` plus the opt-in model tests, `../evals.md`); the repo runs no CI.
- Discrepancy, recorded 2026-08-18: the founding doc says "opus 5 is the test model while the suite is built" (`../goals-and-shape.md`) and this record's Decision repeats it; the human decided on 2026-08-18 that all testing runs on deepseek-v4-flash-0731 through openrouter, so the test model is `openrouter/deepseek/deepseek-v4-flash-0731` (pi-ai catalog: 0.08 in, 0.18 out, cache read 0.016 USD per MTok, `pi-mono packages/ai/src/providers/data/openrouter.json`), the model lane's one upstream in v0 is openrouter (`https://openrouter.ai/api/v1`, pi's native `openrouter` provider, openai-completions shape) with the child's `models.json` routing the `openrouter` provider through the lane, the one key is `IKEDA_MODEL_API_KEY` in the developer's environment (never in the repo), the model plans, the acceptance tests, and the cost example use that id, and the thesis experiment's baseline arm and the different-family validator use `openrouter/anthropic/claude-opus-5` through the same key when S-27 runs; reseed caps and cache mechanics stay per model (deepseek's automatic prefix caching, no breakpoints) and the anthropic direct provider stays supported by the lane as configuration. `../goals-and-shape.md` is not edited; this bullet is the record.

## Evidence

pi-ai's catalog entries for deepseek-v4-flash and the anthropic models (`../observability-and-cost.md` cites the files); the openrouter catalog row for `deepseek/deepseek-v4-flash-0731` (`pi-mono packages/ai/src/providers/data/openrouter.json`); the human's decision of 2026-08-18 on the test model; arXiv 2608.02827 and 2606.15689 (`../references.md`).
