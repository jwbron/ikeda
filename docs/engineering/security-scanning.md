---
title: "security scanning"
status: engineering spec, 2026-08-17; citation conventions in ../README.md
---

# Security scanning

What CI (continuous integration) runs against the dependency tree, the git history, and the workflows themselves; what a private personal repo can and cannot enable; and where the review checklist for security-relevant PRs (pull requests) lives. The runtime security model (threat model, rule of two, provenance labels) is `../design/security-model.md`; this doc is only the repo hygiene around it.

## `npm audit --omit=dev`

- Runs as its own step in the `check` job of `ci.yml` (`ci.md`), after `npm run check`, so an advisory is its own failure line and never masks a failing check: `npm audit --omit=dev --audit-level=high`.
- Levels: `high` and `critical` fail the job; `moderate` and `low` are printed and do not fail. Reason: the runtime tree is what a consumer's pi installs (`dependencies-and-pinning.md`), so a high advisory there is a consumer problem; devDependencies are audited by renovate's weekly PRs instead, because a failing audit on a dev-only tool blocks every unrelated PR for a fix nobody can land that day. pi-mono runs the same command at `--audit-level=moderate` (`pi-mono .github/workflows/npm-audit.yml:25-31`); ikeda starts one level looser and tightens when the tree is stable.
- `npm audit signatures` runs in the same step and fails on a package whose registry signature or provenance attestation does not verify.
- An advisory with no fix is handled by an `overrides` entry pinning a patched transitive, or by an explicit allow with an expiry date in `.github/audit-allow.json` that the step reads; an expired allow fails.

The step, as it appears in `ci.yml`:

```yaml
- name: Audit runtime dependencies
  run: |
    npm audit --omit=dev --audit-level=high
    npm audit signatures --omit=dev
    node scripts/check-audit-allow.mjs
```

`scripts/check-audit-allow.mjs` reads `.github/audit-allow.json`, fails on any entry whose `expires` is in the past, and prints the live allows to the job summary so an allow is never silent. Entries:

```json
[
  { "advisory": "GHSA-xxxx-xxxx-xxxx", "package": "example", "reason": "no fixed version; not reachable from ikeda's call path", "expires": "2026-10-01" }
]
```

## gitleaks

- `gitleaks/gitleaks-action` pinned by full SHA (secure hash algorithm, the commit id) with a version comment, as its own `gitleaks` job in `ci.yml` on every PR and on push to `main`; the action scans the event's commit range (the PR's commits, or the pushed range), not the full history, so a secret that landed before the scan existed is found by a one-time `gitleaks detect` over the whole history at bootstrap, not by CI.
- `.gitleaks.toml` extends the default rules with: provider key shapes (`sk-ant-`, `sk-`, `AIza`, `xai-`, `gsk_`, `csk-` prefixes, and generic 40-plus-character high-entropy `*_API_KEY=` assignments), github tokens (`ghp_`, `gho_`, `github_pat_`), and ikeda's own tokens: a 32-hex session token or coordination token in a `Authorization: Bearer` header, a `token=` query, or a `session_token` json field. Allowlist: `docs/**` fixtures that carry the literal string `not-a-real-key`, and the `sk-probe-not-used` value the `policy` test project passes to pi (`testing.md`).
- A hit fails the job; the fix is to rotate the credential first and rewrite history second, and the PR body says both were done.

The workflow job and the rules file, sketched:

```yaml
gitleaks:
  runs-on: ubuntu-24.04
  steps:
    - uses: actions/checkout@<40 hex> # v5.0.0
      with:
        fetch-depth: 0
    - uses: gitleaks/gitleaks-action@<40 hex> # v2.3.9
      env:
        GITLEAKS_CONFIG: .gitleaks.toml
        GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        GITLEAKS_ENABLE_COMMENTS: "false"
```

```toml
[extend]
useDefault = true

[[rules]]
id = "ikeda-session-token"
description = "ikeda 32-hex session or coordination token in a header, query, or json field"
regex = '''(?i)(authorization:\s*bearer\s+|[?&]token=|"session_token"\s*:\s*")([0-9a-f]{32})'''
secretGroup = 2

[[rules]]
id = "provider-key-generic"
description = "provider api key assigned to an *_API_KEY variable"
regex = '''(?i)[A-Z0-9_]*_API_KEY\s*[=:]\s*["\']?([A-Za-z0-9_\-]{32,})'''
secretGroup = 1

[allowlist]
regexes = ['''sk-probe-not-used''', '''not-a-real-key''']
paths = ['''docs/design/examples/.*''']
```

