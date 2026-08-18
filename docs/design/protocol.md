---
title: "protocol"
status: spec, 2026-08-17; expands "BRC-like comms", "The run log as a durable-execution journal", "Decision records", "Coordination service as an MCP server", "Provenance labels on served content", "Child asks become parent decisions", "Human gates", "Durable execution converges on the same ingredients", "Human gates are protocol states", "BRC confirm and unanimity", and decisions 0003, 0007, 0017, 0018, 0021 in goals-and-shape.md; citation conventions in ../README.md
---

# Protocol

This doc is the wire spec for ikeda-comms: the message envelope and schemas, the derived proposals and withdraws the executor appends from git and RPC events (decisions 0018 and 0021), the BRC (Broadcast-Review-Converge) tracker with its guards and invariants, the run log and its replay reducer, the coordination service API (application programming interface) and its auth, the MCP (Model Context Protocol) surface, and the provenance rules. It expands `goals-and-shape.md` ("BRC-like comms" under "The goals, mapped"; "The run log as a durable-execution journal", "Decision records", "Coordination service as an MCP server", "Provenance labels on served content", and "Child asks become parent decisions" under "New ideas"; "Human gates" under "Architecture skeleton"; the durable-execution bullet under "Context, durability, and cost"; "Human gates are protocol states" under "Orchestration and protocols"; "BRC confirm and unanimity" under "Patterns questioned") and decisions 0003, 0007, 0017, 0018, and 0021. It does not restate their reasoning. Sources are cited as `<repo> <path>:<line>` per `../README.md`; egg's `action_guards.py`, `review_findings.py`, and `_validation.py` are the ported specs, the actions `finding-schema.ts` is the second input to the finding schema, and agent-settings' broker is the auth prior art. Package boundaries are in `packages.md`, the run dir in `architecture.md`, the plane that consumes findings in `review-plane.md`, and the provenance threat model in `security-model.md`.

Vocabulary used below: ACK (acknowledge) and NACK (negative acknowledge) are the two review verdicts; a sha is a git commit hash; JSONL (JSON Lines) is one JSON value per line; RPC (remote procedure call) is pi's `--mode rpc` stdio protocol; A2A (Agent-to-Agent) is the protocol whose task-state names the decision lifecycle borrows; UTC (coordinated universal time) is the only clock rendered anywhere. Schemas are written as TypeBox-flavored typescript (pi bundles TypeBox 1.3.7, `pi-mono packages/coding-agent/package.json:45-66`); every schema below is exported from ikeda-comms `schemas/` and validated with `Value.Check` at the service boundary and again in the client.

## Message envelope and schemas

Every message that enters the run log through the coordination service is wrapped in one envelope. The service assigns `seq` and `ts`; the sender supplies everything else. Authorization never reads `sender` from the body: the service overwrites `sender` and `provenance` from the token's claims before validation, so a body that lies about its role is corrected, not trusted (see "Coordination service API").

```typescript
export const PROTOCOL_VERSION = 1;

const Provenance = Type.Union([
  Type.Literal("human"), Type.Literal("executor"), Type.Literal("role"),
  Type.Literal("repo"), Type.Literal("pr"), Type.Literal("web"),
]);

const RoleRef = Type.Object({
  role: Type.String({ minLength: 1 }),          // "producer", "lens:security-auth", "human", "executor"
  instance: Type.Integer({ minimum: 0 }),        // 0 for singletons; n for the nth map-reduce shard
});

const Envelope = Type.Object({
  protocol_version: Type.Literal(PROTOCOL_VERSION),
  run_id: Type.String({ pattern: "^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$" }),   // architecture.md run id
  seq: Type.Integer({ minimum: 1 }),             // assigned by the service on append; monotonic per run
  sender: RoleRef,                               // overwritten from token claims
  provenance: Provenance,                        // overwritten from token claims (role for children)
  ts: Type.String({ format: "date-time" }),      // the executor's clock at append, UTC, from a `clock` entry
  idempotency_key: Type.String({ pattern: "^[0-9a-f]{32}$" }),   // minted by the sender before the call
  kind: MessageKind,                             // discriminator, below
  body: Type.Unknown(),                          // one of the schemas below, selected by kind
});
```

The message alphabet is egg's CONSENSUS_* set (`egg orchestrator/message_store.py:64-108`) reduced to the six BRC messages, plus NOTE, plus RESULT (a role's structured output posted through `submit_result`: a findings payload whose `target.kind` is `proposal`, `diff`, or `artifact`, or any other role's output contract; egg carried findings inside the ACK or NACK body, ikeda logs them as their own message because the executor, not the lens, emits the verdict, and a findings payload against a proposal is what the executor computes an edge verdict from). egg's `PROGRESS`, `STATUS`, `HEARTBEAT`, `HANDOFF`, `OVERSEER_ALERT`, `NUDGE`, `CONSENSUS_OBLIGATION_RESOLVED`, `CONSENSUS_REOPENED`, and `CONSENSUS_NACK_INVALIDATED` are not carried: their jobs are run-log entry kinds or executor state, not messages children send.

```typescript
const MessageKind = Type.Union([
  Type.Literal("CONSENSUS_PROPOSE"), Type.Literal("CONSENSUS_ACK"), Type.Literal("CONSENSUS_NACK"),
  Type.Literal("CONSENSUS_WITHDRAW"), Type.Literal("CONSENSUS_CONFIRMED"), Type.Literal("CONSENSUS_RE_REVIEW"),
  Type.Literal("NOTE"), Type.Literal("RESULT"),
]);

const Propose = Type.Object({                    // sender must be the slice's producer; the executor appends one on the producer's behalf with derived: true
  slice: Type.String(),
  version: Type.Integer({ minimum: 1 }),         // 1 on first propose; current + 1 on re-propose
  proposal_sha: Type.String({ pattern: "^[0-9a-f]{40}$" }),
  base_ref: Type.String(),                        // origin/<base> the delta recipe subtracts
  summary: Type.String({ minLength: 50 }),        // content floor, below; on a derived proposal the executor renders it from the commit list and the diffstat
  derived: Type.Optional(Type.Boolean()),         // true when the executor derived the proposal from a commit event plus agent_end (below); absent or false on the explicit propose tool
  attestations: Attestations,                     // empty on a derived proposal until the producer enriches it; the completeness gate treats empty as attestation_required (contracts.md)
  self_assessment: Type.Optional(Type.String()),  // redacted from lenses under Delphi ordering
  artifact_refs: Type.Array(Type.String()),       // refs GET /v1/artifact/<ref> serves
  no_changes_needed: Type.Optional(Type.Boolean()),
  contract_updates: Type.Optional(Type.Array(ContractUpdate)),   // row completion riding on the propose, applied under the ownership rules before the gate (contracts.md)
});

const Ack = Type.Object({                        // appended by the executor only (computed verdict)
  reviewer: RoleRef, producer: RoleRef, slice: Type.String(),
  version: Type.Integer({ minimum: 1 }),
  ack_commit_sha: Type.String({ pattern: "^[0-9a-f]{40}$" }),   // INV-6
  reason: Type.String({ minLength: 50 }),
  obligations: Type.Array(Type.String({ minLength: 10 })),      // conditional ACK; egg's pre-merge condition floor
  findings_ref: Type.Integer(),                   // seq of the validated FindingsPayload entry
});

const Nack = Type.Object({                       // appended by the executor only
  reviewer: RoleRef, producer: RoleRef, slice: Type.String(),
  version: Type.Integer({ minimum: 1 }),
  reason: Type.String({ minLength: 50 }),
  blocking_finding_ids: Type.Array(Type.String(), { minItems: 1 }),
  findings_ref: Type.Integer(),
});

const Withdraw = Type.Object({ slice: Type.String(), version: Type.Integer(), reason: Type.String({ minLength: 50 }), derived: Type.Optional(Type.Boolean()) });   // derived: true when the executor withdrew on a git reset seen by the shim
const Confirmed = Type.Object({ agent: RoleRef, slice: Type.String(), version: Type.Integer() });   // in the alphabet, unused in v0 (0017)
const ReReview = Type.Object({                   // appended by the executor after a re-propose
  producer: RoleRef, slice: Type.String(), version: Type.Integer(),
  edges: Type.Array(Type.Object({ reviewer: RoleRef, last_reviewed_sha: Type.Union([Type.String(), Type.Null()]) })),
  recipe: Type.String(),                          // rendered verbatim, below
});

const Result = Type.Object({                     // POST /v1/result (the submit_result verb)
  payload: Type.Unknown(),                        // FindingsPayload for lenses, verifiers, and phase reviewers; the role's output contract otherwise
  model: Type.String(),                           // overwritten by the service from the token's claims: the model that ran this child (0008); never inside a finding
  stored_at: Type.String(),                       // <run>/results/<role>[-<n>]/<seq>.json, written by the service
});

const ContractUpdate = Type.Object({             // one contract mutation, the body of POST /v1/contract/mutate and an item of Propose.contract_updates
  fieldPath: Type.String(), newValue: Type.Unknown(), reason: Type.String({ minLength: 1 }),
  expectedAudit: Type.Optional(Type.Integer({ minimum: 0 })),
});

const Note = Type.Object({                       // bounded, typed, role to role; never instructions
  to: RoleRef,
  subject: Type.Union([Type.Literal("question"), Type.Literal("handoff"), Type.Literal("status"), Type.Literal("fyi")]),
  body: Type.String({ minLength: 1, maxLength: 4096 }),
  refs: Type.Array(Type.String(), { maxItems: 8 }),   // artifact refs or log seqs, never inline content
});
```

