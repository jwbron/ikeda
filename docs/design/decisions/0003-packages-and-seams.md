---
title: "0003: the seven packages and their seams"
status: accepted
date: 2026-08-17
call: settled
---

# 0003: the seven packages and their seams

## Context

The suite composes through four seams (pi's package mechanism, in-process cross-extension services, the coordination service, files in the run dir), and four boundaries are hard because they separate processes or fix a dependency direction (`../goals-and-shape.md`, "The plugin suite").

## Options

- Seven packages: ikeda-comms, ikeda-core, ikeda-pi, ikeda-client, ikeda-sandbox, ikeda-review, and ikeda-contracts and ikeda-templates as directories first; replay and eval as a CLI subcommand.
- One monolithic extension, or more packages (a replay package, an eval package).

## Decision

The seven, with the seams as stated: ikeda-comms loads in the parent and every child; ikeda-client loads only in children and never imports ikeda-core or ikeda-pi; ikeda-review is pure stages taking an injected spawn function; ikeda-core is parent-side only. Settled before the repo existed.

## Consequences

- The import rules are lint-enforced (`../packages.md`, "Import rules"; `../../engineering/lint-and-format.md`).
- Replay and eval live under `ikeda replay` and `ikeda eval` in ikeda-core, with review metrics in ikeda-review.
- ikeda-contracts and ikeda-templates are directories under `packages/` without their own build until a consumer needs one.

## Evidence

The design doc's seam paragraph; the pi package rule that separate module roots need `bundledDependencies` (`../../research/pi-084-api-and-pi-subagents.md`, section 4.1).
