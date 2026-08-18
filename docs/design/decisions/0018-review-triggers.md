---
title: "0018: review triggers"
status: accepted
date: 2026-08-18
call: "Review triggers"
---

# 0018: review triggers

## Context

Two tiers were proposed: a commit-time advisory lens through a `git` PATH shim in the producer sandbox, and push-time full BRC at the broker's receive-pack (`../goals-and-shape.md`, "The goals, mapped", "Commit wrapper"). Decision 0021 removed the push: children never push, so the blocking tier needed another trigger, and a verb the model must remember to call was the alternative the human did not want.

## Options

- Both tiers, reshaped (chosen): proposals derived from git and RPC events, a commit tier as a swarm knob, no push tier.
- Both tiers as first stated: a post-commit advisory lens plus push-time BRC at the broker.
- Push-time only.

## Decision

Both tiers, reshaped; the human decided on 2026-08-18. Proposals are derived from git and RPC events, never from a verb the model must remember: the `git` PATH shim in the producer sandbox fires a `commit` event on every commit; when a producer's turn ends (`agent_end` over RPC) and its worktree HEAD moved since the last reviewed sha, the executor treats HEAD as `CONSENSUS_PROPOSE` at `version + 1` with an empty attestation and runs the review edges over the full delta (`git log <last_reviewed_sha>..<HEAD> -p`); the explicit `propose` tool stays as an optional enrichment (attestations, self-assessment, contract row updates, mid-turn firing); a derived proposal with an empty attestation fails the completeness gate, which answers "attest which rows are done" steered into the warm producer; `git reset` seen by the shim or a new commit is a re-proposal (withdraw is derived too, and the explicit `withdraw` tool remains optional). Producers do not block on review: verdicts are delivered as RPC `steer` (a verifier NACK with a failing test) or `follow_up` (advisory notes) into the warm session; the executor cancels review edges a newer proposal supersedes; blocks exist only at converge and phase advance, at the human gate, and when a producer explicitly waits for a verdict. The commit tier is a swarm knob `commitReview: "triage" | "full" | "none"`, default `full`: on every `commit` event the executor runs the roster (`full`) or one cheap lens (`triage`) over the commit range as advisory notes to the producer with execution-only validation (no validator model, no human rendering) under a per-commit budget; the propose-time (idle-point) review is the blocking, fully validated, human-facing one; the eval compares `full` versus `triage` (NACK cycles per slice, producer turns, cost per merged slice).

## Consequences

- `../protocol.md` gains "Derived proposals and withdraws": `derived: true` on `CONSENSUS_PROPOSE` and `CONSENSUS_WITHDRAW`, the `derived_not_executor` guard, the enrichment rule (an explicit `propose` at the current derived sha fills the proposal without a version bump), the `commit` run-log entry kind, and `POST /v1/commit` for the shim; `../contracts.md` treats an empty attestation on a derived proposal as `attestation_required` on the enforcer edges and steers the rows to the producer; `../review-plane.md`'s "BRC integration" carries the two tiers and the cancellation of superseded edges; `../roles-and-swarms.md`'s swarm spec gains `commitReview` and `commitReviewBudget`, and its lifecycle section says verdicts arrive by `steer` and `follow_up`.
- The run summary reports the commit tier's spend per commit and the eval adds the `full` versus `triage` comparison (`../evals.md`); the default stays `full` until that comparison says otherwise.
- The completeness gate's rejection on a derived proposal is delivered as a `steer` rather than a tracker NACK, since `Nack` requires blocking finding ids; `../protocol.md`'s Discrepancies names the one-schema change if a tracker-visible NACK is wanted.
- If the push-time tier is ever wanted back (children pushing under a later decision): the git lane's receive-pack gate returns as a second trigger for the same derived-proposal handling; nothing in the derived path changes.
- Amended by decision 0016 (accepted 2026-08-18): the lifecycle is one-shot per event with verified session resume, so the `steer` and `follow_up` delivery named above becomes delivery in the envelope of the producer's next spawn (the completeness rejection, the verifier NACK, and the advisory notes alike); the derived-proposal path, the non-blocking rule, the cancellation of superseded edges, and the `commitReview` knob are unchanged, and `steer` and `follow_up` return only with the M4 warm child.
- Plan tasks that depend on it: the commit-shim task in v0.5 (now the source of every proposal, not only of the advisory tier), the tracker and service tasks that add the derived path, the swarm-spec task that adds `commitReview`, and the eval task for the tier comparison.

## Evidence

The human's decision of 2026-08-18; egg #1481 via PR #1494 (auto-commit removed because it bypassed BRC), as cited in the design doc; pi's RPC `agent_end` event (`pi-mono packages/coding-agent/docs/rpc.md`).
