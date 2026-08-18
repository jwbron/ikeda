---
title: "plan: how to read, validate, and maintain it"
status: guide, 2026-08-17; companion to ikeda-plan.md
---

# The ikeda plan

`ikeda-plan.md` is the plan-as-contract for building ikeda from an empty repo to v1, written in the actionable-plans framework (`actionable-plans docs/actionable-plan-framework.md`, schema `schemas/plan-contract-1.0.json`), so ikeda's own plan is the same shape a swarm will one day produce and a PR can be measured against it mechanically. This file says how the plan is structured, how it is validated, what its ids and conventions mean, and what "done" means per milestone. Nothing here is a requirement; the requirements are in the plan.

## Shape

- One document, the framework's grammar: `## Meta`, `## Summary`, `## Background`, `## Acceptance Criteria` (`AC-<n>`, the requirements, each with a testable Verification block), `## Blockers` (`BL-<n>`, the three open calls that gate a slice at merge plus the provider-key prerequisite; the other eight open calls are `OQ-<n>` records with their defaults), `## Open Questions` (`OQ-<n>`), `## Impact & Risk` (the risk register as `R-<n>`), then one `## Slice S-<n>` per PR with `### PR`, `### Validation`, and `### Task S-<n>-T-<m>` records.
- Milestones are not a framework concept. Slices are numbered in milestone order and each slice's goal line starts with `Milestone M<k>:`; the table below maps ranges to milestones. S-54 to S-57 are the exception: they were split from S-20, S-25, S-32, and S-37 after the founding-docs review (`../design/reviews/founding-docs.review.md`, "Sizing") and belong to those slices' milestones (S-54 and S-55 to M1, S-56 to M2, S-57 to M3) despite the higher numbers, so nothing else renumbered. `Depends on` names one parent slice (the framework requires a forest); a second prerequisite is written as a `Pre-merge steps` checklist item ("S-<n> merged") so the bot's C7 check holds the merge until it is ticked.
- Tasks use the framework's roles `coder`, `tester`, `documenter`. Every slice has a documenter task or a documenter subtask naming the design doc section it updates, because the norm is that a PR changing behavior updates the doc that describes it (`../engineering/documentation.md`).
- Each task body starts with an `Effort:` line (S, M, or L; never hours), an `Implements:` line naming the design doc and section, and an `Evidence:` line naming what the PR attaches (test names, a probe output file, a recorded run, a decision record). These are body text to the parser (the framework has no such fields), which is why they live in the body and not the field header.
- Bold labels (`**Verification**`, `**Acceptance**`, `**Mitigation**`, and the others) are grammar tokens the parser splits on; they are the one place in this repo where bold appears, and `scripts/check-docs.mjs` exempts `docs/plan/ikeda-plan.md` for exactly those label lines.

## Validating the plan

The framework's tooling validated this document on 2026-08-17 with the framework repo's own virtualenv (python 3.11, `markdown-it-py`, `jsonschema`, `click`; nothing installed for this repo):

- `~/khan/actionable-plans/.venv/bin/actionable-plans-lint docs/plan/ikeda-plan.md` (structural lint, LINT001 to LINT004).
- `~/khan/actionable-plans/.venv/bin/actionable-plans-validate docs/plan/ikeda-plan.md` (schema plus the cross-field rules: every AC satisfied by a slice, every Satisfies known, an acyclic single-parent dependency graph, blockers referencing real slices, resolved blockers with resolutions, human-review reasons, slice count).
- `~/khan/actionable-plans/.venv/bin/actionable-plans-parse docs/plan/ikeda-plan.md > docs/plan/ikeda-plan.contract.json` produces the derived contract; it is committed next to the plan (`ikeda-plan.contract.json`, never hand-edited) and regenerated when the plan changes.

The result of the run is recorded at the bottom of this file. Milestone 0 adds `npm run check:plan`, which runs the same three commands when the framework's CLI is on the path and otherwise prints "plan check skipped: actionable-plans not installed" without failing, so a contributor without the python tooling is not blocked; CI runs it with the tooling installed once the repo has a python setup step (recorded in the plan as OQ-9).

## Status lifecycle

