---
title: "validation without CI"
status: engineering spec, 2026-08-18; citation conventions in ../README.md
---

# Validation without CI

ikeda runs no CI (continuous integration): no github actions workflows, ever. Every change is validated on the developer's machine by one script chain (`npm run check` and `npm run check:all`), by the git hooks that run pieces of that chain, by the norm that a PR (pull request) body pastes the tail of the chain's output, and, from v0 on, by ikeda itself: `ikeda review` over the branch before every PR, and from v0.5 the verifier role running the same chain as the acceptance check on the plan's own slices. This doc keeps its file name so links hold; it is the reasoning for no CI, the local chain as the single source of validation, the two audit scripts, the hooks, what a PR body carries, ikeda as the validator, what is deliberately absent, how a contributor without bubblewrap handles the sandbox project, and the note for the day CI is ever wanted. The commands themselves are specified in `local-commands-and-doctor.md`; the audit and secret scan in `security-scanning.md`; the test projects in `testing.md`.

## Why no CI

- ikeda's thesis is that a deterministic executor plus sandboxed, role-scoped children can validate software work with humans at the gates (`../design/goals-and-shape.md`, "v0, and what comes after"). A repo that outsources its own validation to a hosted runner would be saying the opposite about itself. After the MVP (v0, the review plane) ikeda is the validator of ikeda: `ikeda review` gates every PR, and from v0.5 the verifier role runs the check chain host-side as the acceptance check on the plan's slices (`../design/review-plane.md`, "Dogfooding"; `../plan/ikeda-plan.md` S-45).
- Before v0 the check chain already is the validation: every rule in the engineering docs is an npm script or a hook, and every script runs the same way on every machine (`local-commands-and-doctor.md`). A workflow would run the same command on a runner and add pinned actions, minute billing on a private repo, a secret store, path filters, and a second place where a check can be configured. Nothing in the chain needs a runner to be true.
- The repo is private with one owner; the marginal assurance of a second machine running `npm run check` is small next to the norm that the tail of the run is pasted into the PR body, where the reviewer reads it. The dependency audit and the secret scan, the two checks that CI usually adds, are local scripts in the same chain (below).
- The one job that a CI setup would have gated on hardware, the sandbox smoke test, runs where the developer's machine has bubblewrap; the PR body says which projects ran (below). A runner would have needed the same apt install and the same sysctl the onboarding doc gives a person.

## The local chain is the single source

`npm run check` and `npm run check:all` are the whole gate; the exact scripts block is in `local-commands-and-doctor.md` and is repeated here only by name.

- `npm run check`: `check:lint` (biome, `lint-and-format.md`), `check:ts` (`tsc --noEmit`, `typescript-and-build.md`), `check:boundaries` (import edges), `check:pinned` (every dependency exact, `dependencies-and-pinning.md`), `check:lifecycle` (no lifecycle scripts), `check:docs` (`documentation.md`), `check:pi-pin`, `check:ports`, then the in-process test projects `unit` and `plugin` (`testing.md`). It runs offline and finishes in a few minutes; it is what an agent runs before claiming done (`AGENTS.md`).
- `npm run check:all`: `check`, then `check:audit` (`npm audit --omit=dev --audit-level=high`, `npm audit signatures --omit=dev`, `scripts/check-audit-allow.mjs`), then `check:secrets` (the gitleaks CLI (command-line interface) over `main..HEAD`, `security-scanning.md`), then the process-spawning test projects `rpc`, `policy`, and `srt` (`testing.md`). It is the pre-PR command; its tail is what the PR body pastes.
- `npm run check:pr`: the three checks that need the branch's base, `check:changelog`, `check:doc-touch`, and `check:commits`, against `main` (`versioning-and-release.md`, `documentation.md`, `lint-and-format.md`); a PR that would carry the `no-changelog` or `no-doc-change` label passes the matching `--waive <reason>` flag and the label mirrors the waiver for the reviewer (`local-commands-and-doctor.md`).
- The six-project layout (`unit`, `plugin`, `rpc`, `policy`, `srt`, `model`) is what decides where a test runs and when it skips; `check` runs the two in-process projects, `check:all` adds the three that spawn processes, and `model` is opt-in and never in either (`testing.md`).

## `check:audit` and `check:secrets`

