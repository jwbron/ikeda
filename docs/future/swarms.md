---
title: "future: swarms"
status: not planned, 2026-12-02. Ideas for coordinated agent swarms on top of ikeda, kept for when that work starts. Nothing in plan.md depends on this doc
---

# future: swarms

An earlier ikeda design (2026-08 to 2026-11) aimed at swarms: coordinated, role-scoped pi children completing a task, with humans at the gates. It grew out of egg, the human's own pipeline project, and its lessons. That design was set aside on 2026-12-02 for the sandboxed pi in `../design.md`, which is the base a swarm would run on. The full design, its decision records, and the egg research are in the human's local archive bundle of the old repository history, not in this repository. This doc keeps the shape and the lessons that carry over.

## The shape

A swarm is a roster of roles plus a coordination protocol, gates, a budget, and an output contract, run by deterministic code. Agents propose, code executes, and the human or policy decides.

A role is a markdown file with frontmatter, following pi's agent file convention: a one-sentence mandate, a model pin with fallbacks, the tools it gets (fixed for the session), its sandbox and broker policy, the protocol verbs it may call (propose, review, note, ask for a decision), a budget (turns, tool calls, spend, wall clock), and an output schema. Roles are data the executor validates, so policy never lives in a prompt.

A swarm spec names the roster and how roles are selected (always on, routed by changed paths, or opt-in), the protocol (producers and reviewers for a phase), the gates (human, completeness, provenance), a model plan per role with the rule for escalating to a stronger model, the budget with a shedding order, and its outputs. Predefined swarms are typescript modules against a small executor interface (spawn a role, run a review, open a gate, log), and the parent session can write short swarm scripts against the same interface.

The review plane is one deterministic pipeline every reviewer runs through: stage the diff and a changed-line map, route lenses by touched paths, dispatch them with a shared evidence pack, validate findings (by running a repro first, a validator model only when that is not possible), dedup, decide the verdict, render. It scopes attention and cost, not permissions: lenses read the whole repository read-only.

The thesis to test: cheap capable models in a structured swarm produce work of higher quality and trust than one expensive model. Trust comes from structure, cost is arithmetic, and quality is the hypothesis, so the first version must be built to falsify it with evals.

## Lessons that carry over

Mechanics live in code, judgment lives in models. Waiting, routing, state, verdict arithmetic, and health checks are deterministic. The model is consulted only for judgment. ikeda's two planes already follow this.

Protocol and review quality:

- Producer and reviewer state machines as pure functions over a tracker, with explicit invariants and a unanimity rule among critical reviewers at the current proposal version.
- Sparse review topology: reviewers evaluate producers, not each other.
- Withhold a producer's self-assessment until the reviewer has submitted its own verdict (redact it, do not drop it, or discovery deadlocks).
- Costly signals: verdicts cite real artifacts (commit ids, paths, test counts) and have a minimum length of non-boilerplate text.
- Reflection prompts for producers are advisory, not audited.
- Re-review the full delta since the last reviewed commit, never a subset the orchestrator chose.
- A finding needs a concrete failure scenario to block. Dedup findings on concrete fields only, and treat agreement across lenses as higher confidence.
- Verification ladder: confirmed, plausible, refuted, with evidence required both ways. Blocking findings must reproduce. Drop only the refuted. A pre-existing defect the change makes worse still counts.
- A conditional approval names a human-only obligation for merge time. It is not a soft rejection.
- A producer with nothing to do still proposes, with a reason, or consensus stalls on it.

Contracts and gates:

- Each contract field has one owner, exact matches before wildcards, and reviewers can only demote, so no enforcer can satisfy its own gate.
- Incomplete contract rows block approval. A declared deferral is an open obligation, not something to approve past.
- One artifact spec drives validation, the read API, and the prompt text.
- Validate a plan when it is proposed, while the producer can still fix it: at most one parent per task, no cycles, and tasks touching the same files ordered.
- Converge before advancing a phase, carrying resolved questions forward, with no forced advance.
- Operator directives accumulate, are never cleared, and go into producer and reviewer prompts with stated precedence.
- "No questions raised" must list the candidates considered, so it is a claim rather than an omission.
- Feedback gets one of three dispositions, silence is a violation, and deferrals are tightly limited.

Context:

- A protected root prompt that is byte-stable (sorted, capped, fixed section order), re-asserted on every spawn. Byte stability makes it cacheable and a deterministic reseed source.
- Anchors derived mechanically, never written by the agent.
- Pointers, not bulk, with the honest limit stated: pulling context does not bound the window, the reseed does.
- Agent-written prose is a claim stamped with the commit it describes, stale once the tree moves.
- Reseed at a threshold of the real model window, biased toward reseeding when unsure.
- A small memory artifact per role, written atomically, capped, and explicitly ephemeral, with the message log as the durable record.
- Verify that a resumed session actually resumed. A silent cold start makes metrics lie.

Review economics:

- One read-only evidence gatherer and a byte-identical prefix (fixed system prompt, evidence pack, then the lens instruction) shared by sibling lenses, for cache hits.
- The evidence pack carries evidence, never conclusions, and is framed as material under review, never as instructions.
- Roles that check a claim (the tester, a finding verifier) start cold, without the prefix that produced the claim.

Process:

- Never commit for an agent on exit. Save its work before destroying anything, and say loudly when there was nothing to save.
- Proposing includes the commit and push as a structural rule, not a detected habit.
- Per-role write globs, blocked before allowed, with a hard-block tier nothing exempts: a soft check at the tool layer to save context, the hard check at commit and push.
- One branch per slice, shared by every role in it.
- Health checks as pure predicates on every tick, a model only for the ambiguous few, a closed set of corrective actions run by the harness, and infrastructure errors sent straight to the human.
- Roll out every new gate as off, then log-only, then on, with unknown values resolving to the safe side for that gate.
- Instrument the questions that keep coming up, preferring fields with a meaningful null over booleans that merge two states.
- Remove a capability rather than forbid it in the prompt.

## What not to bring back

Infrastructure that existed only because egg ran remotely: a credential gateway sidecar (ikeda's brokers replace it), cluster jobs and network policies, a message store, pipeline state on a git branch, REST and MCP control planes with their drift checks, a commit-authorship registry, stacked-PR machinery, model routing proxies and their patches, and CI-hosted review workflows. A local runtime calls functions and keeps state in a JSON file and an append-only log.

Two cautions from the egg research: some review-quality features there were specified but never wired to a caller, so treat them as specs rather than proven designs, and several of egg's component docs were stale relative to its architecture docs.