A NOTE is appended to the log and rendered into the recipient's next envelope as material with `provenance: role`; it never carries an instruction the recipient must follow, and the composer labels it so (`context-discipline.md`). Its 4096-byte cap is a default; the size caps table under "Coordination service API" is the one place caps are listed.

The content floor is egg's (`egg orchestrator/routes/signals/_validation.py:15-51`): `_BRC_MIN_CONTENT_LEN = 50` characters after trimming for a proposal summary, an ACK or NACK reason, a withdraw reason, and a self-assessment; `_BRC_CONDITION_MIN_LEN = 10` for a pre-merge condition or obligation; and an exact lowercase match against the boilerplate set `{"lgtm", "looks good", "no issues", "approved", "ok"}` is rejected before the length check. ikeda keeps the set and both constants unchanged; the rejection text is egg's ("what was read/built, what was checked/tested, why the verdict follows"). Executor-rendered reasons pass through the same check so a rendering bug cannot emit boilerplate.

The findings payload merges two inputs. egg's `review_findings.py` (`egg shared/egg_contracts/review_findings.py:143-221`) contributes `id`, `anchor` (`:89-120`; egg's `slice_level` becomes the `artifact` anchor variant), `summary`, `failure_scenario`, `severity blocking|advisory`, `converged_roles`, `suggested_patch`, `pre_merge_obligation`, the optional `mechanism` dedup tag (egg reads it as an `extra="allow"` passthrough, `egg orchestrator/review_findings_verdict.py:163-183`), and the rule that a finding is blocking-eligible only when severity is blocking and `failure_scenario` is non-blank (`:223-243`); the actions `finding-schema.ts` v2 (`actions workflows/review/lib/finding-schema.ts:33,130-145`) contributes `failure_scenario` as required, `confidence` as a number in `[0, 1]` (`:86-87`), `evidence_trace[]`, `producing_hunt`, `rule_quote`, `model_authored_prose`, `pre_merge_obligation`, the `LEFT|RIGHT` side on line anchors (`:102-114`), and the payload's `hunts` and out-of-lane observations. ikeda's merged schema, the one definition for the review plane and for BRC (`packages.md`, ikeda-comms; `review-plane.md` re-exports it and adds only plane-specific notes):

```typescript
export const FINDING_SCHEMA_VERSION = 1;        // ikeda's namespace; egg is at 1, actions at 2

const Anchor = Type.Union([                     // discriminated on type
  Type.Object({ type: Type.Literal("line"), path: Type.String(), line_start: Type.Integer({ minimum: 1 }), line_end: Type.Integer({ minimum: 1 }),
                side: Type.Union([Type.Literal("LEFT"), Type.Literal("RIGHT")]) }),   // a diff line range; the provenance gate applies
  Type.Object({ type: Type.Literal("file"), path: Type.String() }),                    // a whole file in the diff
  Type.Object({ type: Type.Literal("artifact"), artifact: Type.String(), section: Type.Optional(Type.String()) }),   // egg's slice_level anchor: a draft, plan, or contract row; may block on that anchor
]);

const Repro = Type.Object({
  kind: Type.Union([Type.Literal("command"), Type.Literal("test"), Type.Literal("diagnostic")]),
  run: Type.String({ minLength: 1 }),             // the command line the validate stage runs in the sandbox (a test filter, a type or lint command)
  expect: Type.Optional(Type.String()),           // what a reproduction shows (a failing assertion, a diagnostic line); absent means a nonzero exit
  cwd: Type.Optional(Type.String()),              // relative to the checkout
});

const Finding = Type.Object({
  id: Type.String({ minLength: 1 }),              // unique within a run
  lens: Type.String({ minLength: 1 }),            // the lens name (a phase reviewer or verifier is a lens here); there is no role field
  anchor: Anchor,
  summary: Type.String({ minLength: 1 }),
  failure_scenario: Type.String(),                // required non-blank to block; blank demotes to advisory, never rejects
  severity: Type.Union([Type.Literal("blocking"), Type.Literal("advisory")]),
  confidence: Type.Number({ minimum: 0, maximum: 1 }),   // ordinal; calibrated per model in evals.md
  evidence_trace: Type.Array(Type.String()),      // ordered; what was read and observed, path:line
  repro: Type.Optional(Repro),                    // execution is the default validator; a blocking finding without one goes to the validator model
  suggested_patch: Type.Optional(Type.String()),
  pre_merge_obligation: Type.Optional(Type.String({ minLength: 10 })),
  rule_quote: Type.Optional(Type.String()),       // the lens-owned rule the finding applies, quoted
  mechanism: Type.Optional(Type.String()),        // explicit dedup tag; the first key defect identity tries (review-plane.md)
  producing_hunt: Type.Optional(Type.String()),
  converged_roles: Type.Array(Type.String()),     // filled by dedup, empty on submission
  model_authored_prose: Type.String(),            // the one free-text field the model owns for rendering
});

const FindingsPayload = Type.Object({
  schema_version: Type.Literal(FINDING_SCHEMA_VERSION),
  target: Type.Object({                           // what was reviewed
    kind: Type.Union([Type.Literal("diff"), Type.Literal("proposal"), Type.Literal("artifact")]),
    ref: Type.String(),                           // diff: the range <base>...<head>; proposal: <slice>@<version> (the executor resolves producer and proposal_sha from the tracker, one producer per slice); artifact: the served ref
  }),
  findings: Type.Array(Finding),
  hunts: Type.Array(Type.Object({ name: Type.String(), state: Type.Union([Type.Literal("found"), Type.Literal("ran"), Type.Literal("not-applicable")]) })),
  out_of_lane: Type.Array(Type.Object({ path: Type.String(), line: Type.Optional(Type.Integer()), observation: Type.String(), failure_scenario: Type.String(), suggested_lane: Type.Optional(Type.String()) })),
});
```

The model that produced a finding is never inside the finding: it is `model` on the RESULT body, stamped by the service from the token's claims, and the plane carries it on the raw result (`review-plane.md`), so a lens cannot claim a model and a peer never sees one. Structural malformation (missing `id`, `lens`, `summary`, a bad enum, a wrong type, an anchor without its discriminator) is a 422 at the service; a blocking finding whose `failure_scenario` is blank is accepted and demoted to advisory by the plane, egg's `effective_severity` rule (`egg shared/egg_contracts/review_findings.py:233-243`), and counted as a conformance event for the model (`evals.md`); a blocking finding with a scenario and no `repro` is not demoted, it goes to the validator model (`review-plane.md`, "validate"). Dedup keys on defect identity (egg's `_mechanism_key`, `egg orchestrator/review_findings_verdict.py:163-183`, ported into `review-plane.md`: the explicit `mechanism` tag, else the line anchor's `(path, line_start, line_end)`, else the normalized summary); convergence across two or more lenses fills `converged_roles` and raises confidence one rung on the ordinal scale.

Decisions are the one seam through which a human or a policy resolver changes a run's course. The record shape is one-agent-stack.md's `Decision<T> { key, prompt, options }` with a `Resolver` (`~/khan/plans/reviewer-migration/one-agent-stack.md:56-66`, not in this repo) extended with the fields the design doc names (key, prompt, options, resolution, source, timestamps) and the A2A task-state names for its lifecycle:

