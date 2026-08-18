---
title: "security scanning"
status: engineering spec, 2026-08-18; citation conventions in ../README.md
---

# Security scanning

What the local check chain runs against the dependency tree and the git history (there is no CI (continuous integration), `ci.md`); what a private personal repo can and cannot enable; and where the review checklist for security-relevant PRs (pull requests) lives. The runtime security model (threat model, rule of two, provenance labels) is `../design/security-model.md`; this doc is only the repo hygiene around it.

## `npm audit --omit=dev`

- Runs as `npm run check:audit`, the first step `check:all` adds after `check` (`local-commands-and-doctor.md`), so an advisory is its own failure line and never masks a failing check: `npm audit --omit=dev --audit-level=high`.
- Levels: `high` and `critical` fail; `moderate` and `low` are printed and do not fail. Reason: the runtime tree is what a consumer's pi installs (`dependencies-and-pinning.md`), so a high advisory there is a consumer problem; devDependencies are audited when `npm outdated` is walked weekly and on every dev-tool bump PR (pull request) instead, because a failing audit on a dev-only tool blocks every unrelated PR for a fix nobody can land that day. pi-mono runs the same command at `--audit-level=moderate` (`pi-mono .github/workflows/npm-audit.yml:25-31`); ikeda starts one level looser and tightens when the tree is stable.
- `npm audit signatures --omit=dev` runs in the same script and fails on a package whose registry signature or provenance attestation does not verify.
- An advisory with no fix is handled by an `overrides` entry pinning a patched transitive, or by an explicit allow with an expiry date in `audit-allow.json` at the repo root that the script reads; an expired allow fails.
- `check:audit` needs the registry, so it is in `check:all` and not in the offline `check`; it runs on the developer's machine and its lines are part of the `check:all` tail the PR body pastes (`ci.md`).

`scripts/check-audit-allow.mjs` reads `audit-allow.json`, fails on any entry whose `expires` is in the past, and prints the live allows to stdout so an allow is never silent. Entries:

```json
[
  { "advisory": "GHSA-xxxx-xxxx-xxxx", "package": "example", "reason": "no fixed version; not reachable from ikeda's call path", "expires": "2026-10-01" }
]
```

## gitleaks

- The gitleaks CLI (command-line interface), installed by the developer (`dnf install gitleaks`, `brew install gitleaks`, or the release binary; the doctor has a `gitleaks` row), runs as `npm run check:secrets` inside `check:all` and from the `pre-push` hook over every range being pushed (`local-commands-and-doctor.md`). It scans the branch's commit range (`main..HEAD`, or the pushed range), not the full history, so a secret that landed before the scan existed is found by a one-time `gitleaks git` over the whole history at bootstrap, not by the chain.
- `.gitleaks.toml` at the repo root extends the default rules with: provider key shapes (`sk-ant-`, `sk-`, `sk-or-` (openrouter), `AIza`, `xai-`, `gsk_`, `csk-` prefixes, and generic 40-plus-character high-entropy `*_API_KEY=` assignments), github tokens (`ghp_`, `gho_`, `github_pat_`), and ikeda's own tokens: a 32-hex session token or coordination token in a `Authorization: Bearer` header, a `token=` query, or a `session_token` json field. Allowlist: `docs/**` fixtures that carry the literal string `not-a-real-key`, and the `sk-probe-not-used` value the `policy` test project passes to pi (`testing.md`).
- A hit fails the script and the push; the fix is to rotate the credential first and rewrite history second, and the PR body says both were done.
- A missing binary is a failure with the install hint, never a skip: a chain that silently skipped its secret scan would paste a clean tail that means nothing.

The script and the rules file, sketched:

`scripts/check-secrets.mjs --base <ref> [--head <ref>]` (defaults `main` and `HEAD`) resolves the gitleaks binary on `PATH`, runs `gitleaks git --config .gitleaks.toml --log-opts "<base>..<head>" --no-banner --redact .`, forwards its exit code, and prints one line naming the range on success. unverified: the `git` subcommand and the flag names against the gitleaks release milestone 0 documents in `onboarding.md`; older releases spell it `gitleaks detect --log-opts`.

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

## No workflows, so nothing to pin

