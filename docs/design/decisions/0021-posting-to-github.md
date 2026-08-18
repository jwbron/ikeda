---
title: "0021: posting and pushing from a local swarm"
status: accepted
date: 2026-08-18
call: "Posting from a local swarm to github"
---

# 0021: posting and pushing from a local swarm

## Context

v0's acceptance test says no code path can post anywhere; posting later would go through the gh lane behind a keyed human decision (`../goals-and-shape.md`, "Open calls", last bullet). The same call covers pushing: the design doc's `propose` "bundles the push" through the git lane and puts full BRC at the broker's receive-pack ("BRC-like comms"; "Commit wrapper").

## Options

- No posting and no pushing from a local swarm (chosen): children commit locally in their worktrees; the parent session (the human, with their own agent-settings broker) pushes and opens PRs.
- No posting but children push through the git lane (the record's earlier default): posting, if ever allowed, through the broker's gh verbs behind a keyed decision.
- Posting allowed for official runs.

## Decision

No posting from a local swarm, and children never push; the human decided on 2026-08-18.

## Consequences

- The git lane and the gh lane move from M2 (v0.5) to later (M4); children need no github access at all through v1; there is no receive-pack push gate; `propose` does not bundle a push; the "propose gate" of the design doc is the executor's derived-proposal handling (decision 0018, `../protocol.md`, "Derived proposals and withdraws"); the model lane and the coordination service are the only lanes children reach through v1 (`../sandbox-and-brokers.md`; `../roles-and-swarms.md`, the `sandbox.network` default).
- A producer's rule-of-two profile is untrusted input plus local worktree writes with no credential and no external state change (`../security-model.md`; `../roles-and-swarms.md`, `ruleOfTwo`); `pushMode` and "push window" are removed from the specs and the glossary; the `broker` block on a role spec stays as the spec for the later lanes.
- No render target other than session and file exists; salvage refs are local refs the parent may push. If posting is ever allowed: a later milestone adds a `post` render target, a gh verb, and a decision key, and the official-run rule applies; if children ever push: the git lane returns with its branch patterns and phase locks and the producer's `externalChange` becomes true.
- Plan tasks that depend on it: the git-lane and gh-lane slices (S-32, S-56, and their tests) move to M4; the commit-shim task stays in v0.5 as the source of commit events; the v0.5 child network is the model lane plus the coordination alias only.

## Evidence

The human's decision of 2026-08-18; the design doc's "Two run kinds" paragraph.
