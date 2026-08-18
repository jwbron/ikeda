---
title: "engineering docs"
status: engineering spec, 2026-08-17; citation conventions in ../README.md
---

# Engineering docs

How the ikeda repo is built and kept healthy: layout, language, lint, tests, CI, local commands, dependencies, releases, security, docs, norms, onboarding, templates. Every choice was weighed on maintenance status, documentation, ecosystem, and ergonomics; "matches pi-mono" or "matches egg" appears only as a tiebreaker and is labeled as such where it applied. The design docs these serve are under `../design/`; the plan that turns them into slices is under `../plan/`.

## The docs

- `repo-layout.md`: the tree, root and per-package `package.json` snippets with the pi manifest, npm workspaces and the delivery argument, where run dirs and worktrees live, what is not in the tree.
- `typescript-and-build.md`: the one `tsconfig.json` with a reason per option, the no-build model (node 24 type stripping, jiti inside pi, vitest), the erasable-syntax constraints, `tsc --noEmit` as the gate, `exports` to source, what happens if compiled output is ever needed.
- `lint-and-format.md`: `biome.json`, the biome versus eslint-plus-prettier decision, the import-boundary table with the biome overrides and `scripts/check-import-boundaries.mjs`, the prose and commit-message checkers, `npm run fix`.
- `testing.md`: the six vitest projects (`unit`, `plugin`, `rpc`, `policy`, `srt`, `model`) with what belongs, how each runs, what it needs, when it skips, a skeleton per layer, fixtures, determinism, coverage, naming, tests modeled on external ones.
- `ci.md`: `ci.yml` in full (`check`, `gitleaks`, `changes`, `srt-smoke`), `model-e2e.yml`, `renovate.json`, private-repo minutes, the macos gap, what green means, required checks, CI equals `npm run check`.
- `local-commands-and-doctor.md`: the root `scripts` block, `npm run setup`, the doctor's checks table and exit codes and JSON output, the two hooks in `.githooks/`, hooks never run inside a consumer's pi install.
- `dependencies-and-pinning.md`: exact pins everywhere including actions, the pi peer pin and `PI_VERSION`, ports with `ports.json` (decision 0011, build from scratch), renovate, audit.
- `versioning-and-release.md`: one lockstep version, `npm run release`, keep-a-changelog with `Unreleased`, annotated tags, the pi package pin discipline (`PACKAGE_SOURCE`, `PACKAGE_PIN`, the generated install line).
- `security-scanning.md`: `npm audit --omit=dev`, gitleaks, dependency graph, action pinning, `npm ci --ignore-scripts`, the security policy note.
- `documentation.md`: `docs/README.md` as the index, `check-docs.mjs`, the doc-touch norm and `check-doc-touch.mjs`, ADRs, the changelog.
- `norms.md`: conventions for humans and agents; `AGENTS.md` at the root is the short form and `CLAUDE.md` is a symlink to it.
- `onboarding.md`: from clone to first `/review`, with the install line generated from the pin constant.
- `templates.md`: PR and issue templates, `CODEOWNERS`, the example role, lens, and swarm files under `examples/`.

## Reading order

- A first-time contributor: `onboarding.md`, then `local-commands-and-doctor.md`, then `norms.md`; the rest as a reference when a check fails.
- An implementer of milestone 0 (the repo scaffold): `repo-layout.md`, `typescript-and-build.md`, `lint-and-format.md`, `testing.md`, `ci.md`, `local-commands-and-doctor.md`, `dependencies-and-pinning.md`, in that order; each names the files it expects to exist.
- A reviewer of a PR that touches `scripts/`, `.github/`, or `.githooks/`: the matching doc here, per the ownership table in `../design/packages.md`.
- An agent working in the repo: `AGENTS.md` at the root is the short form; it links here.

## Conventions shared by every engineering doc

- Frontmatter `status: engineering spec, 2026-08-17`, a one-paragraph opener naming what the doc covers, a `## Discrepancies` section last (with "None found." when there is none), so the PR body can collect them.
- Citations as `<repo> <path>:<line>` per `../README.md`; a claim that could not be checked against source is prefixed "unverified:".
- Snippets are illustrative unless the doc says a file must match byte for byte (the `scripts` block, `biome.json`, `tsconfig.json`, and `ci.yml` are the intended contents; the test skeletons are shapes).
- Every doc names the npm script that enforces what it specifies; a rule with no script is stated as a norm in `norms.md`, not here.

## Open until milestone 0

Items the docs mark as confirmed or decided when the scaffold lands, collected so the milestone can close them:

- The exact option shape of biome's `style/noRestrictedImports` for the per-directory overrides (`lint-and-format.md`; read from biome 2.3.5's schema, confirmed against a running biome).
- Whether biome's `recommended` set already carries `useImportType`, `useNodejsImportProtocol`, `noUnusedImports`, and `noUnusedVariables` at error level (`lint-and-format.md`).
- How the faux model reaches `createAgentSession` in the plugin harness: a `models.json` in a temp `agentDir`, or a `modelRuntime` built from an in-memory registry (`testing.md`).
- How the policy probe reads the loaded extension list from inside a child (`testing.md`).
- Whether the `rpc` and `policy` projects are cheap enough on the runner to move from `check:all` into `check` (`ci.md`).
- Whether typescript 7.x (the native compiler, `latest` since 2026-07-08) checks the scaffold identically to the pinned 5.9.3, evaluated in S-1 (`typescript-and-build.md`).
- Whether an environment-scoped secret is available on the repo's github plan for `model-e2e.yml` (`ci.md`).
- The exact versions behind every `<exact ...>` placeholder in the root `package.json` snippet (`repo-layout.md`).
- The 40-hex SHAs behind every `0000...` placeholder in the workflows (`ci.md`).

## Choices at a glance

| area | choice | one-line reason | tiebreaker |
| --- | --- | --- | --- |
| runtime | node 24, `engines >=24.0.0 <25`, `.node-version` `24` | native `.ts` execution by type stripping means no build for the CLI, the extensions, or the tests; pi needs `>=22.19` and 24 satisfies both | none |
| language | typescript 5.9.x exact, `strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `NodeNext`, `.ts` import specifiers | one source form runs under node, jiti inside pi, and vitest with zero build; pi loads `.ts` entry points directly | none |
| typecheck | `tsc --noEmit` is the gate at typescript 5.9.3 for milestone 0; `tsgo` optional locally | typescript 7.0.2 (native compiler) is `latest` since 2026-07-08, but the no-emit setup needs nothing from 7 and a rewritten checker is a pin bump to make against real code; S-1 evaluates 7.x | 5.9.3 matches pi-mono |
| build | none; no `dist/`, no `build` script until an npm publish exists | nothing consumes compiled output; `emitDeclarationOnly` plus stripping is the first option if that changes, a bundler is not | none |
| package manager | npm workspaces, committed `package-lock.json`, `.npmrc` with `save-exact`, `engine-strict`, `fund=false`, `audit=false` | pi installs the git package with `npm install`, so developing with npm means one lockfile format and one resolver; the boundaries script covers phantom imports pnpm would have caught | matches pi-mono |
| layout | `packages/` with seven entries (two are directories without `package.json`), `src/`, `test/`, `extensions/` per package (no `vendor/`); owned checks in `scripts/`; `docs/`, `examples/`, `.github/`, `.githooks/` | one root config of each kind, one manifest, two extension entry files, checks as plain `.mjs` a hook can run before install | none |
| lifecycle scripts | none in any `package.json`, checked | pi runs `npm install` without `--ignore-scripts` inside every consumer's clone; the install must be inert | none |
| format and lint | biome 2.x exact, `recommended` plus `useConst` and `noExplicitAny` at error, tabs, width 120, `--error-on-warnings` | one tool, one config, no plugin graph, fast enough per commit, well documented; the rules ikeda cares most about are repo-specific and live in owned scripts anyway | tabs and width match pi-mono |
| import boundaries | biome `noRestrictedImports` overrides per directory (coarse) plus `scripts/check-import-boundaries.mjs` (exact, the gate) | the editor sees the coarse rule; the script sees types-only edges, cross-root relative paths, pi internals, and the declared dependency graph | none |
| prose and commits | `scripts/check-docs.mjs`, `scripts/check-commit-message.mjs` | the style rules are the repo's own; a script is the only tool that enforces them | none |
| tests | vitest 4.x exact, six projects by layer, `@vitest/coverage-v8` | one reporter, one watch mode, one coverage tool; `projects` gives per-layer settings; tests modeled on the actions ones read the same way | matches pi-mono and the actions reviewer |
| coverage | reported in milestone 0; 80 percent floor on `unit` and `plugin` at v0 | a floor before there is code to cover measures nothing | none |
| CI | github actions, `ci.yml` with `check` on `ubuntu-24.04`, a `gitleaks` job, and a path-filtered `srt-smoke`; `model-e2e.yml` manual with one secret; actions pinned by SHA; renovate | one full job plus the secret scan per PR on a private repo's minutes; the sandbox job runs when sandbox-relevant paths change; no secret reachable from a PR | none |
| macos | no CI job in v0; documented gap, added at v0.5 or when a host exists | no host to develop against and 10x runner cost; srt uses a different mechanism there | none |
| local commands | npm scripts; `npm run check` equals CI's `check` job; `check:all` adds `rpc`, `policy`, `srt` | one script, no drift between local and remote | matches egg and actionable-plans (Makefile as the single entry point) |
| doctor | `packages/ikeda-core/src/doctor.ts` shared by `npm run doctor` (through the `scripts/doctor.mjs` wrapper) and `ikeda doctor` | one checks table for setup, CI's srt job, and the CLI | none |
| hooks | zero-dependency `.githooks/` activated by `core.hooksPath` from `npm run setup` | husky and lefthook install through `prepare`, which would run inside every consumer's pi install; three short scripts need no tool | against pi-mono's husky, by the lifecycle rule |
| pinning | every dependency and action exact, `check-pinned-deps.mjs` and `check-actions-pinned.mjs`; peers on pi pinned exact too | the doctor and CI assert one pi version; renovate keeps pins current, weekly, grouped, no automerge | modeled on pi-mono's script |
| ports | no `vendor/`; a module modeled on an external one carries a `// modeled on <repo> <path>@<sha>; written from the spec, no code copied` header and an entry in `ports.json`, checked by `check-ports.mjs` | decision 0011 chose build from scratch: provenance per module without copying any code, and a citation bump has a mechanical list | none |
| versioning | one lockstep version, `npm run release -- <bump>`, keep-a-changelog with `Unreleased`, annotated `vX.Y.Z` tags, no changesets | one package and one version leave changesets nothing to coordinate; consumers pin by commit anyway | none |
| pi package pin | `PACKAGE_SOURCE`, `PACKAGE_PIN`, `PACKAGE_EXTENSIONS` constants; a casing test; the install line generated | agent-settings' discipline, applied once | modeled on agent-settings |
| security | `npm audit --omit=dev` (high or critical fails), gitleaks, dependency graph, SHA pins, `npm ci --ignore-scripts`, `security.md`; no CodeQL until public or on an org plan | the checks a private repo can run for free; CodeQL is not among them | none |
| docs | `docs/README.md` index enforced, doc-touch norm with `no-doc-change` label, ADRs, changelog | a doc that is not indexed is not found; a code change without its doc is a doc bug | none |
| norms | `norms.md` plus `AGENTS.md`, `CLAUDE.md` a symlink | one file, two names, one source of truth for humans and agents | matches actionable-plans |
| templates | PR template, three issue templates, `CODEOWNERS`, `examples/` files | the checklist the checks cannot enforce, and the example files the docs cite | none |

