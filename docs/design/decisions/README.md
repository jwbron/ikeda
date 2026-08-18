---
title: "decision records"
status: index, 2026-08-17
---

# Decision records

One short record per decision that shapes the code, numbered in the order it was recorded. Records 0001 to 0010 are the founding decisions, settled before this repo had code; they are the defaults every plan task builds on. Records 0011 to 0021 are the eleven open calls from `../goals-and-shape.md` ("Open calls, each with a lean"): the human decides them, each record carries the design doc's recommended default, what changes in the plan if the other option is chosen, and which tasks are blocked on the call. Where a founding decision already fixes a call's default (the runner, the lifecycle, BRC confirm, the safety bar), the open record says so and stays open until the human closes it. The two spikes named in the design doc produce their own records when they run (`../../plan/ikeda-plan.md`, milestone 0).

To add a record: copy `template.md` to `NNNN-short-title.md` with the next number, fill every section, and link it from the doc it changes. A superseded record keeps its file and gains `status: superseded by NNNN`. Records are the changelog of design; `../goals-and-shape.md` stays the narrative and is not rewritten.

## Founding decisions

- `0001-pi-pinned-upstream-peer.md`: pi is a pinned upstream release consumed as a peer; no fork, no dependence on the local patched build.
- `0002-name-repo-typescript-monorepo.md`: ikeda at `jwbron/ikeda`, typescript, one monorepo, one lockstep version, one git pi package with several extension entry points, npm only when an outside consumer exists.
- `0003-packages-and-seams.md`: the seven packages, their seams, and the two soft boundaries; replay and eval are a CLI subcommand.
- `0004-pi-in-pi.md`: every role is a pi child launched whole inside srt with a run-owned config dir and executor-supplied policy; no exec-seam patch; no VM tier in v0; the actions engine is an optional external member.
- `0005-review-plane-one-mechanism.md`: the review plane is the one review mechanism for every reviewer; execution is the default validator; official versus ad-hoc runs.
- `0006-context-discipline.md`: the context discipline as specified: root, composer caps, memory, reseed at 0.8 × the real window, masking cadence, verified resume, eviction, warm child, two journals.
- `0007-one-producer-verifier-lenses.md`: one producer per slice, a verifier, parallel lenses, worktrees across slices, BRC confirm dropped for v0, every critical lens must ACK, human gates as keyed decisions.
- `0008-model-plan.md`: cheap capable model for producers and lenses, a different-family validator and escalation target, the verifier executes; mixed models; pricing from pi-ai's `calculateCost`; a provider-generic model lane.
- `0009-metrics-and-eval.md`: the replay corpus, ground-truth sources, per-model conformance, human minutes, escalation rate, NACK cycles, a baseline arm, three model plans; the eval suite decides, config enables.
- `0010-milestones.md`: v0 is "review a local diff with a swarm" with two acceptance tests; v0.5 adds writers; v1 is egg's shape; the rest is later.
- `0022-plan-defined-milestone-checks.md`: the v1 acceptance run (S-46) and dogfooding (S-45) are plan-defined milestone checks; the thesis experiment's result will be recorded as 0023.

## Open calls

- `0011-reuse-boundary.md`: vendor or depend on agent-settings pieces at pinned SHAs. Default: vendor the pure `.mjs` libraries with provenance headers.
- `0012-control-plane-ownership.md`: deterministic executor plus coordination service, or a parent model driving children turn by turn. Default: the executor.
- `0013-runner.md`: pi in pi for every role, or the actions engine as the reviewer runner. Default: pi in pi (fixed by 0004).
- `0014-child-model-credential.md`: the model lane, srt TLS termination, or the key inside the child as a declared degradation. Default: the model lane, with the four spike gates and the fallback ordering.
- `0015-spawner.md`: an owned spawner, pi-subagents, or pi-extensible-workflows. Default: decided by the spike; the plan assumes owned.
- `0016-lifecycle.md`: warm child within a slice cycle plus reseed, or strict one-shot per event. Default: warm child (fixed by 0006).
- `0017-brc-confirm.md`: drop confirm in v0, or keep it. Default: drop (fixed by 0007).
- `0018-review-triggers.md`: commit-time advisory lens and push-time full BRC at the broker. Default: both tiers as stated.
- `0019-safety-bar-v1.md`: laptop posture with declared degradations; github app installation tokens now or later. Default: laptop posture; app tokens later.
- `0020-ad-hoc-lens-findings.md`: advisory by default, blocking only with a corpus or a per-swarm human promotion. Default: advisory.
- `0021-posting-to-github.md`: no posting from a local swarm by default; if ever, through the gh lane behind a keyed decision. Default: no.
