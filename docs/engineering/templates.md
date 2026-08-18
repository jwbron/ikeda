---
title: "templates"
status: engineering spec, 2026-08-18; citation conventions in ../README.md
---

# Templates

The PR (pull request) template, the three issue templates, `CODEOWNERS`, and the example spec files the design docs cite. `.github/` holds exactly these files and nothing else: no workflows, because the repo runs no CI (continuous integration) and the PR body carries the check evidence (`ci.md`). Milestone 0 materializes the `.github/` files from the fenced blocks below byte for byte (the plan task names this doc as the source), so a change to a template is a change here first and the doc-touch check maps `.github/**` back to this doc (`../design/packages.md`, "Ownership table").

## `.github/PULL_REQUEST_TEMPLATE.md`

```markdown
Plan: docs/plan/ikeda-plan.md#S-<n>

## What

One paragraph: what this PR changes, in terms of behavior a consumer or a reader of the design docs would notice.

## Why

One paragraph: why this change and why this way; cite the design doc section or the decision record it implements, and any source it rests on as `<repo> <path>:<line>`.

## Design docs touched

- `docs/design/<doc>.md`: what changed in the doc.
- (or) `no-doc-change` label applied because: <reason>.

## Validation

There is no CI; this section is the evidence a reviewer reads (`docs/engineering/ci.md`).

- `npm run check:all` tail, pasted verbatim inside a fenced block, on <host and operating system>.
- Projects run: <unit, plugin, rpc, policy, srt as they ran>; skipped: <project and the reason printed>, or none.
- (ikeda-sandbox or a policy fragment) `npx vitest --project srt`: <pass count>, on <linux host>, bwrap <version>; or "not run here, owner to run before merge".
- `npm run check:pr` output, including any `waived:` line and the matching label applied.
- (only when the PR claims a model-visible behavior) `npm run test:model` summary and cost line, model `openrouter/deepseek/deepseek-v4-flash-0731`.

## ikeda review

From v0 on this section is required: paste the rendered summary of a local `ikeda review` of this branch, and answer every finding: fixed, deferred to #<issue>, or disagree because <reason>. Before v0 write "plane not yet built".

## Checklist

- [ ] No em dashes, no bold, no numbered lists in prose; commits have no attribution trailers or "Generated with" footers.
- [ ] `CHANGELOG.md` has an entry under Unreleased, or `check:changelog` was waived with a reason and the `no-changelog` label is applied and honest.
- [ ] Design docs touched, or `check:doc-touch` was waived with a reason and the `no-doc-change` label is applied and honest.
- [ ] No pin was bumped, or this PR is a pin bump by a human and lists the citation re-verification.
- [ ] No policy was widened; any tightening is called out above.
- [ ] Security-relevant (`docs/engineering/security-scanning.md`): no / yes, and the checklist in `docs/design/security-model.md` was applied.
```

## `.github/ISSUE_TEMPLATE/bug.md`

```markdown
---
name: bug
about: something ikeda does that the design docs say it should not
title: "bug: <one line>"
labels: bug
---

## What happened

One paragraph, in terms of behavior; the exact command or `/command` and the exact output.

## What the docs say should happen

Cite the design doc section (`docs/design/<doc>.md`, section name) or say "not specified".

## Repro

The smallest sequence that shows it; a failing test name if you wrote one.

## Run dir

`~/.ikeda/runs/<run-id>` path, and attach `run.json` and `log.jsonl` (strip anything you would not share); say "no run" for a CLI (command-line interface) or setup bug.

## Environment

`npm run doctor` output pasted whole; operating system and version; pi and srt versions if the doctor did not print them.
```

## `.github/ISSUE_TEMPLATE/task.md`

```markdown
---
name: task
about: a unit of work, planned or not
title: "task: <one line>"
labels: task
---

## Plan

`docs/plan/ikeda-plan.md#S-<n>` (and the task id inside the slice), or "unplanned" with one sentence on why it should be done anyway.

## Done means

