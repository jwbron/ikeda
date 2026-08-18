---
title: "dependencies and pinning"
status: engineering spec, 2026-08-17; citation conventions in ../README.md
---

# Dependencies and pinning

Every dependency ikeda declares is exact-pinned, every third-party github action is pinned by commit SHA (secure hash algorithm, the 40-hex git commit id), and the two dependencies that define the runtime (pi and srt) carry one constant each that the doctor, the tests, and this doc agree on. This doc specifies the pins, the check scripts, the ports convention (decision 0011), the update policy, and the checklist for adding a dependency. The reasoning for each choice is on the merits; where a choice merely matches pi-mono, the doc says "tiebreaker".

Current pi pin: `0.84.1`

Current srt pin: `0.0.73`

## Exact pins everywhere

`.npmrc` at the repo root:

```ini
save-exact=true
engine-strict=true
omit=peer
fund=false
audit=false
```

- `save-exact=true` makes `npm install <pkg>` write `x.y.z`, never `^x.y.z`; the check below catches a hand-edited range.
- `engine-strict=true` makes `npm ci` refuse a node outside `engines.node ">=24.0.0 <25"` (`../engineering/typescript-and-build.md`).
- `omit=peer` because npm 11 installs a root package's own `peerDependencies` by default (verified in a scratch monorepo with npm 11.16.0, per the founding-docs review), and pi runs `npm install --omit=dev` with `cwd` set to the consumer's clone, where this `.npmrc` is read; without the line every consumer's clone would fetch a second full `@earendil-works/pi-coding-agent` that nothing loads, since jiti aliases the `@earendil-works/pi-*` names and `typebox` to the host's copies (`pi-mono packages/coding-agent/src/core/extensions/loader.ts:86-111`). The same line applies to a developer's `npm ci`, which is why the root `devDependencies` carry `@earendil-works/pi-coding-agent` (for the `plugin`, `rpc`, and `policy` projects) and `typebox` (ikeda-comms and the tests import it at runtime, and a peer is no longer installed).
- `audit=false` because `npm audit` runs as its own CI (continuous integration) step with its own level (`security-scanning.md`), not as noise on every install.
- Reason for exact pins on the merits: ikeda is installed from source by pi's own `npm install --omit=dev` inside every consumer's clone (`pi-mono packages/coding-agent/src/core/package-manager.ts:1750`), so a range in `dependencies` resolves differently on every machine and every day; an exact pin plus the committed `package-lock.json` makes a consumer's install reproducible. devDependencies get the same treatment because CI and the pre-commit hooks must run the same tool versions the author ran.

## `scripts/check-pinned-deps.mjs`

Owned script, modeled on `pi-mono scripts/check-pinned-deps.mjs:1-62` (which checks `dependencies`, `devDependencies`, and `optionalDependencies` for exact semver, exempting internal `@earendil-works/pi-*` names and non-registry specifiers). ikeda's version differs in three places: `peerDependencies` are checked too, git specifiers must carry a 40-hex commit, and lifecycle scripts fail. It reads `package.json` files only; the `uses:` pins in workflows are checked by `scripts/check-actions-pinned.mjs` (`security-scanning.md`), and `check:pinned` runs both scripts. Behavior, all of it a failure with the file and key named:

- Walks every `package.json` under the repo root, skipping `node_modules` and `.git`.
- For each of `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`: the specifier must match `^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$`. `*`, `^`, `~`, `>=`, `latest`, and `workspace:` all fail.
- Internal workspace names (`ikeda-comms`, `ikeda-core`, `ikeda-pi`, `ikeda-client`, `ikeda-sandbox`, `ikeda-review`) use exact `x.y.z` equal to the root version; npm workspaces link a matching local package instead of fetching it, so no `workspace:` protocol is needed and none is allowed (npm does not read it). The release script keeps these in lockstep (`versioning-and-release.md`).
- A git specifier (`git+https://`, `git+ssh://`, `github:`, `git:`) must end in `#<40 hex>`; a tag or branch fails. Today no git dependency exists and decision 0011 (build from scratch) means none is planned; the rule stays so a future git dependency cannot arrive unpinned.
- Any of `preinstall`, `install`, `postinstall`, `prepare`, `prepublish`, `prepublishOnly`, `prepack`, `postpack` in any `scripts` block fails, with the message that pi runs `npm install` without `--ignore-scripts` in consumers (`pi-mono packages/coding-agent/src/core/package-manager.ts:1744-1750`). `npm run check:lifecycle` is an alias that runs only this part.
- Exit 0 with one summary line on success; exit 1 listing every failure otherwise. Wired into `npm run check` as `check:pinned` (`local-commands-and-doctor.md`).