The plan's `Status` follows the framework: `draft` while it is being written, `in_review` while PR #1 is open, `approved` when the human merges PR #1 (that merge is the gate; no agent begins a slice against a draft; approving PR #1 also closes the eight open-call defaults OQ-1 to OQ-8 as decided unless the human edits the plan first, so v0 starts once the plan is approved and BL-1 to BL-3 are closed at their gates, S-8, S-17, and S-15), `in_progress` while slices land, `complete` when every slice has merged, `superseded` if a later plan replaces it. `approved` and `complete` plans are immutable; changes after approval are a new plan or an amendment PR that re-approves. Slices are the unit of execution: a slice PR carries `Plan: docs/plan/ikeda-plan.md` and the slice id in its branch name (`<user>/s-<n>-<slug>`, the convention in `../engineering/norms.md`), which is how the conformance bot, when it runs, resolves the plan; until the bot runs, the PR template asks the author to fill the same fields by hand.

## Milestones and "done"

- M0, repo bootstrap (S-1 to S-10): the repo builds and checks itself, and the two spikes have produced decision records. Done when `npm run check` and CI are green on a fresh clone, `npm run doctor` passes on the author's machine, the srt smoke job holds, the release script has cut `v0.0.1`, and decision records 0014 and 0015 carry the spikes' measurements and a chosen option.
- M1, v0 "review a local diff with a swarm" (S-11 to S-27 plus S-54 and S-55): done when the first acceptance test in `../design/goals-and-shape.md` ("v0, and what comes after") passes as an executable check in the `model` test project (both on a real diff and on a clean diff, with the in-child probes, byte-identical root and envelope across two runs, validated and deduped findings, a computed verdict, in-session dispositions, byte-identical replay from the run log, per-role and per-model cost and cache-hit rate, and no code path that posts), and when the thesis experiment has run over the bootstrapped corpus against the baseline arm under all three model plans with its result recorded in a decision record and the README, pass or fail.
- M2, v0.5 "writers" (S-28 to S-36 plus S-56): done when one implement slice runs end to end with one producer, one verifier, and lenses in one worktree through the coordination service and BRC-lite (propose, review edges through the plane, computed ACK and NACK, keyed decisions), the git and gh lanes carry every push and gh call, the push gate holds at receive-pack, the warm-child lifecycle with reseed and eviction is exercised, and the run replays. Salvage of a dirty worktree lands here in S-35 although the founding doc lists it under v1; that is harmless and deliberate.
- M3, v1 "egg's shape" (S-37 to S-46 plus S-57): done when the refine, plan, and implement swarms run over a real task with human gates and converge-before-advance, contracts with the completeness gate and machine checks bound every ACK, on-the-fly roles and lenses are authored from the parent as files, guarantee classes and the rule of two are enforced with degradations declared, the evidence gatherer runs as a role with cache telemetry per role, the detection-plane-lite ticks, and ikeda reviews ikeda's PRs. The dogfooding check (S-45) and the v1 acceptance run (S-46) are plan-defined milestone checks, recorded in decision 0022; the founding doc and decision 0010 do not require them.
- M4, later (S-47 to S-53): each behind a real consumer; done per slice, no milestone gate.

## Conventions the plan assumes

- Effort classes: S is a focused PR an agent finishes in one session with tests; M needs design reading and two or three sessions or a spike; L crosses packages or needs a human in the loop for measurement or a decision.
- The plan starts on every open call's default (`../design/decisions/README.md`); a slice that would change if a call goes the other way names the call in its goal and lists the change under the blocker.
- File paths in tasks are the paths the design docs name; when a slice discovers a better layout, the slice PR updates `../design/packages.md` and the plan in the same PR.
- A slice's `Automated checks` are the tests the slice adds plus `npm run check`; the srt and model projects are named explicitly when a slice needs them.

## Validation record

Recorded by the run described under "Validating the plan"; updated whenever the plan changes.

- 2026-08-17: `actionable-plans-lint docs/plan/ikeda-plan.md` exit 0 (no LINT001 to LINT004 findings); `actionable-plans-validate docs/plan/ikeda-plan.md` exit 0 after eight PR titles were shortened to the schema's 70-character maximum (the only findings); `actionable-plans-parse docs/plan/ikeda-plan.md > docs/plan/ikeda-plan.contract.json` exit 0, producing a contract with 46 acceptance criteria, 4 blockers, 11 open questions, 10 risks, 53 slices, and 152 tasks. The framework's conformance bot (which needs a provider key and github access) did not run; only the parser, validator, and linter did.
- 2026-08-17, after the founding-docs review fixes (four slices split into S-54 to S-57, nine tasks added for the review's coverage gaps and milestone gates): the same three commands exit 0 with no findings; the contract has 46 acceptance criteria, 4 blockers, 11 open questions, 10 risks, 57 slices, and 173 tasks.