- <a behavior a test asserts or a doc states>
- <...>

## Design docs

The docs this task will touch, by path.

## Effort

S, M, or L, never hours (`docs/plan/README.md`).
```

## `.github/ISSUE_TEMPLATE/decision.md`

```markdown
---
name: decision
about: an open call to close, or a new decision to record
title: "decision: <short title>"
labels: decision
---

## Call

The open call this closes (`docs/design/decisions/NNNN-<title>.md`), or "new" with the design doc section it affects.

## Options

- Option A (the current default): one sentence.
- Option B: one sentence.

## Evidence

Files, measurements, or spike results, cited as `<repo> <path>:<line>`; "none yet" is allowed.

## What changes in the plan

Which slices or tasks change if the non-default option is chosen.

## Outcome

Filled when decided: the option, who decided, the date, and the record file that was written or updated (`docs/design/decisions/template.md`).
```

## `.github/CODEOWNERS`

```
# One owner; every path. Review is required by branch protection, and
# self-approval is allowed for docs-only changes and pin bumps (docs/engineering/norms.md).
*                                   @jwbron
/packages/ikeda-sandbox/            @jwbron
/packages/ikeda-core/src/policy/    @jwbron
/.github/                           @jwbron
```

The repeated lines exist so a second owner for the security-relevant paths can be added by editing one line when one exists; today they are all the same person. unverified: the github handle `jwbron` is taken from decision 0002's repo name and is confirmed at bootstrap.

## Example spec files

Written by the roles-and-swarms and review-plane docs' author under `docs/design/examples/`; this doc lists them and what each shows, and does not create them:

- `docs/design/examples/role-producer.md`: a complete role spec for the producer: frontmatter fields (mandate, model pin and fallback list, tool surface, sandbox and broker policy, protocol verbs, budget, output contract, guarantee classes, memory handle) and the prompt body; shows the policy block a reader can copy and the executor validates (`../design/roles-and-swarms.md`).
- `docs/design/examples/lens-correctness.md`: a lens spec (a role spec whose output contract is the finding schema) for the always-on correctness lens: mandate, review rules, tri-state hunts, read-only tool surface, budget and investigation cap; shows how a finding must carry a failure scenario or a repro to block (`../design/review-plane.md`).
- `docs/design/examples/swarm-implement.md`: the implement swarm as a typescript module rendered in markdown: roster, selection, stages, gates, model plan, budget and shed ranking, outputs; shows the shape an on-the-fly script reduces to (`../design/roles-and-swarms.md`).

Milestone 0 copies these into `examples/roles/producer.md`, `examples/lenses/correctness.md`, `examples/swarms/implement.ts`, and `examples/swarms/adhoc-review.js` at the repo root as the runnable forms, and a `unit` test asserts the runnable forms validate against the spec schemas so the docs' examples cannot rot.

## Labels the templates and checks use

- `bug`, `task`, `decision`: set by the templates.
- `no-changelog`, `no-doc-change`: applied by the author when `scripts/check-changelog.mjs` or `scripts/check-doc-touch.mjs` was run with `--waive <reason>`, so the reviewer sees the waiver in the PR list (`local-commands-and-doctor.md`); no script reads them.
- `security-relevant`, `pin-bump`: set by the author; the reviewer applies the matching checklist.

## Discrepancies

- The 2026-08-17 draft's PR template had a "Tests run" section with `npm run check` and read the two waiver labels from an event payload; the no-CI decision of 2026-08-18 (`ci.md`) renames it "Validation", asks for the `check:all` tail, the projects run and skipped, and the `check:pr` output, and makes the `ikeda review` section required from v0.
- `repo-layout.md` names runnable examples at `examples/roles/producer.md`, `examples/lenses/correctness.md`, `examples/swarms/implement.ts`, and `examples/swarms/adhoc-review.js`; `../README.md` lists `design/examples/` as the example spec files the docs cite; this spec keeps both: the markdown under `docs/design/examples/` is the cited spec form, the root `examples/` is the runnable form, and a test ties them.