## The pi peer pin

pi's package rules say the bundled core packages go in `peerDependencies` (`pi-mono packages/coding-agent/docs/packages.md:171`), because pi loads packages with separate module roots and resolves pi APIs through loader aliases, so the host's pi is the one instance every extension shares (`pi-mono packages/coding-agent/src/core/package-manager.ts:1759-1760`). pi suggests `"*"`; ikeda pins an exact version instead because the doctor and CI need one number to test against, and a peer with an exact version is legal npm. The five peers on the root `package.json`, all at the same version except typebox:

- `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-tui`: `PI_VERSION`.
- `typebox`: pi's bundled line, `1.3.7` at pi 0.84.1 (`pi-mono packages/coding-agent/package.json:45-66`); bumped only when a pi bump changes it.

The constant module `packages/ikeda-core/src/pi-version.ts`:

```typescript
export const PI_VERSION = "0.84.1";
export const TYPEBOX_VERSION = "1.3.7";
```

`scripts/check-pi-pin.mjs` asserts, and fails naming the first mismatch:

- Every `peerDependencies` entry on an `@earendil-works/pi-*` name in every `package.json` equals `PI_VERSION`; every `typebox` peer equals `TYPEBOX_VERSION`.
- The root `devDependencies["@earendil-works/pi-coding-agent"]` (used by the `plugin`, `rpc`, and `policy` test projects) equals `PI_VERSION`, and the root `devDependencies["typebox"]` (installed for development because `.npmrc` `omit=peer` skips the peer) equals `TYPEBOX_VERSION`.
- The line `Current pi pin: \`X.Y.Z\`` in this doc, matched by `^Current pi pin: \`(\d+\.\d+\.\d+)\`$`, names `PI_VERSION`. Other version strings in this doc (citations against the 0.84.1 snapshot) are not matched.
- The doctor's expected version comes from the same constant, so it is not checked separately.

