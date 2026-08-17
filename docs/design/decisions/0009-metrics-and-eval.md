---
title: "0009: metrics and eval"
status: accepted
date: 2026-08-17
call: settled
---

# 0009: metrics and eval

## Context

An ad-hoc lens has no corpus, and the reviewer program's standing rule is that the eval suite decides (`../goals-and-shape.md`, "Risks" and "Reproducible spawns and an eval harness from day one").

## Options

- A replay corpus with clean diffs and hand-written injection cases; in-session dispositions, Feedback Contract dispositions, and verifier outcomes as ground truth; protocol conformance per model; human minutes per run; escalation rate; NACK cycles per slice by model; a baseline arm; three model plans; "the eval suite decides, config enables".
- Ship lenses on judgment.

## Decision

The first option. Settled before the repo existed.

## Consequences

- The corpus format, the metrics, and the replay runner are specified in `../evals.md` and bootstrapped in milestone 0 and v0.
- Promotion of a lens or a model to blocking is a corpus result, never a config edit alone.

## Evidence

The actions eval's `cleanFalseBlock` over clean cases (cited in `../evals.md`); the thesis review (`../reviews/00-goals-and-shape.thesis-review.md`).
