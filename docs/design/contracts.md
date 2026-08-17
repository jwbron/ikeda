---
title: "contracts"
status: spec, 2026-08-17; expands "Contract mechanism", "Analysis, plan, and contract reviewers", "Spec-driven tooling converged", "Contract completeness as the universal done", and "Decision records" in goals-and-shape.md; citation conventions in ../README.md
---

# Contracts

This doc fixes the contract JSON one run owns, who may write which field, the completeness gate that makes contract rows the universal "done", the machine checks that let a row reach `verified`, the plan parser, and the artifact registry. It expands `goals-and-shape.md` ("Contract mechanism", "Analysis, plan, and contract reviewers", the "Spec-driven tooling converged" bullet, "Contract completeness as the universal done", "Decision records") and does not restate its reasoning. Everything here lives in the ikeda-contracts directory (`packages.md`, "ikeda-contracts"); the wire path for a mutation is a coordination-service route described in `protocol.md`; the phase swarms that write the contract are in `roles-and-swarms.md`. Sources: egg's contract models, roles, validator, plan parser, and completeness gate; the actionable-plans plan-contract 1.0 grammar and schema (`~/khan/actionable-plans`); pi-subagents 0.50.0's evidence ladder (paths under `~/.pi/agent/npm/node_modules/pi-subagents`).

## The contract shape

One JSON file per run, `schemaVersion: "ikeda-1.0"`. It is egg's `Contract` (`egg shared/egg_contracts/models.py:903-1011`, schema version `1.4`) reduced to slices, tasks, acceptance criteria, decisions, and the audit log, merged with the actionable-plans plan contract (`actionable-plans schemas/plan-contract-1.0.json`). Ids follow actionable-plans (`AC-<n>`, `S-<n>`, `S-<n>-T-<m>`, `BL-<n>`, `OQ-<n>`, `R-<n>`) because the plan half is theirs and a human, actionable-plans' own tools, and egg's readers all meet the plan before they meet the protocol; egg's ids map one to one (`ac-N` to `AC-N`, `slice-N` to `S-N`, `task-N-M` to `S-N-T-M`) and the parser accepts both spellings on read and writes the canonical one. Effort class is not a field in either source (see Discrepancies); ikeda carries it as an `Effort` line in the task body.

```json
{
  "schemaVersion": "ikeda-1.0",
  "run": "20260817T101500Z-3f9a1c2b",
  "task_description": "one paragraph, the task anchor the protected root renders",
  "current_phase": "refine | plan | implement",
  "plan": {
    "plan_id": "PLAN-12", "title": "...", "source": {"system": "github|jira|none", "ref": "...", "epic_ref": null},
    "authored_by": "human|ai|human+ai", "status": "draft|in_review|approved|in_progress|complete|superseded",
    "summary": "...", "background": "...",
    "blockers": [{"id": "BL-1", "title": "...", "description": "...", "kind": "dependency|decision|external|infra|data", "blocks": ["S-2"], "status": "open|resolved", "resolution": null}],
    "open_questions": [{"id": "OQ-1", "title": "...", "question": "...", "impact_if_resolved_high": "...", "suggested_action": "...", "status": "open|resolved"}],
    "impact": {"expected_risk_level": "critical|high|medium|low", "maturity_level": "prototype|experiment|full_commit", "expected_product_areas": [], "scope_estimate": {"packages_touched": 1, "services_affected": [], "loc_estimate": "...", "slice_count": 1}, "constraints": [], "coordination_requirements": [], "risks": [{"id": "R-1"}], "human_review_needed": false, "human_review_reasons": []}
  },
  "acceptance_criteria": [
    {"id": "AC-1", "title": "...", "description": "...", "verification": "the Verification block, verbatim", "status": "pending|met",
     "verified": false, "check": {"kind": "command|test|diagnostic|manual", "argv": ["npm", "test", "--", "rate-limit"], "cwd": ".", "expected": {"exitCode": 0}, "timeoutMs": 300000}}
  ],
  "slices": [
    {"id": "S-1", "title": "...", "goal": "...", "depends_on": null, "satisfies_ac": ["AC-1"],
     "status": "pending|in_progress|complete|blocked", "commit": null, "worktree": null, "branch": "ikeda/<run>/S-1",
     "pr": {"title": "max 70 chars", "description": "..."},
     "validation": {"automated_checks": "...", "manual_verification": [], "pre_merge_steps": [], "post_merge_steps": []},
     "review_cycles": 0, "max_cycles": 3,
     "tasks": [
       {"id": "S-1-T-1", "title": "...", "description": "...", "acceptance": "...", "role": "producer|verifier|documenter", "files": ["src/a.ts"],
        "status": "pending|in_progress|complete|incomplete|blocked", "commit": null, "review_cycles": 0, "max_cycles": 3, "subtasks": [{"description": "...", "done": false}]}
     ]}
  ],
  "decisions": [
    {"key": "phase-gate:plan", "kind": "phase_gate|choice|feedback|permission", "prompt": "...", "options": [{"id": "approve", "label": "Approve"}], "asked_by": {"role": "reviewer_plan"},
     "state": "INPUT_REQUIRED|AUTH_REQUIRED|COMPLETED|FAILED", "opened_at": "...", "resolution": null, "phase": "plan"}
  ],
  "audit_log": [
    {"timestamp": "...", "actor": "producer-1", "role": "implementer|reviewer|human|system", "action": "create|update|delete|transition", "field_path": "slices.0.tasks.0.status", "old": "in_progress", "new": "complete", "reason": "..."}
  ]
}
```