A pi bump is one human PR (pull request) that: changes `PI_VERSION` (and `TYPEBOX_VERSION` when pi's bundled typebox moved), updates every peer and the root devDependency, updates the `Current pi pin` line here, re-verifies every `pi-mono` citation that names a line the bump could have moved (listed in the PR body, `documentation.md`), adds a `Changed` entry to `CHANGELOG.md`, and runs `npm run check:all` (which includes the `rpc` and `policy` projects against the real binary). renovate is configured to skip these packages so the bump is never a bot PR.

## The srt pin

`@anthropic-ai/sandbox-runtime` is an exact `dependencies` entry of `packages/ikeda-sandbox/package.json` (for its settings type and to put the `srt` binary in `node_modules/.bin`). The launcher and the doctor resolve the CLI (command-line interface) as `IKEDA_SRT_BIN` when set, else `<repo>/node_modules/.bin/srt`; neither searches `PATH`, because a global srt at another version would silently change the sandbox semantics. The pinned version has one source, the `dependencies` entry itself (read from `packages/ikeda-sandbox/package.json` by the doctor and by `packages/ikeda-sandbox/src/srt-version.ts`, which exports it as `SRT_VERSION` for the launcher's `run.json` record); the doctor reads `version` from `node_modules/@anthropic-ai/sandbox-runtime/package.json` (the package the resolved binary belongs to) and compares it with the dependency entry (`local-commands-and-doctor.md`); it does not run `srt --version`, because srt's CLI prints `process.env.npm_package_version || '1.0.0'` (`srt dist/cli.js:39` in 0.0.49), a placeholder that never equals the pin. `check-pi-pin.mjs` also asserts the dependency entry and the `Current srt pin` line above agree. unverified: 0.0.73 is the version the design names from the research report; the locally installed srt is 0.0.49 and the milestone 0 bootstrap confirms the number against the npm registry.

## Ports (decision 0011)

Decision 0011 chose build from scratch: nothing is vendored or imported from Khan/agent-settings or Khan/actions, no code and no eval corpus, and no `vendor/` directory exists anywhere in the repo. Where an owned module is modeled on an external one (ikeda-sandbox's lanes on agent-settings' broker, ikeda-review's stages and their tests on the actions reviewer, `check-pinned-deps.mjs` on pi-mono's script), it is a rewrite from the spec or the read of the source at a named sha, and it carries one header line in the file's comment syntax as its first line:

```typescript
// modeled on Khan/agent-settings lib/sandbox-lib.mjs@4fcbfe4dbdbe9d029e5a48ed779b79746e04d93d; written from the spec, no code copied
```

`ports.json` at the repo root lists every ported module:

```json
{
  "version": 1,
  "entries": [
    {
      "repo": "Khan/agent-settings",
      "path": "lib/sandbox-lib.mjs",
      "sha": "4fcbfe4dbdbe9d029e5a48ed779b79746e04d93d",
      "local": "packages/ikeda-sandbox/src/lanes/model.ts"
    }
  ]
}
```

`scripts/check-ports.mjs` (`npm run check:ports`): every entry's `local` exists and its first line parses as the header with `(repo, path, sha)` equal to the entry; every file under `packages/*/src`, `packages/*/test`, and `scripts/` whose first line begins `// modeled on` has exactly one entry whose `local` is that file; `sha` is 40 hex; the header ends with the literal text `written from the spec, no code copied`. Fails naming the file. A ported module's tests are owned tests in the package's own `test/` directory (`testing.md`), written against ikeda's spec with titles that may mirror the source's so a side-by-side read stays easy. Because no code is copied there is no license line to carry; the header is provenance for the reader and for the citation bump procedure, not a license notice.

Re-port procedure: when the source repo moves in a way the design cares about, read it at the new sha, revise the local module against the spec, update the header and the `ports.json` entry in the same commit, run the package's tests, list the design-doc citations that name the old sha in the PR (`documentation.md`), add a `Changed` entry. Nothing in `ports.json` is fetched or installed; the file is a record.

## Updates: renovate

`renovate.json` at the repo root, sketch:

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": ["config:recommended", ":pinAllExceptPeerDependencies", "helpers:pinGitHubActionDigests"],
  "rangeStrategy": "pin",
  "schedule": ["before 6am on monday"],
  "automerge": false,
  "packageRules": [
    { "groupName": "dev tooling", "matchDepTypes": ["devDependencies"] },
    { "groupName": "runtime", "matchDepTypes": ["dependencies"] },
    { "groupName": "github actions", "matchManagers": ["github-actions"] },
    { "matchPackageNames": ["/^@earendil-works\\/pi-/", "typebox", "@anthropic-ai/sandbox-runtime"], "enabled": false }
  ]
}
```

Policy: weekly, grouped, pin, no automerge, and pi, typebox, and srt excluded because their bumps change runtime behavior and are human PRs that run `check:all` (`matchPackageNames` takes exact names and `/regex/` patterns; `matchPackagePatterns` is deprecated). The same file is shown in `ci.md`. renovate over dependabot on the merits: grouping and `rangeStrategy: pin` are first-class, action digest pinning is a preset, and the config lives in the repo; dependabot's grouping is newer and its action pinning writes tags.

## `npm audit`

CI runs `npm audit --omit=dev --audit-level=high` as a separate step after `npm ci --ignore-scripts`; high or critical fails, moderate is reported. Details in `security-scanning.md`.

## How to add a dependency

- Justify it on the merits in the PR: maintenance status, docs, footprint, and what ikeda would otherwise write; "pi already uses it" is a tiebreaker and is labeled as such.
- `npm install --save-exact <name>@<version>` in the owning workspace, never at the root unless every package needs it; commit `package-lock.json`.
- Confirm it has no lifecycle scripts (`npm view <name> scripts`) and note its installed size (`npm view <name> dist.unpackedSize`) in the PR.
- Add it to the allowed-edges table only if it is a suite package (`../design/packages.md`); external names are checked by `check-pinned-deps.mjs` alone.
- Run `npm run check`; the changelog gets an `Added` line if a consumer-visible feature depends on it.

## Discrepancies

- `../design/goals-and-shape.md:69` lists pi-permission-system, pi-permission-auto-review, and rpiv-ask-user-question as pinned dependencies of the parent; this spec pins nothing beyond pi, typebox, and srt because those extensions load in the user's own pi, not from ikeda's `package.json` (`../design/architecture.md:16`).
- pi's docs say peers use `"*"` (`pi-mono packages/coding-agent/docs/packages.md:171`); this spec pins them exact. For a git package pi runs `npm install --omit=dev` inside the clone (`pi-mono packages/coding-agent/src/core/package-manager.ts:1750`) with no peer flag, and npm 11 does install the root package's own peers there (verified in a scratch monorepo with npm 11.16.0, per the founding-docs review), so the committed `.npmrc` carries `omit=peer` and `typebox` moves into the root `devDependencies` for development installs ("Exact pins everywhere" above).