## Scripts and the docs that specify them

| script | npm script | specified in |
| --- | --- | --- |
| `scripts/check-import-boundaries.mjs` | `check:boundaries` | `lint-and-format.md` |
| `scripts/check-docs.mjs` | `check:docs` | `lint-and-format.md`, `documentation.md` |
| `scripts/check-commit-message.mjs` | `check:commits`, `.githooks/commit-msg` | `lint-and-format.md` |
| `scripts/check-pinned-deps.mjs` | `check:pinned`, `check:lifecycle` | `dependencies-and-pinning.md` |
| `scripts/check-actions-pinned.mjs` | `check:pinned` | `security-scanning.md` |
| `scripts/check-audit-allow.mjs` | none (the audit step in `ci.yml`) | `security-scanning.md` |
| `scripts/check-plan.mjs` | `check:plan` | `local-commands-and-doctor.md`, `../plan/README.md` |
| `scripts/check-pi-pin.mjs` | `check:pi-pin` | `dependencies-and-pinning.md` |
| `scripts/check-ports.mjs` | `check:ports` | `dependencies-and-pinning.md` |
| `scripts/check-changelog.mjs` | `check:changelog` | `versioning-and-release.md` |
| `scripts/check-doc-touch.mjs` | `check:doc-touch` | `documentation.md` |
| `scripts/render-install-line.mjs` | run by `check:pi-pin` and `release` | `versioning-and-release.md`, `onboarding.md` |
| `scripts/release.mjs` | `release` | `versioning-and-release.md` |
| `packages/ikeda-core/src/doctor.ts` with `scripts/doctor.mjs` as the wrapper | `doctor` | `local-commands-and-doctor.md` |
| `.githooks/pre-commit`, `.githooks/commit-msg` | `setup` | `local-commands-and-doctor.md` |
| `.github/workflows/ci.yml`, `.github/workflows/model-e2e.yml`, `renovate.json` (root), `.gitleaks.toml` (root) | none (CI) | `ci.md`, `security-scanning.md`, `dependencies-and-pinning.md` |

## Discrepancies

None found.