Where each field comes from:

- From egg: `run` (egg's `pipeline_id`, `models.py:953`), `task_description` (`:934`), `current_phase` (`:963`; egg's enum is `refine`, `plan`, `apply`, `implement`, `:62,85-88`; ikeda drops `apply`), `acceptance_criteria[].verified` (`AcceptanceCriterion`, `:138`), the slice `status`, `commit`, `review_cycles`, `max_cycles = 3` (`Slice`, `:322-454`), the task `status` enum `pending|in_progress|complete|incomplete|blocked` (`TaskStatus`, `:31`), task `commit` (`^[a-f0-9]{7,40}$`, `:211-215`), `review_cycles`, `max_cycles = 3` (`:201-288`), `decisions[]` (egg's `Decision`, `:539-569`, reshaped into the keyed decision record below), `audit_log[]` (`AuditEntry{timestamp, actor, role, action, field_path, old_value, new_value, reason, checkpoint_id}`, `:816-827`; ikeda names the values `old` and `new` and drops `checkpoint_id`). Slice status has no `incomplete` in egg (`SliceStatus`, `:41`) and ikeda keeps that.
- From actionable-plans: `plan.*` (top-level required fields of the 1.0 schema: `version`, `plan_id`, `title`, `source`, `authored_by`, `status`, `summary`, `acceptance_criteria`, `blockers`, `open_questions`, `impact`, `slices`, `actionable-plans schemas/plan-contract-1.0.json:6-19`; `version` is fixed by the ikeda `schemaVersion` and `acceptance_criteria` and `slices` are hoisted to the top level so egg-style readers find them), acceptance `title`, `description`, `verification`, `status: pending|met` (`:68-78`), slice `title`, `goal`, `depends_on` (string or null, one parent, `:250-314`), `satisfies_ac`, `pr`, `validation`, task `title`, `description`, `acceptance`, `role`, `files`, `subtasks` (`:316-344`).
- ikeda's own: `schemaVersion`, `worktree` and `branch` on a slice (`architecture.md`, "Run dir layout": worktrees live next to the checkout), the `check` object on an acceptance row (below), the decision record (`protocol.md`'s `Decision` schema plus `phase` and `normalized_prompt`, `roles-and-swarms.md`), and the task `role` enum, which is `producer|verifier|documenter` rather than actionable-plans' `coder|tester|documenter` (`:326`) or egg's `coder|tester|documenter` (`egg docs/templates/plan.md:64-114`); the parser maps `coder` to `producer` and `tester` to `verifier` on read.