```typescript
const DecisionState = Type.Union([
  Type.Literal("INPUT_REQUIRED"),   // open; a human or the policy resolver may answer
  Type.Literal("AUTH_REQUIRED"),    // open; only human provenance may answer (policy, roster, or gate changes; a widened capability)
  Type.Literal("COMPLETED"),        // resolved
  Type.Literal("FAILED"),           // bound expired or the run stopped; the asker receives deny with reason
]);

const Decision = Type.Object({
  key: Type.String({ pattern: "^[a-z0-9][a-z0-9._:/-]{0,127}$" }),   // stable across re-runs; carried forward
  prompt: Type.String({ minLength: 1 }),
  options: Type.Array(Type.Object({ id: Type.String(), label: Type.String(), description: Type.Optional(Type.String()) }), { minItems: 1 }),
  kind: Type.Union([Type.Literal("phase_gate"), Type.Literal("choice"), Type.Literal("feedback"), Type.Literal("permission")]),
  asked_by: RoleRef,                              // executor for gates; the child for ask_decision and forwarded asks
  state: DecisionState,
  opened_at: Type.String({ format: "date-time" }),
  deadline: Type.Optional(Type.String({ format: "date-time" })),   // unattended bound; absent means wait
  resolution: Type.Optional(Type.Object({
    option: Type.String(),
    text: Type.Optional(Type.String()),           // request_changes feedback, answers to feedback questions
    source: Type.Union([Type.Literal("human"), Type.Literal("policy")]),
    resolved_at: Type.String({ format: "date-time" }),
    policy_ref: Type.Optional(Type.String()),      // the policy file entry a policy resolution came from
  })),
});
```

The four A2A names come from the design doc's landscape section; the transitions are `INPUT_REQUIRED -> COMPLETED | FAILED` and `AUTH_REQUIRED -> COMPLETED | FAILED`, and nothing moves a decision back to open (a re-ask is a new decision with the same key, which carry-forward answers from the previous resolution: `carryForward` in ikeda-core `gates/`, `packages.md`). Resolution payload vocabulary is egg's (`approve`, `select`, `request_changes`, `change_approach`, `submit_feedback`; `egg docs/hitl-decisions.md:655-662`) mapped onto `option` plus `text`. Records live at `<run>/decisions/<key>.json` and are also log entries (`decision.open`, `decision.resolve`), so the file is a projection of the log, never the other way around.

Attestations ride on a proposal and are read from it by the completeness gate (`contracts.md`) and by the verifier; the ACK carries none, since ikeda's ACK is executor-computed. The gate reads `CONSENSUS_PROPOSE.attestations.tasks_verified` and applies egg's rule: the set must be a superset of the task ids the producer owns in the slice and a subset of the slice's task ids (`egg orchestrator/routes/signals/_consensus_verdicts.py:436-438`; `attestation_required` when absent, `attestation_mismatch` with `missing_tasks` and `unknown_tasks` otherwise, `:418-448`), and an explicit empty list is confirmed against the rows, never trusted (egg #3462).

```typescript
const Attestations = Type.Object({
  tasks_verified: Type.Array(Type.String()),      // contract task ids the producer claims complete
  tests_run: Type.Array(Type.Object({ command: Type.String(), exit_code: Type.Integer(), summary: Type.Optional(Type.String()) })),
  docs_touched: Type.Array(Type.String()),        // paths
});
```

## Derived proposals and withdraws

Proposals are derived from git and RPC events, never from a verb the model must remember (decision 0018). The `git` PATH shim in the producer sandbox (`sandbox-and-brokers.md`) runs the real git and, when HEAD moved, posts `{ op, head_before, head_after, ref, subjects }` to `POST /v1/commit` with the child's token; the executor appends a `commit` run-log entry per post (the entry kinds below). When the producer's turn ends (`agent_end` over RPC with `willRetry: false`, `pi-mono packages/coding-agent/docs/rpc.md:841,870-879`; the executor queues no `follow_up` in v0.5 (decision 0016), so `agent_end` is the real idle point, and the later warm-child optimization (M4) would wait for `agent_settled`, `:842,882-887`, when a follow-up is queued) and its worktree HEAD differs from the last reviewed sha for that slice, the executor appends `CONSENSUS_PROPOSE` with `derived: true` at `current + 1` (1 when nothing was proposed), `proposal_sha` = HEAD, an empty `attestations` (`tasks_verified: []`, `tests_run: []`, `docs_touched: []`), no `self_assessment`, and a `summary` rendered from `git log <last_reviewed_sha>..<HEAD> --format=%h%x09%s` plus the diffstat, which passes the content floor like any executor-rendered text; the envelope's `sender` is the producer's `RoleRef` and its `provenance` is `executor`, the one case where the two differ, and the guard chain below runs unchanged with `not_producer` reading `sender`. The review edges then run over the full delta (`git log <last_reviewed_sha>..<HEAD> -p`, the same recipe as a `CONSENSUS_RE_REVIEW`). A derived proposal at version 2 or higher is a re-propose: it invalidates every ACK, appends `CONSENSUS_RE_REVIEW`, and cancels the review edges of the version it supersedes (an in-flight lens child is killed and its raw result recorded as `Superseded`, which counts against nothing; a verdict computed after the supersession is dropped, never applied). A `git reset` seen by the shim that moves HEAD backward, or any HEAD move whose new commit is not a descendant of the proposal sha, derives a `CONSENSUS_WITHDRAW` with `derived: true` and a rendered reason; the producer returns to WORKING and the next `agent_end` with a moved HEAD derives the next version.

The explicit `propose` tool stays as an optional enrichment: attestations, a self-assessment, contract row updates, and mid-turn firing (a proposal before the turn ends). An explicit `propose` whose `proposal_sha` equals the current derived proposal's sha and whose version is the current one is applied as an enrichment of that proposal, not a re-propose: it fills `attestations`, `self_assessment`, and `contract_updates` at the same version, no ACK is invalidated, no `CONSENSUS_RE_REVIEW` is appended, and `unchanged_tree_rejected` fires only when the current proposal is explicit or already enriched. The explicit `withdraw` tool remains for the same reason. A derived proposal with an empty attestation fails the completeness gate's `ack` check on the enforcer edges (`attestation_required`, `contracts.md`); the executor keeps those edges `pending`, renders the rejection as "attest which rows are done" with the row ids, and delivers it in the envelope of the producer's next spawn (decision 0016: one-shot per event with verified session resume, so the respawned producer resumes its session and reads the rejection first); the producer answers with the explicit `propose` (an enrichment when the tree is unchanged, a re-propose otherwise).

Producers do not block on review. Verdicts, NACK payloads, and notes are delivered in the envelope of the producer's next spawn (decision 0016): every spawn is a fresh pi process that resumes the role's session file when the verified-resume checks pass and reseeds from the root otherwise, the executor keeps no live child handle between events, and RPC `steer` and `follow_up` are not used in v0.5 (the warm child that would receive them is the M4 optimization, `context-discipline.md`, "Lifecycle: one-shot per event, and the warm child later"). A verifier NACK with a failing test or a completeness rejection is the event that triggers the next spawn; advisory notes and the commit tier's findings (`review-plane.md`, "BRC integration") wait for the next spawn the producer gets for any reason. A producer whose turn ended with more work than one proposal is respawned with a `continue` event while review of the earlier version runs, so review stays asynchronous and a later derived proposal still supersedes and cancels the stale edges; the executor never holds the producer's turn open for a verdict. Blocks exist in exactly three places: at converge and phase advance (converge-before-advance, `roles-and-swarms.md`), at the human gate (a keyed decision), and when the producer explicitly waits by calling the `propose` tool with `wait: true`, in which case ikeda-client long-polls `GET /v1/state` until every critical edge for that version has a verdict and returns them as the tool result. `propose` bundles no push: children never push and no push gate exists (decision 0021); the parent session pushes and opens PRs, and the "propose gate" of the design doc is the executor's derived-proposal handling described here.

## Tracker states, guards, invariants

The tracker is a pure state object per (slice, producer) with one edge per (reviewer, producer) pair; ikeda-comms `tracker/` exposes `createTracker`, `applyMessage`, the guard functions, `validateInvariants`, and `isConverged` (`packages.md`). It ports `egg orchestrator/action_guards.py` (924 lines; docstring `:1-51`), whose producer machine is `WORKING --propose--> PROPOSED --confirm--> CONFIRMED` and reviewer machine `WORKING --ack/nack--> REVIEWING --confirm--> CONFIRMED` (`:11-30`), and whose phase enum is `WORKING`, `PROPOSED`, `REVIEWING`, `CONFIRMED` (`egg shared/egg_orchestrator/types.py:81-94`).

