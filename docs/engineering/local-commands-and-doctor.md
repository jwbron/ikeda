---
title: "local commands and doctor"
status: engineering spec, 2026-08-18; citation conventions in ../README.md
---

# Local commands and doctor

Every command a person or an agent runs in the repo is an npm script in the root `package.json`; `npm run check` and `npm run check:all` are the whole validation gate, because the repo runs no CI (continuous integration) and nothing runs anywhere but a developer's machine (`ci.md`); `npm run setup` takes a fresh clone to a working tree with hooks; the doctor proves the machine can run ikeda. This doc is the scripts block, what each script does, the setup flow, the doctor spec, the three hooks, and the rule that hooks never run inside a consumer's pi install. The checks themselves are specified in `lint-and-format.md`, `testing.md`, `dependencies-and-pinning.md`, `versioning-and-release.md`, and `documentation.md`.

## The scripts block

```json
{
  "scripts": {
    "setup": "npm ci && git config core.hooksPath .githooks && npm run doctor",
    "check": "npm run check:lint && npm run check:ts && npm run check:boundaries && npm run check:pinned && npm run check:lifecycle && npm run check:docs && npm run check:pi-pin && npm run check:ports && vitest run --project unit --project plugin",
    "check:all": "npm run check && npm run check:audit && npm run check:secrets && vitest run --project rpc --project policy --project srt",
    "check:audit": "npm audit --omit=dev --audit-level=high && npm audit signatures --omit=dev && node scripts/check-audit-allow.mjs",
    "check:secrets": "node scripts/check-secrets.mjs --base main",
    "check:pr": "npm run check:changelog && npm run check:doc-touch && npm run check:commits",
    "check:ts": "tsc --noEmit -p tsconfig.json",
    "check:lint": "biome check --error-on-warnings .",
    "check:boundaries": "node scripts/check-import-boundaries.mjs",
    "check:pinned": "node scripts/check-pinned-deps.mjs",
    "check:lifecycle": "node scripts/check-pinned-deps.mjs --only lifecycle",
    "check:docs": "node scripts/check-docs.mjs",
    "check:pi-pin": "node scripts/check-pi-pin.mjs",
    "check:ports": "node scripts/check-ports.mjs",
    "check:changelog": "node scripts/check-changelog.mjs --base main",
    "check:doc-touch": "node scripts/check-doc-touch.mjs --base main",
    "check:commits": "git log --format=%B%x1e main..HEAD | node scripts/check-commit-message.mjs --stdin",
    "check:plan": "node scripts/check-plan.mjs",
    "test": "vitest run --project unit --project plugin",
    "test:unit": "vitest run --project unit",
    "test:plugin": "vitest run --project plugin",
    "test:rpc": "vitest run --project rpc",
    "test:policy": "vitest run --project policy",
    "test:srt": "vitest run --project srt",
    "test:model": "vitest run --project model",
    "test:watch": "vitest --project unit --project plugin",
    "coverage": "vitest run --project unit --project plugin --coverage",
    "fix": "biome check --write --error-on-warnings .",
    "doctor": "node scripts/doctor.mjs",
    "release": "node scripts/release.mjs",
    "review": "echo 'ikeda review lands with the review plane (v0); use pi and /review' && exit 1"
  }
}
```

## What each script does

