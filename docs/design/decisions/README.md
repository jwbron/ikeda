---
title: "decision records"
status: index, 2026-08-18
---

# Decision records

One short record per decision that shapes the code, numbered in the order it was recorded. Records 0001 to 0010 are the founding decisions, settled before this repo had code; they are the defaults every plan task builds on. Records 0011 to 0021 are the eleven open calls from `../goals-and-shape.md` ("Open calls, each with a lean"): the human decides them, and each record carries the options, the choice, what changes in the plan if it is reversed, and which tasks depend on it. All eleven were closed on 2026-08-18 and are `accepted`; ten in the first batch, and 0016 (lifecycle) in a second batch the same day as one-shot per event with verified session resume. The two spikes named in the design doc produce their own records when they run (`../../plan/ikeda-plan.md`, milestone 0).

To add a record: copy `template.md` to `NNNN-short-title.md` with the next number, fill every section, and link it from the doc it changes. A superseded record keeps its file and gains `status: superseded by NNNN`. Records are the changelog of design; `../goals-and-shape.md` stays the narrative and is not rewritten.

## Founding decisions

- `0001-pi-pinned-upstream-peer.md`: pi is a pinned upstream release consumed as a peer; no fork, no dependence on the local patched build.
- `0002-name-repo-typescript-monorepo.md`: ikeda at `jwbron/ikeda`, typescript, one monorepo, one lockstep version, one git pi package with several extension entry points, npm only when an outside consumer exists.
- `0003-packages-and-seams.md`: the seven packages, their seams, and the two soft boundaries; replay and eval are a CLI subcommand.
- `0004-pi-in-pi.md`: every role is a pi child launched whole inside srt with a run-owned config dir and executor-supplied policy; no exec-seam patch; no VM tier in v0; the actions engine is an optional external member.
- `0005-review-plane-one-mechanism.md`: the review plane is the one review mechanism for every reviewer; execution is the default validator; official versus ad-hoc runs.
- `0006-context-discipline.md`: the context discipline as specified: root, composer caps, memory, reseed at 0.8 × the real window, masking cadence, verified resume, eviction, two journals; its warm child became the M4 optimization under 0016.
- `0007-one-producer-verifier-lenses.md`: one producer per slice, a verifier, parallel lenses, worktrees across slices, BRC confirm dropped for v0, every critical lens must ACK, human gates as keyed decisions.
- `0008-model-plan.md`: cheap capable model for producers and lenses, a different-family validator and escalation target, the verifier executes; mixed models; pricing from pi-ai's `calculateCost`; a provider-generic model lane; the test model is `openrouter/deepseek/deepseek-v4-flash-0731` (recorded discrepancy against the founding doc's opus 5).
- `0009-metrics-and-eval.md`: the replay corpus, ground-truth sources, per-model conformance, human minutes, escalation rate, NACK cycles, a baseline arm, three model plans; the eval suite decides, config enables.
- `0010-milestones.md`: v0 is "review a local diff with a swarm" with two acceptance tests; v0.5 adds writers; v1 is egg's shape; the rest is later.
- `0022-plan-defined-milestone-checks.md`: the v1 acceptance run (S-46) and ikeda gating its own slices (S-45) are plan-defined milestone checks; the thesis experiment's result will be recorded as 0023.

## Open calls

The eleven open calls of the design doc and their outcomes; all accepted on 2026-08-18:

- `0011-reuse-boundary.md`: build from scratch; nothing vendored or imported from Khan/agent-settings or Khan/actions; ports are rewrites from the specs with a `modeled on` header and a root `ports.json` that `scripts/check-ports.mjs` verifies; the eval corpus seeds from clean diffs, the twelve injection cases, and in-session dispositions.
- `0012-control-plane-ownership.md`: the executor (deterministic code plus the coordination service), not a parent model driving children.
- `0013-runner.md`: pi in pi for every role (0004 confirmed), not the actions engine.
- `0014-child-model-credential.md`: the model lane in v0 with the written fallback (key in child with egress allowlisted and the degradation recorded if S-10's gate (a) or (b) fails; lane in v0.5); S-10 still runs the gates.
- `0015-spawner.md`: an owned launcher with the per-child srt CLI as the default; S-9 measures the shared-proxy variant as an implementation measurement only.
- `0016-lifecycle.md`: one-shot per event with verified session resume; every spawn is a fresh RPC-mode pi process that resumes the role's session file when the verified-resume checks pass and reseeds otherwise, verdicts and notes ride in the next spawn's envelope, `steer` and `follow_up` are unused in v0.5, and the warm child is the M4 optimization measured against one-shot.
- `0017-brc-confirm.md`: dropped; completeness is three code-checked facts and a confirm round would add a model's claim.
- `0018-review-triggers.md`: both tiers, reshaped: proposals derived from git and RPC events (the commit event plus the producer's turn end), the explicit `propose` as enrichment, producers never blocking on review, and the commit tier as the swarm knob `commitReview` (default `full`); no push tier.
- `0019-safety-bar-v1.md`: laptop posture with declared degradations; a personal access token for now; app installation tokens stay S-51; no VM tier before a role needs untrusted input plus push without a human gate.
- `0020-ad-hoc-lens-findings.md`: advisory by default; every finding tagged (lens, model) with a disposition and a per-lens tally in the run summary; the eval gates only the right to block.
- `0021-posting-to-github.md`: no posting from a local swarm and children never push; the parent session pushes and opens PRs; the git and gh lanes move to later (M4); `pushMode` and the push window are gone.
