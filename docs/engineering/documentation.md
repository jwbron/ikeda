---
title: "documentation"
status: engineering spec, 2026-08-18; citation conventions in ../README.md
---

# Documentation

How the docs stay indexed, linked, styled, and true: the index rule, `scripts/check-docs.mjs`, the doc-touch norm and `scripts/check-doc-touch.mjs`, ADRs (architecture decision records) under `docs/design/decisions/`, the changelog, the prose style, the maintenance cadence, the citation freshness rule, and generated docs. Every rule here is checked by a script where a script can check it and by the reviewer where it cannot.

## The docs index rule

`docs/README.md` is the index. Every markdown file under `docs/` is linked from it as a backticked relative path (`design/protocol.md`, `research/data/` for a directory of raw files), grouped by area, one line each. A file that is not listed does not exist to a reader, and the check fails on it. The one directory of raw non-markdown files (`docs/research/data/`) is listed as the directory; the review notes under `docs/design/reviews/` are listed one per line like every other file. `docs/engineering/README.md` and `docs/plan/README.md` are secondary indexes for their areas and are themselves listed in the top index.

## `scripts/check-docs.mjs`

Owned, no dependencies, wired into `npm run check` as `check:docs` and into the `pre-commit` hook for staged markdown; those two are the only places it runs, since the repo has no CI (continuous integration) (`ci.md`). It walks every `.md` under the repo root except `node_modules` and `.git`, and reports `<file>:<line>: <kind>: <detail>`, exit 1 on any finding. Scope: `docs/research/` and `docs/design/reviews/` are frozen snapshots ("Maintenance cadence" below) and are exempt from the prose kinds (`em-dash`, `bold`, `numbered-list`, `hard-wrap?`, `undefined-shorthand`) and from `missing-file-ref`; `unindexed`, `dead-link`, and `frontmatter` still apply to them. Every prose kind ignores text inside backticks (inline code) as well as fenced blocks, so a glob such as `packages/**` is never read as bold. Kinds:

- `unindexed`: a file under `docs/` that `docs/README.md` (or, for files under `docs/engineering/` and `docs/plan/`, that area's `README.md`) does not link. Skips `docs/design/decisions/*.md` (indexed by `decisions/README.md`) and anything under `docs/research/data/`.
- `dead-link`: a markdown link (bracketed text followed by a parenthesized path) to a local file that does not exist (fragments stripped, `http`, `https`, and `mailto` skipped).
- `missing-file-ref`: a backticked path that looks like a repo file (starts with `docs/`, `packages/`, `scripts/`, `.github/`, `.githooks/`, `examples/`, `./`, `../`, or names a root file such as `package.json`, `AGENTS.md`, `CHANGELOG.md`, `biome.json`, `.npmrc`) and does not exist; a `:line` or `:from-to` suffix is stripped first; a path with a space, `<`, `*`, or `{` is a template and is skipped; a path with a repo prefix (`pi-mono `, `egg `, `agent-settings `, `actions `, `actionable-plans `) is a citation into another repo and is skipped.
- `em-dash`: the character U+2014 anywhere outside a fenced block.
- `bold`: double-asterisk emphasis outside a fenced block and outside inline code; files under `docs/plan/` are exempt because the actionable-plans grammar requires bold field labels (`actionable-plans docs/actionable-plan-framework.md:234`, `:327`, `:375`).
- `numbered-list`: a line starting with `\d+\.` and a space.
- `hard-wrap?`: two consecutive prose lines (neither a list item, heading, table row, quote, or fence) where the first is under 100 characters and does not end in two spaces; a paragraph is one line.
- `undefined-shorthand`: an uppercase abbreviation from a fixed list (`ADR`, `BRC`, `CI`, `CLI`, `HITL`, `JSONL`, `MCP`, `PR`, `RPC`, `SHA`, `SDLC`, `TLS`) used in prose before a line in the same file writes its expansion in parentheses; the expansion is required once per file, and a use inside a heading or inside inline code neither needs the expansion nor counts as the first use (a heading is a label and a backticked token is a name). The list lives at the top of the script and grows by PR.
- `frontmatter`: a file under `docs/` that does not start with `---`, a `title:` line, a `status:` line, and `---`.

Fenced blocks and frontmatter are exempt from the prose kinds. The script has a `--fix` for nothing; findings are fixed by hand so the author reads the sentence.

## The doc-touch norm and `scripts/check-doc-touch.mjs`

A PR (pull request) that changes behavior updates the doc that describes it, in the same PR. The check makes the norm visible: `scripts/check-doc-touch.mjs` runs locally as `npm run check:doc-touch` (inside `npm run check:pr`, the pre-PR command after `check:all`; `local-commands-and-doctor.md`), reads the changed paths from `git diff --name-only <base>...HEAD` with `main` as the default base, maps each path under `packages/<pkg>/`, `scripts/`, `.github/`, and `.githooks/` through the ownership table in `../design/packages.md` ("Ownership table (for the docs check)", parsed from the dash bullets of that section: left of `->` is a glob, right of it is one or more doc names, `or` and `and` both meaning "any of these satisfies"), and:

- Prints a table to stdout: changed path, mapped docs, touched yes or no; the PR body pastes it with the rest of the `check:pr` output.
- Passes if every changed path maps to at least one doc that the diff also touches, or if the author passed `--waive <reason>` (printed as `waived: <reason>`; the PR then carries the `no-doc-change` label so the reviewer sees the waiver in the list), or if no changed path maps to anything.
- Fails otherwise, naming the first unmapped-and-untouched path and the docs that would satisfy it.

The waiver and its label are for refactors and test-only changes; the reviewer decides whether it is honest, and a waiver reason that does not survive review means the PR adds the doc change. The design docs are the target because they are the specs an implementer builds from; a doc that drifts from the code is a spec that lies.

## Decision records

ADRs live under `docs/design/decisions/` and follow `docs/design/decisions/template.md` (context, options, decision, consequences, evidence). Write one when: an open call is decided (0011 to 0021), a spike concludes, a founding decision is reversed or narrowed, a new dependency or tool replaces a decided one, or a doc's reader would otherwise ask "why is it this way" and the answer is not in `goals-and-shape.md`. Numbering is the next `NNNN` in the directory; the file is linked from `decisions/README.md` and from the doc it changes; a superseded record keeps its file and gains `status: superseded by NNNN`. Records are the changelog of design.

## The changelog

`CHANGELOG.md` at the repo root, keep-a-changelog shape with `## Unreleased`; a PR that touches `packages/**` adds an entry or waives with `check:changelog -- --waive <reason>` and carries `no-changelog` (`versioning-and-release.md`). Entries are for a consumer, not a reader of commits.

## Style

The prose rules the checker enforces are also the norm for anything a human or agent writes into `docs/`, `AGENTS.md`, `CHANGELOG.md`, issue and PR text:

- Complete sentences; one line per paragraph, no hard wraps inside a paragraph.
- No em dashes; commas, colons, semicolons, periods, and parentheses do the work.
- No bold, except in `docs/plan/**` where the plan grammar needs it; no numbered lists (dash bullets and headings only, so a reorder is not a renumber).
- Lowercase product names in prose: github, typescript, biome, egg, pi, srt, vitest, npm, node, gitleaks, openrouter, deepseek; proper casing only inside a package name or a path.
- Exact numbers, never "several" or "a few" where a count exists.
- Citations as `<repo> <path>:<line>` with the prefixes from `../README.md` ("Citation conventions"); paths in this repo have no prefix.
- Shorthand is expanded in parentheses at its first use in prose in each file; headings and inline code are neither a use nor an expansion, and the frozen research reports and review notes are exempt.
- "unverified:" in front of any claim not checked against source in the pass that wrote it; the claim becomes a task for the milestone that touches it.
- Illustrative snippets are labeled illustrative; sample transcripts and sample outputs are not promises of exact bytes.

## Maintenance cadence

- A PR that changes behavior updates the doc that describes it, in the same PR (the doc-touch check).
- Research reports under `docs/research/` are frozen snapshots dated in their frontmatter; they are not updated when the world moves; a new finding is a new file or a decision record.
- `docs/design/goals-and-shape.md` is not rewritten; decisions supersede it and the topic docs expand it; a contradiction is recorded in the topic doc's "Discrepancies" section and, if it changes the design, in a decision record.
- The topic docs under `docs/design/` and `docs/engineering/` are living specs; their `status:` line carries the date of the last substantive revision.
- The plan (`docs/plan/ikeda-plan.md`) is kept current by the process in `docs/plan/README.md`; a merged slice updates its status in the same PR.

## Citation freshness

A cited line number is verified with `grep -n` or numbered `sed` against the named checkout at write time, and the frontmatter or `../README.md` names the checkout and commit it was verified against. When a pin moves (pi, srt, a sha in `ports.json`), the bump PR lists every citation under `docs/` that names the bumped repo, re-verifies each against the new ref, and either updates the line number or marks the claim "unverified:" with the old ref in parentheses. `scripts/list-citations.mjs <prefix>` prints every `<prefix> <path>:<line>` citation under `docs/` with its file and line, so the list is mechanical and the bump PR body pastes it. Nothing re-verifies citations on a schedule; a citation is as fresh as the last bump PR that named its repo.

## Generated docs

None. The one generated snippet is the install line and the filtered settings entry in `onboarding.md`, rendered by `scripts/render-install-line.mjs` from `packages/ikeda-core/src/package-source.ts` and checked by the package-source test (`versioning-and-release.md`); the doctor's illustrative output and the sample `/review` transcript in `onboarding.md` are hand-written and labeled illustrative. No interface reference is generated from types; the design docs carry the interfaces as typescript blocks that the reviewer keeps in step with `src/index.ts` (the doc-touch check makes the drift visible).

## Discrepancies

- The 2026-08-17 draft ran `check-doc-touch.mjs` in CI on `pull_request` and read the `no-doc-change` label from the event payload; the no-CI decision of 2026-08-18 (`ci.md`) makes it a local check in `check:pr` with a `--waive` flag, and the label becomes the reviewer-facing mirror of the waiver.
- `../README.md`'s frontmatter says `scripts/check-docs.mjs` fails when a file under `docs/` is not indexed; this spec adds the secondary indexes for `docs/engineering/` and `docs/plan/` as satisfying the rule for their areas, since the top index already lists every engineering doc by name today and would otherwise duplicate the area README.