gitleaks-action (v2) declares no `inputs` in its `action.yml`, so everything is passed through `env`: `GITLEAKS_CONFIG` names the rules file, `GITHUB_TOKEN` (the workflow's automatic token, not a repository secret) lets the action read the event's commit range, and `GITLEAKS_ENABLE_COMMENTS: "false"` turns off PR comments, which `permissions: read-all` would refuse anyway. Milestone 0 pins the current v2 release and records the sha with a version comment.

## Actions pinned by SHA

Every `uses:` in `.github/workflows/**` names a full 40-hex commit with a trailing `# vX.Y.Z` comment; `scripts/check-actions-pinned.mjs` (part of `check:pinned`) fails on a tag or branch ref. renovate's `helpers:pinGitHubActionDigests` preset keeps them current (`dependencies-and-pinning.md`). Reason: a tag can be moved to malicious content by a compromised action repo; a sha cannot.

`scripts/check-actions-pinned.mjs`: walks `.github/workflows/*.yml` and `.github/actions/**/action.yml`, matches every `uses:` value that is not `./` local or `docker://`, and requires `<owner>/<repo>[/<path>]@<40 hex>` followed by whitespace and `# v<semver>`; prints each violation as `<file>:<line>: <uses value>` and exits 1. Reusable workflows called with `uses:` at the job level are held to the same rule.

## `npm ci --ignore-scripts`

CI installs with `--ignore-scripts` so no dependency runs code at install time on the runner; ikeda's own packages have no lifecycle scripts by rule (`dependencies-and-pinning.md`), so nothing is lost. The one place scripts do run is a consumer's pi, which runs `npm install --omit=dev` without the flag (`pi-mono packages/coding-agent/src/core/package-manager.ts:1750`); that is why the transitive tree is vetted at every pin bump: `npm ls --omit=dev --all` plus a scan of every installed `package.json` for lifecycle scripts, printed into the bump PR.

The vetting step at a pin bump, `scripts/vet-install-tree.mjs`, run by hand and pasted into the bump PR: `npm ci --ignore-scripts --omit=dev` into a temporary prefix, then for every `node_modules/**/package.json` list any `preinstall`, `install`, `postinstall`, or `prepare` script with the package name and version, plus the total count and unpacked size; a new script-bearing package is a review item, not an automatic failure, because pi's own dependency tree carries some (pi-mono allowlists `@google/genai` and `protobufjs`, `pi-mono scripts/generate-coding-agent-shrinkwrap.mjs:14-15`).

## Dependency graph and repository settings

- github's dependency graph is enabled (available on private repos at no cost) so advisories reach the owner by mail and the graph shows what a consumer installs.
- Branch protection on `main`: PR required, `check`, `gitleaks`, and `srt-smoke` (when not skipped) required, linear history required, force pushes disallowed. Owner may bypass for the release commits only.
- Secrets: exactly one repository secret (`IKEDA_MODEL_API_KEY`) used by the manual `model-e2e` job; it never runs on `pull_request` (`ci.md`). The `GITHUB_TOKEN` the gitleaks job reads is the automatic per-run token, not a stored secret.

## `SECURITY.md`

A short note at the repo root: the repo is private; report a vulnerability to the owner by mail (the git author address); no bounty; supported version is the latest tag; the design-level guarantees and their declared degradations are in `../design/security-model.md` and `../design/sandbox-and-brokers.md`. It exists so the github security tab and any future collaborator have one place to look.

## Deferred

- CodeQL and dependency review need github advanced security on a private repo (an org plan); both are enabled when the repo goes public or joins an org. Until then biome's `recommended` and `noExplicitAny` rules plus the import-boundary check are the static analysis.
- Secret scanning push protection (github's own) is likewise a paid feature on private repos; gitleaks in CI is the substitute, and the `pre-commit` hook runs gitleaks locally when the binary is present (advisory, never required).
- Software bill of materials export and provenance attestations for ikeda's own package wait for `--npm` (`versioning-and-release.md`).

## Security-relevant PRs

A PR is security-relevant when it touches anything under `packages/ikeda-sandbox/` or `packages/ikeda-core/src/policy/`, the broker lanes, token minting in ikeda-comms, any `vendor/` file from agent-settings, a pin bump of pi or srt, or any workflow file. For those, the reviewer applies the checklist in `../design/security-model.md` ("Review checklist for security-relevant changes"): which guarantee class each touched resource keeps, which probe proves it (a denied read fails, a denied host is unreachable), whether policy could now be read from the checkout, whether a credential could reach a child, and whether the change widens a policy (agents may not, `norms.md`). The PR template has a checkbox for it (`templates.md`).

## Discrepancies

None found.