The repo runs no github actions workflows (`ci.md`), so there is no `uses:` line to pin by SHA (secure hash algorithm, the commit id), no `scripts/check-actions-pinned.mjs`, and no renovate preset for action digests; `check:pinned` is `scripts/check-pinned-deps.mjs` alone (`dependencies-and-pinning.md`). The reason a workflow would have needed pinning (a tag can be moved to malicious content by a compromised action repo) is one of the reasons there is no workflow.

## `npm ci --ignore-scripts`

A developer's `npm run setup` runs plain `npm ci`, and no dependency of ikeda's may carry a lifecycle script in ikeda's own packages by rule (`dependencies-and-pinning.md`); the transitive tree is vetted at every pin bump because the one place scripts do run is a consumer's pi, which runs `npm install --omit=dev` without `--ignore-scripts` (`pi-mono packages/coding-agent/src/core/package-manager.ts:1750`): `npm ls --omit=dev --all` plus a scan of every installed `package.json` for lifecycle scripts, printed into the bump PR.

The vetting step at a pin bump, `scripts/vet-install-tree.mjs`, run by hand and pasted into the bump PR: `npm ci --ignore-scripts --omit=dev` into a temporary prefix, then for every `node_modules/**/package.json` list any `preinstall`, `install`, `postinstall`, or `prepare` script with the package name and version, plus the total count and unpacked size; a new script-bearing package is a review item, not an automatic failure, because pi's own dependency tree carries some (pi-mono allowlists `@google/genai` and `protobufjs`, `pi-mono scripts/generate-coding-agent-shrinkwrap.mjs:14-15`).

## Dependency graph and repository settings

- github's dependency graph is enabled (available on private repos at no cost) so advisories reach the owner by mail and the graph shows what a consumer installs.
- Branch protection on `main`: PR required, owner review required, linear history required, force pushes disallowed. There are no required status checks because there are no workflows; the check evidence is the `check:all` tail in the PR body (`ci.md`). Owner may bypass for the release commits only.
- Secrets: none. `IKEDA_MODEL_API_KEY` is a developer environment variable holding one openrouter key for the opt-in `model` test project (`testing.md`); it is never a repository secret, never in a settings store github reads, and never in the checkout (`.gitleaks.toml` catches the `sk-or-` shape).

## `SECURITY.md`

A short note at the repo root: the repo is private; report a vulnerability to the owner by mail (the git author address); no bounty; supported version is the latest tag; the design-level guarantees and their declared degradations are in `../design/security-model.md` and `../design/sandbox-and-brokers.md`. It exists so the github security tab and any future collaborator have one place to look.

## Deferred

- CodeQL and github's dependency review are hosted analyses that need workflows and github advanced security; neither is used, because there are no workflows (`ci.md`). biome's `recommended` and `noExplicitAny` rules plus the import-boundary check are the static analysis, and `check:audit` is the dependency review; the "if CI is ever wanted" note in `ci.md` is where a hosted analysis would be reconsidered.
- Secret scanning push protection (github's own) is likewise a paid feature on private repos; `check:secrets` in the chain and the `pre-push` hook are the substitute, and both require the binary rather than skipping without it.
- Software bill of materials export and provenance attestations for ikeda's own package wait for `--npm` (`versioning-and-release.md`).

## Security-relevant PRs

A PR is security-relevant when it touches anything under `packages/ikeda-sandbox/` or `packages/ikeda-core/src/policy/`, the broker lanes, token minting in ikeda-comms, any module listed in `ports.json`, a pin bump of pi or srt, or a hook under `.githooks/`. For those, the reviewer applies the checklist in `../design/security-model.md` ("Review checklist for security-relevant changes"): which guarantee class each touched resource keeps, which probe proves it (a denied read fails, a denied host is unreachable), whether policy could now be read from the checkout, whether a credential could reach a child, and whether the change widens a policy (agents may not, `norms.md`). The PR template has a checkbox for it (`templates.md`).

## Discrepancies

- The 2026-08-17 draft ran the audit as a `check` job step, gitleaks as its own workflow job through `gitleaks/gitleaks-action`, kept `IKEDA_MODEL_API_KEY` as an environment-scoped repository secret, and pinned actions by SHA with `check-actions-pinned.mjs`; the no-CI decision of 2026-08-18 (`ci.md`) makes the audit and the scan local scripts (`check:audit`, `check:secrets`) plus a `pre-push` hook, moves `audit-allow.json` to the repo root because `.github/` keeps only the templates and `CODEOWNERS`, drops the actions script, and makes the model key a developer environment variable only.
