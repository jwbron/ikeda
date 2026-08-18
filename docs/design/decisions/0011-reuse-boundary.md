---
title: "0011: reuse boundary for agent-settings and the actions review lib (build from scratch)"
status: accepted
date: 2026-08-18
call: "Home, language, reuse boundary"
---

# 0011: reuse boundary for agent-settings and the actions review lib (build from scratch)

## Context

Home, name, and language are settled (`0002-name-repo-typescript-monorepo.md`). Open until 2026-08-18: whether the agent-settings pieces (sandbox-lib, url-gate-lib, github-broker-lib, github-broker runtime, pi-user-install, pi-package-source, the policy fragments) and the actions review lib's pure modules are vendored into this repo, depended on at pinned SHAs, or rewritten from their specs. agent-settings is private, and copying its code into a personal repo is the author's call (`../goals-and-shape.md`, "Open calls", first bullet).

## Options

- Build from scratch (chosen): nothing is vendored or imported from Khan/agent-settings or Khan/actions, no code and no eval corpus; a ported module is a rewrite from the spec that carries the header comment `// modeled on <repo> <path>@<sha>; written from the spec, no code copied`, and a root `ports.json` lists `{ source, sha, path }` per module.
- Vendor: copy each pure module into `packages/*/vendor/<origin>/` with a provenance header and a `vendor.lock.json` the pinned-deps check reads (the record's earlier default; the founding doc left the call without a lean, `../goals-and-shape.md:215`).
- Depend at pinned SHAs: `git:` dependencies on `Khan/agent-settings` and `Khan/actions` at commit pins; requires those repos to stay reachable from every machine that builds ikeda, and a token on each for private repos (the repo runs no CI, so every machine is a developer's).

## Decision

Build from scratch; the human decided on 2026-08-18. Ports are rewrites from the specs with the `modeled on` header and a `ports.json` entry; `scripts/check-ports.mjs` verifies that every header matches an entry and every entry has its header. The eval corpus seeds from clean diffs, the twelve hand-written injection cases, and in-session dispositions only.

## Consequences

- The `vendor/` convention, `vendor.lock.json`, `check-vendor-lock.mjs`, the `check:vendor` script, and the "no imports of another package's `vendor/`" rule are dropped entirely; `ports.json` at the root and `scripts/check-ports.mjs` replace them (`../packages.md`, "Import rules").
- `../packages.md`'s "vendored" lists are "modeled on" lists: ikeda-review's stages are written from the actions specs with tests modeled on the actions tests; ikeda-sandbox's deny lists and, later, its git and gh lanes are written from the agent-settings specs; ikeda-contracts' plan schema is written from the actionable-plans grammar and modeled on the upstream schema (`../contracts.md`). The plan's slices that said "vendor" say "write from the spec, modeled on".
- No eval corpus is imported from Khan/actions; `../evals.md`'s corpus starts from clean diffs, the twelve injection cases, and dispositions captured in session.
- If the human later reverses to vendor or depend: the `ports.json` entries become the provenance headers or the git pins, and the modeled-on modules are replaced file by file; nothing else in the layout moves.
- Plan tasks that depend on it: every task that ports a module (the first is the sandbox-lib port in v0's launcher slice), the milestone 0 tooling task that adds `ports.json` and `check-ports.mjs`, and the corpus-seeding task in `../evals.md`.

## Evidence

The reusable-blocks list in `../../research/agent-settings-pi-stack.md` (section e); the actions lib module list in `../review-plane.md`; the human's decision of 2026-08-18.