- `setup`: `npm ci` (from the committed lockfile, no resolution), `git config core.hooksPath .githooks` (activates the hooks for this clone only), then `npm run doctor`. Idempotent; run it after pulling a lockfile change too.
- `check`: the offline gate, in the order a failure is cheapest to read: format and lint, typecheck, import boundaries, pinning, lifecycle scripts, docs, pi pin, ports, then the in-process tests (`unit` and `plugin`). Each step is its own script so a person can run one. `check` runs everything to the first failure; to see every failure at once run the steps individually.
- `check:all`: `check`, then `check:audit` and `check:secrets` (below), then the process-spawning layers `rpc`, `policy`, and `srt` (`testing.md`); the pre-PR command whose tail every PR (pull request) body pastes (`norms.md`, `templates.md`), the pre-merge command for a pi or srt bump, and the one an agent runs before proposing a change under `packages/ikeda-sandbox/`, `packages/ikeda-core/src/spawn/`, ikeda-comms' service, or an extension.
- `check:audit`: `npm audit --omit=dev --audit-level=high` (high or critical in the runtime tree fails), `npm audit signatures --omit=dev` (registry signatures and provenance attestations verify), then `scripts/check-audit-allow.mjs` (an expired allow in `audit-allow.json` at the repo root fails); needs the registry, so it lives in `check:all` (`security-scanning.md`).
- `check:secrets`: `scripts/check-secrets.mjs --base main` runs the gitleaks CLI (command-line interface) with `.gitleaks.toml` over `main..HEAD` (`gitleaks git --config .gitleaks.toml --log-opts "main..HEAD" --no-banner --redact`; unverified: the `git` subcommand and flags against the gitleaks version milestone 0 documents) and fails on a hit or on a missing binary, printing the install hint (`dnf install gitleaks`, `brew install gitleaks`, or the release binary); a branch not off `main` passes `--base <ref>` after `--`, and `--head <ref>` (default `HEAD`) is what the `pre-push` hook uses (`security-scanning.md`).
- `check:pr`: the three checks that need the branch's base, run against `main` (below); the third command of the pre-PR routine after `check:all` and, from v0, `ikeda review`.
- `check:ts`, `check:lint`, `check:boundaries`: `typescript-and-build.md`, `lint-and-format.md`.
- `check:pinned`: `check-pinned-deps.mjs` (every dependency exact, every git dependency at a 40-hex commit, no lifecycle scripts; `dependencies-and-pinning.md`); `check:lifecycle` is the same script restricted to the lifecycle rule so the hook can run just that part. There are no workflows, so there is no action-pinning script.
- `check:docs`: prose rules, dead links, missing file references, index coverage (`lint-and-format.md`, `documentation.md`).
- `check:pi-pin`: every `peerDependencies` entry for a pi package, the root devDependency used for tests, and the version stated in `dependencies-and-pinning.md` agree with `PI_VERSION` in `packages/ikeda-core/src/pi-version.ts`.
- `check:ports`: every module whose first line is a `// modeled on` header has a matching entry in `ports.json` and every entry names an existing file with a matching header (`dependencies-and-pinning.md`).
- `check:changelog`, `check:doc-touch`, `check:commits`: the branch-context checks, comparing `main..HEAD`; a branch that is not off `main` passes `--base <ref>` after `--`. `check:changelog` and `check:doc-touch` accept `--waive <reason>`, which prints `waived: <reason>` and exits 0; the author applies the matching github label (`no-changelog`, `no-doc-change`) so the reviewer sees the waiver in the PR list, and the pasted output shows the reason (`documentation.md`, `versioning-and-release.md`). Nothing reads an event payload; there is none. `check:commits` uses `--format=%B%x1e` so each body ends in a record separator (U+001E) that `check-commit-message.mjs --stdin` splits on; plain `%B` runs the bodies together with nothing between them.
- `check:plan`: `scripts/check-plan.mjs` runs the actionable-plans lint, validate, and parse commands over `docs/plan/ikeda-plan.md` when that CLI is on `PATH` and fails if the parsed contract differs from the committed `docs/plan/ikeda-plan.contract.json`; when the CLI is absent it prints one skip line and exits 0. It is not part of `check` until the tooling is a pinned dependency a fresh clone gets from `npm ci` (`docs/plan/README.md`).
- `test`, `test:<layer>`, `test:watch`, `coverage`: `testing.md`. `test:srt` and `test:model` skip themselves when their prerequisites are missing and say why; `test:model` runs against the developer's openrouter key on `openrouter/deepseek/deepseek-v4-flash-0731` and is never part of `check` or `check:all`.
- `fix`: biome's formatter and safe fixes (`lint-and-format.md`).
- `doctor`: below.
- `release`: `versioning-and-release.md` (`npm run release -- patch|minor|major`).
- `review`: a placeholder that fails with a pointer until the review plane exists; when it does, `ikeda review` (the CLI) is the entry and this script forwards to it, and running it before every PR is required (`ci.md`, "ikeda as the validator"). Listed now so the PR template's "`ikeda review` summary" heading has a stable name (`templates.md`).

## The doctor

