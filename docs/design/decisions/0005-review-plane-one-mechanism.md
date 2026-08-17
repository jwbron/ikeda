---
title: "0005: the review plane is the one review mechanism"
status: accepted
date: 2026-08-17
call: settled
---

# 0005: the review plane is the one review mechanism

## Context

The PR reviewer's deterministic pipeline is what made it trustworthy, and its own history shows prompts do not hold protocol (`../goals-and-shape.md`, "The review plane, and the call on it").

## Options

- One pipeline (stage, route, dispatch, validate, dedup, verdict, render) for every reviewer, BRC review edges and `/review` alike; it scopes attention and cost, not permissions; execution is the default validator; verdicts count validated findings; a different-family validator model handles findings without an executable repro; the provenance gate applies to diff-anchored findings while non-diff artifacts anchor at slice level; official runs (pinned roster with a corpus) versus ad-hoc runs (labeled unevaluated).
- Tailored review agents per use with prompts.

## Decision

The pipeline. Settled before the repo existed.

## Consequences

- ikeda-review is pure stages with an injected spawn function; ikeda-core runs BRC review edges through it; ikeda-pi's `/review` calls it (`../review-plane.md`).
- Sandbox policy, not the plane, decides what a lens may read (repo-wide read-only).
- Deferred: everything that assumes github threads, and autofix.

## Evidence

The actions review lib's pure modules and eval (`../review-plane.md` cites them); the external evidence under "Review, verification, and specs" in the design doc.