- `check:audit` is `npm audit --omit=dev --audit-level=high && npm audit signatures --omit=dev && node scripts/check-audit-allow.mjs`. High or critical advisories in the runtime tree fail; moderate and low are printed; registry signatures and provenance attestations must verify; an allow with a past `expires` in `audit-allow.json` (repo root) fails (`security-scanning.md`). It needs the network (the registry's advisory database), which is why it is in `check:all` and not in `check`.
- `check:secrets` is `node scripts/check-secrets.mjs --base main`, which runs the gitleaks CLI with `.gitleaks.toml` over the commit range `main..HEAD` and fails on a hit; a missing gitleaks binary is a failure with the install hint, not a skip, and the doctor has a `gitleaks` row (`local-commands-and-doctor.md`). The `pre-push` hook runs the same script over the range being pushed (`security-scanning.md`).
- Neither script is a job, neither reads an event payload, and neither has a secret: `npm audit` talks to the registry with no credential and gitleaks reads the local git history.

## The hooks

`.githooks/pre-commit` (staged biome, `check-docs.mjs` for staged markdown, the boundaries script when a `.ts` or `package.json` is staged), `.githooks/commit-msg` (`check-commit-message.mjs`), and `.githooks/pre-push` (`check-secrets.mjs` over the pushed range) are activated by `npm run setup` (`local-commands-and-doctor.md`). They are the only automation between a keystroke and a PR; a bypass with `--no-verify` is visible because the PR body's pasted `check:all` tail either shows the failure or is missing.

## What a PR body carries

The PR template (`templates.md`) has the fields; the norm (`norms.md`) says what fills them:

- The tail of `npm run check:all` pasted verbatim, with the host and operating system it ran on; "tests pass" without output is not evidence.
- The projects that ran, by name, and the projects that skipped with the reason the runner printed (`srt` skips where bubblewrap is absent; `model` is opt-in and its run, when one happened, is pasted separately with the model id and the cost line).
- The `check:pr` output, including any waiver line, and the matching label applied.
- From v0: the rendered summary of `ikeda review` over the branch, and the author's answer to every finding (fixed, deferred to an issue, disagree with a reason).

## ikeda as the validator

- From v0 (the review plane) `ikeda review` is the required pre-PR review: the plane runs over the current branch's diff, writes `review.md` into the run dir, and the rendered summary is pasted into the PR under its own heading (`../design/review-plane.md`, "Dogfooding"; decision 0021 keeps every posting path off: children never push and nothing comments on the PR). Findings are advisory for an ad-hoc run (decision 0020) and the human's disposition of each is recorded in the PR body, which is the ground truth the eval corpus grows from (`../design/evals.md`).
- From v0.5 (the implement swarm) the verifier role runs the check chain host-side as the acceptance check on the plan's own slices: a slice's contract rows are what the verifier gates, and `npm run check:all` on the slice's worktree is its evidence (`../plan/ikeda-plan.md` S-45, "ikeda gates ikeda's slices"). The human still merges; ikeda validates.
- Until v0 exists, `npm run review` is a placeholder that fails with a pointer (`local-commands-and-doctor.md`), so the PR template's heading has a stable name from milestone 0.

## What is deliberately absent

- No `.github/workflows/` directory and no workflow file of any name (`ci.yml`, `model-e2e.yml`, `dogfood.yml`, or another); `.github/` holds only the PR template, the issue templates, and `CODEOWNERS` (`repo-layout.md`, `templates.md`).
- No third-party actions, so nothing to pin by SHA (secure hash algorithm) and no `scripts/check-actions-pinned.mjs`; `check:pinned` is `check-pinned-deps.mjs` alone (`dependencies-and-pinning.md`).
- No renovate and no `renovate.json`: dependency bumps are human PRs found by `npm outdated`, weekly (`dependencies-and-pinning.md`).
- No repository secrets: `IKEDA_MODEL_API_KEY` is a developer environment variable holding one openrouter key and never lives in the repo or in a settings store github reads (`testing.md`, `security-scanning.md`).
- No path filters, no `changes` job, no `srt-smoke` job, no `check` job, no macos job: the srt project runs where bubblewrap exists and macos support is tracked and tested later by hand (`testing.md`, `onboarding.md`; `../plan/ikeda-plan.md` OQ-10 and S-53).
- No branch-protection required checks, since there are no checks to require; branch protection on `main` still requires a PR, an owner review, linear history, and no force pushes (`security-scanning.md`).

## A contributor without bubblewrap

The `srt` project needs linux, `bwrap`, `socat`, and the pinned srt (`testing.md`). A contributor on a machine without them does not run it: `npx vitest --project srt` prints one skip line with the reason and exits 0, `check:all` shows that line in its tail, and the PR body's "projects run" list says the project skipped and why. A PR that touches `packages/ikeda-sandbox/` or a policy fragment is not mergeable on a skipped `srt` project; the owner runs `npx vitest --project srt` on a linux host with bubblewrap before merging and pastes that tail into the PR as a review comment (`norms.md`, "PR conventions"). Nothing runs unsandboxed to compensate; the doctor's sandbox rows fail closed (`local-commands-and-doctor.md`).

## If CI is ever wanted

Should the repo go public, join an org, or gain contributors whose machines the owner cannot vouch for, a workflow may be added; when it is, it runs `npm run check:all` and `npm run check:pr -- --base origin/<base>` and nothing else, so the local chain stays the single source and nothing can pass locally and fail remotely. That workflow does not exist today, is not planned, and no doc other than this paragraph mentions it.

## Discrepancies

- The founding design doc set (2026-08-17) specified `ci.yml` with `check`, `gitleaks`, `changes`, and `srt-smoke` jobs, a manual `model-e2e.yml` with one repository secret, actions pinned by SHA, renovate, a path filter, and a deferred macos job; the human's 2026-08-18 decision (no CI, ikeda validates itself after the MVP) replaces all of it with the local chain, the hooks, and the PR-body norm described here. The audit, the signature check, and gitleaks kept their content and became `check:audit` and `check:secrets`; the PR-context checks kept their scripts and became `check:pr` with waiver flags in place of event-payload labels.