One module, `packages/ikeda-core/src/doctor.ts`, exports `runDoctor(options): Promise<DoctorReport>` and the report printer; `scripts/doctor.mjs` is the thin wrapper `npm run doctor` runs (it imports the module, prints the report, and exits with its code), and `ikeda doctor` (the CLI subcommand in `packages/ikeda-core/src/cli.ts`) calls the same function. Milestone 0 ships the module, the wrapper, and the npm script; the CLI subcommand arrives with the CLI. Prerequisite detection is shared with the test harness's `hasPi()` and `hasSrt()` (`testing.md`).

Checks, in order:

| check | how detected | expected | fix hint printed |
| --- | --- | --- | --- |
| node | `process.version` | `24.x` (`>=24.0.0 <25`) | install node 24 (`.node-version`); `engine-strict` refuses others at `npm ci` |
| npm | `npm --version` | major 10 or 11 | `npm install -g npm@11` |
| git | `git --version` | `>=2.40` | upgrade git (worktree and `--porcelain=v2` behavior the executor relies on) |
| rg | `rg --version` | present | `apt-get install ripgrep` or `brew install ripgrep` (srt uses it for deny-path detection, `srt readme` lines 437-440) |
| bwrap (linux) | `bwrap --version` | present | `apt-get install bubblewrap` (`srt readme` lines 429-432) |
| socat (linux) | `socat -V` | present | `apt-get install socat` (`srt readme` lines 433-436) |
| gitleaks | `gitleaks version` | present (`check:secrets` and the `pre-push` hook need it) | `dnf install gitleaks`, `brew install gitleaks`, or the release binary on `PATH` |
| userns (linux) | read `/proc/sys/kernel/apparmor_restrict_unprivileged_userns` if it exists | `0` or absent | `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` (`srt readme`, "Ubuntu 24.04+ note") |
| sandbox-exec (macos) | `which sandbox-exec` | present | part of macos; failure means an unsupported host |
| srt | `IKEDA_SRT_BIN` if set, else `node_modules/.bin/srt`, must exist; the version is `version` from `node_modules/@anthropic-ai/sandbox-runtime/package.json` (never `srt --version`, which prints `process.env.npm_package_version || '1.0.0'`, `srt dist/cli.js:39` in 0.0.49) | equals the pinned `@anthropic-ai/sandbox-runtime` version in `packages/ikeda-sandbox/package.json` | `npm ci` |
| pi binary | `IKEDA_PI_BIN` if set, else `node_modules/.bin/pi`; must exist and be executable | resolves | `npm ci`, or set `IKEDA_PI_BIN` to the pi you mean (decision 0001: an explicit binary, never `PATH`) |
| pi version | `<pi-bin> --version` | equals `PI_VERSION` (`packages/ikeda-core/src/pi-version.ts`) | `npm ci` after a pin bump, or point `IKEDA_PI_BIN` at the right install |
| pi config dir | `PI_CODING_AGENT_DIR` if set, else `~/.pi/agent` | readable; reported, not required | informational: the parent's config dir; children never use it (`../design/architecture.md`) |
| hooks | `git config core.hooksPath` | `.githooks` | `npm run setup` (only inside a checkout of this repo; see below) |

Output: one line per check, `ok <check>: <value>` or `fail <check>: <value>; expected <expected>; fix: <hint>`; a final line `doctor: N ok, M failed`. `--json` prints `{ "checks": [{ "name", "ok", "value", "expected", "fix" }], "ok": boolean }` and nothing else, for the setup wizard and for scripts. Exit codes: `0` every check ok, `1` at least one failed, `2` the doctor itself could not run (bad flag, unreadable package.json). The `hooks` check is informational (never fails) when the working directory is not a checkout of ikeda, so `ikeda doctor` from a consumer's project reports pass on prerequisites without demanding hooks.

Platform: on linux the `bwrap`, `socat`, and `userns` rows run and `sandbox-exec` is skipped; on macos the reverse; on any other platform the sandbox rows fail with "unsupported host". A failure in a sandbox row is a failure (ikeda does not run children unsandboxed, `../design/sandbox-and-brokers.md`).

## Hooks

`.githooks/pre-commit`:

```sh
#!/bin/sh
# ikeda pre-commit: format and lint staged files, check staged docs, check import boundaries when a .ts file is staged.
set -eu
staged=$(git diff --cached --name-only --diff-filter=ACMR)
[ -z "$staged" ] && exit 0
code=$(printf '%s\n' "$staged" | grep -E '\.(ts|mts|js|mjs|json)$' || true)
docs=$(printf '%s\n' "$staged" | grep -E '\.md$' || true)
if [ -n "$code" ]; then printf '%s\n' "$code" | xargs npx biome check --error-on-warnings --no-errors-on-unmatched; fi
if [ -n "$docs" ]; then node scripts/check-docs.mjs; fi
if printf '%s\n' "$staged" | grep -Eq '\.(ts|mts)$|package\.json$'; then node scripts/check-import-boundaries.mjs; fi
```

`.githooks/commit-msg`:

```sh
#!/bin/sh
# ikeda commit-msg: no em dash, no attribution trailers, subject 72 chars or less.
set -eu
exec node scripts/check-commit-message.mjs "$1"
```

`.githooks/pre-push`:

```sh
#!/bin/sh
# ikeda pre-push: gitleaks over every range being pushed.
set -eu
while read -r local_ref local_sha remote_ref remote_sha; do
  [ "$local_sha" = "0000000000000000000000000000000000000000" ] && continue
  if [ "$remote_sha" = "0000000000000000000000000000000000000000" ]; then base=main; else base="$remote_sha"; fi
  node scripts/check-secrets.mjs --base "$base" --head "$local_sha"
done
```

- All three files are executable and tracked; `npm run setup` sets `core.hooksPath` to `.githooks` so git runs them; nothing else is installed. Reason: husky and lefthook are fine tools, but each hooks itself in through a `prepare` script, and a `prepare` script would run inside every consumer's pi install (`repo-layout.md`, "Delivery hygiene rules"); the hooks are three short scripts, so the tools would add a dependency for no work. Tiebreaker against pi-mono's husky (`pi-mono package.json:49,57`, `"prepare": "husky"` and `husky 9.1.7`; `pi-mono .husky/pre-commit:13` runs the full `npm run check`): the lifecycle rule.
- The pre-commit hook checks staged files only, so it stays under a few seconds; the boundaries script runs whole (it is fast) whenever a `.ts` or a `package.json` is staged; `check-docs.mjs` runs whole because index coverage and dead links are repo-wide properties.
- The pre-push hook reads the ref lines git gives it on stdin and runs `check-secrets.mjs` over each range (a new branch is scanned from `main`); it needs gitleaks on `PATH` and fails, not skips, without it.
- Bypass is `git commit --no-verify` or `git push --no-verify`; there is no CI to catch a bypass, so the norm is that the PR body pastes the `check:all` tail, and a PR without it is not reviewed (`norms.md`).

## Hooks never run inside a consumer's pi install

When pi installs ikeda as a git package it clones the repo under `~/.pi/agent/git/github.com/jwbron/ikeda` (or `.pi/git/...` for a project install) and runs `npm install` there (`pi-mono packages/coding-agent/docs/packages.md:92`; `pi-mono packages/coding-agent/src/core/package-manager.ts:1805-1830`). That clone must stay inert: no `prepare`, no `postinstall`, nothing that sets `core.hooksPath`, nothing that reads or writes the consumer's git config. `npm run setup` is a developer command that a person types inside their own checkout; it is not a lifecycle script and pi never invokes it. `check:lifecycle` fails any `package.json` that would break this, and the doctor's `hooks` row is informational outside a checkout for the same reason.

## Discrepancies

- The first draft of the check chain had `npm run check` running `biome check --error-on-warnings .` first and `vitest run --project unit --project plugin` last with `check:boundaries`, `check:pinned`, `check:lifecycle`, `check:docs`, `check:pi-pin` between; this doc adds `check:ports` to that chain (the dependencies section of the same file defines `scripts/check-ports.mjs` and the chain must run it somewhere) and gives the lifecycle rule to `check-pinned-deps.mjs --only lifecycle` rather than a second script, since one script owns the package.json rules.
- The 2026-08-17 draft had `check:pinned` run `check-actions-pinned.mjs` too, and the audit, the secret scan, and the PR-context checks as CI steps reading an event payload; the no-CI decision of 2026-08-18 (`ci.md`) makes them `check:audit`, `check:secrets`, and `check:pr` with `--waive` flags, adds the `pre-push` hook, and drops the actions script.
