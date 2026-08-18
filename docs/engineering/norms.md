---
title: "norms"
status: engineering spec, 2026-08-17; citation conventions in ../README.md
---

# Norms

Conventions for humans and agents working in this repo: code, commits, PRs (pull requests), review, agents, and how to disagree with a doc. `AGENTS.md` at the repo root is the short form (and `CLAUDE.md` is a symlink to it, the way actionable-plans does it, `actionable-plans AGENTS.md:3-4`); this doc is the long form with the reasons. Where a rule is checked by a script or a hook, the check is named; the rest is what a reviewer holds a PR to.

## Coding conventions

Beyond what biome enforces (`lint-and-format.md`):

- Pure functions first: the tracker, the guards, the composer, the review stages, the policy renderer, the replay reducer are functions of their inputs with no I/O; effects (spawn, clock, filesystem, network) are injected as parameters or a small `Effects` object, so `unit` tests need no mocks and the `plugin` tests inject fakes. Reason: the design's trust story rests on "mechanics in code" (`../design/goals-and-shape.md:32`), and code is only testable as mechanics when its effects are at the edges.
- No default exports, except the two extension entry points, which pi requires to default-export the extension function (`pi-mono packages/coding-agent/docs/extensions.md:64`). Named exports make the import-boundary check and rename refactors mechanical.
- Errors are thrown, not returned: a function that cannot do its job throws an `Error` subclass with a stable `code` field; callers that must continue catch at the boundary (the executor's event loop, an extension command handler) and record the failure in the run log. Result-style unions are used only where a value is legitimately one of several outcomes (a guard's `{ allowed, reason, guard }`), never to smuggle an exception.
- typebox schemas are the single source of a type: `const Foo = Type.Object(...)` and `type Foo = Static<typeof Foo>`; no hand-written interface duplicates a schema; validation uses `Value.Check` at process boundaries (a message arriving, a spec file loading, a tool argument) and nowhere else.
- No `any` (biome `noExplicitAny` is an error); `unknown` plus a schema check at the boundary.
- Small fixed tool sets: a role's tool surface is a closed list in its spec, a child's ikeda-client registers exactly the protocol tools its role may call, and no code path adds a tool at runtime.
- Relative imports carry the `.ts` extension; imports across packages go through the package name and its `src/index.ts` (`typescript-and-build.md`); nothing imports pi's internal paths (`../design/packages.md`, "Import rules").
- Constants that a check script reads (`PI_VERSION`, `SRT_VERSION`, `PACKAGE_SOURCE`, `PACKAGE_PIN`, `PROTOCOL_VERSION`) live in one named module each and are imported, never retyped.

## Commit conventions

Checked by `scripts/check-commit-message.mjs` in the `commit-msg` hook (`local-commands-and-doctor.md`):

- Subject 72 characters or less, capitalized, no trailing period; imperative mood is preferred and not enforced.
- Body says why, not what (the diff says what); wrapped at 72 for the body because git tooling shows it raw.
- No attribution trailers (`Co-Authored-By: Claude`, `Signed-off-by` for a bot), no "Generated with" footers, no em dashes anywhere in the message.
- One logical change per commit; a PR may have several commits, and each must build and pass `npm run check` on its own so `git bisect` works. Fixup commits are squashed by the author before review starts.

## PR conventions

