---
title: "0011: reuse boundary for agent-settings and the actions review lib (vendor or depend)"
status: open
date: 2026-08-17
call: "Home, language, reuse boundary"
---

# 0011: reuse boundary for agent-settings and the actions review lib (vendor or depend)

## Context

Home, name, and language are settled (`0002-name-repo-typescript-monorepo.md`). Still open: whether the agent-settings pieces (sandbox-lib, url-gate-lib, github-broker-lib, github-broker runtime, pi-user-install, pi-package-source, the policy fragments) and the actions review lib's pure modules are vendored into this repo or depended on at pinned SHAs. agent-settings is private, and copying its code into a personal repo is the author's call (`../goals-and-shape.md`, "Open calls", first bullet).

## Options

- Vendor (default; this record's choice, not a lean the founding doc states, which leaves the call open at `../goals-and-shape.md:215`): copy each pure module into `packages/*/vendor/<origin>/` with a provenance header (source repo, path, commit SHA, license line) and a `vendor.lock` file the pinned-deps check reads; port to typescript where the module is `.mjs` and ikeda needs types; keep the module's tests.
- Depend at pinned SHAs: `git:` dependencies on `Khan/agent-settings` and `Khan/actions` at commit pins; requires those repos to stay reachable from every machine and CI runner that builds ikeda, and a token in CI for private repos.

## Decision

Open. The founding doc leaves this call without a lean; this record chose vendor as the default, and the plan starts on it.

## Consequences

- Vendor: milestone 0 adds the `vendor/` convention, the provenance header check, and the `vendor.lock`; upstream fixes are re-vendored by hand with a recorded SHA. If the human chooses depend instead: milestone 0 adds the git dependency pins to the pinned-deps check and a CI secret for private fetches, and every vendored-module task in v0 becomes an import-and-adapt task; nothing else moves.
- Blocked on the call: none for starting; the first task that copies a file (the sandbox-lib port in v0's launcher slice) needs the answer before merge, so the plan flags it as decision-gated at merge, not at start.

## Evidence

The reusable-blocks list in `../../research/agent-settings-pi-stack.md` (section e); the actions lib module list in `../review-plane.md`.