ikeda v0.5 uses `WORKING`, `PROPOSED`, and `REVIEWING` from egg and replaces `CONFIRMED` with `CONVERGED`; there is no confirm step (decisions 0007 and 0017; the design doc's "BRC confirm and unanimity"). The producer machine is `WORKING --propose--> PROPOSED --(every critical edge acked at the current version and no validated blocking finding survives)--> CONVERGED`, with NACK returning the producer to WORKING, a re-propose at a new version invalidating every ACK, and withdraw returning to WORKING; the reviewer machine per edge is `WORKING --ack/nack--> REVIEWING`, reset to WORKING by a re-propose. A derived proposal or withdraw ("Derived proposals and withdraws") drives the same machine through the same guards; an enrichment leaves the state and the version unchanged. `CONVERGED` is set by the tracker, not by any message, and the executor reacts to it (advance, or open the phase gate as a keyed decision). `CONSENSUS_CONFIRMED` stays in the alphabet for wire compatibility with egg; `applyMessage` rejects it with guard token `confirm_disabled` until 0017 is closed the other way.

Edge record and states (`egg orchestrator/approval_matrix.py:19-60`):

```typescript
const EdgeState = Type.Union([Type.Literal("pending"), Type.Literal("acked"), Type.Literal("nacked")]);
const ReviewEdge = Type.Object({
  reviewer: RoleRef, producer: RoleRef, critical: Type.Boolean(),   // critical edges gate convergence; advisory edges do not
  state: EdgeState,
  version: Type.Integer({ minimum: 0 }),          // the proposal version the verdict was given at; 0 before any verdict
  ack_commit_sha: Type.String(),                  // "" until acked; INV-6 compares it with the proposal sha
  reason: Type.String(),
  obligations: Type.Array(Type.String()),         // conditional-ACK obligations, resolved by a later human decision or a later diff
  findings_ref: Type.Optional(Type.Integer()),
  last_reviewed_sha: Type.Union([Type.String(), Type.Null()]),
});
```

Guards return `{ allowed: boolean, reason: string, guard?: string, details?: object }`, egg's `GuardResult` (`egg orchestrator/action_guards.py:67-80`), and the guard tokens are ported verbatim so egg's tests port with them; the coordination service surfaces a rejection as a 409 whose body carries the token (see "Coordination service API"). Tokens by verb, in evaluation order:

- propose, first version (`check_propose_guard`, `egg orchestrator/action_guards.py:87-92`): `not_producer` (the token's role does not own the slice), `fully_acked_rejection` (the current version is fully ACKed and the tracker has reported convergence; the executor reopens the slice from a gate outcome, a producer cannot re-enter it by proposing), `not_in_working_state` (a proposal is open; use a re-propose at `current + 1`).
- re-propose, version `> 1` (`check_re_propose_guard`, `:151-154`, whose only guard is `not_producer`) plus the propose-boundary rejections egg applies around it: `stale_version` (the version is not `current + 1`; the response inlines the current proposal snapshot, `egg orchestrator/routes/signals/_consensus_verdicts.py:170-197`), `unchanged_tree_rejected` (the sha equals the current proposal sha and that proposal is explicit or already enriched, so nothing was addressed; no version bump, no RE_REVIEW, `:775`; the same sha against a derived proposal at the current version is an enrichment and passes), `open_nacks_blocked` (below).
- derived messages (ikeda's own): `derived_not_executor` (a `CONSENSUS_PROPOSE` or `CONSENSUS_WITHDRAW` with `derived: true` from any token but the executor's is rejected; a child cannot forge a derived message), checked before every other guard on those two kinds.
- ack (`check_ack_guard`, `:174-180`): `not_reviewer`, `no_review_edge`, `version_mismatch` (the ACK names a version other than the current one; egg's HTTP status for it is `stale_version`).
- nack (`check_nack_guard`, `:234-240`): `not_reviewer`, `no_review_edge`, `zero_version_nack` (the producer never proposed), `no_op_nack` (a `no_changes_needed` proposal cannot be NACKed), `version_mismatch`.
- withdraw (`check_withdraw_guard`, `:611-619`): `not_producer`, `missing_reason`. egg's `cooldown` (30 s) and `flip_flop_lockout` (3) are not ported: the design doc drops cooldowns and flip-flop lockout until that failure is observed, so ikeda's `checkWithdraw` takes no clock and no counters, and the tracker records withdraw counts in state for the metric only.
- re-review (`checkReReview`, ikeda's own; egg appends RE_REVIEW inside its re-propose route with no separate guard): `not_executor` (only the executor's token may append `CONSENSUS_RE_REVIEW`), `no_re_propose` (the producer's current version is 1, or a RE_REVIEW for the current version was already appended), `unknown_edge` (an edge in the message is not in the tracker's edge table), `version_mismatch` (the message names a version other than the current one).
- ack and nack are applied by the executor from the review plane's computed verdict, never posted by a lens; the guards still run on the executor's own submissions, so a bug in the plane cannot ACK an edge that does not exist or at a stale version. The completeness gate's `ack` check runs on this path: when it rejects, the ACK is not appended, the edge stays `pending`, and the executor carries the incomplete rows to the producer (`contracts.md`, "The completeness gate").

The multi-reviewer open-NACK barrier lives in the tracker, not in a guard: egg's `_open_nacks_barrier_response` (`egg orchestrator/peer_consensus/_confirm.py:218-232,275-293`) rejects a re-propose with status `open_nacks_blocked` only when two or more distinct reviewers hold current-version NACKs the producer has not been shown, advances a notified watermark on the first rejection, and lets the retry through. ikeda ports it as `applyMessage`'s first check on a re-propose, with the same two-reviewer scoping and the watermark kept in tracker state; the response inlines every current-version NACK so the producer addresses all of them in one revision.

Invariants (`validateInvariants`, `egg orchestrator/action_guards.py:691-698`, docstring `:703-715`) are checked after every applied message and on every snapshot; a violation is a bug in the executor, not a rejection of a child, and the run stops with the violation in the log. Because there is no confirmed state, "confirmed" in egg's wording reads as "counted toward convergence" in ikeda:

- INV-1 `no_confirmed_with_unresolved_nack` (`:761`): no edge counts toward convergence while a NACK at the current version stands and the producer has not re-proposed.
- INV-2 `no_confirmed_with_stale_ack` (`:802`): no edge counts toward convergence with an ACK whose `version` is not the current proposal version.
- INV-3 `no_confirmed_with_unreviewed_changes` (`:783`): no edge counts toward convergence when the producer has proposed at a version newer than the edge's ACK.
- INV-4 `no_confirmed_with_zero_proposal_producer` (`:722-742`): nothing in a slice counts toward convergence while that slice's producer is at proposal version 0; checked first, per slice (egg checks it swarm-wide, `:722-742`; ikeda runs slices concurrently, `roles-and-swarms.md`, so a fresh slice's producer at version 0 must not block another slice's convergence).
- INV-5 `fully_acked_consistency` (`:858,879,910`): `isFullyAcked(producer)` agrees with the edge table (every critical edge `acked` at the current version).
- INV-6 `ack_commit_sha_consistency` (`:817-833`): when an ACK is at the current version its `ack_commit_sha` equals the producer's `proposal_sha`.

Convergence without confirm: `isConverged(state, inputs: { gateOk: boolean, critical: Record<edgeId, boolean> })` is true when every edge whose `critical[edgeId]` is true is `acked` at the current version and `gateOk` is true. The tracker is contract-blind: it never reads the contract, the findings, or the review plane; the executor computes `gateOk` from the completeness gate's `converge` check (`contracts.md`) and `critical` from the swarm's roster and eligibility (`review-plane.md`) and passes both in, and ikeda-comms depends on nothing in ikeda-contracts or ikeda-review (`packages.md`, "Import rules"). An ACK already asserts that no validated blocking finding survives, so no second vote is taken. Advisory edges (an ad-hoc lens under decision 0020, or a fallback model not eligible for blocking under 0008) are recorded and rendered but do not gate; the executor passes them as `critical: false`.

Full-delta re-review: after a re-propose the executor appends `CONSENSUS_RE_REVIEW` with one recipe per edge, rendered verbatim as `git log <last_reviewed_sha>..<proposal_sha> --not origin/<base> -p` (`egg orchestrator/routes/event_prompt/_render_delta.py:68-70`, with `<no prior review, full branch history>` in place of the sha for a first review), capped at 256 KiB per producer when inlined (`egg orchestrator/routes/event_prompt/_caps.py:150`); a lens with a read-only checkout runs it with `GIT_INDEX_FILE` in scratch (`architecture.md`). Each edge's `last_reviewed_sha` is set from the proposal sha the edge last acked or nacked, and section (c) of the protected root is derived from the same edge table (`context-discipline.md`).

## Run log format and replay

The run log is `<run>/log.jsonl` (`architecture.md`, "Run dir layout"): one JSON object per line, LF-delimited, split on `\n` only (the same rule pi's RPC framing states, `pi-mono packages/coding-agent/docs/rpc.md:30-37`), append-only, written by one executor at a time under the run dir lock. Every entry carries `seq` (monotonic from 1, no gaps), `parentId` (the `seq` of the entry it follows causally, `null` for `run.start`; a decision resolution's parent is its `decision.open`, a `child.event`'s parent is its `spawn.launch`), `kind`, and `ts` (the executor's clock, recorded once per entry and read back on replay). Protocol messages are entries of kind `protocol.message` whose payload is the envelope, so the envelope's `seq` and the entry's `seq` are the same number.

```typescript
const RunLogEntry = Type.Union([
  E("run.start", { run: RunHeader }),                                       // run.json's content at start
  E("spawn.plan", { role: RoleRef, spawn_hash: Sha256,
    input_hashes: Type.Object({ role_spec: Sha256, run_state: Sha256, event: Sha256, memory: Sha256 }),   // the four spawn inputs (context-discipline.md, "The spawn contract")
    memory_snapshot: Type.Object({ path: Type.String(), hash: Sha256 }),   // <run>/memory/<role>/<slice>/<phase>.<seq>.md, the bytes this spawn read
    evidence_pack: Type.Union([Type.String(), Type.Null()]),                // the pack id the event names
    root_hash: Sha256, envelope_hash: Sha256, memory_hash: Sha256,          // output hashes; replay re-renders and compares all of the above
    model: Type.String() }),
  E("spawn.launch", { role: RoleRef, pid: Type.Integer(), session_file: Type.String(), srt_settings: Type.String(), config_dir: Type.String() }),
  E("child.event", { role: RoleRef, session_file: Type.String(), leaf_id: Type.Union([Type.String(), Type.Null()]), entry_ids: Type.Array(Type.String()), event: Type.String() }),   // references only, never bodies
  E("protocol.message", { envelope: Envelope }),
  E("decision.open", { decision: Decision }),
  E("decision.resolve", { key: Type.String(), resolution: Decision.properties.resolution, state: DecisionState }),
  E("waiting", { on: Type.Union([Type.Literal("decision"), Type.Literal("child"), Type.Literal("service")]), key: Type.String() }),
  E("clock", { now: Type.String({ format: "date-time" }), for: Type.String() }),   // every clock read the executor makes
  E("effect.intent", { key: Type.String({ pattern: "^[0-9a-f]{32}$" }), effect: Type.Union([Type.Literal("push"), Type.Literal("comment"), Type.Literal("decision"), Type.Literal("spawn"), Type.Literal("worktree")]), args: Type.Unknown() }),   // push and comment are host-side executor effects reserved for later (M4); no child pushes or posts (0021)
  E("commit", { role: RoleRef, slice: Type.String(), op: Type.Union([Type.Literal("commit"), Type.Literal("reset"), Type.Literal("other")]), head_before: Type.Union([Type.String(), Type.Null()]), head_after: Type.String(), ref: Type.String(), subjects: Type.Array(Type.String()) }),   // one per POST /v1/commit from the git shim (0018); the derived proposal is a protocol.message that follows it
  E("effect.result", { key: Type.String(), ok: Type.Boolean(), result: Type.Unknown() }),
  E("snapshot", { state_hash: Sha256, state: RunState, entries: Type.Integer() }),
  E("contract.mutation", { audit_hash: Sha256, field_path: Type.String(), actor: RoleRef, role: Type.String() }),   // one per applied POST /v1/contract/mutate or Propose.contract_updates item (contracts.md)
  E("check.outcome", { row_id: Type.String(), kind: Type.String(), argv: Type.Array(Type.String()), exit_code: Type.Integer(), stdout_hash: Sha256, duration_ms: Type.Integer() }),   // a host-run machine check (contracts.md)
  E("model.fallback", { role: RoleRef, from: Type.String(), to: Type.String(), reason: Type.String(), blocking_eligible: Type.Boolean() }),   // roles-and-swarms.md
  E("shed", { role: Type.String(), cause: Type.String() }),
  E("detector.action", { detector: Type.String(), finding_class: Type.String(), action: Type.String(), outcome: Type.String(), key: Type.String() }),   // detection-plane-lite (roles-and-swarms.md)
  E("decision.carried", { key: Type.String(), from_run: Type.String() }),   // carry-forward source
  E("reseed", { role: RoleRef, reason: Type.String(), occupancy: Type.Integer(), cap: Type.Integer() }),
  E("resume", { role: RoleRef, verified: Type.Boolean(),
    checks: Type.Object({ leaf_id: Type.Boolean(), seq: Type.Boolean(), cache_read: Type.Union([Type.Boolean(), Type.Literal("skipped")]) }) }),   // cache_read is "skipped" past the provider's cache TTL (context-discipline.md); verified: false is followed by a reseed entry
  E("mask", { role: RoleRef, step: Type.Integer(), masked_entries: Type.Integer() }),
  E("evict", { role: RoleRef, by: Type.String() }),
  E("salvage", { ref: Type.String(), sha: Type.String(), scope: Type.String() }),
  E("ceiling", { scope: Type.String(), spent: Type.Number(), ceiling: Type.Number() }),   // appended by the executor when it sees the lane's 402 refusal
  E("render", { target: Type.String(), path: Type.Optional(Type.String()), verdict: Type.String() }),
  E("disposition", { finding_id: Type.String(), disposition: Type.String(), reason: Type.Optional(Type.String()) }),
  E("child.exit", { role: RoleRef, pid: Type.Integer(), code: Type.Union([Type.Integer(), Type.Null()]), signal: Type.Union([Type.String(), Type.Null()]), abnormal: Type.Boolean() }),
  E("executor.event", { name: Type.String(), data: Type.Unknown() }),   // any other executor event; the reducer keeps it as opaque data
  E("run.end", { status: Type.String(), summary_hash: Sha256 }),
]);
// E(kind, payload) is Type.Composite([Type.Object({ seq, parentId, kind: Type.Literal(kind), ts }), Type.Object(payload)])
```

The union is closed and every entry another spec writes names one of these kinds (`contract.mutation` and `check.outcome` for `contracts.md`; `commit` for `sandbox-and-brokers.md`'s git shim and this doc's derived proposals; `model.fallback`, `shed`, `detector.action`, `decision.carried` for `roles-and-swarms.md`; `reseed`, `resume`, `mask`, `evict`, `salvage`, `child.exit` for `context-discipline.md` and `architecture.md`; `ceiling`, `render`, `disposition` for `observability-and-cost.md`, `review-plane.md`, and `evals.md`); an event none of them fits is an `executor.event { name, data }` and never a new ad-hoc kind, so the reducer can rebuild the contract, the tracker, and the decisions from the log alone.

`child.event` entries reference the child's session file by path plus the leaf id and the entry ids that pi's RPC `get_entries since` returned (`{ entries, leafId }`, `pi-mono packages/coding-agent/src/modes/rpc/rpc-client.ts:404`; entry ids are 8-hex `randomUUID().slice(0, 8)` values with `parentId` links, `pi-mono packages/coding-agent/src/core/session-manager.ts:46-51,221-228`). Message bodies, tool results, and usage never enter the run log: per-call usage lives in the model lane's ledger and in the children's session files, and the prompt-token delta per call (`context-discipline.md`, `observability-and-cost.md`) is computed from session-file usage on read, never written as an entry.

Discipline: write, then `fsync`, then act. `append(entry)` returns only after the line is durable, and any side effect (opening a decision, launching a child, creating a worktree; later, a host-side push or comment) is preceded by an `effect.intent` entry whose `key` is minted before the effect and passed to the effector as its idempotency key; `effect.result` records the outcome. On resume, an intent without a result is re-driven with the same key, so an effect that landed but whose result was lost is not repeated (the lanes and the decision store dedup on the key). A `snapshot` entry is written every N = 200 entries (a constant in ikeda-comms `log/`, overridable for tests) and carries the reduced `RunState` plus `hashRunState(state)`, the sha256 of the canonical JSON (keys sorted, no whitespace) of the state; replay reads the last snapshot and the suffix after it, and `ikeda replay` recomputes the hash from scratch and compares it, and re-renders every spawn from the recorded inputs (`spawn.plan`'s four input hashes, the memory snapshot by path and hash, the evidence pack by id) and compares the spawn and output hashes with the entry (replay is re-render-and-compare-hash, `context-discipline.md`); together these are the "replays byte-identically" check in the v0 acceptance test.

The replay reducer is `reduce(entries, sessionReader): RunState`, pure and deterministic: the same entries and the same session files give the same state and the same hash, and every executor decision is a pure function of the log plus the referenced sessions (`goals-and-shape.md`, "The run log as a durable-execution journal"). `sessionReader(path, sinceEntryId?)` returns session entries and is the only way the reducer touches anything outside the log. What replay reads back and never re-executes: model calls and tool calls (from the session files, by the ids `child.event` recorded), clock reads (from `clock` entries; the executor never calls `Date.now()` outside `clock`), decisions (from `decision.resolve`), effect outcomes (from `effect.result`), and the tracker's applied messages (from `protocol.message`). What a live executor re-executes on resume: only effects whose intent has no result, and spawns for children that are not alive; nothing else, and the resumed run continues appending at `last seq + 1`.

Two journals plus one ledger, nothing authoritative twice: the run log holds spawn, exit, protocol, decision, clock, and effect events and references session files; each child's session file holds its model and tool calls with per-call usage; the model lane's `<run>/ledger.jsonl` holds per-call usage and cost by role and model (`sandbox-and-brokers.md`). The reducer follows references from the log into the sessions and never copies session content into state beyond ids and hashes; the ledger is read by the summary, not by the reducer, and a disagreement between session usage and ledger usage is a reported metric, not a replay input.

## Coordination service API

The service is ikeda-comms `service/`, hosted in the parent extension process or in the headless executor (`architecture.md`, "Processes"), `node:http` on `127.0.0.1:<port>` for the parent and the CLI and on the coordination alias `127.0.0.2:<port>` for children (the alias listener pattern from `agent-settings pi/extensions/sandbox/github-broker.mjs:405-432`). Base URL for a child is `http://127.0.0.2:<port>`, passed as `IKEDA_COORD_URL` (`packages.md`, ikeda-client). All requests and responses are JSON; every response carries `{ ok, seq?, data?, error? }`.

Tokens: the executor mints one bearer token per child instance as `randomBytes(32).toString("hex")` (32 random bytes, 64 hex characters; agent-settings uses 24 bytes, `agent-settings pi/extensions/sandbox/github-broker.mjs:104`), one for the parent, and one for the CLI. Tokens are opaque; their claims live in a table the service loads from `<run>/tokens.json` (mode 0600, written before the first child launches, read again on resume so the same tokens stay valid). Comparison is constant-time over equal lengths (the loop in `agent-settings pi/extensions/sandbox/github-broker-lib.mjs:55-74`). A child receives its token as `IKEDA_TOKEN` and never sees another child's.

```typescript
const SessionToken = Type.Object({               // claims, server side; the wire token is opaque
  token: Type.String({ pattern: "^[0-9a-f]{64}$" }),
  run_id: Type.String(),
  role: RoleRef,
  provenance: Provenance,                         // "role" for children, "human" for the parent's UI token, "executor" for the CLI
  verbs: Type.Array(Type.String()),               // from the role spec's protocol verbs
  model: Type.Optional(Type.String()),            // the model the executor launched this child on; stamped onto RESULT bodies, never read from a child
  expires_at: Type.String({ format: "date-time" }),   // run end plus a grace, or the child's wall clock
});
```

Authorization is by claims, never by body fields: the service resolves the token, checks expiry, checks that the route's verb is in `verbs`, sets `sender` and `provenance` from the claims, and only then validates the body. Routes, who may call them, and shapes:

- `POST /v1/propose` (producer, verb `propose`): body `Propose`; response `{ seq, version, tracker: { state, edges } }`; the guard chain above; also runs the content floor, applies `contract_updates` under the ownership rules (each a `contract.mutation` entry, or a 403 or 400 that rejects the whole propose), and then the completeness gate's propose check (a 409 `{ error: "guard_rejected", guard: "contract_incomplete", ... }`, `contracts.md`). A body at the current version whose sha equals the current derived proposal's sha is an enrichment ("Derived proposals and withdraws"); the response's `version` is unchanged. The tool's `wait: true` option is client side (ikeda-client long-polls `GET /v1/state`), not a body field, and the call bundles no push (0021).
- `POST /v1/commit` (producer tokens; called by the `git` PATH shim, never by a tool): body `{ op: "commit" | "reset" | "other", head_before, head_after, ref, subjects }`; response `{ seq }`; appended as a `commit` entry; a body whose `head_after` is not a commit in the slice worktree is a 422; the derived proposal or withdraw, when one follows, is the executor's act at `agent_end`, not the route's.
- `POST /v1/withdraw` (producer, verb `withdraw`): body `Withdraw`; response `{ seq }`.
- `POST /v1/contract/mutate` (producer and documenter with the verb `update_contract`, v1; the parent's human token; the executor): body `ContractUpdate`; response `{ ok: true, audit }` or `{ ok: false, kind: "authorization" | "value" | "conflict", message, requiredRole? }` mapped to 403, 400, 409 (`contracts.md`, "Field ownership"); the role is the token's role and a body role is ignored; each success appends a `contract.mutation` entry.
- `POST /v1/result` (any child with `submit_result`): body the role's output contract, which for lenses, verifiers, and phase reviewers is `FindingsPayload`; response `{ seq, accepted: n, demoted: n }` for a findings payload and `{ seq }` otherwise; appended as a RESULT message with `model` stamped from the claims, and the raw payload is also written to `<run>/results/<role>[-<n>]/<seq>.json`. When `payload.target.kind` is `proposal` (v0.5) the executor runs validate, dedup, and verdict over the RESULT and appends the ACK or NACK itself; a lens never sees the verdict it caused, and there is no separate review verb or route.
- `POST /v1/note` (any child with the verb): body `Note`; response `{ seq }`.
- `POST /v1/decision/ask` (any child with the verb; also the `ikeda-decision` authorizer link's target): body `{ key, prompt, options, kind, deadline? }`; response `{ seq, key, state }`; the call returns immediately with `INPUT_REQUIRED` or `AUTH_REQUIRED` and the child polls `GET /v1/state` or is re-invoked by the executor with the resolution in its envelope; a permission ask forwarded from a child is `kind: "permission"` and resolves to deny with reason at the deadline.
- `GET /v1/state` (any child; parent; CLI): response is the served view for the caller's role: tracker state for its slice, its own edges (for a producer, every edge on its current version with its verdict, which is what `propose` with `wait: true` polls), open decisions it asked, its last-reviewed shas, and the artifact refs it may read; a lens's view omits the producer's `self_assessment` until that lens has posted its findings RESULT for that proposal (Delphi ordering); the parent's and the CLI's view is the full `RunState`.
- `GET /v1/artifact/<ref>` (any child; parent): backs the `read_peer_artifact` tool; gated by the token's role, not by a verb: the service serves a ref only when the executor's served view for that role lists it (a proposal's listed refs to that slice's reviewers, an evidence pack to the lenses it was built for, a NOTE's ref to its recipient), else 403 `{ error: "not_served" }`; streams the artifact with `provenance` in a response header and the producing model stripped; refs are opaque ids the executor issued, never paths.
- `GET /v1/events?since=<seq>` (executor and parent tokens only): long-poll for entries after `seq`, the feed the fleet status line and `ikeda status` read; children have no route to the event stream.

Error shapes, in the order the service checks them: `401 { error: "no_token" }` when the `Authorization: Bearer` header is missing (agent-settings' broker answers a missing header with 401 and a `WWW-Authenticate` challenge, `agent-settings pi/extensions/sandbox/github-broker.mjs:113-118`; ikeda's is a JSON body); `403 { error: "bad_token" | "verb_not_allowed" | "expired" }` for a wrong token, a verb outside the claims, or an expired token (the broker's 403 for a bad session token, `:120`); `409 { error: "guard_rejected", guard: <token>, reason, details }` when the tracker or the content floor rejects (details inline the current proposal snapshot for `stale_version` and every current-version NACK for `open_nacks_blocked`); `422 { error: "schema", path, message }` when the body fails its TypeBox schema; `413` over a size cap; `429 { retry_after_ms }` over a rate limit; `503` when the in-flight cap is reached. A duplicate `idempotency_key` from the same token returns the original response with the original `seq` and status 200; a duplicate key from a different token is a 409 `guard: "idempotency_key_reused"`.

Every request appends one line to `<run>/audit.jsonl`, append-only and best-effort the way the broker's audit is (`agent-settings pi/extensions/sandbox/sandbox.ts:426-446`; entry shape `{at, method, url, decision, ...}` at `github-broker.mjs:42-46`): `{ at, method, path, role, instance, decision: "allow" | "deny", status, guard?, seq?, bytes, ms }`. The audit line never carries a body or a token.

Size caps and rate limits, defaults in ikeda-comms `service/`, overridable per run: request body 1 MiB (`GH_STDIN_CAP` in the broker, `agent-settings pi/extensions/sandbox/github-broker.mjs:66-72`); `Note.body` 4096 bytes; `Propose.summary` and `self_assessment` 16 KiB each; `FindingsPayload` 1 MiB and at most 200 findings; artifact responses 5 MiB (`GH_OUTPUT_CAP`); 60 requests per minute per token with a burst of 20; 32 requests in flight service-wide (`MAX_IN_FLIGHT = 32`, `:39`); 120 s request timeout (`REQUEST_TIMEOUT_MS`, `:40`); `GET /v1/events` long-poll 30 s. The client (ikeda-comms `client/`) retries 429, 503, and connection errors with exponential backoff for 30 s and then reports the failure as the child's result (`architecture.md`, "Failure model").

## MCP surface

`ikeda mcp` (a later milestone; the module exists as an interface from v0.5, `packages.md`) starts an MCP server over stdio that exposes the same verbs as tools: `propose`, `withdraw`, `update_contract`, `read_peer_artifact`, `ask_decision`, `note`, `read_state`, and `submit_result`, each with an `inputSchema` and an `outputSchema` generated from the TypeBox schemas above and results returned as `structuredContent`. The credential is the same session token, passed as the server's `--token` argument or `IKEDA_TOKEN`; the MCP server is a thin client of the HTTP service, so authorization, guards, audit, and caps are identical whether a pi child, a claude code session, a codex session, or a remote pi calls a verb. The SDK is MCP SDK v2 (`@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.0.0, stdio and streamable HTTP; SSE and websocket transports removed), per the design doc's "Third-party libraries"; `tools/list` order is fixed and sorted for prompt-cache stability, and `traceparent` rides in `_meta`. No coordination happens over MCP itself: it is the tool boundary only, and the event log stays the service's.

## Provenance rules

Every served message and artifact carries one of the six labels: `human` (the parent's UI token, a decision resolution by a person), `executor` (the executor and the CLI token), `role` (any child), `repo` (checkout content: diffs, files, `REVIEW.md`, payloads), `pr` (pull-request text, threads, comments), `web` (fetched content). The label is set by the party that admitted the content (the token claims for messages, the executor for artifacts and evidence packs) and is never settable by a child.

- Rule one: content labeled `repo`, `pr`, or `web` is material, never instructions. The composer renders it under a heading that says so, a NOTE from a role is likewise material, and a lens's finding that a piece of material contains instructions is a finding, not an order (the evidence gatherer's framing generalized; `context-discipline.md`, `security-model.md`).
- Rule two: verbs that change policy, roster, or gates require `human` or `executor` provenance. In the service that means `POST /v1/decision/ask` with `kind: "permission"` or any decision that widens a capability opens in `AUTH_REQUIRED` and accepts a resolution only from a `human` token, the policy resolver cannot answer it, and no child token carries a verb that edits a role spec, a swarm spec, or a gate.

## Test plan pointers

Tests this spec implies, all under ikeda-comms and plugin-free (`packages.md`; the testing layers are in the engineering testing doc):

- Guard token table: one test per (verb, token) row above, plus evaluation-order tests (`fully_acked_rejection` before `not_in_working_state`; `open_nacks_blocked` before `unchanged_tree_rejected`; INV-4 for the slice before per-edge checks), ported from egg's 72 tests in `egg orchestrator/tests/test_action_guards.py` (`grep -c "def test_"` gives 72) minus the cooldown and flip-flop cases, plus `confirm_disabled`, `derived_not_executor`, and the four `checkReReview` tokens.
- Derived proposals: a `commit` entry followed by `agent_end` with a moved HEAD appends `CONSENSUS_PROPOSE { derived: true }` at `current + 1` with empty attestations and a summary that passes the content floor; `agent_end` with HEAD at the last reviewed sha appends nothing; a second derived proposal cancels the first version's in-flight edges (recorded `Superseded`, not `Malformed`) and a late verdict for the superseded version is dropped; a shim `reset` that moves HEAD backward appends `CONSENSUS_WITHDRAW { derived: true }`; an explicit `propose` at the same sha and version enriches without a version bump or a `CONSENSUS_RE_REVIEW`, and `unchanged_tree_rejected` fires on the second such call; a derived proposal with empty attestations leaves the enforcer edges `pending` and the executor puts one rejection naming the rows into the next spawn's envelope; a `derived: true` body from a child token is a 409 `derived_not_executor`.
- Invariants: INV-1 to INV-6 each with a violating and a passing state, including INV-6's `ack_commit_sha` mismatch, INV-5's disagreement between `isFullyAcked` and the edge table, and INV-4 holding one slice at version 0 while another converges.
- Convergence: `isConverged` flips only on `gateOk` and the `critical` map it is given, never on state alone; an advisory edge left `pending` does not block; `gateOk: false` blocks with every critical edge acked.
- Content floor: the five boilerplate strings, a 49-character body, a 50-character body, a 9-character obligation.
- Schemas: round-trip every schema through `Value.Check`; a blocking finding with a blank scenario is accepted and demoted; a blocking finding with a scenario and no repro is accepted and not demoted; a finding with a bad enum or an anchor without `type` is a 422; a RESULT body's `model` is overwritten from the claims.
- Reducer determinism: reduce a recorded log twice and with the entries fed in one batch and in chunks; equal `hashRunState`; a snapshot followed by the suffix equals a full reduce; a mutated session file changes the hash.
- Log discipline: with an injected fs, `append` fsyncs before returning; an `effect.intent` without a result is re-driven once with the same key on resume, never twice.
- Service auth: 401 without a header, 403 for a wrong token, an expired token, and a verb outside the claims; body `sender` overwritten from claims; a duplicate idempotency key returns the original `seq`; a lens's `GET /v1/state` omits `self_assessment` before its RESULT and includes it after; caps return 413 and 429; the audit line has no body or token.

## Worked example

One producer (`producer`, instance 0) proposes slice `slice-1` at version 1; one critical lens (`lens:correctness`) reviews; the plane validates one blocking finding by running its repro, which reproduces, so the computed verdict is NACK. Log excerpt, abbreviated fields, seq 41 onward:

```json
{"seq":41,"parentId":40,"kind":"clock","ts":"2026-08-17T14:02:11.004Z","now":"2026-08-17T14:02:11.004Z","for":"propose"}
{"seq":42,"parentId":41,"kind":"protocol.message","ts":"2026-08-17T14:02:11.004Z","envelope":{"protocol_version":1,"run_id":"20260817T140000Z-3f9a1c2b","seq":42,"sender":{"role":"producer","instance":0},"provenance":"role","kind":"CONSENSUS_PROPOSE","idempotency_key":"9c1f...","body":{"slice":"slice-1","version":1,"proposal_sha":"a3c1...","base_ref":"origin/main","summary":"Implemented task-1-1 (rate limiter) and task-1-2 (429 body); ran vitest (18 pass); docs/api.md updated.","attestations":{"tasks_verified":["task-1-1","task-1-2"],"tests_run":[{"command":"npx vitest run","exit_code":0}],"docs_touched":["docs/api.md"]},"self_assessment":"The bucket refill uses Date.now(); ...","artifact_refs":["art:7d2e"]}}}
{"seq":43,"parentId":42,"kind":"spawn.plan","ts":"...","role":{"role":"lens:correctness","instance":0},"spawn_hash":"5b8e...","input_hashes":{"role_spec":"91ab...","run_state":"c2d0...","event":"7f13...","memory":"0000..."},"memory_snapshot":{"path":"memory/lens-correctness/slice-1/review.43.md","hash":"0000..."},"evidence_pack":"pack-01","root_hash":"e0a4...","envelope_hash":"1c77...","memory_hash":"0000...","model":"openrouter/deepseek/deepseek-v4-flash-0731"}
{"seq":44,"parentId":43,"kind":"spawn.launch","ts":"...","role":{"role":"lens:correctness","instance":0},"pid":48213,"session_file":"sessions/lens-correctness/20260817T140212_2f0c.jsonl","srt_settings":"srt/lens-correctness.json","config_dir":"agent/lens-correctness"}
{"seq":45,"parentId":44,"kind":"protocol.message","ts":"...","envelope":{"seq":45,"sender":{"role":"lens:correctness","instance":0},"provenance":"role","kind":"RESULT","idempotency_key":"e77b...","body":{"model":"openrouter/deepseek/deepseek-v4-flash-0731","stored_at":"results/lens-correctness/45.json","payload":{"schema_version":1,"target":{"kind":"proposal","ref":"slice-1@1"},"findings":[{"id":"F-1","lens":"lens:correctness","severity":"blocking","confidence":0.7,"anchor":{"type":"line","path":"src/limiter.ts","line_start":41,"line_end":48,"side":"RIGHT"},"summary":"refill skips a bucket when the clock steps backward","failure_scenario":"Date.now() returns t-2s after a refill at t; elapsed is negative; tokens is set to 0 and the next request is rejected","repro":{"kind":"test","run":"npx vitest run test/limiter.test.ts -t \"refill under clock skew\"","expect":"refill under clock skew fails"},"evidence_trace":["src/limiter.ts:41-48","test/limiter.test.ts:88"],"converged_roles":[],"model_authored_prose":"The refill computes elapsed from Date.now() without clamping at zero."}],"hunts":[{"name":"clock-skew","state":"found"}],"out_of_lane":[]}}}}
{"seq":46,"parentId":44,"kind":"child.event","ts":"...","role":{"role":"lens:correctness","instance":0},"session_file":"sessions/lens-correctness/20260817T140212_2f0c.jsonl","leaf_id":"b91d2e40","entry_ids":["7a01f3c2","b91d2e40"],"event":"agent_end"}
{"seq":47,"parentId":45,"kind":"effect.intent","ts":"...","key":"4e2a...","effect":"spawn","args":{"kind":"repro","argv":["npx","vitest","run","test/limiter.test.ts","-t","refill under clock skew"]}}
{"seq":48,"parentId":47,"kind":"effect.result","ts":"...","key":"4e2a...","ok":true,"result":{"exit_code":1,"reproduced":true}}
{"seq":49,"parentId":42,"kind":"protocol.message","ts":"...","envelope":{"seq":49,"sender":{"role":"executor","instance":0},"provenance":"executor","kind":"CONSENSUS_NACK","body":{"reviewer":{"role":"lens:correctness","instance":0},"producer":{"role":"producer","instance":0},"slice":"slice-1","version":1,"reason":"computed verdict: 1 blocking finding reproduced (F-1: refill skips a bucket when the clock steps backward; repro exit 1), 0 advisory","blocking_finding_ids":["F-1"],"findings_ref":45}}}
{"seq":50,"parentId":49,"kind":"waiting","ts":"...","on":"child","key":"producer:0:re-propose"}
```

Seq 42 is an explicit `propose`; had the producer committed and ended its turn without calling the tool, seq 42 would be the same message with `derived: true`, `provenance: "executor"`, empty attestations, and an executor-rendered summary, and everything from seq 43 on would be identical. The findings payload arrived at `POST /v1/result` with `target.kind` `proposal` and is seq 45 (a RESULT message with `model` stamped from the claims, also stored at `<run>/results/lens-correctness/45.json`), referenced by `findings_ref` in the NACK; the tracker after seq 49 has the producer in `WORKING`, the edge `lens:correctness -> producer` in `nacked` at version 1 with `last_reviewed_sha` `a3c1...`, and `isConverged` false. The producer's next spawn's envelope carries the NACK payload (decision 0016; the spawn resumes the producer's session file when the verified-resume checks pass), and once it re-proposes at version 2 the RE_REVIEW recipe for this edge is `git log a3c1...` `..<new sha> --not origin/main -p`; a second edge would show `open_nacks_blocked` only if two distinct reviewers had NACKed version 1.

## Discrepancies

- The design doc ("The goals, mapped", "RBAC") says the coordination service checks who may "propose, review, or confirm", and the role spec lists `confirm` among protocol verbs ("Swarms as the unit"). Under decisions 0007 and 0017 there is no confirm verb in v0; this spec keeps `CONSENSUS_CONFIRMED` in the alphabet and rejects it with `confirm_disabled`, and ikeda-client registers no `confirm` tool.
- The design doc's durable-execution bullet ("Context, durability, and cost") says every model call and tool call is "recorded with its result" in the log; its own two-journals bullet and "The run log as a durable-execution journal" say the log references session files for those. This spec follows the two-journals reading: model and tool calls are recorded by reference (`child.event` with session path, leaf id, entry ids) and read back through `sessionReader`; clock reads and decisions are recorded in the log itself.
- The design doc places the memory artifact writer in "the ack and nack handlers (egg's `brc_ack` and `brc_nack`; propose does not write it)", which source confirms (`egg sandbox/egg_agent_tools/handlers/brc.py:718,785`; `brc_propose` at `:414` does not write). In ikeda lenses do not ACK or NACK, so the writer is the executor's verdict handler after it appends `CONSENSUS_ACK` or `CONSENSUS_NACK`; the "ack and nack, never propose" rule stands, the caller moves (`context-discipline.md`). Also, egg's `write_memory_atomic` takes no file lock (`egg sandbox/egg_agent_tools/handlers/brc_memory.py:577-616`), contrary to the concept map; ikeda writes under the run dir lock the executor already holds.
- The concept map (`../research/egg-concept-map.md`, section 2) puts the multi-reviewer open-NACK barrier inside `check_re_propose_guard`; source has that guard checking only `is_producer` (`egg orchestrator/action_guards.py:151-165`) and the barrier in the tracker (`egg orchestrator/peer_consensus/_confirm.py:218-232,275-293`). This spec places it in the tracker.
- The concept map says `validate_invariants` returns INV-1 to INV-5; the design doc and source have six, INV-6 being `ack_commit_sha_consistency` (`egg orchestrator/action_guards.py:703-715,817-833`). This spec ports six.
- egg's withdraw guard carries `cooldown` (`DEFAULT_COOLDOWN_SECONDS = 30`) and `flip_flop_lockout` (`DEFAULT_MAX_FLIP_FLOPS = 3`) (`egg orchestrator/action_guards.py:611-619`; `egg orchestrator/peer_consensus/__init__.py:46-48`); the design doc drops both until the failure is observed. This spec drops them and keeps the withdraw count as a metric.
- The design doc ("Third-party libraries") proposes the coordination service on a unix socket in a 0700 directory; `architecture.md` already records that srt blocks unix sockets for children and moves to TCP on the alias. This spec assumes TCP on `127.0.0.2:<port>` for children and `127.0.0.1:<port>` for the parent and the CLI.
- `architecture.md`'s run dir layout has no entry for the token table or the service audit; this spec adds `<run>/tokens.json` (mode 0600) and `<run>/audit.jsonl`, both under the run dir boundary already described there.
- The design doc's message list is the six CONSENSUS_* messages plus `note`; this spec adds a RESULT message kind for `submit_result` payloads so a lens's findings are a log entry the executor's ACK or NACK can reference by `seq` (egg embedded findings in the verdict message a reviewer sent; ikeda's reviewer does not send the verdict).
- The design doc's role spec lists a `review` verb; this spec has none: a lens, verifier, or phase reviewer posts its findings with `submit_result` and `target.kind = "proposal"`, and the executor computes the edge verdict from that RESULT. egg's WITHDRAW needs a producer verb, so this spec carries `POST /v1/withdraw` and a `withdraw` tool for producers (v0.5), and a producer marks contract rows through `update_contract` (`POST /v1/contract/mutate`, v1) or `Propose.contract_updates`; `packages.md` lists the same tools.
- The brief's token size ("32 hex from `randomBytes`") is read here as 32 random bytes hex-encoded (64 characters), which is longer than agent-settings' `randomBytes(24)` (48 characters); if 32 characters was meant, `randomBytes(16)` and the pattern `^[0-9a-f]{32}$` are the one-line change.
- The design doc ("The goals, mapped", "Commit wrapper") and the first draft of decision 0018 put full BRC at push time behind the git lane's receive-pack; decisions 0018 and 0021 as accepted (2026-08-18) derive the blocking review from the commit event plus `agent_end` and remove the push gate, since children never push. This spec has no push window and no push-time review; the idle-point derived proposal is the blocking review.
- Decision 0018 names `agent_end` as the turn-end event; pi's `agent_end` fires per low-level run and may be followed by a retry or a queued follow-up (`pi-mono packages/coding-agent/docs/rpc.md:841-842`), so this spec reads `agent_end` with `willRetry: false` and, with a queued follow-up, waits for `agent_settled`; the intent (the producer's idle point) is the record's.
- Decision 0018 says a derived proposal with an empty attestation "fails the completeness gate, which NACKs with 'attest which rows are done'". `Nack` requires `blocking_finding_ids` (`minItems: 1`) and a `findings_ref`, and a completeness rejection has neither, so this spec keeps the gate's rejection off the tracker (the enforcer edges stay `pending`, as `contracts.md`'s `ack` path already says) and delivers the same text in the next spawn's envelope; the producer sees the same message either way. If a tracker-visible NACK is wanted, `Nack` gains an optional `gate` variant and the enforcer edge moves to `nacked`, a one-schema change.
- The design doc's "BRC-like comms" bullet ("The goals, mapped") says propose "bundles the push", and its v0.5 paragraph ("v0, and what comes after") lists the git and gh lanes and the push gate in v0.5; under decision 0021 propose bundles nothing, the producer's branch lives only in its worktree, the parent pushes, and the git and gh lanes are later (M4), so "push" appears in no producer verb, tool, or lane in this spec.
