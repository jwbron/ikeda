---
title: "repo layout"
status: engineering spec, 2026-08-18; citation conventions in ../README.md
---

# Repo layout

One monorepo, seven packages under `packages/`, npm workspaces, one lockstep version, delivered as one git pi package with two extension entry points (decisions 0002 and 0003, `../design/decisions/0002-name-repo-typescript-monorepo.md`). This doc is the tree, what goes where and why, the manifest snippets, and what is deliberately absent. Package responsibilities and import rules are in `../design/packages.md`; the run dir is in `../design/architecture.md`.

## The tree

```text
ikeda/
  package.json            root: workspaces, pi manifest, peerDependencies, bin, scripts
  package-lock.json       committed; the one lockfile
  .npmrc                  save-exact=true, engine-strict=true, omit=peer, fund=false, audit=false
  .node-version           24
  biome.json              formatter and linter, one file (lint-and-format.md)
  tsconfig.json           one root config, no per-package tsconfig (typescript-and-build.md)
  vitest.config.ts        six projects by layer (testing.md)
  ports.json              source repo, path, sha, local path for every module modeled on an external one (dependencies-and-pinning.md)
  .gitleaks.toml          gitleaks rules and allowlist for check:secrets and the pre-push hook (security-scanning.md)
  audit-allow.json        dated advisory allows read by check:audit (security-scanning.md)
  CHANGELOG.md            keep-a-changelog with an Unreleased section (versioning-and-release.md)
  AGENTS.md               norms for humans and agents, short form (norms.md)
  CLAUDE.md -> AGENTS.md  symlink, one file two names
  README.md               what ikeda is, current state, pointer to docs/ (the install line lives in docs/engineering/onboarding.md)
  LICENSE
  packages/
    ikeda-comms/          src/ test/ package.json
    ikeda-core/           src/ test/ package.json          (src/cli.ts is the ikeda binary)
    ikeda-pi/             src/ test/ extensions/ikeda-pi.ts package.json
    ikeda-client/         src/ test/ extensions/ikeda-client.ts package.json
    ikeda-sandbox/        src/ test/ package.json
    ikeda-review/         src/ src/lenses/ test/ package.json
    ikeda-contracts/      src/ schema/ test/                (directory, no package.json yet)
    ikeda-templates/      roles/ swarms/ README.md          (directory, no package.json yet)
  scripts/                owned check scripts (*.mjs), the doctor wrapper, and their tests (*.test.mjs)
  docs/                   design/ engineering/ plan/ research/ and the index README.md
  examples/               roles/ lenses/ swarms/ cited by the docs
  .github/                PULL_REQUEST_TEMPLATE.md, ISSUE_TEMPLATE/, CODEOWNERS; no workflows/ (ci.md)
  .githooks/              pre-commit, commit-msg, pre-push (activated by npm run setup)
```

## What goes where and why

- `packages/<name>/src/`: the package's source, entry `src/index.ts`; the package's `exports` map points at it because there is no build (`typescript-and-build.md`).
- `packages/<name>/test/`: tests, one subdirectory per layer (`unit/`, `plugin/`, `rpc/`, `policy/`, `srt/`, `model/`) plus `fixtures/`; the vitest project globs select by that subdirectory (`testing.md`).
- `packages/ikeda-pi/extensions/ikeda-pi.ts` and `packages/ikeda-client/extensions/ikeda-client.ts`: the only two files the pi manifest names; each is a thin default export that calls into its package's `src/`. pi loads a package's extension entry points with jiti and requires a default-exported function (`pi-mono packages/coding-agent/src/core/extensions/loader.ts:444-459`).
- No `vendor/` directory anywhere (decision 0011, build from scratch): a module modeled on an external one lives in its package's `src/` like any other, starts with a `// modeled on <repo> <path>@<sha>; written from the spec, no code copied` header, and is listed in `ports.json` (`dependencies-and-pinning.md`).
- `packages/ikeda-review/src/lenses/`: the predefined lens files (under `src/` so the `exports` map, tsc, and biome see them); `packages/ikeda-templates/roles/` and `swarms/`: the predefined role files and swarm modules (`../design/roles-and-swarms.md`).
- `packages/ikeda-contracts/` and `packages/ikeda-templates/`: directories today; each gains a `package.json` and enters `workspaces` only when a consumer outside the suite needs it (`../design/packages.md`).
- `scripts/`: every owned check (`check-import-boundaries.mjs`, `check-pinned-deps.mjs`, `check-audit-allow.mjs`, `check-secrets.mjs`, `check-docs.mjs`, `check-commit-message.mjs`, `check-pi-pin.mjs`, `check-ports.mjs`, `check-changelog.mjs`, `check-doc-touch.mjs`, `check-plan.mjs`, `render-install-line.mjs`) as plain `.mjs` with no dependencies beyond node builtins, so a hook can run one without `npm ci` having finished, plus `doctor.mjs`, the wrapper `npm run doctor` runs around `packages/ikeda-core/src/doctor.ts`, and `release.mjs`; each check has a sibling `*.test.mjs` run by the `unit` project.
- `docs/`: `README.md` is the index and `check-docs.mjs` fails on a markdown file not listed there (`documentation.md`).
- `examples/`: `roles/producer.md`, `lenses/correctness.md`, `swarms/implement.ts`, `swarms/adhoc-review.js`, the files the design docs cite; they are checked by the docs script like any other repo path (`templates.md`).
- `.github/`: `PULL_REQUEST_TEMPLATE.md`, `ISSUE_TEMPLATE/`, and `CODEOWNERS` only (`templates.md`); there is no `workflows/` directory because the repo runs no CI (continuous integration) (`ci.md`), and `.gitleaks.toml` and `audit-allow.json` are root files read by local scripts (`security-scanning.md`).
- `.githooks/`: three zero-dependency shell hooks (`pre-commit`, `commit-msg`, `pre-push`); `npm run setup` points `core.hooksPath` at it (`local-commands-and-doctor.md`).

