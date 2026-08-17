---
title: "0002: ikeda, jwbron/ikeda, typescript, one monorepo, one lockstep version, one git pi package"
status: accepted
date: 2026-08-17
call: settled
---

# 0002: ikeda, jwbron/ikeda, typescript, one monorepo, one lockstep version, one git pi package

## Context

The suite has seven packages with hard seams between four of them, one author, and no outside consumer yet (`../goals-and-shape.md`, "The plugin suite", packaging paragraph).

## Options

- One monorepo, one version in lockstep, directory boundaries enforced by lint, delivered as one git pi package with several extension entry points; a directory becomes an npm package only when a consumer outside the suite exists.
- Separate repos or separately versioned npm packages from day one.

## Decision

The first option; the name is ikeda, the repo is `jwbron/ikeda`, the language is typescript. Settled before the repo existed.

## Consequences

- One `package.json` at the root carries the `pi` manifest and lists the extension entry points; consumers and the executor filter them (`../packages.md`).
- The workspace layout, the lint import boundaries, and the release process follow from lockstep (`../../engineering/repo-layout.md`, `../../engineering/versioning-and-release.md`).
- The pin discipline from agent-settings' delivery applies once: one canonical source string, one commit pin.

## Evidence

one-agent-stack.md's rule for shared pieces (`~/khan/plans/reviewer-migration/one-agent-stack.md`, local); pi's package mechanism (`../../research/pi-084-api-and-pi-subagents.md`, section 4.1).
