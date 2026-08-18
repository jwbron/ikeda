---
title: "docs index"
status: index, 2026-08-17; every markdown file under docs/ is listed here, and scripts/check-docs.mjs (milestone 0) fails when one is not
---

# ikeda docs

Start with `design/goals-and-shape.md`, the founding narrative; the topic docs under `design/` are the specs it expands; `engineering/` is how the repo is built and kept healthy; `plan/` is the plan-as-contract that turns the specs into slices. Nothing here restates the founding doc; each topic doc says which of its sections it expands.

## Citation conventions

Every claim that comes from a file is cited as `<repo> <path>:<line>` with the repo prefix naming the checkout it was verified against on 2026-08-17:

- `pi-mono <path>`: pi 0.84.1 read from the local snapshot at `~/khan/pi-mono` (upstream earendil-works/pi, npm `@earendil-works/pi-coding-agent`). The snapshot carries the local display-filter patch, which shifts line numbers in `packages/coding-agent/src/core/extensions/types.ts` after line 1094 by 15 and in `packages/coding-agent/docs/extensions.md` after line 591 by 18; nothing here cites the two patched hooks. Paths are relative to the snapshot root.
- `egg <path>`: `~/khan/egg` at b4f0c5c5f.
- `agent-settings <path>`: `origin/jwies/pi-ask-user-question-judge-auth` at 4fcbfe4 (the stack tip), read with `git show`.
- `actions <path>`: `~/khan/actions` main at ffe0cd3, `workflows/review/`.
- `actionable-plans <path>`: `~/khan/actionable-plans` as on disk.
- `pi-subagents <path>`: pi-subagents 0.50.0 as installed at `~/.pi/agent/npm/node_modules/pi-subagents`.
- `srt readme`: `@anthropic-ai/sandbox-runtime` 0.0.49 as installed at `/usr/lib/node_modules/@anthropic-ai/sandbox-runtime/README.md`; claims about 0.0.73 come from `research/external-sandbox-security.md` and are marked unverified.
- Paths without a prefix are files in this repo. `~/khan/plans/reviewer-migration/*.md` are the author's local companion docs, not in this repo.

"unverified:" in front of a claim means it could not be checked against source in this pass and is a task for the milestone that touches it.

## Design

- `design/goals-and-shape.md`: the founding design doc.
- `design/references.md`: external sources indexed by landscape subsection.
- `design/glossary.md`: terms, one line each, with the owning doc.
- `design/architecture.md`: processes, trust boundaries, data flow, the four seams, the run dir.
- `design/packages.md`: each package's responsibility, interface, dependencies, import rules, ownership table.
- `design/protocol.md`: message schemas, tracker states, guards, invariants, run log and replay, coordination service API and auth, MCP surface.
- `design/sandbox-and-brokers.md`: launcher, srt policy rendering, per-child config dir, the three lanes, guarantee classes, declared degradations.
- `design/context-discipline.md`: root, composer, memory, reseed, masking, resume verification, journals, the pi mapping.
- `design/review-plane.md`: stages, lens spec, routing config, validation, dedup, verdict, render, official versus ad-hoc, corpus and ground truth.
- `design/contracts.md`: schema, field ownership, completeness gate, machine checks, plan parser, artifact registry.
- `design/roles-and-swarms.md`: role spec and swarm spec schemas, model plan and fallback, scripts and their sandbox, templates, on-the-fly authoring.
- `design/evals.md`: corpus format, metrics, baseline arm, model plans, the thesis experiment, gates.
- `design/observability-and-cost.md`: spans, cost from usage, ceilings, viewers.
- `design/security-model.md`: threat model, rule of two, provenance labels, enforced versus advisory, injection cases.
- `design/decisions/README.md`: the decision records index (founding decisions 0001 to 0010, open calls 0011 to 0021, the template).
- `design/reviews/00-goals-and-shape.draft2.review.md`, `design/reviews/00-goals-and-shape.draft3.review.md`, `design/reviews/00-goals-and-shape.draft4.review.md`, `design/reviews/00-goals-and-shape.thesis-review.md`: the four review rounds of the founding doc, frozen; `design/reviews/founding-docs.review.md`: the 2026-08-17 review of the whole doc set (design, engineering, plan, decisions, `AGENTS.md`), frozen, whose fixes are applied in the docs it names.
- `design/examples/role-producer.md`, `design/examples/lens-correctness.md`, `design/examples/swarm-implement.md`: illustrative role, lens, and swarm spec files the docs cite.

## Engineering

- `engineering/README.md`: index of the engineering docs and the one-line summary of each choice.
- `engineering/repo-layout.md`: monorepo layout and workspaces.
- `engineering/typescript-and-build.md`: typescript config, no-build execution, typecheck.
- `engineering/lint-and-format.md`: biome, the import-boundary rules, the prose checks.
- `engineering/testing.md`: the test layers and how each runs.
- `engineering/ci.md`: validation without CI (continuous integration): the local chain, the hooks, the PR (pull request) body norm, ikeda as the validator, and why there are no workflows.
- `engineering/local-commands-and-doctor.md`: `npm run check`, `check:all`, `check:pr`, `npm run setup`, the doctor, the three hooks.
- `engineering/dependencies-and-pinning.md`: exact pins, the pi peer pin, ports, updates as human PRs found by `npm outdated`.
- `engineering/versioning-and-release.md`: lockstep versions, changelog, tags, the pi package pin discipline.
- `engineering/security-scanning.md`: `check:audit`, `check:secrets` (gitleaks locally and in the pre-push hook), no workflows to pin.
- `engineering/documentation.md`: the docs index, checkers, doc-touch norm, ADRs, changelog.
- `engineering/norms.md`: conventions for humans and agents; `AGENTS.md` at the root is the short form.
- `engineering/onboarding.md`: from clone to first `/review`.
- `engineering/templates.md`: issue and PR templates, CODEOWNERS, the example spec files.

## Plan

- `plan/README.md`: how the plan is structured, validated, and kept current; the milestones and what "done" means for each.
- `plan/ikeda-plan.md`: the plan-as-contract (requirements, blockers, open questions, risks, slices, tasks); `plan/ikeda-plan.contract.json` is its derived, machine-parsed form.

## Research

- `research/agent-settings-pi-stack.md`, `research/pi-084-api-and-pi-subagents.md`, `research/egg-concept-map.md`: the three internal reports.
- `research/external-orchestration.md`, `research/external-sandbox-security.md`, `research/external-review-verification.md`, `research/external-context-durability-cost.md`, `research/external-libraries.md`: the five external reports.
- `research/data/`: raw query files.