## Root package.json

```json
{
  "name": "ikeda",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "description": "egg in pi: a swarm and review-plane suite of pi extensions",
  "keywords": ["pi-package"],
  "license": "MIT",
  "engines": { "node": ">=24.0.0 <25" },
  "workspaces": [
    "packages/ikeda-comms",
    "packages/ikeda-core",
    "packages/ikeda-pi",
    "packages/ikeda-client",
    "packages/ikeda-sandbox",
    "packages/ikeda-review"
  ],
  "bin": { "ikeda": "packages/ikeda-core/src/cli.ts" },
  "pi": {
    "extensions": [
      "packages/ikeda-pi/extensions/ikeda-pi.ts",
      "packages/ikeda-client/extensions/ikeda-client.ts"
    ]
  },
  "peerDependencies": {
    "@earendil-works/pi-agent-core": "0.84.1",
    "@earendil-works/pi-ai": "0.84.1",
    "@earendil-works/pi-coding-agent": "0.84.1",
    "@earendil-works/pi-tui": "0.84.1",
    "typebox": "1.3.7"
  },
  "devDependencies": {
    "@biomejs/biome": "2.3.5",
    "@earendil-works/pi-coding-agent": "0.84.1",
    "@types/node": "<exact 24.x>",
    "@vitest/coverage-v8": "<exact 4.x>",
    "typebox": "1.3.7",
    "typescript": "5.9.3",
    "vitest": "<exact 4.x>"
  },
  "scripts": { "...": "see local-commands-and-doctor.md" }
}
```

Notes on the snippet:

- `pi.extensions` lists exactly the two entry files; pi reads the `pi` key of the package root's `package.json` and the `pi-package` keyword marks it (`pi-mono packages/coding-agent/docs/packages.md:118-131`; manifest type at `pi-mono packages/coding-agent/src/core/pi-manifest.ts:3-8`). Consumers filter to one entry with the settings `extensions` filter (`pi-mono packages/coding-agent/docs/packages.md:190-216`).
- `peerDependencies` name the packages pi bundles (`@earendil-works/pi-ai`, `pi-agent-core`, `pi-coding-agent`, `pi-tui`, `typebox`); pi's docs say to declare them as peers because pi loads packages with separate module roots (`pi-mono packages/coding-agent/docs/packages.md:169-188`). pi's docs suggest `"*"`; ikeda pins the exact version because the doctor and the test projects assert it (`dependencies-and-pinning.md`; the `PI_VERSION` constant in `packages/ikeda-core/src/pi-version.ts` is the source and `scripts/check-pi-pin.mjs` keeps every copy equal). The version numbers above are the pi 0.84.1 snapshot's; `typebox 1.3.7` is pi's own pin (`pi-mono packages/coding-agent/package.json:45-66`). `typebox` appears in `devDependencies` as well as `peerDependencies` because `.npmrc` `omit=peer` (needed so a consumer's clone does not fetch a second pi) also applies to a developer's `npm ci`, and the tests import typebox at runtime (`dependencies-and-pinning.md`).
- `bin.ikeda` points at a `.ts` file; node 24 runs it directly (`typescript-and-build.md`). The file starts with `#!/usr/bin/env node`.
- The version placeholders written as `<exact ...>` are resolved to exact numbers in milestone 0; every entry is exact-pinned by `save-exact` and checked by `scripts/check-pinned-deps.mjs`.
- No `dependencies` at the root: runtime dependencies belong to the package that uses them.

## Per-package package.json

```json
{
  "name": "@ikeda/ikeda-review",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "peerDependencies": { "typebox": "1.3.7" },
  "dependencies": { "@ikeda/ikeda-comms": "0.1.0" }
}
```

- `exports` maps to source; there is no `main`, no `types`, no `dist`.
- `dependencies` on sibling packages use the workspace's exact version, which npm links from the workspace during `npm install` (no `workspace:` protocol, npm does not read it); `scripts/check-import-boundaries.mjs` compares this map against the allowed-edges table (`lint-and-format.md`).
- No `scripts` at all in a package `package.json` today, and never `prepare` or `postinstall` (below).
- The `@ikeda/` scope is internal; nothing is published (decision 0002).

## Why npm workspaces

pi installs a git package by cloning it and running `npm install` inside the clone when a `package.json` exists (`pi-mono packages/coding-agent/src/core/package-manager.ts:1805-1830`), so the tool that installs ikeda for every consumer is npm. Using npm for development too means one lockfile format (`package-lock.json`, which npm reads on install), one resolution algorithm, and no `workspace:` protocol that npm cannot read. pnpm's strict `node_modules` would catch phantom imports; `check-import-boundaries.mjs` covers that instead by comparing declared dependencies with actual imports. Tiebreaker: pi-mono is npm workspaces too (`pi-mono package.json:5-12`).

## Delivery hygiene rules the layout carries

- No lifecycle scripts (`prepare`, `postinstall`, `preinstall`, `prepublish`) in any `package.json`: pi runs `npm install` without `--ignore-scripts` when it installs a git package (`pi-mono packages/coding-agent/src/core/package-manager.ts:1805-1830`), so a lifecycle script would execute inside every consumer's pi. `npm run check:lifecycle` fails on one.
- The pi manifest names files, not globs, so a consumer's `extensions` filter and the executor's `-e` path are stable strings; `PACKAGE_EXTENSIONS` in `packages/ikeda-core/src/package-source.ts` carries the same two paths and a test keeps them equal to the manifest (`versioning-and-release.md`).
- `.npmrc` sets `engine-strict=true` so a node outside `>=24.0.0 <25` fails `npm ci` early; `omit=peer` so pi's `npm install --omit=dev` in a consumer's clone does not fetch the pi peers a second time (`dependencies-and-pinning.md`); `audit=false` because audit runs as its own script, `check:audit` (`security-scanning.md`); `fund=false` for quiet output.

## Where run dirs and worktrees live

Neither is inside the repo. Run dirs live under `~/.ikeda/runs/<run-id>/` (configurable, never inside a checkout), and worktrees live next to the checkout under `<checkout>/../<repo>-ikeda-worktrees/<run-id>/<slice>/` (`../design/architecture.md`, "Run dir layout"). The repo's `.gitignore` therefore lists only `node_modules/`, `coverage/`, and `.vitest/`; nothing ikeda writes at run time needs ignoring here.

## What is not in the tree

- No `dist/`, no `build` script, no bundler config, no build-only tsconfig: source runs as is (`typescript-and-build.md`; decision 0002 defers publishing).
- No per-package `tsconfig.json`, `biome.json`, or `vitest.config.ts`: one of each at the root.
- No `.husky/`, no `lefthook.yml`: hooks are files in `.githooks/`.
- No `.github/workflows/`, no `renovate.json`, no `dependabot.yml`: the repo runs no CI and no bot; validation is the local chain, the hooks, and the PR (pull request) body (`ci.md`); dependency bumps are human PRs found by `npm outdated` (`dependencies-and-pinning.md`).
- No pnpm workspace file, pnpm or yarn lockfile, or `.tool-versions`: npm and `.node-version` only.
- No `docs/` under a package: every doc lives under the root `docs/` and is indexed by `docs/README.md`.
- No `src/` at the root: the CLI is a package file (`packages/ikeda-core/src/cli.ts`).

## Discrepancies

- The 2026-08-17 draft's tree had `renovate.json` at the root, `.github/workflows/ci.yml` and `model-e2e.yml`, `.github/audit-allow.json`, and `scripts/check-actions-pinned.mjs`; the no-CI decision of 2026-08-18 (`ci.md`) removes the workflows, renovate, and the actions script, moves `audit-allow.json` to the root, and adds `scripts/check-secrets.mjs` and `.githooks/pre-push`.