- Use the template (`templates.md`): what, why, design docs touched, tests run, the `ikeda review` summary once the plane exists, and the checklist.
- Small PRs mapped to plan slices: one PR per slice by default (the actionable-plans rule that a slice maps 1:1 to a PR, `actionable-plans docs/actionable-plan-framework.md:361-369`), the body carries a `Plan:` line naming the plan and the slice as one token, `Plan: docs/plan/ikeda-plan.md#S-<n>` with the slice id verbatim (the actionable-plans resolver reads the first token after `Plan:`, `actionable-plans src/actionable_plans/bot/runner.py:164`; the fragment is ikeda's convention, not a github heading anchor), and the branch is named `<user>/s-<n>-<slug>`. A PR with no slice (a doc fix, a dependency bump) writes `Plan: none` and says why.
- Design docs touched are listed; the doc-touch check must pass or the `no-doc-change` label must be honest (`documentation.md`).
- Tests run are listed by vitest project name; a PR touching ikeda-sandbox names the `srt` project run and the host it ran on.
- No force-push after review starts; new commits answer review comments so the reviewer sees deltas. Before review starts, rewriting is fine.
- Merge policy: rebase merges with a linear history, no merge commits, no squash. Reason: rebase keeps each reviewed commit bisectable and its message intact, and the release script's two-commit dance and the pin discipline both assume the sha of a commit on `main` is a commit someone reviewed as-is; squash would rewrite the reviewed history into one commit and lose the per-commit `check` guarantee, merge commits would make `git bisect` and `git describe` noisier for no gain with one author. Branch protection requires linear history (`security-scanning.md`).

## Issue and branch conventions

- Issues use the templates (`templates.md`): a bug carries a repro and the run dir path when one exists; a task names its plan slice or says it is unplanned; a decision names the open call it closes and links the record it will produce.
- Branch names are `<user>/s-<n>-<slug>` for slice work, `<user>/<slug>` otherwise; a branch is deleted after its PR merges; long-lived branches other than `main` do not exist.
- Labels the checks read: `no-changelog`, `no-doc-change`; labels the humans read: `security-relevant`, `pin-bump`, `decision`, `good-first-slice`.

## Review conventions

- A reviewer checks, in this order: does the change do what the PR says; does it match the design doc it cites, and if not, does the PR update the doc or open a decision record; are the tests the ones that would fail if the change were wrong; does the import graph still match the allowed edges; is anything security-relevant (`security-scanning.md`, "Security-relevant PRs"); is the changelog entry consumer-facing.
- Blocking needs a failure scenario, the same rule the review plane holds its lenses to (`../design/review-plane.md`): a blocking comment names the input or state that produces the wrong output, or an executable repro; a comment without one is advisory and the author may resolve it with a reason.
- Dogfooding: once the plane exists (v0), every PR is reviewed locally with `ikeda review` before it is opened and the rendered summary is pasted into the PR body under its own heading; findings the author disagrees with are answered in the body (fixed, deferred with an issue, disagree with a reason: egg's Feedback Contract, `../design/protocol.md`). Later, a CI (continuous integration) job runs the same review in advisory mode and attaches the summary as a job artifact; it never posts to the PR (decision 0021) and never blocks. The same decision governs a swarm run in this repo: children commit locally in their worktrees and never push, and the parent session (the human, with their own agent-settings broker) pushes and opens the PR.
- The human reviewer's disposition of each finding is recorded in the PR (accepted, fixed, dismissed with a reason, wrong), because those dispositions are the ground truth the eval corpus grows from (`../design/evals.md`).
- Approval is by the owner (CODEOWNERS, `templates.md`); a self-approved PR is allowed for docs-only changes and pin bumps and is still opened as a PR so the checks run.

## Agent conventions

For any agent (pi, claude code, or another) working in this repo:

- Read `AGENTS.md` first, then the docs it names in order; follow this doc's conventions as written; when a convention and a task conflict, stop and say so rather than picking.
- Never bump a pin (`PI_VERSION`, the srt dependency pin, `PACKAGE_PIN`, a sha in `ports.json`, a dependency version, an action sha); pin bumps are human PRs.
- Never widen a policy: no new allowed host, path, verb, tool, or guarantee-class downgrade in any policy fragment, role spec, srt settings, or broker rule; tightening is fine and is called out in the PR.
- Never edit `docs/design/goals-and-shape.md`, a research report, or an accepted decision record; propose a new decision record instead.
- Always run `npm run check` (and `npm run check:all` when touching ikeda-sandbox, ikeda-comms' service, or an extension) before claiming done, and paste the last lines of its output as evidence; "tests pass" without output is not evidence.
- Always attach evidence for a claim about behavior: a command and its output, a test name and its result, or a `path:line` citation verified with `grep -n`; a claim without evidence is marked "unverified:".
- Never `git push --force`, never rewrite `main`, never run `sudo`, never install a global tool; print the command for the human instead.
- Write in the prose style (`documentation.md`, "Style") in commits, PR text, and docs.

## Test conventions

- A test asserts one behavior and is named for it: `it("rejects an ACK from a lens that never received the proposal")`, never `it("works")`. The name is what a failing CI run prints, so it is written for the reader of that run.
- Layers by directory suffix and vitest project (`testing.md`): `unit` for pure modules, `plugin` for extension behavior on pi's in-memory session with the faux provider, `rpc` for a real pi child, `policy` for a real pi session that exits before any model call, `srt` for the sandbox probes, `model` for opt-in runs against a provider key. A change to a pure module gets a `unit` test; a change to an extension gets a `plugin` test; a change to the launcher or a policy fragment gets an `srt` probe that asserts the denial happens ("exit code 0 proves nothing", the agent-settings rule quoted in `../design/security-model.md`).
- Fixtures are files under `test/fixtures/` next to the test, never inline strings longer than 20 lines; recorded sessions and run logs used as fixtures carry the pi version they were recorded with in a sibling `.meta.json`.
- No test reaches the network; the `model` project is the one exception and it is never in the default job.

## Definition of done

A task or a slice is done when: the code is merged to `main` through a PR that passed `check` (and `srt-smoke` when the path filter ran it); the design doc that describes the behavior says what the code does; the changelog has its entry or the `no-changelog` label was honest; the plan's slice status is updated in the same PR; and the evidence (test names, probe output, `ikeda review` summary once it exists) is in the PR body. "Done" claimed by an agent without those five is "in review".

## How to disagree with a doc

A doc is wrong sometimes. The way to disagree is not to edit the sentence quietly and not to code around it: open a decision record under `docs/design/decisions/` (or, for an engineering choice, a PR that changes the engineering doc and says why on the merits in the body), cite the source that shows the doc is wrong, state the options, and let the human decide. Until it is decided, the code follows the doc, and the PR that hits the contradiction adds it to the doc's "Discrepancies" section so the next reader sees it. This is how the design docs were written (every topic doc ends in "Discrepancies") and it is how they stay honest.

## Discrepancies

- `../design/goals-and-shape.md` does not name a merge policy; no other doc names one; this spec picks rebase merges with linear history on the merits stated above and flags it for the human to confirm in the milestone 0 PR.
