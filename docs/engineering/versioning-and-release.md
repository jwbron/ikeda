---
title: "versioning and release"
status: engineering spec, 2026-08-18; citation conventions in ../README.md
---

# Versioning and release

One version for the whole monorepo, a changelog kept by every PR (pull request), an annotated tag per release, and one commit pin that consumers install by. This doc specifies the release script, the changelog check, why there are no changesets, the pi git package pin discipline (the one place ikeda copies agent-settings' delivery mechanism, decision 0002), how a consumer installs, and the release checklist.

## Lockstep versioning

Every workspace `package.json` and the root carry the same `version`; internal dependencies name each other at that exact version (`dependencies-and-pinning.md`). Reason: there is one consumer-visible artifact (the git pi package) and one repo; separate versions per directory would be release bookkeeping with no second consumer to serve (`../design/decisions/0002-name-repo-typescript-monorepo.md`). Pre-1.0 semantics: `0.y.z` where a minor may break the protocol, the CLI (command-line interface) flags, or a spec schema, and a patch may not; `PROTOCOL_VERSION` in ikeda-comms moves independently inside the lockstep and is what a child and a parent compare (`../design/protocol.md`).

## `npm run release -- <patch|minor|major>`

`scripts/release.mjs`, owned, no dependencies beyond node. Steps in order, each failing loudly:

- Guards: `git status --porcelain` is empty; the current branch is `main` and `git rev-parse HEAD` equals `origin/main` after `git fetch`; `npm run check` passes; `CHANGELOG.md` has a `## Unreleased` section with at least one entry under one of its subsections.
- `npm version <bump> --workspaces --include-workspace-root --no-git-tag-version` sets the same new version everywhere (pi-mono does the equivalent with `--no-workspaces-update` plus a sync script, `pi-mono scripts/release.mjs:155`; ikeda has no published packages to sync, so `--include-workspace-root` is enough).
- Rewrites every internal `dependencies` entry that names a workspace package to the new version, then `npm install --package-lock-only --ignore-scripts` so the lockfile agrees.
- Moves the `## Unreleased` body under `## X.Y.Z (YYYY-MM-DD)` and leaves an empty `## Unreleased` above it.
- Commits `Release vX.Y.Z` and tags `vX.Y.Z` with `git tag -a vX.Y.Z -m "ikeda vX.Y.Z"` (annotated, so the tag carries a date and a tagger and `git describe` works).
- Updates `PACKAGE_PIN` in `packages/ikeda-core/src/package-source.ts` to the sha of the release commit and re-renders the install line in `onboarding.md`, then commits `Pin vX.Y.Z` (the two-commit dance, explained below).
- Prints the two commits and the tag; pushing is manual (`git push origin main --follow-tags`) so a failed step never leaves a half-pushed release. `--dry-run` runs every step against a temporary worktree and pushes nothing.

Tags are for humans and for `git describe`; consumers pin by commit, never by tag (below). A `--npm` flag is reserved and does not exist yet: it would run `npm publish` for the packages that have gained an outside consumer, and it is added only when decision 0002's "an npm package only when a consumer outside the suite exists" condition is met, with the `files` and `exports` work that publishing implies.

## Changelog

`CHANGELOG.md` at the repo root in keep-a-changelog shape: `## Unreleased` on top, then one `## X.Y.Z (YYYY-MM-DD)` per release, each with the subsections `Added`, `Changed`, `Fixed`, `Removed`, `Security` as needed, one dash bullet per entry, written for a consumer (what changed for someone running `/review` or the CLI), not a commit log.

`scripts/check-changelog.mjs`, run locally as `npm run check:changelog` inside `npm run check:pr` (there is no CI (continuous integration), `ci.md`): if the branch's diff (`main...HEAD` by default, `--base <ref>` otherwise) touches `packages/**` and `CHANGELOG.md` is unchanged, fail, unless the author passed `--waive <reason>`, which prints `waived: <reason>` and exits 0; the PR then carries the `no-changelog` label so the reviewer sees the waiver in the list. Refactors and test-only changes take the waiver; the reviewer decides whether the reason is honest (`local-commands-and-doctor.md`).

## Why no changesets

changesets solves coordinating independent versions across many published packages and batching their notes into a version PR through a bot. ikeda has one lockstep version, zero published packages, and one author: there is nothing to coordinate, and the version-packages PR adds a bot round trip and a second changelog format for no second consumer. A hand-kept `Unreleased` section with a local check in `check:pr` gives the same discipline with no dependency. Revisit when `--npm` becomes real.

## The pi git package pin discipline

pi identifies a git package by `git:<host>/<path>` with the ref stripped, transport-normalized (SSH and HTTPS forms are one package) but case-sensitive, so `github.com/jwbron/ikeda` and `github.com/JWBron/ikeda` would load as two packages (`agent-settings lib/pi-package-source.mjs:1-9`; identity built as `git:${parsed.host}/${parsed.path}` at `pi-mono packages/coding-agent/src/core/package-manager.ts:1660-1667`, parsed with `hosted-git-info` in `pi-mono packages/coding-agent/src/utils/git.ts`, dedup rules at `pi-mono packages/coding-agent/docs/packages.md:222-228`). And an unpinned git source clones the default branch, while `pi update --extensions` and `pi update --all` never advance a pinned ref, only reconcile the clone to it (`pi-mono packages/coding-agent/docs/packages.md:90-91`). Both facts make one canonical string and one commit pin the discipline, the way agent-settings does it (`agent-settings lib/pi-package-source.mjs:25-41`, `agent-settings test/pi-package-source.test.mjs:84-114`).

`packages/ikeda-core/src/package-source.ts`:

```typescript
// The one canonical pi package source string for this repo. pi's identity is
// transport-normalized but case-sensitive: every reference in docs, json, and
// code must use exactly this casing (test/package-source.test.ts enforces it).
export const PACKAGE_SOURCE = "git:github.com/jwbron/ikeda";
// The commit consumers install; the release script sets it to the release
// commit's sha in the follow-up "Pin vX.Y.Z" commit. pi update never moves it.
export const PACKAGE_PIN = "0000000000000000000000000000000000000000";
export const PACKAGE_PINNED_SOURCE = `${PACKAGE_SOURCE}@${PACKAGE_PIN}`;
// The two extension entry points the root package.json pi manifest lists.
export const PACKAGE_EXTENSIONS = [
	"packages/ikeda-pi/extensions/ikeda-pi.ts",
	"packages/ikeda-client/extensions/ikeda-client.ts",
] as const;
```

`packages/ikeda-core/test/package-source.test.ts` (project `unit`) asserts:

- `PACKAGE_PIN` is 40 lowercase hex.
- The root `package.json` `pi.extensions` array deep-equals `PACKAGE_EXTENSIONS`, and both files exist.
- Every tracked `.md`, `.json`, `.jsonc`, and `.ts` file (from `git ls-files`, excluding `packages/ikeda-core/test/`) that mentions the package in a source position (regex `git[@:][\w.@:/-]*ikeda(?:@[\w.<>-]+)?`) uses the canonical string, optionally with an `@<ref>` suffix; any casing or transport variant fails naming the file.
- The install line in `docs/engineering/onboarding.md` equals the output of `scripts/render-install-line.mjs`, which prints `pi install ${PACKAGE_PINNED_SOURCE}` and the filtered settings entry from the constants, so the line is generated, never hand-typed.

## How a consumer installs

`pi install git:github.com/jwbron/ikeda@<PACKAGE_PIN>` (`pi-mono packages/coding-agent/docs/packages.md:22-39` for the command shape and `:90-91` for `@ref` pinning). pi clones to `~/.pi/agent/git/github.com/jwbron/ikeda`, checks out the ref, and runs `npm install --omit=dev` there (`pi-mono packages/coding-agent/src/core/package-manager.ts:1750`), then writes a `packages` entry to `~/.pi/agent/settings.json`. The consumer narrows it to the parent extension, because the child extension must never load in a human's session:

```json
{
  "packages": [
    {
      "source": "git:github.com/jwbron/ikeda@<PACKAGE_PIN>",
      "extensions": ["packages/ikeda-pi/extensions/ikeda-pi.ts"]
    }
  ]
}
```

Filter semantics are pi's (`pi-mono packages/coding-agent/docs/packages.md:190-216`). ikeda-client is loaded by path by the launcher into every child (`-e <clone>/packages/ikeda-client/extensions/ikeda-client.ts`, resolved from the parent extension's own location, `../design/sandbox-and-brokers.md`), so it never appears in a settings entry. Advancing a consumer is `pi install git:github.com/jwbron/ikeda@<new pin>` again, which moves the pin in place.

