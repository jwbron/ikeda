---
title: "ci"
status: engineering spec, 2026-08-17; citation conventions in ../README.md
---

# CI

github actions on a private repo: one workflow `ci.yml` whose `check` job runs `npm run check` (the same script a person runs) plus the audit and the PR-context checks, a `gitleaks` job, an `srt-smoke` job gated by a path filter, and a manual `model-e2e.yml` that is the only workflow with a repository secret. Every third-party action is pinned by full commit SHA with a version comment; renovate keeps the pins current. This doc is the workflows in full, the private-repo minute considerations, the macos gap, what a green PR means, and the required checks. Local equivalents are in `local-commands-and-doctor.md`; the security steps are specified in `security-scanning.md`.

## .github/workflows/ci.yml

```yaml
name: ci

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

permissions: read-all

concurrency:
  group: ci-${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  check:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000 # vX.Y.Z
        with:
          fetch-depth: 0
      - uses: actions/setup-node@0000000000000000000000000000000000000000 # vX.Y.Z
        with:
          node-version-file: .node-version
          cache: npm
      - run: npm ci --ignore-scripts
      - run: npm run check
      - name: audit runtime dependencies
        run: |
          npm audit --omit=dev --audit-level=high
          npm audit signatures --omit=dev
          node scripts/check-audit-allow.mjs
      - name: pr-context checks
        if: github.event_name == 'pull_request'
        env:
          GITHUB_EVENT_PATH: ${{ github.event_path }}
        run: |
          node scripts/check-changelog.mjs --base origin/${{ github.base_ref }} --event "$GITHUB_EVENT_PATH"
          node scripts/check-doc-touch.mjs --base origin/${{ github.base_ref }} --event "$GITHUB_EVENT_PATH" >> "$GITHUB_STEP_SUMMARY"
          git log --format=%B%x1e origin/${{ github.base_ref }}..HEAD | node scripts/check-commit-message.mjs --stdin

  gitleaks:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000 # vX.Y.Z
        with:
          fetch-depth: 0
      - uses: gitleaks/gitleaks-action@0000000000000000000000000000000000000000 # vX.Y.Z
        env:
          GITLEAKS_CONFIG: .gitleaks.toml
          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          GITLEAKS_ENABLE_COMMENTS: "false"

  changes:
    runs-on: ubuntu-24.04
    outputs:
      srt: ${{ steps.filter.outputs.srt }}
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000 # vX.Y.Z
        with:
          fetch-depth: 0
      - id: filter
        run: |
          if [ "${{ github.event_name }}" = "push" ]; then echo "srt=true" >> "$GITHUB_OUTPUT"; exit 0; fi
          if git diff --name-only "origin/${{ github.base_ref }}...HEAD" | grep -Eq '^(packages/ikeda-sandbox/|scripts/|\.github/)'; then
            echo "srt=true" >> "$GITHUB_OUTPUT"
          else
            echo "srt=false" >> "$GITHUB_OUTPUT"
          fi

  srt-smoke:
    needs: changes
    if: needs.changes.outputs.srt == 'true'
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000 # vX.Y.Z
      - uses: actions/setup-node@0000000000000000000000000000000000000000 # vX.Y.Z
        with:
          node-version-file: .node-version
          cache: npm
      - name: install sandbox prerequisites
        run: |
          sudo apt-get update
          sudo apt-get install -y bubblewrap socat ripgrep
      - name: allow capability-bearing user namespaces (ubuntu 24.04)
        run: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
      - run: npm ci --ignore-scripts
      - run: npm run doctor
      - run: npm run test:srt
```

Notes:

- The `0000...` SHAs and `# vX.Y.Z` comments are placeholders; milestone 0 fills each with the full 40-hex commit of the release it pins and the tag in the comment, the shape pi-mono uses (`pi-mono .github/workflows/ci.yml:18,21`). `scripts/check-actions-pinned.mjs` (run by `check:pinned`) fails a `uses:` that is not a 40-hex SHA with a version comment (`security-scanning.md`).
- `check` runs on `ubuntu-24.04` (not `ubuntu-latest`) so the image is a known quantity, and the srt job's sysctl step is documented against that release.
- `node-version-file: .node-version` keeps CI's node equal to the local one; `.npmrc` `engine-strict=true` makes a mismatch fail at `npm ci`.
- `npm ci --ignore-scripts` (`security-scanning.md`); ikeda has no lifecycle scripts anyway (`repo-layout.md`).
- The `docs` job is folded into `check`: `npm run check` already runs `check:docs`, so a separate job would only add a runner (`lint-and-format.md`).
- The `pr-context checks` step exists because three checks need a base ref or the event payload: `check-changelog.mjs` (a PR that changes `packages/` must touch `CHANGELOG.md` or carry the `no-changelog` label, read from the event JSON; `versioning-and-release.md`), `check-doc-touch.mjs` (design docs mapped to the changed packages, or the `no-doc-change` label; it prints the touched docs into the job summary; `documentation.md`), and the commit-message check over the PR's commit range: `git log --format=%B%x1e` puts a record separator (U+001E) after each body, and `check-commit-message.mjs --stdin` splits on it, because plain `--format=%B` concatenates the bodies with nothing between them. Locally the same scripts run with `--base main`.
- The audit step runs after `check`, so an advisory shows as its own failure line: `npm audit --omit=dev --audit-level=high`, then `npm audit signatures --omit=dev`, then `node scripts/check-audit-allow.mjs` (expired allows fail); `.npmrc` `audit=false` keeps the audit out of `npm ci` (`security-scanning.md`).
- gitleaks is its own job on every PR and push, reading `.gitleaks.toml` at the repo root through `env: GITLEAKS_CONFIG` (gitleaks-action has no `inputs`, so a `with:` block is ignored). `GITHUB_TOKEN` is the workflow's automatic token, not a repository secret; the action needs it to read the event's commit range, and `GITLEAKS_ENABLE_COMMENTS: "false"` because `permissions: read-all` gives it no write access to comment with. It scans the push's or PR's commit range, not the full history (`security-scanning.md` owns the config and rules).
- `srt-smoke` installs `bubblewrap`, `socat`, and `ripgrep` with apt (srt's linux prerequisites, `srt readme` lines 429-440), then disables the apparmor userns restriction because ubuntu 24.04 strips capabilities from unprivileged user namespaces and both bubblewrap and srt's seccomp layer need them (`srt readme`, "Ubuntu 24.04+ note", the exact command `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`); `npm run doctor` then proves the prerequisites before the tests run, and `npm run test:srt` is the vitest `srt` project (`testing.md`).
- The path filter is a plain `git diff` in a `changes` job rather than a third-party action, to keep the pinned-action list short; the `srt-smoke` job's `if:` on its output means a PR that touches nothing under `packages/ikeda-sandbox/`, `scripts/`, or `.github/` shows the job as skipped, which github counts as passing for a required check.
- `concurrency` cancels a superseded run of the same ref; `permissions: read-all` at the top so no job can write to the repo or issues.

## .github/workflows/model-e2e.yml

```yaml
name: model-e2e

on:
  workflow_dispatch:
    inputs:
      provider:
        description: provider whose key is IKEDA_MODEL_API_KEY
        default: anthropic
        required: true

permissions: read-all

jobs:
  model:
    runs-on: ubuntu-24.04
    environment: model-e2e
    steps:
      - uses: actions/checkout@0000000000000000000000000000000000000000 # vX.Y.Z
      - uses: actions/setup-node@0000000000000000000000000000000000000000 # vX.Y.Z
        with:
          node-version-file: .node-version
          cache: npm
      - run: |
          sudo apt-get update
          sudo apt-get install -y bubblewrap socat ripgrep
          sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
      - run: npm ci --ignore-scripts
      - run: npm run doctor
      - env:
          IKEDA_MODEL_TESTS: "1"
          IKEDA_MODEL_PROVIDER: ${{ inputs.provider }}
          IKEDA_MODEL_API_KEY: ${{ secrets.IKEDA_MODEL_API_KEY }}
        run: npm run test:model
```

- `workflow_dispatch` only; it never runs on `pull_request` or `push`, so no PR can reach the secret.
- One repository secret, `IKEDA_MODEL_API_KEY`, scoped to the `model-e2e` environment; the provider name is an input so the same secret slot serves whichever provider the current model plan uses (`../design/decisions/0008-model-plan.md`). unverified: whether an environment-scoped secret is available on the repo's github plan; if not, a plain repository secret with the same name.
- The job runs the `model` project (`testing.md`): the two v0 acceptance tests, which need srt too, so the sandbox prerequisites are installed here as well.

## renovate.json

`renovate.json` lives at the repo root (not under `.github/`); the file is specified in `dependencies-and-pinning.md` and repeated here so the CI doc names every file it depends on:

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

- Weekly, grouped, exact pins, no automerge (`dependencies-and-pinning.md`). Actions are pinned by digest with the version comment maintained by renovate.
- pi packages, typebox, and srt (`@anthropic-ai/sandbox-runtime`) are excluded from renovate: a pi bump is a human PR that runs `npm run check:all`, updates `PI_VERSION`, the doctor's expected version, and the changelog; a srt bump is a human PR that changes `packages/ikeda-sandbox/package.json`, which is under the `srt-smoke` path filter, so the sandbox job runs on it without any extra rule (`dependencies-and-pinning.md`).

## Private-repo minutes

- Private repos bill actions minutes against the plan's allowance; the design keeps the default PR cost to one `ubuntu-24.04` job plus a seconds-long `changes` job. `check` is expected to run in a few minutes: `npm ci` from cache, biome, tsc, the scripts, and the `unit` and `plugin` projects (in-process pi, no children).
- `srt-smoke` adds an apt install and the sandboxed probes and runs only on the path filter, so most PRs pay for one runner.
- `rpc` and `policy` projects run in `check:all`, not in `check`; they spawn real pi children and are run locally and on the pi-bump PR (`local-commands-and-doctor.md`). unverified: whether they are cheap enough on the runner to move into `check` once measured in milestone 0.
- macos runners cost 10 times linux minutes on github's pricing; there is no macos job (below).
- `concurrency` with `cancel-in-progress` stops paying for a push that has already been superseded.

## macos: a documented gap

srt on macos uses `sandbox-exec` (`srt readme` line 5), so a child launched on a macos host runs under a different sandbox mechanism than the one CI tests. There is no macos job in v0: no macos host is available to develop against, and the srt job would need its own probe expectations. It is added at v0.5 or when a macos host exists, whichever is first, as `srt-smoke-macos` on `macos-14` running only the `srt` project, with the doctor's macos branch (`sandbox-exec` present, no `bwrap` or `socat` required) exercised there. Until then, `onboarding.md` states that macos is supported by intent and untested by CI.

## What a green PR means

- `check` passed: format and lint clean at error level, `tsc --noEmit` clean, import boundaries hold and match the declared dependency graph, every dependency and action pinned, no lifecycle scripts, docs indexed and style-clean, the pi pin agrees everywhere, `unit` and `plugin` tests pass, no high or critical advisory in production dependencies, registry signatures verify, no expired audit allow, changelog touched or waived, mapped design docs touched or waived, commit messages clean.
- `gitleaks` passed: no secret shapes in the commit range.
- `srt-smoke` passed or was skipped by the path filter: when it ran, the sandbox held on ubuntu 24.04 with the pinned srt.
- Not implied by green: `rpc` and `policy` results (run locally, `check:all`), the model tests (manual), macos behavior.

## Required checks

Branch protection on `main` requires: `check`, `gitleaks`, and `srt-smoke` (a skipped job satisfies the requirement). `model` is never required. Reviews are by the owner (`CODEOWNERS`, `templates.md`); a PR from a swarm still needs the human merge (`../design/security-model.md`).

## CI equals npm run check

The `check` job runs `npm run check`, the same script a person runs, and nothing else that could pass locally and fail remotely except the PR-context checks, which need a base ref (and run locally with `--base main`). There is no CI-only lint step, no CI-only build, and no matrix. This is actionable-plans' rule (`actionable-plans Makefile:57`, `check: lint typecheck test`, "Run the full CI gate locally") and egg's ("What passes locally will pass in CI", `egg CONTRIBUTING.md:48`), carried into an npm script.

## Discrepancies

- The `check` job's core steps are checkout, setup-node, `npm ci --ignore-scripts`, `npm run check`; the security section adds `npm audit` as a separate step and gitleaks on every PR, and the documentation and versioning sections add checks that need the event payload. This doc places the audit and the PR-context checks in the `check` job as separate steps and gives gitleaks its own job (it needs a full-history checkout and its own action, and `security-scanning.md` specifies it as a job); nothing runs in CI that is not either `npm run check`, a script a person can run with `--base main`, or the secret scan.