`Contract` is a typebox schema in `packages/ikeda-contracts/schema/contract.schema.json` (generated from the typebox definition, JSON Schema 2020-12, `additionalProperties: false` at every level, the way actionable-plans' schema is, `plan-contract-1.0.json:2-20`). Files on disk: `.ikeda/contracts/<run>.json` in the checkout, because a human edits it in an editor and actionable-plans' `actionable-plans-validate` can be pointed at the plan half; the run dir carries `contract.json` as the executor's working copy and the two are reconciled through the mutate route only, never by editing the run dir copy.

## Field ownership

Ported from `egg shared/egg_contracts/roles.py`. Contract roles are `implementer`, `reviewer`, `human`, `system` (`roles.py:11-21`); ikeda maps role kinds onto them: producer and documenter are `implementer`; verifier, lens, validator, and the phase reviewers are `reviewer`; the evidence gatherer and the executor are `system`; the person at the parent session is `human` (egg's mapping is `AGENT_ROLE_TO_CONTRACT_ROLE`, `egg shared/egg_contracts/agent_roles/_registry.py:112`). Paths use `slices.*` where egg uses `phases.*` (egg's ownership keys resolve through a `Contract.phases` alias for `slices`, `egg shared/egg_contracts/models.py:1232,1242`; see Discrepancies). Numeric indices normalize to `*` before lookup (`normalize_path`, `roles.py:99-116`); lookup is exact match, then longest `.*` prefix, then `DEFAULT_OWNER = Role.SYSTEM` (`get_field_owner`, `roles.py:119-144`; `roles.py:96`).

```typescript
export const FIELD_OWNERSHIP: Record<string, ContractRole | ReadonlySet<ContractRole>> = {
  // egg roles.py:37-40, 48
  "slices.*.tasks.*.commit": "implementer",
  "slices.*.tasks.*.notes": "implementer",
  "slices.*.tasks.*.files": "implementer",
  "slices.*.tasks.*.status": new Set(["implementer", "reviewer"]),
  "slices.*.tasks.*.role": "system",                       // roles.py:55
  "slices.*.commit": "implementer",                        // roles.py:61
  "slices.*.status": new Set(["implementer", "reviewer"]), // roles.py:64
  "slices.*.review_feedback": "reviewer",                  // roles.py:65-66
  "acceptance_criteria.*.verified": "system",              // egg: reviewer (roles.py:68); ikeda: only the harness
  "acceptance_criteria.*.status": "system",                // ikeda: follows verified
  "acceptance_criteria.*.check": "reviewer",               // ikeda: the verifier writes checks
  "current_phase": "system",                               // egg: reviewer (roles.py:70); ikeda: the executor advances phases
  "decisions.*": new Set(["implementer", "reviewer"]),     // roles.py:78 (create only, append-only guard below)
  "decisions.*.resolution": "human",                       // roles.py:79-82; resolution carries source and resolved_at
  "decisions.*.state": "system",                           // the executor moves state; a human resolution triggers it
  "plan.*": "implementer",                                 // the plan-phase producer writes the plan half; reviewers demote through open_questions
  "plan.status": "human",                                  // approved is the human gate (actionable-plans framework :787-790)
  "worktree": "system", "branch": "system", "run": "system", "schemaVersion": "system", "audit_log": "system",
};
export function canModify(role: ContractRole, path: string): boolean; // human: always true; system: only system-owned (roles.py:153)
```

Rules the validator applies, in order (`validateMutation(role, path, newValue, contract)` returning `{ valid, message, fieldPath, requiredRole? }`, egg's `ValidationResult`, `egg shared/egg_contracts/validator.py:20,55-60`):

- Ownership: `canModify(role, path)` or `authorization`.
- Demote-only reviewer writes: egg bars exactly one value, a `reviewer` setting `phases.*.tasks.*.status` to the literal `complete` (`validator.py:108-122`, "Reviewers may set 'incomplete', 'blocked', or 'pending' to flag a row"); slice status is unaffected in egg. ikeda extends the rule to `slices.*.status` (`complete` barred for reviewers) and to `acceptance_criteria.*.verified` and `.status` (reviewers cannot write them at all; only the harness sets `verified: true` and `status: met`, and a reviewer who disputes a verified row demotes the task that satisfies it or opens a decision).
- Human always allowed (`roles.py:153`), including promotions; every human write still lands in the audit log with `role: human`.
- System fields: written only by the executor and the harness (`role: system`); a child's token can never carry the system role (`protocol.md`, "Session tokens").
- Value: enum and pattern checks from the schema (`value`); commit SHAs `^[a-f0-9]{7,40}$`; ids by the patterns above.
- Append-only decisions: a mutation whose path is exactly `decisions.<idx>` for an existing index is a `conflict` (egg's #3427 guard, `validator.py:33`, `_DECISIONS_ENTRY_PATH_RE = ^decisions\.(\d+)$`); new entries append, resolution fields are human-owned.

The single mutate chokepoint. egg's is `POST /api/v1/contracts/<identifier>/mutate` (`egg orchestrator/routes/contracts.py:304-305`, prefix `:65`) with the role from an `X-Egg-Role` header, a dev-only body fallback, or `EGG_AGENT_ROLE` (`_role_from_request`, `:121`), forwarded by the gateway from the session-verified role (`egg gateway/contract_api.py:16,277`). ikeda's is one coordination-service route, `POST /v1/contract/mutate`, body `{ fieldPath, newValue, reason, expectedAudit? }`; the role is the token's role, a body role is ignored and logged as a conformance event; the service takes the run's contract lock, calls `applyMutation(contract, role, actor, path, value, reason)` (egg `apply_mutation`, `validator.py:127-134`), and returns `{ ok: true, audit }` or `{ ok: false, kind: "authorization" | "value" | "conflict", message, requiredRole? }` mapped to 403, 400, 409 (egg maps them the same way, `contracts.py:372-380`). Every successful mutation appends one `AuditEntry` to `audit_log` and one `contract_mutation` entry to the run log with the audit entry's hash; the executor's reducer replays mutations from the log, so the contract file is a materialization, not a second source of truth. `expectedAudit` (the length of `audit_log` the caller last saw) makes a stale write a `conflict`.

## The completeness gate

The gate is a pure function `checkCompleteness(contract, input): Rejection | null` with `input = { check: "ack" | "propose" | "converge", sliceId, enforcerRole?, producerRole?, attestation? }`, ported from `egg orchestrator/routes/signals/_consensus_verdicts.py:205-215` (`check` in `ack`, `confirm`, `noop_propose`, `propose`; ikeda's `converge` is egg's `confirm` since confirm is dropped, decision 0007). It runs only in the implement phase (`:281`) and only for critical review edges (egg limits `ack` and `confirm` to `CONTRACT_ENFORCER_ROLES = {reviewer_contract}`, `egg shared/egg_contracts/agent_roles/_registry.py:352`; ikeda's enforcer set is the verifier plus `reviewer_contract`, and the coordination service applies it to every ACK the tracker would count as critical).

- `ack`: the enforcer's ACK of a producer's proposal is rejected when any task row in the slice owned by that producer is `pending`, `in_progress`, `incomplete`, or `blocked`: `{ kind: "contract_incomplete", producer, sliceId, incompleteTasks }` (egg 409, `:330-341`). Rows are owned through the task `role` field and the producer's role kind.
- `ack` with every owned row complete: the ACK payload must carry `attestation.tasks_verified: string[]` and it must equal the set of the producer's task ids in the slice; missing gives `{ kind: "attestation_required", expectedTasks }`, a mismatch gives `{ kind: "attestation_mismatch", missingTasks, unknownTasks }` (egg `:418-448`).
- `propose`: a producer proposing while it owns an incomplete row in the slice is rejected (`:362-373`); a proposal that changes nothing is `noop_propose` (`:376-388`). Marking rows complete is therefore the last thing a producer does before `propose`, and the composer renders the incomplete rows into the producer's envelope so it can see them.
- `converge`: the tracker may report the slice converged only when no task row in the slice is incomplete (any role) and every acceptance row the slice satisfies is `verified` (`:346-355` for the row half; the `verified` half is ikeda's, from "Contract completeness as the universal done").
- Mark-after-NACK: when a producer later completes the rows, the NACK that a `contract_incomplete` rejection produced is released the way egg's `release_contract_nack` does (`egg orchestrator/peer_consensus/_recovery.py:324-329`), idempotent, restoring PROPOSED and logging a `CONSENSUS_NACK_INVALIDATED` (`protocol.md`).

Fail closed. egg returns `None` with a warning when the pipeline state, the worktree, the contract, or the slice cannot be read, so the gate skips (`_consensus_verdicts.py:270-314`), and it sits behind the `EGG_CONTRACT_ACK_GATE` kill switch (`egg orchestrator/contract_completeness.py:67,84`). ikeda refuses instead: an unreadable contract or an unknown slice is `{ kind: "contract_unreadable" | "unknown_slice" }`, the ACK or proposal is rejected, and the executor opens a keyed decision (`gate:contract-unreadable:<slice>`) rather than converging. The reason: egg's fail-open was a rollout guard over a live fleet with a separate state store; in ikeda the contract is one file the executor owns and materializes from its own log, so "cannot read it" is a bug in the run, and a gate that opens on its own bug would let a slice converge with rows nobody verified, which is the one thing the design says never happens. There is no kill switch; a swarm that does not want the gate does not own contract rows (a `/review` run has no contract).

## Machine checks and the evidence ladder

Every acceptance row carries `check` (schema above): `kind` is `command` (argv, exit code and optional stdout regex), `test` (a test file or filter the repo's runner executes; `argv` is the runner invocation the verifier writes), `diagnostic` (a type or lint command whose exit code is the check), or `manual` (no argv; `expected` names the human step and the row can reach `checked` but never `verified` by the harness; a human marks it through a keyed decision, `source: human`). Fields: `argv: string[]`, `cwd` relative to the slice worktree, `expected: { exitCode?: number, stdoutMatches?: string }`, `timeoutMs` (default 300000). The verifier writes checks (`acceptance_criteria.*.check` is reviewer-owned) from the row's `verification` text during the plan phase's contract review or at the start of the slice; a producer may propose a check in its attestation but cannot write the field.

The harness runs checks host-side, never inside the child that claims them: `runCheck(check, worktree): CheckOutcome` launches `srt --settings <run>/srt/harness.json <argv>` with the slice worktree mounted read-only plus a scratch dir, network off (`sandbox-and-brokers.md`), and records `{ rowId, kind, argv, exitCode, stdoutHash, durationMs, model: null, at }` in the run log; a passing outcome is the only writer of `verified: true` (role `system`). Outcomes are memoized per (worktree HEAD, check hash), pi-subagents' "results memoized per workspace state" (`pi-subagents docs/tool-reference.md:271-279`), so a re-review does not rerun unchanged checks.

The evidence ladder is pi-subagents' `evidenceStatus` (`pi-subagents docs/tool-reference.md:301-311`): `claimed` (the child finished and says so; no structured evidence), `attested` (a structured attestation arrived: `tasks_verified`, `tests_run`, `docs_touched`; `protocol.md`, "Attestations"), `checked` (structural checks passed: files exist, changed files within the slice scope, the cross-artifact check below), `verified` (a configured host-run check passed; "child-reported command success does not count", `:308`). ikeda drops pi-subagents' fifth state `review-required` because every slice already runs through review edges. A row's `status: met` and `verified: true` are set together by the harness at `verified`; a `manual` check tops out at `checked` until a human decision.

The cross-artifact check is the completeness gate's sibling and runs before a slice may close (`crosscheck(contract, sliceId, diff): CrossCheckResult`, pure, in `packages/ikeda-contracts/src/crosscheck.ts`), the mechanical half of the seven conformance checks (`actionable-plans docs/actionable-plan-framework.md:853-863`; the model-judged half stays with `reviewer_contract`):

- Coverage: every `AC-<n>` is in some slice's `satisfies_ac` and every `satisfies_ac` entry exists (`unreferenced-ac`, `unknown-ac-reference`, `actionable-plans src/actionable_plans/crossfield.py:381,410`); every acceptance row the slice satisfies has a `check` (`ac-missing-check`, ikeda's).
- Consistency: changed files in the slice diff are within the union of its tasks' `files` plus generated and lock files (C2, `framework.md:858`; code `task-file-out-of-scope`), ids unique and well-formed (`duplicate-id`, `malformed-id`, `crossfield.py:197-248,311,346`), `depends_on` names an existing slice and the parent graph is acyclic (`unknown-depends-on`, `cyclic-depends-on`, `:442,478`), `blocks` references existing slices or `all` (`:507`).
- Unchecked tasks: any task not `complete` or any subtask not `done` without a note (C3, `:859`; code `unchecked-task`); an open blocker that blocks the slice or `all` (C5, `:861`; `open-blocker`, always blocking); an open question whose `impact_if_resolved_high` names the slice (C6, `:862`; `open-question`, surfaced as a keyed decision, never auto-passed).
- Result: `{ ok, findings: [{ code, severity: "block" | "warn", ids, message }] }`; any `block` finding keeps the slice open. The verdict names are actionable-plans' `ALIGNED`, `DRIFT`, `BLOCKED` (`framework.md:865-872`) so a human who knows the bot reads the same words.

## The plan parser

Two grammars, one contract. `parsePlan(markdown): PlanContract` and `renderPlan(contract): string` live in `packages/ikeda-contracts/src/plan-parser.ts` and round-trip: `parsePlan(renderPlan(c))` deep-equals `c` for every valid contract, and `renderPlan(parsePlan(m))` is byte-stable on the second pass (the first pass normalizes ids and whitespace).

The canonical grammar is actionable-plans' (`actionable-plans docs/actionable-plan-framework.md:209-449`): a fixed set of `##` sections in canonical order (`## Meta`, `## Summary`, optional `## Background`, `## Acceptance Criteria`, `## Blockers`, `## Open Questions`, `## Impact & Risk`, one `## Slice S-<n>: <title>` per slice; `:211-213`, linter `LINT001 missing-section`); records delimited by `###` headings (`##` for slices) whose heading carries the id and optional title (`:214-217`); a field header, the contiguous run of `- <Key>: <value>` bullets under the heading with a fixed key set per record type (`:218-222`, `LINT002 unknown-field-header-key`, `LINT003 body-shaped-header-value`); a free body captured verbatim (`:223-226`); body labels, a line that is only a bold label such as Verification, Mitigation, Rollback, Resolution, Description, Acceptance, opening a named block that becomes a contract field (`:227-236`); checklists `- [ ]` and `- [x]` for `#### Subtasks`, `Manual verification`, `Pre-merge steps`, `Post-merge steps` (`:251-256`); code fences opaque, HTML comments dropped, `(none)` for an empty optional value or section (`:257-261`). Record shapes: `### AC-<n>: <title>` with `Status: pending|met` and a required Verification block (`:313-320`); `### BL-<n>` with `Kind`, `Blocks`, `Status` and a Resolution block once resolved (`:322-328`); `### OQ-<n>` with `Status` and required blocks "If resolved high" and "Suggested action" (`:330-335`); `## Impact & Risk` with `Risk level`, `Maturity`, `Product areas`, `Human review needed`, then `### Scope Estimate`, `### Constraints`, `### Coordination Requirements`, and `### Risk R-<n>` records (`:337-359`); `## Slice S-<n>` with `Depends on` (one id or `(none)`) and `Satisfies`, the pre-subheading body as `goal`, then `### PR`, `### Validation`, and `### Task S-<n>-T-<m>: <title> (<role>)` with `Files` and a required Acceptance block (`:361-408`; task heading regex `^Task\s+(S-\d+-T-\d+)(?:\s*:\s*(.+?))?\s*\(([a-z]+)\)\s*$`, `actionable-plans src/actionable_plans/parser.py:119-121`). Tasks cite requirements only through the slice's `Satisfies` (`:387-388`), which is why the coverage check is per slice. Cross-field rules are the eleven rule ids listed under the cross-artifact check plus `resolved-blocker-missing-resolution`, `risk-missing-human-review-block`, `impact-missing-human-review-reasons`, `slice-count-mismatch` (`crossfield.py:529-606`); the parser rejects on any of them, it does not warn (`framework.md:434-449`). ikeda's additions to the grammar: an `Effort: S|M|L` line in the task body (`../plan/README.md`), a `Role` vocabulary of `producer|verifier|documenter` with `coder` and `tester` accepted as aliases, and a `Check` block under an AC (a fenced json `check` object) that fills `acceptance_criteria[].check`; every addition is a body block or an alias, so a plan ikeda writes still validates under `actionable-plans-validate` (unverified: the validator's tolerance of an unknown body label was not exercised in this pass; the framework says unrecognized-label text is appended to the primary field, `:227-236`).

The egg-compatible grammar is the yaml-tasks fence, kept so egg's plans and templates load: a ```` ```yaml ```` or ```` ```yml ```` fence whose first line is `# yaml-tasks` (`egg shared/egg_contracts/plan_parser/_models.py:328-331`), keys `pr: {title, description, test_plan, manual_steps}` and `slices: [{id, name, goal, dependencies, tasks: [{id, description, acceptance, role, files}]}]` with `phases:` and `depends_on:` as legacy aliases (`egg docs/templates/plan.md:64-114,148-158`; known slice keys `_KNOWN_SLICE_KEYS`, `_models.py:106-117`). Validation ported from `_validators.py`: `validateForest(slices)` (duplicate ids, more than one parent, cycles; `:29,90`), `validateSliceFileOverlap(slices)` (pairs sharing a normalized path where neither is an ancestor; `:134`, egg #3046), `validateTaskRoleAlignment(slices)` (`:362`); all return `string[]` and never throw. Parse priority is egg's (`parse_plan`, `_orchestration.py:33`): fence, then yaml frontmatter `tasks:`, then markdown; ikeda puts the actionable-plans grammar first and the fence second, and a document carrying both is an error. Ids from the fence normalize to canonical (`TASK-1-2` and `task-1-2` to `S-1-T-2`, `slice-1` and `1` to `S-1`).

`PlanContract` is the `plan` object plus `acceptance_criteria` and `slices` above (typebox, exported from ikeda-contracts); the JSON Schema for the actionable-plans half is vendored as `packages/ikeda-contracts/schema/plan-contract-1.0.json` at the sha the citations name, with `additionalProperties: false`, `slices.minItems: 1`, `task.role` widened to the ikeda vocabulary, and the ikeda additions as optional properties; a plan is valid only if it validates against both the vendored schema and the ikeda contract schema.

## The artifact registry

`packages/ikeda-contracts/src/artifacts.ts` exports `ARTIFACTS: Record<ArtifactKind, ArtifactSpec>` with `ArtifactSpec = { schemaId, producers, consumers, path, provenance }`. Producers are role kinds or `executor`; storage is either the run dir (`architecture.md`, "Run dir layout") or `.ikeda/` in the checkout for the two files a human edits with an editor; provenance is the label the run log stamps (`security-model.md`).

| kind | schema id | producers | consumers | path | provenance |
| --- | --- | --- | --- | --- | --- |
| analysis draft | `ikeda.analysis-draft.v1` (markdown, sections fixed by the refine template) | refine producer | reviewer_refine, human, plan producer | `<run>/artifacts/analysis.md` | role |
| plan | `ikeda.plan.v1` (the actionable-plans grammar) | plan producer, human | reviewer_plan, executor (parsePlan), actionable-plans tools | `<checkout>/.ikeda/plans/<run>.md` | role or human |
| contract | `ikeda.contract.v1` (this doc) | executor (materialized), human | every role via `read_state`, verifier, reviewer_contract | `<checkout>/.ikeda/contracts/<run>.json`, working copy `<run>/contract.json` | executor |
| findings payload | `ikeda.findings.v1` (`protocol.md`, the finding schema) | lens, reviewer_phase, verifier | validate, dedup, verdict stages; the producer via the NACK envelope | `<run>/results/<role>[-<n>]/<seq>.json` | role |
| evidence pack | `ikeda.evidence-pack.v1` | evidence gatherer (host-side function in v0) | lenses | `<run>/evidence/<pack-id>/pack.md`, `tails/<lens>.md` | executor |
| run summary | `ikeda.summary.v1` | executor | human, `ikeda status`, evals | `<run>/summary.json` | executor |
| review.md | `ikeda.review-render.v1` | render stage | human, `/review` UI | `<run>/review.md` | executor |
| decision record | `ikeda.decision.v1` | executor (opened), human or policy (resolved) | executor, composer (directives), carry-forward | `<run>/decisions/<key>.json` | human, policy, or executor |
| memory artifact | `ikeda.memory.v1` (egg's `render_memory` sections) | ack and nack handlers | composer at spawn | `<run>/memory/<role>/<slice>/<phase>.md` | role |
| salvage ref | `ikeda.salvage.v1` (a git ref plus a log entry) | executor | next spawn's recovery notice, human | `refs/heads/ikeda/recovered/<run>/<scope>/<short_sha>` | executor |
| handoff manifest | `ikeda.handoff.v1`, pi-subagents' shape kept readable | executor at slice close | human, pi-subagents tooling, salvage | `<run>/handoffs/<slice>.json` | executor |

The handoff manifest keeps pi-subagents' top-level `{ version: 1, runId, mode, source, cwd, createdAt, updatedAt, groups }` and per-child `{ index, agent, status, summary, outputPath?, structuredOutputPath?, sessionPath?, patch: { path, branch, changed, diffStat, filesChanged, insertions, deletions } }` (`pi-subagents src/runs/shared/parallel-handoff.ts:93-153`) so a pi-subagents reader can open it; ikeda adds `slice`, `contractRows`, and `verified` under an `ikeda` key rather than changing theirs. A manifest whose `runId` is not this run's is rejected on read, as theirs is (`:90-92`).

## Tests

- Schema: round-trip of a full contract through typebox `Value.Check` and `Value.Encode`; every enum value; the id patterns in both spellings; a contract with an unknown key fails.
- Ownership: egg's `test_roles.py` cases ported (`test_numeric_indices_replaced`, `test_implementer_fields`, `test_shared_fields`, `test_system_fields`) plus ikeda's `verified` and `current_phase` changes; property test that `canModify("human", p)` is true for every path in the schema.
- Validator: `test_reviewer_cannot_promote_to_complete` on task and slice status; reviewer cannot write `verified`; `decisions.<idx>` overwrite is a `conflict`; stale `expectedAudit` is a `conflict`; every rejection kind maps to its HTTP status in the service test.
- Completeness gate: egg's 49 gate tests as fixtures (`egg orchestrator/tests/test_contract_completeness_gate.py`: slice and role scoping, complete slice returns null, no slice id scans all); attestation required and mismatch; `converge` blocked by an unverified acceptance row; unreadable contract yields `contract_unreadable` and never null.
- Checks and ladder: a `command` check that passes sets `verified` and `met` in one audit entry with `role: system`; a child-supplied "passed" attestation leaves the row at `attested`; a `manual` check tops out at `checked`; memoization keyed on (HEAD, check hash).
- Cross-artifact: actionable-plans' parser fixtures reused (`cyclic_depends_on.plan`, `unreferenced_ac.plan`, `slice_count_mismatch.plan`); a diff touching a file outside task scope is `task-file-out-of-scope`; an open blocker on `all` blocks every slice.
- Parser: round trip on the actionable-plans example plans (`plans/PLAN-0-rate-limit/PLAN-0.md` parses to the committed `.contract.json` fields it shares); egg's `test_validate_forest.py` and `test_validate_slice_file_overlap.py` cases on the fence path; a document with both grammars is rejected; `coder` and `tester` normalize to `producer` and `verifier`; second-pass byte stability of `renderPlan`.
- Registry: every artifact kind has a schema that validates its example under `docs/design/examples/`; every path template resolves inside the run dir or `.ikeda/`.

## Discrepancies

- `goals-and-shape.md` ("Contract mechanism") says requirements carry "testable scenarios (EARS or Given/When/Then)". The actionable-plans grammar prescribes neither: an AC is free markdown plus a required Verification block, and the linter flags verifications that restate the criterion (`actionable-plans README.md:49`, `actionable-plans docs/actionable-plan-framework.md:945-948`). This spec keeps the Verification block as the scenario carrier and does not add an EARS field.
- The design doc's plan says tasks carry an effort class (S, M, L; `../plan/README.md`); no effort or sizing vocabulary exists in the actionable-plans grammar or schema (the nearest is `### Scope Estimate`, `framework.md:343-344`). This spec puts `Effort` in the task body as a labelled line so the plan still validates upstream.
- egg's ownership keys are `phases.*` (`egg shared/egg_contracts/roles.py:37-66`) resolved through the `Contract.phases` alias for `slices` (`models.py:1232,1242`); this spec keys on `slices.*` and accepts `phases.*` on read only in the egg import path.
- egg's completeness gate fails open when state cannot be read (`egg orchestrator/routes/signals/_consensus_verdicts.py:270-314`) and sits behind a kill switch (`egg orchestrator/contract_completeness.py:67`); this spec fails closed and has no kill switch, for the reason given under "The completeness gate".
- egg bars only the literal `complete` for reviewers on task status (`egg shared/egg_contracts/validator.py:108-122`) and gives `acceptance_criteria.*.verified` and `current_phase` to the reviewer (`roles.py:68,70`); this spec bars `complete` on slice status too, moves `verified` and `current_phase` to `system`, and says why under "Field ownership".
- egg's `Finding` model has no `mechanism` field; it is an `extra="allow"` passthrough that the dedup key reads when present (`egg orchestrator/review_findings_verdict.py:163-183`; `egg shared/egg_contracts/review_findings.py:143-221`). ikeda's finding schema in `protocol.md` declares `mechanism` as an optional field so the dedup key is typed; the artifact registry above cites that schema.
- The task `role` enum differs across the three sources (egg and actionable-plans `coder|tester|documenter`; ikeda `producer|verifier|documenter` per decision 0007); the parser maps on read and the vendored plan schema is widened, so an ikeda plan is not byte-valid under the upstream 1.0 schema for its `role` value. Marked as a known deviation for the actionable-plans reader; a follow-up may propose the alias upstream.
- `packages.md` describes the plan parser as "yaml-tasks fence and the actionable-plans grammar"; this spec makes the actionable-plans grammar canonical and the fence the compatibility path, which is a precedence choice the package summary did not state.
- `protocol.md`'s coordination-service API lists `propose`, `withdraw`, `review`, `result`, `note`, `decision/ask`, `state`, `artifact`, and `events` and no contract route; this spec adds `POST /v1/contract/mutate` (v1, with the phase swarms) with the error kinds above, to be folded into that list.