## Bumping the pin at release

The pin is the sha of a commit that must already exist, and the release commit's sha is not known until it is made; so the release script commits `Release vX.Y.Z`, reads its sha, writes it into `PACKAGE_PIN` and the rendered install line, and commits `Pin vX.Y.Z` on top. Consumers install `PACKAGE_PIN` (the release commit), whose own `PACKAGE_PIN` names the previous release; that is harmless because nothing at runtime reads the constant, only docs, tests, and the doctor's "is my installed pin current" hint. The alternative, pinning the tag `vX.Y.Z` so one commit suffices, was rejected on the merits: pi strips the ref from the identity and never advances a pin, so a tag buys nothing over a sha for pi, and a sha cannot be moved by a force-pushed tag; agent-settings kept the same choice with the note that a tag would come "once a tagging convention exists" (`agent-settings lib/pi-package-source.mjs:14-15`), and ikeda's convention is that tags are for humans.

## Release checklist

- `main` is green and the tree is clean; `npm run check:all` passed locally, including the `srt` project on linux.
- `CHANGELOG.md` `## Unreleased` reads as consumer-facing notes; every pin bump since the last release names its citation re-verification PR.
- `npm run release -- <bump>`; read the two commits and the tag; `git push origin main --follow-tags`.
- Reinstall into the author's own pi with the rendered install line and run one `/review` on a small diff (the dogfood, `norms.md`).
- Open the next milestone's tracking issue if the release closed one (`templates.md`).

## Discrepancies

- `../design/decisions/0002-name-repo-typescript-monorepo.md` says "the pin discipline from agent-settings' delivery applies once"; agent-settings' canonical string uses the SSH form `git:git@github.com:Khan/agent-settings` (`agent-settings lib/pi-package-source.mjs:25`) and ikeda's uses the host/path form `git:github.com/jwbron/ikeda`; both normalize to the same identity shape and the host/path form is what pi's docs show (`pi-mono packages/coding-agent/docs/packages.md:22-39`), so this spec keeps the shorter form.
- The 2026-08-17 draft ran `check-changelog.mjs` in CI from the event payload; the no-CI decision of 2026-08-18 (`ci.md`) makes it a local check with a `--waive` flag mirrored by the `no-changelog` label.
