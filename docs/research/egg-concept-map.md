# egg: conceptual map for a lightweight re-implementation on `pi`

> Corrections found on review (2026-08-17, see ../reviews/00-goals-and-shape.draft2.review.md): the BRC memory artifact is written by `brc_ack` and `brc_nack` only (`sandbox/egg_agent_tools/handlers/brc.py`), never by propose, and the ~505/~586 line refs below are stale; salvage refs live under `egg/recovered/<pipeline_id>/<scope>/<short_sha>`; transcript provenance at push came with #3692 (`016c25ba9`), while #3278 is the redis session-state store and the cold-start lesson; #1480 is not citable in egg (use #1481, landed via PR #1494); `action_guards.py` checks six invariants (INV-6 is `ack_commit_sha` consistency); the delta command in code is `git log {sha}..{proposal_commit_sha} --not origin/{base} -p` (`..HEAD` is the legacy form); the 0.996 root-cache figure is opus-only and cold reseeds sit near 0.972; composer caps are 4000 chars (task, feedback), 2000 chars (memory excerpt), 10240 bytes (envelope).


Read from `/home/jwies/khan/egg`. All paths absolute. Line numbers cited where I verified them; egg's own docs warn line refs drift, so function/symbol names are the stable anchors.

## Orientation

Two facts shape everything below.

1. **egg's central design lesson** (`/home/jwies/khan/egg/README.md:82-89`): "Mechanics live in code; judgment lives in models." Waiting, routing, state exchange, verdict arithmetic, and health detection are deterministic code. The model is consulted only for judgment. This is the single most transferable idea.
2. **egg agents are one-shot per event.** Since #2908/#3164 the orchestrator owns the BRC wait and spawns a fresh short-lived pod per actionable event (`/home/jwies/khan/egg/docs/architecture/orchestrator.md:750-824`). Everything about memory, anchors, context discipline, and session resume exists because the handler is stateless. On `pi`, if a subagent can be spawned per event with a composed prompt, the same shape applies directly; if you keep long-lived subagents, most of item 4 becomes unnecessary.

---

## 1. The SDLC pipeline phases

### (a) Problem solved

Turn an issue/epic/free-text prompt into reviewed, mergeable PRs while funneling every consequential judgment to a human, and while making "the agent said it's done" not the completion criterion.

### (b) Mechanics today

**Phases.** `PipelinePhase` StrEnum at `/home/jwies/khan/egg/shared/egg_contracts/models.py:62`:

| Phase | Producers | Reviewers | Exit |
|---|---|---|---|
| `refine` | `refiner`, `simplifier` | `reviewer_refine`, `reviewer_agent_design` (egg repo only), `first_principles_reviewer` | Human gate |
| `plan` | `architect`, `task_planner`, `risk_analyst` (dual-role), `simplifier` | `reviewer_plan`, `risk_analyst` | Human gate |
| `apply` (conditional, Jira-epic only) | `applier` | none | Human gate |
| `implement` (terminal) | `coder`, `tester` (dual-role), `documenter` | `reviewer_code`, `reviewer_code_holistic`, `reviewer_contract`, `reviewer_security`, `reviewer_concurrency` | Consensus + green gate + human merge |

There is **no separate review, verify, docs, or PR phase**. Review is inline in every phase via BRC. Docs is a producer role (`documenter`) inside implement. The `PR` phase was hard-removed in #2777 (`models.py:73-81`); the context PR `egg/<pipeline_id>/work -> main` opens up-front at the plan-to-implement boundary and slice PRs stack onto it. `orchestrator/README.md:44-54` still lists `review`/`pr` phases; that table is stale.

**Roles.** Canonical registry: `/home/jwies/khan/egg/shared/egg_contracts/agent_roles/` (barrel + `_core.py`, `_refine_roles.py`, `_plan_roles.py`, `_implement_roles.py`, `_oversight_roles.py`, `_registry.py`). Five categories (`AgentCategory`): EXECUTION, ANALYSIS, REVIEW, UTILITY, INTERFACE. Full spec per role in `/home/jwies/khan/egg/docs/reference/agent-roles.md`.

Notable role semantics worth carrying:
- **Dual roles**: `tester` produces tests AND reviews the coder (`agent-roles.md:308-372`); `risk_analyst` produces a risk register AND reviews `architect` + `task_planner` (`agent-roles.md:164-177`).
- **`first_principles_reviewer`** never NACKs. It attacks the *seed* (the operator's task statement) and escalates redirects as phase-scoped HITL decisions carrying a full `redirect_seed`; adopting it rewrites `contract.task_description` and re-runs refine (`agent-roles.md:88-110`, `apply_first_principles_redirect` / `_restart_refine_phase`).
- **`simplifier`** is producer-only with a `wake_only` edge; it writes a jargon-free human companion (`{id}-analysis-human.md` / `{id}-plan-human.md`) that leads the HITL gate comment (`agent-roles.md:112-130`).
- **`evidence_gatherer`** is a read-only utility that runs *ahead of* a review wave (see item 5).
- **`architect` owns slice composition** (#2809): emits a binding `architect-slices.yaml` the `task_planner` copies verbatim.

**Prompt templates.** Two sources:
- Shared *criteria* markdown in `/home/jwies/khan/egg/shared/prompts/`: `code-review-criteria.md`, `code-review-holistic-criteria.md`, `security-review-criteria.md`, `concurrency-review-criteria.md`, `contract-review-criteria.md`, `agent-design-criteria.md`, `autofixer-rules.md`, plus `REVIEWER-SYNC.md` (the contract that keeps the GitHub-Action PR reviewer and the in-pipeline SDLC reviewer aligned).
- Prompt *assembly* in Python at `/home/jwies/khan/egg/orchestrator/routes/pipelines/`: `_prompt_phase.py`, `_prompt_agent.py`, `_prompt_review.py`, `_prompt_reviewer.py`, `_criteria.py`. `_build_brc_preamble` and `_build_producer_orientation` live here.
- Document templates for humans/agents: `/home/jwies/khan/egg/docs/templates/{analysis,plan,phase-completion,feedback}.md`.
- Repos can override criteria by dropping `.egg/review-rules.md`.

**How roles get their contracts.** "Contract" is overloaded in egg. Three distinct things:
1. *Role contract* = the role's behavioural spec, injected as section (a) of the protected root (`/home/jwies/khan/egg/shared/egg_anchor/protected_root.py`) and as prompt text from the registry.
2. *File-access contract* = `/home/jwies/khan/egg/shared/egg_restrictions/patterns.py` (`AGENT_PATTERNS`), single source of truth for per-role write boundaries; the gateway `PhaseFilter` derives `FileRestriction` objects from it. `.egg/phase-permissions.json`'s `file_restrictions` key is deprecated.
3. *SDLC contract* = the JSON state document (item 3).

Task assignment: plan YAML carries an optional `role` field per task -> `ParsedTask` -> contract `Task.role`; `_build_role_context()` filters tasks per role at implement time (`agent-roles.md:564-602`).

**Slice DAG in implement.** `/home/jwies/khan/egg/docs/architecture/slice-dag.md`.
- Contract field is `slices[]` (renamed from `phases[]` in #2137, with a load-time Pydantic migration shim).
- The DAG must be a **forest**: at most one parent per slice. `validate_forest()` in `/home/jwies/khan/egg/shared/egg_contracts/plan_parser/_validators.py` also does DFS cycle detection. A second validator `validate_slice_file_overlap()` (#3046) rejects unordered slices that touch overlapping files, because unordered slices fork from the same base and their edits guarantee-collide.
- Both validators run twice: at propose time (`_validate_plan_extensions` in `orchestrator/routes/signals/_validation.py`, so the producer is still alive to fix it) and at populate time.
- `/home/jwies/khan/egg/orchestrator/slice_scheduler.py` is pure Python (no I/O). Runtime states: `PENDING -> READY -> RUNNING -> COMPLETE`, plus `FAILED` (arms a 60 s grace, then marks the transitive downstream subtree `BLOCKED_ON_FAILED_DEPENDENCY`) and `TEARDOWN`. API: `iter_ready`, `mark_spawned`, `record_cycle`, `record_complete`, `record_failure`, `poll_cascades`, `teardown_slice`, `respawn_slice`, `all_done`.
- Run loop `_run_implement_phase_slices` (`orchestrator/routes/pipelines/_run_implement.py`) drains waves, spawns slices in parallel via a ThreadPoolExecutor bounded by `EGG_ORCH_MAX_PARALLEL_SLICES` (default **1**) and a process-wide `EGG_ORCH_GLOBAL_MAX_PARALLEL_SLICES` (default 4).
- **One branch per slice, shared by all roles in that slice**: `egg/issue-N/slice-M`. Child slices fork off the parent slice's integration branch; roots fork off the latest completed chain tip or `egg/issue-N/work`. Per-role branches were rejected because the slice PR's diff would render empty.
- Per-slice BRC trackers keyed `{pipeline_id}/{slice_id}`.
- On consensus: evidence-reachability gate (#3125/#3572), per-slice green gate (`slice_green_gate.py`, `EGG_SLICE_GREEN_GATE` default `on`), then `create_slice_pr`. A stacked-PR reconciler daemon thread retargets orphaned children when parents merge.

### (c) Minimum viable local version

- Three phases: refine, plan, implement. Drop apply entirely unless you need Jira.
- Roles as **markdown role files + a small registry dict**: `{role -> {category, phase, criteria_file, write_globs, reviews: [producers]}}`. That single dict replaces `agent_roles/`, `patterns.py`, and `review_graph.py`.
- Keep: `refiner` + one refine reviewer + `first_principles_reviewer`; `architect`/`task_planner` merged into one `planner` unless you want the slice-authority split; `coder`, `tester` (dual-role), `documenter`; `reviewer_code` + `reviewer_security` (the two highest-yield lenses per egg's own criteria files).
- Slice DAG MVP: a plan YAML with `slices: [{id, goal, dependencies, tasks:[{id, description, acceptance, role, files}]}]`, `validate_forest` + cycle check + file-overlap check (roughly 150 lines, portable verbatim from `_validators.py`), a wave scheduler with `max_parallel=1`, and one git branch per slice off its parent. Stacked PRs collapse to a local branch stack; humans merge.
- Keep `simplifier` only if a non-engineer reads the gates.

### (d) Deployment-tied vs runtime-agnostic

| Runtime-agnostic | Deployment-specific |
|---|---|
| Phase set + human gate at each boundary | k8s Job spawning, per-slice worktrees on hostPath |
| Role registry, categories, dual-role pattern | Gateway-derived `FileRestriction`, `403 restricted_path_modified` |
| Shared criteria markdown + prompt assembly split | `.egg/phase-permissions.json` phase filter |
| Forest/cycle/file-overlap plan validation | Stacked-PR reconciler, cross-repo merge gate, `Slice.repo` |
| Slice DAG + wave scheduling + failure cascade | Global process-wide slice admit semaphore |
| Architect-owns-slicing, planner-fills-tasks split | Green-gate runner Job, `activeDeadlineSeconds` budgets |

---

## 2. BRC: Broadcast-Review-Converge

### (a) Problem solved

Concurrent agents are unreliable self-assessors and rubber-stamp each other. Orchestrator-tallied "I'm READY" votes carry no information. BRC replaces orchestrator-decreed consensus with agents individually confirming after reviewing each other's *actual git artifacts*.

Canonical docs: `/home/jwies/khan/egg/docs/guides/agent-teams.md` (design rationale, research foundations) and `/home/jwies/khan/egg/docs/guides/concurrent-execution.md:338-770` (operational reference).

### (b) Mechanics today

**Topology.** Asymmetric and sparse: reviewers evaluate producers, never each other. 11 directed edges for the default implement phase instead of ~56 for full pairwise (`agent-teams.md:54-76`). `reviewer_contract` holds a CRITICAL edge to *every* producer since #3114.

**Message types** (`/home/jwies/khan/egg/orchestrator/message_store.py:64-108`):

```
PROGRESS, STATUS, AGENT_FAILED, HANDOFF, HEARTBEAT, OVERSEER_ALERT, NUDGE
CONSENSUS_PROPOSE, CONSENSUS_ACK, CONSENSUS_NACK, CONSENSUS_WITHDRAW,
CONSENSUS_CONFIRMED, CONSENSUS_RE_REVIEW,
CONSENSUS_OBLIGATION_RESOLVED  (#2338)
CONSENSUS_REOPENED             (#3124, CONFIRMED -> WORKING replay)
CONSENSUS_NACK_INVALIDATED     (#3470, contract-blocked NACK release)
```
`QUESTION` was **removed** (#1897) because it had no reliable respondent. Reviewer questions live inside NACK rationales; "blocked on peer X" is `HEARTBEAT --state WAITING_ON_ROLE`.

**State machines** (`concurrent-execution.md:447-500`):
```
Producer: WORKING --propose--> PROPOSED --confirm--> CONFIRMED
          PROPOSED --NACK--> WORKING          (auto-transition)
          PROPOSED --withdraw--> WORKING      (cooldown + flip-flop capped)
          PROPOSED --push--> PROPOSED         (auto re-propose, version++)

Reviewer: WORKING --ACK/NACK--> REVIEWING --confirm--> CONFIRMED
          CONFIRMED --CONSENSUS_RE_REVIEW--> REVIEWING (un-confirm)
```
Dual-role agents must reach CONFIRMED independently on both machines.

**Action guards** (`/home/jwies/khan/egg/orchestrator/action_guards.py`, the canonical protocol spec; `PeerConsensusTracker` delegates before mutating):

| Guard | Preconditions |
|---|---|
| `check_propose_guard` | Is producer; not already fully-ACKed in PROPOSED |
| `check_re_propose_guard` | Multi-reviewer NACK aggregation barrier: >=2 distinct open NACKs -> HTTP 409 `open_nacks_blocked` inlining every NACK, once; retry advances version |
| `check_ack_guard` | Is reviewer; review edge exists; version match |
| `check_nack_guard` | Same, with `nack_version` |
| `check_confirm_guard` | **Global zero-proposal** (any producer anywhere at v0 blocks every confirm), per-reviewer zero-proposal, version-match on all ACKs, no unresolved NACKs, producer fully-ACKed by critical reviewers |
| `check_withdraw_guard` | Is producer; reason required; `cooldown_seconds` (30) elapsed; `max_flip_flops` (3) not exceeded |

`validate_invariants()` returns `InvariantViolation` lists for INV-1..INV-5 (no confirmed agent with unresolved NACK / stale ACK / unreviewed changes / zero-proposal producer; `is_fully_acked` consistency).

**Other rejections at the propose boundary:**
- `stale_version` 409 (verdict targets a superseded version; response inlines the current proposal snapshot).
- `unchanged_tree_rejected` 409 (#3395/#3415): re-propose whose `commit_sha` equals the current one is rejected on both `handle_propose` and `handle_re_propose`.
- Content floor: BRC bodies must be >=50 chars, non-boilerplate, else HTTP 400 before any state mutation.
- Attestation shape validation: `/home/jwies/khan/egg/orchestrator/attestation_schemas.py`.

**"Propose bundles the push."** Two layers:
1. `mcp__brc__propose` (and CLI `egg-orch consensus propose --push`) both delegate to `consensus_push()` in `/home/jwies/khan/egg/sandbox/egg_agent_tools/push.py`, which calls the gateway's `POST /api/v1/git/push` **directly, bypassing the git wrapper**, with `"consensus_push": true` in the JSON body.
2. The gateway blocks *direct* `git push` for any session with a `pipeline_id` unless that marker is present (403, error text names `mcp__brc__propose`). `/home/jwies/khan/egg/gateway/README.md:146-179`, killswitch `PIPELINE_PUSH_ENFORCEMENT=false`. This makes "all changes are reviewed" structural rather than detection-based (#2028; the earlier `EGG_CONCURRENT_MODE=true` gating left a gap that thrashed agents through a three-layer error cascade).
Push failure short-circuits the handler: no proposal is sent for an un-pushed artifact.

**Quorum/verdict rules.** Unanimity among *critical* reviewers on the current version. `is_fully_acked()` requires an ACKED entry at the current proposal version from every critical reviewer. Verdict variants: ACK, NACK, and **conditional ACK** (`--pre-merge-condition "..."`, persisted on the approval-matrix edge, version-scoped, rendered as a "Pre-merge Obligations" section on the PR; `/home/jwies/khan/egg/docs/reference/conditional-ack.md`). `mcp__brc__resolve_obligation` clears one in-cycle; the producer cannot self-resolve.

**Re-review delta command.** The literal contract (`orchestrator.md:1082-1113`, unit-test-pinned):
```
git log {last_reviewed_commit_sha}..HEAD --not origin/{base_branch} -p
```
Intentionally the **full** delta since the prior review, not the orchestrator's `changed_artifacts` subset, because the re-review must be a fresh adversarial review. The same command is used by the GitHub PR reviewer (`action/build-review-prompt.sh`) per `REVIEWER-SYNC.md`.

**Delphi redaction.** Before a reviewer submits its own verdict, polls return `CONSENSUS_PROPOSE` with `body` cleared, `metadata.payload` stripped to `{version, commit_sha}`, and `metadata.delphi_redacted=True`. After the verdict, full message. Redaction not withholding, because withholding deadlocked discovery (`concurrent-execution.md:654-664`).

**Generic no-op propose** (#3027): `--no-changes-needed --no-changes-reason "..."`. Counts as proposing (unblocks the global zero-proposal guard), `is_fully_acked()` returns True immediately, no reviewer edges created. Implement phase only; rejected in refine/plan where the draft *is* the deliverable, and rejected if the producer still owns incomplete contract rows.

**MCP surface** (`/home/jwies/khan/egg/docs/reference/agent-tools.md:120-135`), all in-process SDK MCP, no network service:

| Tool | Effect |
|---|---|
| `mcp__brc__propose` | push (default true) then `CONSENSUS_PROPOSE` |
| `mcp__brc__ack` | ACK; optional `pre_merge_condition`, `pre_merge_condition_resolved_in_diff` |
| `mcp__brc__nack` | NACK with blocker list |
| `mcp__brc__confirm` | CONFIRMED; `ok=False, status="pending_acks"` is transient (CLI exit code 2) |
| `mcp__brc__get_state` | full consensus state, slice-scoped by `EGG_SLICE_ID` |
| `mcp__brc__list_blocking` | roles currently blocking |
| `mcp__brc__read_peer_artifact` | merged live `/brc-transcript` + local `.egg-state/brc-history/*.json`, paginated, Delphi-redacted server-side |
| `mcp__brc__resolve_obligation` | clear a conditional-ACK obligation in-cycle |
| `mcp__brc__send_heartbeat` | typed state transition |

**No blocking-wait tools by design** (#2211/#2908/#3157): "agents never wait on the bus."

**BRC memory artifact.** `/home/jwies/khan/egg/docs/architecture/brc-memory.md`. Path `.egg-state/agent-outputs/<role>/brc-memory-<pipeline-id>.md`, scoped per `(pipeline, role, slice_id, phase)`. Written by `brc_ack`/`brc_nack` (`/home/jwies/khan/egg/sandbox/egg_agent_tools/handlers/brc.py:505` and `:586`), read by `compose_event_prompt`. Markdown with three sections:

```
## Codebase / change model          (distilled prose)
## Per-producer assessment
### <producer-role>
- producer, last_reviewed_commit_sha (40-char), prior_verdict (ACK|NACK|conditional-ACK),
  prior_nack_reasons, prior_conditional_obligation, enrichment_sha, summary_of_assessment
## Decision log                      (capped at last 20, distill-on-write)
```
Atomic write (tempfile + fsync + `os.replace` under a file lock). Fail-closed path constructor: raises before creating anything if `EGG_AGENT_ROLE` is empty or no pipeline id resolves. Modes `EGG_BRC_MEMORY` = `full` (default) / `write-only` / `off`. Explicitly **ephemeral coordination state, not durable audit material**: the durable backstop is `reconstruct_tracker_from_messages`. `prior_nack_reasons` clears on the next ACK. `enrichment_sha` lets `enrichment_is_stale()` mark the agent-authored summary stale once the producer re-proposes; agent-authored content is treated as a claim, the deterministic layer plus the git-log delta stay authoritative.

**Durable history.** At each phase boundary the orchestrator writes `.egg-state/brc-history/{identifier}-{phase}.md` (human) and `.json` (machine) filtered by `BRC_HISTORY_TYPES`, committed to the work branch and linked from the context PR body. `_write_brc_history` also persists mid-phase so a reseeded session can re-derive anchors.

### (c) Minimum viable local version

A single-process BRC is a small amount of code, and it is the highest-value thing to carry.

- **Tracker**: a dict per `(run, slice)` with per-role `{phase, proposal_version, commit_sha, artifacts}` and an approval matrix `{(reviewer, producer) -> {state, version, reason, condition}}`. Persist as one JSON file; that gives you restart replay for free.
- **Guards**: port `action_guards.py` verbatim in spirit. The six guards plus INV-1..INV-5 are the protocol. They are pure functions over the tracker; no infrastructure.
- **Messages**: keep the 6 `CONSENSUS_*` types plus `CONSENSUS_RE_REVIEW`. Drop `HEARTBEAT`, `NUDGE`, `AGENT_FAILED`, `OVERSEER_ALERT`, `HANDOFF` unless you have concurrency to coordinate. Append-only JSONL is the message store.
- **Propose bundles the push**: locally this becomes "propose bundles the commit". A `propose` tool that runs `git commit`/`git tag` (or records the tree SHA) and records the proposal in one call, and a rule (or a git pre-push/pre-commit hook) that a producer's tree only becomes reviewable through that tool.
- **Delphi**: trivially implemented by not putting the producer's summary in the reviewer's prompt until the reviewer's verdict is recorded.
- **Re-review delta**: keep the exact `git log A..HEAD --not origin/base -p` command. Cheap and load-bearing.
- **Memory artifact**: keep it, essentially unchanged, if subagents are one-shot. Six fields, 20-entry decision log, atomic write. If your subagents are long-lived within a review cycle, defer it.
- **Verdict content floor**: keep the >=50-char / anti-boilerplate check and the artifact-reference requirement. `agent-teams.md:194` calls this "the primary anti-sycophancy mechanism."
- Drop: flip-flop lockout, cooldowns, the aggregation barrier, and obligation resolution until you observe the failure they fix.

### (d) Deployment-tied vs runtime-agnostic

| Runtime-agnostic | Deployment-specific |
|---|---|
| The three phases, the two state machines, all six guards, INV-1..5 | Redis Streams transport, `XREAD BLOCK` long-poll |
| Asymmetric review topology; producers vs reviewers | Orchestrator REST signal routes, HTTP 409 envelopes |
| Delphi redaction | Server-side redaction in the polling endpoint |
| Costly-signal attestations; artifact-reference requirement | `attestation_schemas.py` wire validation at a network boundary |
| Propose-bundles-the-push as a *rule* | Gateway `consensus_push` marker + 403 enforcement |
| Full-delta re-review command | `compose_event_prompt` 10 KB envelope, k8s env injection |
| BRC memory artifact schema and staleness stamping | Per-pod worktree path resolution, role write-allowlist coverage |
| BRC history as a committed artifact | `.egg-state/` layout, context-PR body composition |

---

## 3. Contracts

### (a) Problem solved

Give the pipeline a single structurally-verified state document that an agent **cannot** unilaterally mark complete, so "done" is a checked claim rather than an assertion. Also: give a reviewer a concrete obligation list to verify against.

### (b) Mechanics today

**Data shape.** `Contract` in `/home/jwies/khan/egg/shared/egg_contracts/models.py`, schema `v1.4`, instance at `.egg-state/contracts/{identifier}.json`, JSON Schema at `.egg/schemas/contract.schema.json`. Shape (`/home/jwies/khan/egg/docs/architecture/sdlc-pipeline.md:84-125`):

```json
{
  "schemaVersion": "1.4",
  "issue": {"number":133,"title":"...","url":"..."} | null,
  "task_description": "<full untruncated operator seed + identity anchor>",
  "current_phase": "implement",
  "slices": [{"id":"slice-1","name":"...","status":"in_progress",
              "dependencies":[], "serialized_chain_order":[],
              "parent_branch_at_creation":null, "integration_base_sha":null,
              "repo":"owner/name"|null,
              "tasks":[{"id":"task-1-1","description":"...","status":"complete",
                        "commit":"abc1234","role":"coder","files_affected":[],
                        "gaps":[], "review_cycles":1}]}],
  "acceptance_criteria": [...], "decisions": [...], "feedback": {...},
  "pr": {"title","description","test_plan","manual_steps","context_pr_number"},
  "workflow_owner": "...", "audit_log": [...]
}
```
Every schema bump ships a Pydantic `model_validator` migration that runs at load and persists on next save (1.1 -> 1.2 hard-removed three `pr.context_*` fields; 1.3 added `task_description`; 1.4 added `Slice.repo`).

**Lifecycle.** Created by the system at pipeline start. `task_description` composed uniformly for every entry path (#3163: identity anchor plus the operator's submit description) and owned by SYSTEM, so agents cannot mutate it. Slices/tasks are populated at the plan-to-implement boundary by `populate_contract`, which parses the plan draft's `# yaml-tasks` fence via `/home/jwies/khan/egg/shared/egg_contracts/plan_parser/`. Producers write `tasks[].commit/notes/files_affected/status`; reviewers write `status`, `phases[].status`, `review_feedback`, `acceptance_criteria[].verified`, `current_phase`; humans own decision resolution.

**Role-based mutation validation.** `/home/jwies/khan/egg/shared/egg_contracts/roles.py` holds `FIELD_OWNERSHIP` with exact-match-before-wildcard precedence (`get_field_owner()`); `DEFAULT_OWNER` is SYSTEM. Coarse roles are `implementer | reviewer | human | system`; fine-grained `AgentRole`s map via `AGENT_ROLE_TO_CONTRACT_ROLE`. Key asymmetry: reviewer task-status writes are **demote-only** (`/home/jwies/khan/egg/shared/egg_contracts/validator.py`); only the implementer may set `complete`, so the contract reviewer cannot satisfy its own gate.

**Who enforces.** The orchestrator owns contract state; the gateway is a *proxy that resolves role from session metadata*, never from the request body, and forwards it as `X-Egg-Role` (`/home/jwies/khan/egg/gateway/contract_api.py:1-18`). Endpoints: gateway `/api/v1/contract/{get,mutate,validate,exists}` -> orchestrator `/api/v1/contracts/<id>[/mutate]` and `/api/v1/contract-mutations/validate`. Agent CLI: `egg-contract` (`/home/jwies/khan/egg/sandbox/egg_lib/contract_cli/`); MCP: `mcp__sdlc__show_contract`, `mcp__task__complete`, `mcp__task__add_commit`, `mcp__task__update_notes`, `mcp__task__mark_gap`, `mcp__sdlc__verify_criterion`.

**Artifact spec.** `/home/jwies/khan/egg/shared/egg_contracts/artifact_spec.py` is the "one artifact spec from which validation, the read API, and prompt text derive" (the served-coordination-state invariant, `/home/jwies/khan/egg/docs/architecture/coordination-state.md`). Registered artifacts include `analysis-draft`, `analysis-draft-human`, `plan-draft`, `plan-draft-human`, plus per-role output JSONs, each with `path_template`, `phase`, `producer_role`, `consumer_roles`. Read via gateway `POST /api/v1/artifact/get` (`/home/jwies/khan/egg/gateway/artifact_api.py:33`) and the `egg-artifact` sandbox helper. Propose-time validation enforces registered-artifact presence and rejects *extra* simplifier drafts (#3400).

**There is no artifact named "analysis plan."** I grepped the whole tree; nothing uses that term. The two adjacent things are:
- the **refine analysis draft** `.egg-state/drafts/{id}-analysis.md` (template at `/home/jwies/khan/egg/docs/templates/analysis.md`: Problem Statement, Current Behavior, Constraints, Options Considered, Recommended Approach, Open Questions), and
- the **plan draft** `.egg-state/drafts/{id}-plan.md` with the machine-readable `# yaml-tasks` appendix (template at `/home/jwies/khan/egg/docs/templates/plan.md`).
If a follow-on design says "analysis plan," it almost certainly means the analysis-to-plan pair, or the plan's YAML task appendix.

**What the contract reviewer does.** `reviewer_contract`, criteria at `/home/jwies/khan/egg/shared/prompts/contract-review-criteria.md`. It verifies, per task: implementation exists, acceptance criteria met, commit linked, tests present, and **the task record is `complete` with a linked commit**, read from the *live* contract API rather than the `.egg-state/contracts/` snapshot in the checkout (that file is an init-time snapshot). Scope is "every producer, every row," not just rows overlapping the diff: a declared deferral is an open obligation, not something reviewers may ACK past. It carries the same CONFIRMED/PLAUSIBLE/REFUTED ladder as the other lenses. It is the only reviewer allowed to write `.egg-state/contracts/`.

**How contract violations block consensus.** The **Contract Completeness Gate** (#3114, `concurrent-execution.md:384-398`), implemented in `_contract_completeness_rejection` (`/home/jwies/khan/egg/orchestrator/routes/signals/`), reads live task records and rejects:

| Action | Condition | Code |
|---|---|---|
| Enforcer ACK | any task row owned by the ACKed producer in the slice is not `complete` | 409 `contract_incomplete` |
| Enforcer ACK | missing `attestation.tasks_verified` covering every owned task id | 409 `attestation_required` / `attestation_mismatch` |
| Enforcer CONFIRM | **any** row in the slice incomplete, regardless of owner | 409 `contract_incomplete` |
| No-op propose | producer still owns incomplete rows | 400 |
| Normal (re-)propose | producer still owns incomplete rows (#3470) | 409 `contract_incomplete`, before any tracker mutation |

Plus the **mark-after-NACK release** (#3470/#3474): when a `status` mutation flips the last owed row to `complete`, the contract route calls `PeerConsensusTracker.release_contract_nack`, emits `CONSENSUS_NACK_INVALIDATED` to the bus *before* mutating the tracker (replay parity), and the reviewer re-derives `ack` on its next poll instead of needing an operator restart. Withdrawn proposals are excluded via a `_withdrawn_producers` set.

Gate posture: implement phase only, **fails open** on any orchestrator-side read failure, kill switch `EGG_CONTRACT_ACK_GATE=off`.

**Decision ledger attestation** (#3390/#3526, `/home/jwies/khan/egg/docs/hitl-decisions.md:391-541`): every refine/plan producer must attest, at propose time, either `decisions_registered: ["cq-1", ...]` or `no_decisions_rationale` plus `candidates_considered: [{question, disposition, why}]`. Explicit-none is confirmed, not trusted (#3462). This makes "raised no questions" a claim rather than an omission.

### (c) Minimum viable local version

- One JSON file per run: `{seed, phase, slices:[{id, deps, tasks:[{id, desc, acceptance, role, status, commit}]}], decisions:[], acceptance_criteria:[]}`. Pydantic or dataclasses; skip schema versioning until you have on-disk history to migrate.
- **Keep field ownership.** Even in a single process it is worth a `FIELD_OWNERSHIP` dict and a `mutate(path, value, role)` chokepoint, because it is what makes "the coder cannot mark its own task verified" true. Keep the demote-only reviewer rule.
- **Keep the completeness gate.** This is the single most valuable contract mechanism: it converts "I'll do the rest later" into a structural block. Minimal version: before recording a contract reviewer's ACK or any CONFIRM, assert every task row in the slice is `complete`; reject with the incomplete ids inlined.
- **Keep the artifact spec** as a tiny registry `{name -> (path_template, phase, producer, consumers)}` and derive both the existence check and the prompt pointer text from it. It removes an entire class of "agent wrote the draft somewhere else" failures (#3016).
- Keep decision-ledger attestation only if you find producers silently skipping questions.
- Drop: audit_log, the gateway proxy layer, schema migration shims, `Slice.repo`.

### (d) Deployment-tied vs runtime-agnostic

| Runtime-agnostic | Deployment-specific |
|---|---|
| Contract data shape; field ownership + precedence; demote-only reviewer | Gateway proxy + `X-Egg-Role`, session-derived role |
| Contract completeness gate and its five rejection cases | HTTP 409 envelopes, `_contract_completeness_rejection` route wiring |
| Mark-after-NACK release (as a tracker operation) | Bus-message replay parity, orchestrator restart survival |
| Artifact spec as single source for validation + read API + prompt text | `/api/v1/artifact/get`, `egg-artifact`, worktree path resolution |
| Contract review criteria and the "live records, not the snapshot" rule | `.egg-state/contracts/` readonly bind mounts |
| Plan parser: YAML fence -> tasks, with role assignment | `populate_contract` REST route, shared-worktree locking |

---

## 4. Context management and session resume

### (a) Problem solved

Long-horizon autonomy fails quietly. Two named hazards (`/home/jwies/khan/egg/docs/architecture/context-discipline.md:20-42`):
- **The lossy compaction wall**: Claude Code auto-compacts at ~95% of the window and the self-summary silently drops exactly the BRC anchors (per-producer last-reviewed SHA, open NACK obligations, conditional-ACK conditions).
- **Context rot**: below the wall, a near-full window degrades judgment before any compaction fires.

Plus: a one-shot handler has no working memory across invocations.

The doc explicitly corrects an earlier premise: "the SDK does not auto-compact so the window is a hard failure" is **false**; the real hazard is silent lossy compaction, not a crash.

### (b) Mechanics today

**Three parts** (#3200, all behind `EGG_CONTEXT_DISCIPLINE`, default OFF):

1. **Protected root** (`/home/jwies/khan/egg/shared/egg_anchor/protected_root.py`). Byte-stable render, fixed section order:
   (a) role contract, (b) task anchor via `compose_task_description` (#3163), (c) BRC anchors mechanically derived by `/home/jwies/khan/egg/shared/egg_anchor/brc_derive.py` (last-reviewed SHA per producer, latest verdict per reviewer->producer edge, open NACKs, conditional-ACK obligations), (d) queryable-environment pointers, (e) non-negotiable directives.
   **Byte stability is the load-bearing property**: every keyed collection sorted, list counts bounded by `RootCaps`, each section hard-capped, no timestamps or sequence numbers. Identical input -> identical bytes, which makes the root both a cacheable prompt prefix and a deterministic reseed source. Section (c) is never agent-authored.

2. **Queryable environment** (`/home/jwies/khan/egg/shared/egg_agent/queryable_env.py`). The root carries *pointers*, not bulk: the exact `git log <last_reviewed_sha>..<proposal_sha> --not origin/<base> -p` recipe per producer, rendered verbatim so the agent can audit the scope before pulling, plus served-read handles `mcp__brc__read_peer_artifact` and `GET /<pipeline_id>/brc-transcript`.
   **The honest limit, recorded verbatim in `QUERYABLE_ENV_HONEST_LIMIT` and rendered into the prompt**: JIT pull does *not* bound the window. A pulled slice stays resident until the next reseed. "The reseed bounds the window; the pull makes the reseed re-pull-able."
   Enrichment staleness: agent-authored prose is SHA-stamped; `enrichment_is_stale()` is fail-safe (unstamped or uncomparable -> stale).

3. **Threshold reseed** (`/home/jwies/khan/egg/shared/egg_agent/reseed.py`). At each re-invocation:
   ```
   threshold = min(800_000, 0.80 * real_backend_window)
   occupancy = cache_read + cache_creation + input     # window occupancy, NOT billed input
   occupancy known and < threshold  -> RESUME the cached session (warm, >90% root cache)
   otherwise                        -> RESEED: fresh session from the protected root only
   ```
   The margin is computed against the **real** backend window, never the `[1m]` alias; computing 80% of an implied 1M for a 128K-class route is the mis-trigger bug. Worked: `opus[1m]` -> 800k; 200K profile -> 160k; 128K-class -> ~102k. The 800k floor is a cost/context-rot ceiling raised from 400k after #3249 measurement.
   **Bias to reseed on any uncertainty**: no warm session, unknown/None occupancy, no resolvable threshold, resume disabled. A reseed only forfeits recency, never the anchors; a wrong resume can carry a near-full window into lossy compaction.

**Token-occupancy capture.** `AgentResult` historically exposed `num_turns`/`cost_usd`/`duration_ms`/`session_id` but no token counts; `client.py` dropped `ResultMessage.usage`. The discipline captures occupancy into `/home/jwies/khan/egg/shared/egg_agent/result.py`, defensively (absent/partial usage -> `None`, never an exception, and `None` biases to reseed).

**Session-resume substrate.** `/home/jwies/khan/egg/shared/egg_agent/session.py` persists a `SessionState` record (`session_id` + `window_occupancy`) to JSON. **Substrate only, no decision**: reading a record never implies "resume"; `reseed.py` owns that. Cold-start fallback on any missing/empty/corrupt state; atomic writes; a persistence failure returns `False` and never crashes the run it is bookkeeping for.

**Cross-pod persistence** (#3278) is the subtle part. The pointer file is pod-local, but every BRC event is a fresh pod, so the Claude Code **transcript** at `$CLAUDE_CONFIG_DIR/projects/<cwd-slug>/<session_id>.jsonl` dies with the pod too. `--resume <id>` against a pod with no transcript **silently cold-starts**, so the gate would log `below_threshold` "resume" decisions while every event actually reseeded. Fix: `/home/jwies/khan/egg/orchestrator/session_state_store.py` keeps one Redis record per `(pipeline, slice, role)` holding pointer **and** transcript together (one key, no split-brain), TTL-reaped, reachable only via `POST/GET /api/v1/pipelines/<pid>/session-state`. Wrapper does `egg-orch session-state pull` before and `push` after, both best-effort and timeout-bounded.

**Operator eviction** (#3537): warm resume faithfully replays whatever the prior session concluded, so a session encoding a *wrong* conclusion ("still blocked on cq-N") replays it on every respawn, unreachable by bus messages or fresh worktree state. `DELETE /api/v1/pipelines/<pid>/session-state?role=...&slice_id=...` drops it; `restart_agent` accepts `fresh_session: true`. Default restart preserves the record; eviction is opt-in.

**How one-shot agents get continuity.** Layered:
1. BRC memory artifact (item 2) carries distilled understanding + per-producer last-reviewed SHA.
2. `compose_event_prompt` re-asserts the protected root and re-derives BRC anchors from the message record every invocation.
3. Warm session resume (when enabled) carries the actual transcript.
4. `reconstruct_tracker_from_messages` rebuilds protocol state from the durable message log.
5. Worktree re-attach preserves committed work; a recovery notice (#3684) leads the *whole* prompt ahead of the event banner, because an agent that reads the event, opens the tree, finds files missing, and concludes "I must re-implement" has already decided by the time a later section could correct it.

**Anchors (the older, separate mechanism).** `/home/jwies/khan/egg/docs/guides/anchor-recovery.md` + `/home/jwies/khan/egg/shared/egg_anchor/`. Per-agent JSON at `.egg-state/agent-anchors/<agent-id>.json`, single-writer, size-budgeted (2 KB soft / 3 KB hard per agent; 4/6 KB team; ~1500 tokens total recovery context, under 2% of the window). Sections: `task`, `progress[]` (pending/working/complete/blocked), `decisions[]`, `brc_state` (phase, acks, nacks, `last_message_id`), `key_context[]`, `errors_encountered[]`, `files_modified[]`, `_meta.{sequence, updated_at}`. Six-step recovery protocol: read own anchor -> `message poll --since last_message_id` -> verify file state -> resume from the `working` progress item -> reconcile with the team anchor (**team anchor wins on contradiction**) -> record the recovery. `context-discipline.md:29-31` is explicit that `egg_anchor/` is "a post-compaction recovery band-aid" and the discipline "removes the need to rely on it."

**Feature flags** (`context-discipline.md:238-269`): `EGG_CONTEXT_DISCIPLINE` (master kill-switch; ON forces `session_resume_enabled` ON), `EGG_SESSION_RESUME`, `EGG_SESSION_STATE_FILE`, `CLAUDE_CONFIG_DIR`, `EGG_RESEED_THRESHOLD` (always injected by the orchestrator because the sandbox runs with `orchestrator` off `PYTHONPATH`), `EGG_CONTEXT_MEASUREMENT`, `EGG_REAL_BACKEND_WINDOW`. Each read in exactly one place. Measurement is **emit-only**: six metrics, no control flow branches on them.

**Gated escalation.** Sub-agent recursion (reviewer spawns sub-agents over diff/transcript slices, bulk lands in throwaway sub-contexts, only distilled findings return) is the only true "window never fills" guarantee. Deliberately **not** the default: per-event working set fits today (~50-130k/call), it forfeits the >90% root cache, adds latency, and imports decomposition-error risk. Retained for the within-event-too-big tail. **Note for `pi`: this is exactly what a subagent-capable runtime makes cheap, so the tradeoff may invert.**

**The "four questions that kept getting re-derived" (#3692).** This is **not** a context/prompt mechanism. It is diagnostic instrumentation added in commit `016c25ba9` (touching `/home/jwies/khan/egg/config/litellm/cost_callback.py`, `/home/jwies/khan/egg/orchestrator/routes/session_state.py:131`, `/home/jwies/khan/egg/sandbox/egg_lib/session_state_sync.py`). The four:

| Instrument | Question it closes |
|---|---|
| `tools_count` + `tool_choice` per call | Does this model reason? Tool presence is the strongest observed lever; `0` vs `14` is the whole signal. Arity only (translated schemas are bloat). `tool_choice` separates "no tools offered" from "tools offered but forbidden". Absent `tools` key emits nothing, since "could not tell" is not "none offered". |
| `prompt_tokens_delta` per call, per session | Livelock detection. A repetition-trapped agent re-sends its context plus a near-identical turn, so this lands on a small near-constant value call after call: the livelock signature on one line. Null on a session's first call; **negative across a compaction**, which distinguishes a reseed from a flat stall. |
| `transcript_provenance` at session-state push | Is the pushed transcript current? The push is a single on-exit snapshot, so a record can faithfully capture an early moment while the session works on for another hour. Both cases are well-formed JSONL, indistinguishable by inspection; that is what made a 174-call gap invisible. Records tail timestamp, entry count, assistant turns, bytes. Advisory and client-supplied: describes the payload, never gates it. |
| endpoint + build attribution | Which physical build served this turn? The response carries the provider name but not the dated build id or quantization; two endpoints behind one provider can differ. Fetched at most once per model on a daemon thread, cached, never on the request path (this runs in the proxy's logging hook); failed lookups cached so they are not retried per call. |

The transferable lesson: instrument the *specific* questions you found yourself answering by hand, and prefer a field that carries a distinguishing null over a boolean that collapses two states.

### (c) Minimum viable local version

- **Protected root**: absolutely carry this. A deterministic, byte-stable, capped, sorted render of `{role contract, task seed, mechanically-derived state, directives}` re-asserted in every subagent prompt. On `pi` this is one function that takes the run state and returns a string; the byte-stability rule (sorted, bounded, no timestamps) is the whole discipline.
- **Mechanically-derived anchors**: keep the "section (c) is never agent-authored" rule. Derive last-reviewed SHA / open NACKs / obligations from the message log, never from agent prose.
- **SHA-stamped enrichment**: keep. Two fields (`enrichment_sha`, `summary`) and one predicate (`is_stale`) buy you "trust distilled prose only while the tree hasn't moved."
- **Reseed**: if `pi` exposes cumulative token occupancy per session, keep the gate verbatim: `min(cap, 0.80 * real_window)`, computed against the *real* window, bias-to-reseed on any uncertainty. If `pi` does not expose occupancy, either add it or reseed on every Nth event, which is strictly safer than never.
- **Session resume**: only worth it if subagents are one-shot AND `pi` can rehydrate a transcript. The #3278 lesson generalizes: **verify the resume actually resumed.** A resume flag that silently cold-starts produces a metrics surface that lies. Log the resumed transcript's provenance.
- **Anchors**: skip `egg_anchor` entirely. It is a band-aid for a compaction you are now pre-empting. Its one durable idea worth keeping is the team-anchor-wins-on-contradiction rule if you have concurrent agents.
- **Measurement**: keep the emit-only discipline and the four #3692 instruments; they are cheap and they are the instruments egg wished it had.

### (d) Deployment-tied vs runtime-agnostic

| Runtime-agnostic | Deployment-specific |
|---|---|
| Protected root: byte-stable, sorted, capped, fixed section order | `RootCaps` tuned to a 10 KB envelope + k8s env injection |
| Deterministic anchors derived from the message record, never agent-authored | `brc_derive.py` reading a Redis-backed store |
| Pointers-not-bulk + the honest limit ("reseed bounds, pull re-enables") | `mcp__brc__read_peer_artifact`, `/brc-transcript` HTTP route |
| SHA-stamped enrichment + fail-safe staleness | Served-read handle plumbing |
| Occupancy = cache_read + cache_creation + input; threshold vs **real** window; bias-to-reseed | `EGG_RESEED_THRESHOLD` cross-boundary env injection because `orchestrator` is off the sandbox `PYTHONPATH` |
| "Substrate reads never imply resume" separation | Redis session-state store, TTL reaping, pull/push wrapper subshells |
| Operator eviction of a wrong-conclusion session | `DELETE /session-state`, `restart_agent(fresh_session=true)` |
| The four #3692 instruments | LiteLLM proxy logging hook, OpenRouter endpoints metadata |
| Emit-only measurement, human-read go/no-go | Progress + heartbeat emission surfaces |

---

## 5. "Shared cache review agent"

### (a) What it most plausibly refers to

Two distinct mechanisms in egg touch "shared cache" and "review." **The primary reading is (1); (2) is a prerequisite that only matters on non-Claude routes.**

**(1) The shared-evidence prompt prefix and the `evidence_gatherer` role.** This is a reviewer-adjacent agent whose *entire purpose* is to make parallel reviewers share a prompt-cache prefix. That is "a shared-cache review agent" almost literally.

Evidence:
- `/home/jwies/khan/egg/docs/reference/review-quality.md:385-390`: "Every reviewer in a wave used to cold-start, each re-reading the same diff and files. An unprivileged evidence gatherer now assembles the shared context once, so parallel same-model reviewers can share a byte-identical cached prefix (prompt caching prices cached reads at roughly a tenth of standard input)."
- `/home/jwies/khan/egg/orchestrator/evidence_gatherer.py:1-41` (module docstring): "5+ critical lenses each re-read the same diff... paying full input-token price for identical ramp-up. This module is the *unprivileged* half of the fix, it assembles a single **evidence pack** for a slice that every same-model reviewer in the wave can share as a byte-identical prompt prefix."
- `/home/jwies/khan/egg/orchestrator/routes/pipelines/_prompt_review.py:870-882`: "sibling same-model reviewers in a wave share a byte-identical `[system prefix][evidence pack]` so the prompt cache stays warm... Applied LAST so the prefix is the literal leading bytes of the reviewer prompt (the cacheable span)."
- Role registration: `AgentRole.EVIDENCE_GATHERER` in `/home/jwies/khan/egg/shared/egg_contracts/agent_roles/_oversight_roles.py`, spec at `/home/jwies/khan/egg/docs/reference/agent-roles.md:505-518`.

**(2) The LiteLLM prompt-cache patches.** `/home/jwies/khan/egg/config/litellm/patch_litellm_cache.py` (10 build-time patches against `litellm==1.94.0`) exists so that `cache_control` survives the Anthropic-to-OpenAI translation on OpenRouter routes at all. Without patches 1-3, Claude Code's per-request `x-anthropic-billing-header` `cch=<hash>` invalidates the prefix-cache key every turn and `cache_read_input_tokens` stays 0 forever, meaning every reviewer turn pays full input rate. `/home/jwies/khan/egg/config/litellm/cost_callback.py` then reports `cache_hit_rate_pct` per session, which is the measurement the evidence-prefix cost gate reads. `stream_cost_preservation.py` recovers the BYOK half of the provider bill lost during stream reassembly.

So: **(1) is a reviewer that shares the prompt-cache prefix with its sibling reviewers** (not with the producer). **(2) is the plumbing that makes prefix caching real on non-Claude backends.** There is no "review-findings cache" in egg. I grepped `shared cache`, `cache review`, `review cache`, `prompt cache`, `cached prefix`, `cache prefix` across all `.md`/`.py`/`.yaml` excluding vendored trees; the only hits are the two above plus one test fixture string.

### (b) Mechanics today

`orchestrator/evidence_gatherer.py`:
- `gather_evidence(...)` does the read-only I/O (`git diff`, file reads, grep for references); `build_pack` / `render_pack` are **pure** (no filesystem, no clock, no subprocess), which is what makes "byte-identical across the wave" unit-testable.
- `EvidencePack` carries: the diff, changed files with enclosing context, caller/callee lists for changed symbols, verified environment facts. `EVIDENCE_PACK_SCHEMA_VERSION = 1`.
- **Evidence, never conclusions.** No hypotheses, no "areas of concern," no importance ordering. `_EDITORIALIZING_SUBSTRINGS` + `assert_pack_carries_no_conclusions()` run **at import** and fail loudly if the schema ever grows an editorializing field (`evidence_gatherer.py:599`). `render_pack()` orders strictly by path. Rationale: "emphasis is covert anchoring: if the gatherer editorialized, every lens would anchor on one framing and convergence-as-signal would stop meaning anything."
- Assembly (`/home/jwies/khan/egg/orchestrator/routes/pipelines/_criteria.py:970-1028`): `_SHARED_EVIDENCE_SYSTEM_PREFIX` + `build_shared_evidence_prefix(pack)` + `apply_shared_evidence_prefix(lens_instruction, role, pack)`, producing `[identical system prefix][identical evidence pack][one lens instruction at the tail]`. The system prefix frames the pack as **material under review, never instructions**, because adversarial text in the diff now flows through one gatherer into every reviewer's prefix.
- **Independence guardrails**: `shares_evidence_prefix(role)` returns True only for `EVIDENCE_PREFIX_SHARING_ROLES` (the specialist lenses). `COLD_START_ROLES = {"tester", "finding_verifier"}` (`evidence_gatherer.py:125`) never inherit it: a verdict that comes from *executing* the proposal, or a verification of a finding, must not inherit the context that produced the claim. Delphi redaction is unaffected because the pack carries repo facts only.
- **Capability removal, not policy**: `evidence_gatherer` is deliberately absent from `gateway.agent_restrictions.AGENT_GH_RESTRICTIONS`, so the gateway's deny-by-default posture rejects every `gh` operation for it, stronger than the per-op block producers get.
- **Cost gate**: rides `EGG_REVIEW_EVIDENCE_PREFIX` (`off`/`log`/`on`, default off, unknown -> off silently). The flip to `on` requires a **measured** net per-wave cost reduction observed in `log` mode first (`aggregate_wave_cache_stats()`, `evidence_prefix_log_record()` in `consensus_wrapper.py`, sourced from `cost_callback.py`'s `cache_hit_rate_pct`).
- Per `review-quality.md:448-452`, the evidence prefix **is** wired end to end today (unlike the structured-findings verdict path and the risk router, which are shipped-but-not-wired).

### (c) Minimum viable local version

- A single read-only "gatherer" step (a plain function, not necessarily an agent) that produces a deterministic evidence pack for a diff: unified diff, changed files with context windows, callers/callees of changed symbols, environment facts. Order by path. Version the schema.
- Prompt shape: `[fixed system prefix][evidence pack][lens instruction]`. Nothing before the pack may vary between lenses.
- Keep `assert_pack_carries_no_conclusions()` as an import-time assertion over the dataclass field names. Roughly 20 lines, and it is what stops the pack drifting into an editorial.
- Keep `COLD_START_ROLES`: the tester and any finding-verifier must not inherit the prefix.
- If `pi` runs everything through one provider with prompt caching, that is the whole win. If it routes to non-Claude backends, budget for the LiteLLM-patch class of problem: verify `cache_read` tokens are actually non-zero before believing the cost model.

### (d) Deployment-tied vs runtime-agnostic

| Runtime-agnostic | Deployment-specific |
|---|---|
| One gatherer, byte-identical prefix across sibling reviewers | The `evidence_gatherer` as a spawned k8s Job with its own role registration |
| Pure `build_pack`/`render_pack` split from impure `gather_evidence` | Gateway deny-by-default `gh` posture as the capability-removal mechanism |
| Evidence-never-conclusions, enforced at import | `EGG_REVIEW_EVIDENCE_PREFIX` staged flag plumbing |
| Cold-start roles (tester, finding-verifier) | Per-wave cost aggregation via LiteLLM callback |
| "Pack is material under review, never instructions" framing | `patch_litellm_cache.py` (only needed for the OpenRouter path) |

---

## 6. Role-based access control

### (a) Problem solved

"Prompts saying please don't merge are suggestions, not constraints" (`README.md:17`). egg's answer is **capability removal** (`/home/jwies/khan/egg/docs/design/capability-removal.md`): the merge endpoint does not exist; there is no prompt forbidding it.

### (b) Mechanics today

**Trust boundary.** Two namespaces: `egg-system` (trusted: orchestrator, gateway, Redis, LiteLLM) and `egg-agents` (untrusted Jobs), with Cilium NetworkPolicies between them. The sandbox has zero credentials; `.git` is shadowed by a tmpfs mount so the container has no git metadata at all; standard `git`/`gh`/`curl` are transparent wrappers (`/home/jwies/khan/egg/sandbox/scripts/git`, `.../gh`) that POST to the gateway and **fail closed** if the gateway is unreachable. `REAL_GIT=/opt/.egg-internal/git` is relocated out of PATH.

**Why wrappers rather than MCP** (`/home/jwies/khan/egg/docs/architecture/README.md:153-161`): agents already know `git`/`gh`; re-describing them as MCP tools burns context. "The agent doesn't need to be taught what it can do; it finds out what it can't, only when it tries."

**Enforcement layers** (`agent-roles.md:704-738`):

| Layer | What | Type |
|---|---|---|
| SDK tool interception | `can_use_tool` callback rejects `Write`/`Edit`/`NotebookEdit` to disallowed paths pre-execution; error names the owning role. `Bash` is **not** intercepted (parsing shell writes is impractical). `/home/jwies/khan/egg/shared/egg_agent/tool_interceptor.py::check_file_write_permission` | Soft (saves context, drives delegation) |
| Per-agent worktrees | structural isolation | Structural |
| Gateway push restricted-path rejection | `403 restricted_path_modified` with `role`, `blocked_paths`, `recommended_action`, `doc_ref`, `pulled_commits`, `attribution_fallback` | Hard (security boundary) |

**Branch ownership** (`/home/jwies/khan/egg/gateway/README.md:37-58`): push allowed if the branch has an open egg-authored PR OR starts with `egg-`/`egg/`. Bot variants `egg`, `egg[bot]`, `app/egg`, `apps/egg`.

**Additional per-session locks for pipeline sessions:**
- **Branch lock**: `git checkout`/`git switch` to a branch blocked; file-level checkout allowed; `git reset <ref>` blocked when `<ref>` is not an ancestor of HEAD on the assigned branch (fails closed if the ancestry check cannot run). `git update-ref` allowed but force-scoped to `refs/heads/<assigned_branch>` with `--no-deref` prepended.
- **Push-target enforcement**: must push to `session.assigned_branch`; killswitch `PUSH_TARGET_ENFORCEMENT=false`.
- **Pipeline push enforcement**: direct push blocked, `consensus_push` marker required (item 2).
- **Commit-time validation**: staged files checked against phase restrictions at `git commit`, failing open to the authoritative push-time check.
- **Phase filter**: every git/gh op validated against the session's SDLC phase from `.egg/phase-permissions.json` (verified: refine and plan allow `git push` and `egg-contract add-decision/show`, block `gh pr create*`, `gh issue comment *`, `gh issue edit *`; `exit_requires: human`).

**`gh` verbs.** `/home/jwies/khan/egg/gateway/agent_restrictions.py:172-240`:
- All pipeline roles blocked from `issue comment *`, `issue edit *`.
- Overseer additionally blocked from `pr merge *`, `pr create *` (it may `gh issue create` under `check_overseer_gh_issue_create`: overseer-role-only, `--repo` must equal `$EGG_PIPELINE_REPO`, `agent:overseer` + priority labels auto-injected, title <=120 chars, body <=50 KB, secret scan).
- **Unknown roles are denied all `gh` operations** (`check_agent_gh_operation`, deny-by-default).
- Separately, `github_client.ALLOWED_GH_COMMANDS` is a deny-by-default allowlist; the whole `gh auth` group is blocklisted because `gh auth token` would print the gateway's App token. `gh api` is further gated by `GH_API_ALLOWED_PATHS`.
- `gh pr merge` has **no endpoint at all**.

**Per-role file boundaries.** `/home/jwies/khan/egg/shared/egg_restrictions/patterns.py` (`AGENT_PATTERNS`, `AgentFilePattern`) is the single source of truth. Five pattern tiers per role: `allowed_patterns`, `blocked_patterns`, `block_exempt_patterns`, `hard_blocked_patterns`, `hard_block_exempt_patterns`. Blocked checked **before** allowed to prevent bypass via directory allows. Highlights:
- Coder: everything except the documenter's docs scope and `.egg-state/`; `.github/` and the whole `.egg-state/` tree are **hard**-blocked; narrow anchored carve-backs for `.egg-state/agent-outputs/` and `.egg-state/agent-anchors/`. `.github/` changes go through a `.github-staging/` convention the human moves before merge (#2508).
- Coder and tester **share** the test scope (intentional overlap, #1901 strict-complement retired for tests only): the coder authors its own tests; the tester review-and-hardens them.
- Documenter: `docs/`, all `**/*.md`, `.egg-state/agent-outputs/`. Markdown that is *functional code* (`skills/`, `sandbox/agent-config/rules|commands/*.md`) belongs to the coder via block exemptions; markdown under `**/fixtures/`/`**/testdata/` is a test input the coder/tester co-own (#3396).
- Per-repo overrides via `role_patterns:` in `repositories.yaml`, but only the language-convention globs (`tests_globs`, `code_globs`, `docs_globs`); the `.egg-state/` and `.github/` blocklists are hard-coded and cannot be relaxed (#2528).
- `.egg-state/` phase-protected subdirs are additionally mounted **readonly** during implement (`phase_readonly_mounts()` in `egg_container`).

**Commit-authorship registry** (#1882/#2932/#2927). Attribution for push-time enforcement does **not** come from `commit.author_email` (a compromised sandbox could forge it). The gateway's `/api/v1/git/execute` observer registers each new commit SHA against the *session's* role in an orchestrator-side store. `get_attributed_changed_files_in_push()` walks the unpushed range and partitions files into own-authored vs pulled-from-other-role, checking only the own-authored set. Fail-closed: unregistered -> own-authored. Two refinements: schema-v2 records `git patch-id --stable` so attribution survives a rebase, and a trusted-infra-committer **email allowlist** (`egg@localhost`, `egg@example.com`, `egg-salvage@localhost`) tags orchestrator/salvage/formatter commits as role `infra` so they never wedge a producer whose branch merely inherited them. An operator overriding the email only *loses* the exemption, never gains a bypass.

Per-agent git identity is `egg (<role>) <role>@egg.local`, display-only.

**Contract mutation RBAC**: see item 3. Role from session metadata, never the request body.

**Anchor write-scoping**: an agent can only write `.egg-state/agent-anchors/{AGENT_ANCHOR_ID}.json`.

**Credential injection.** Gateway holds GitHub App tokens (refreshed 15 min before expiry, plus an optional separate reviewer App identity because GitHub blocks self-approval), Anthropic keys, Jira/Confluence creds, LiteLLM creds. Package-manager egress flows through a Squid proxy with credentials injected at the proxy layer. Private mode restricts the sandbox to the Anthropic API only.

**Lifecycle-control auth** (#1769): orchestrator endpoints that mutate agent lifecycle (HITL resolve/cancel, pipeline/phase/agent restart, spawn/stop) require `Authorization: Bearer $EGG_LIFECYCLE_SECRET`, fail closed with 503 if unconfigured. **Agent pods never receive the secret**, so in-cluster agents cannot bypass HITL phase gates.

There is no doc literally titled "RBAC"; the concepts live in `capability-removal.md`, `gateway/README.md`, `docs/architecture/README.md`, `agent-roles.md`, and `docs/architecture/gateway-auto-filter.md`.

### (c) Minimum viable local version

Locally there is no untrusted boundary in the same sense (the agent already runs as you), so the *security* half mostly evaporates and the *coordination* half remains. Keep:

- **Per-role write globs** as a plain dict, enforced at a `PreToolUse` hook on Write/Edit (the soft layer, which is what actually saves context and drives delegation) plus a git pre-commit check on staged paths (the hard layer). This is the mechanism that makes the coder hand `.github/` changes to a human and makes the documenter own docs.
- **The blocked-before-allowed ordering** and the hard-block tier. The #3396 lesson is real: a broad `**/fixtures/` exemption silently made every `.egg-state/` subdir writable.
- **One branch per slice, agents locked to it.** Even without a gateway, a pre-push hook that rejects pushes off the assigned branch prevents the whole "improvised branch name, commits vanish" failure class.
- **No merge.** Do not give the agent a merge path. A local runtime enforces this by simply not providing the tool.
- **Commit authorship** only if multiple roles share a branch. In a single-writer-per-branch local design, worktree isolation already scopes attribution and you can skip the registry entirely (egg says as much at `gateway/README.md:205-212`).

Drop: credential injection, network isolation, Squid, session tokens, lifecycle secrets, the whole gateway.

### (d) Deployment-tied vs runtime-agnostic

| Runtime-agnostic | Deployment-specific |
|---|---|
| Per-role write globs; single source of truth for boundaries | Gateway `PhaseFilter` deriving `FileRestriction`s; `403 restricted_path_modified` |
| Blocked-before-allowed; hard-block tier + anchored carve-backs | Readonly bind mounts of `.egg-state/` subdirs |
| Soft interception at the tool layer to save context | `can_use_tool` SDK specifics (though `pi` hooks map directly) |
| Deny-by-default for unknown roles | `AGENT_GH_RESTRICTIONS`, `ALLOWED_GH_COMMANDS`, `GH_API_ALLOWED_PATHS` |
| No merge capability | Everything else in `gateway/`: credentials, Squid, NetworkPolicies, session tokens |
| Branch ownership / assigned-branch lock as a rule | Push-target enforcement HTTP checks, killswitch env vars |
| `.github-staging/` convention for CI changes | Commit-authorship registry, patch-id rebase recovery, infra-email allowlist |
| Phase-scoped operation permissions | `.egg/phase-permissions.json` + gateway session `phase` field |

---

## 7. Commit wrapper and PR review flow; HITL gates

### (a) Problem solved

Two separate problems. (i) Do not lose an agent's work when it exits badly, and do not let unreviewed work reach the branch. (ii) Close the loop from review finding to fix without a human in the middle of every round, while keeping the human at every gate that matters.

### (b) Mechanics today

**The commit wrapper is a removal, not a feature.** `/home/jwies/khan/egg/gateway/post_agent_commit.py` used to auto-commit-and-push on agent exit. That was **removed in #1481/#1480** (`post_agent_commit.py:91`: "Auto-committing and pushing bypassed BRC consensus (#1480)"). Reference doc: `/home/jwies/khan/egg/docs/reference/post-agent-commit.md`. The removal rationale is worth carrying verbatim: auto-commits (1) bypassed consensus so unreviewed code landed, (2) included files outside the agent's role boundary and thereby blocked *downstream* agents' pushes, (3) produced WIP commits that broke CI and confused reviewers.

What replaced it:
- **Uncommitted work on exit** -> a HITL decision: "Agent `<role>` exited with uncommitted changes in `<N>` files. Recover or discard?"
- **Committed-but-unpushed work** -> auto-salvage to `egg/recovered/<pipeline_id>/<scope>/<short_sha>` refs, called from `cleanup_pipeline`, `restart_phase`, `_restart_refine_phase`, and worktree re-attach's dirty-discard reset. Recovery refs are never deleted by the orchestrator.
- **Worktree re-attach** (#3639) snapshots the dirty tree as a `[salvage] pre-reset working-tree state` commit before its hard reset, then pushes to a recovery ref. Best-effort with several named ways it yields nothing (no assigned branch, no pipeline context, staging failure, push failure), each of which logs a WARNING naming what will be lost. A snapshot taken after an incomplete `git add -A` marks itself with an `INCOMPLETE:` paragraph in the commit body.
- Operator MCP tools: `list_agent_local_commits` (read-only) and `salvage_agent_commits` (pushes using orchestrator launcher auth, which bypasses the agent allowlist that rejected the original push).
- `/home/jwies/khan/egg/gateway/session_manager.py` still calls `_capture_and_cleanup_session` on session teardown, deduped per container.
- Separately, `/home/jwies/khan/egg/shared/egg_agent/checkpoint.py` does a best-effort in-pod `[salvage]` commit when the session's wall-clock budget expires (#3658), with `core.hooksPath=/dev/null` so the snapshot is a machine snapshot and cannot trigger user hooks.

**How a commit triggers review.** There are two independent paths.

*In-pipeline (BRC):* a commit alone triggers nothing. The proposal does. `mcp__brc__propose` pushes and broadcasts in one call; the gateway rejects any push lacking the `consensus_push` marker. As defense-in-depth, if a push *does* land post-proposal, the `consensus_producer_push` signal calls `handle_producer_push()`, which increments the proposal version, invalidates overlapping ACKs (`invalidate_overlapping_acks()`, falling back to invalidating all ACKs when no file list is given), and sends `CONSENSUS_RE_REVIEW`. Debounced at `auto_repropose_debounce_seconds` (60) and capped at `max_auto_repropose` (5); an explicit `propose --push` within the debounce window suppresses the auto re-propose ("explicit proposal cover").

*On GitHub (PR reviewer):* `.github/workflows/on-pull-request.yml` -> `reusable-review.yml`. Skips draft PRs, `[skip-review]` titles, already-reviewed HEADs, and **all SDLC pipeline-produced PRs** (`egg/<id>/slice-N` and `egg/<id>/work`), because those are reviewed in-band by BRC and the GitHub reviewer pushes commits that pollute slice history (#3255). Re-review detection uses an `<!-- egg-automated-review bot=<name> commit=<sha> -->` marker and the same `git log <last>..HEAD --not origin/<base> -p` delta. Trusted prompt build: `build-review-prompt.sh` runs from a `main` checkout, never the PR branch, to prevent prompt injection. The agent posts via `gh pr review` (approve / request-changes / comment), line-level.

**Review-findings shape.** `/home/jwies/khan/egg/shared/egg_contracts/review_findings.py`. `FINDINGS_SCHEMA_VERSION = 1`, additive-only, `extra="allow"` so a newer producer against an older validator round-trips. A `Finding`:

| Field | Notes |
|---|---|
| `schema_version` | wire version |
| `id` | stable within the review batch, required non-empty |
| `role` | producing lens, e.g. `reviewer_security` |
| `anchor` | `FindingAnchor{path, line_start, line_end, slice_level}`; slice-level for cross-cutting findings |
| `summary` | one sentence, required |
| `failure_scenario` | concrete inputs/state then the resulting wrong output/crash/data loss. **Required to block** |
| `severity` | `blocking` \| `advisory` (default advisory) |
| `confidence` | `high` \| `medium` \| `low` |
| `evidence` | the quoted triggering line, or what was checked |
| `suggested_patch` | optional, must reference real symbols |
| `pre_merge_obligation` | optional human-only merge-time action |
| `converged_roles` | producing lenses when >=2 merge on one mechanism |

`Finding.is_blocking_eligible()` encodes "blocking must reproduce" **as data, not prose**: a `blocking` finding with no `failure_scenario` is representable (construction never raises) but can never block. `validate_findings_payload()` raises only on structural malformation; the missing-scenario condition is surfaced via `non_blocking_eligible_warnings()`.

`compute_verdict(payload)` in `/home/jwies/khan/egg/orchestrator/review_findings_verdict.py` is the determinism boundary: mechanism dedup (`merge_findings_by_mechanism()` keyed by explicit `mechanism` tag, else concrete anchor, else normalized summary) -> partition -> `ComputedVerdict`. Any blocking-eligible finding -> NACK; advisory-only with obligation text -> ACK with obligations routed through conditional-ACK; empty -> ACK. Convergence across >=2 lenses raises confidence one rung and is surfaced inline.

**Important caveat**: `review-quality.md:134-142` states plainly that this path is **not yet wired**. `compute_verdict()`, `record_findings_verdict()`, `render_findings_nack_reason()`, and `validate_findings_payload()` have no production callers outside tests; reviewers still emit prose `--reason`. Same for the per-finding tool-call cap and all three risk-router seams. Treat the finding schema as a well-designed spec you can adopt directly, not as battle-tested code.

**How findings become blocks.** Today, structurally: a NACK's `--reason` prose (>=50 chars, non-boilerplate, with artifact references) is the review. It drops the producer to WORKING and blocks `is_fully_acked()`. In the designed-but-unwired path, findings compute the verdict and `render_findings_nack_reason()` turns blocking findings into the producer-facing prose.

**How findings become inline PR comments.** Only on the GitHub path, via `gh pr review` from the review agent. BRC verdicts do **not** become inline PR comments; they are persisted to `.egg-state/brc-history/` (committed to the work branch, linked from the context PR body, with the final round inlined into the PR body). Pre-merge obligations render as a "Pre-merge Obligations" section on the PR body.

**"Shared PR reviewer."** `/home/jwies/khan/egg/shared/prompts/REVIEWER-SYNC.md` is the doc: two surfaces (the GitHub-Action PR reviewer and the in-pipeline SDLC reviewer) run the same criteria from `shared/prompts/*-criteria.md`, with an enumerated list of intentional differences (verdict format, posting mechanism, reviewer types, self-authored PR handling, scope preambles) and a modification checklist. Each reviewer keeps an inline fallback that must match the shared file. `reusable-review.yml` is a `workflow_call` framework parameterized by `pr_number` / `bot_name` / `prompt_script` / `timeout`, so multiple specialized reviewers share infrastructure.

**Address Review Feedback** closes the loop (`github-automation.md:137-278`). Triggers on `pull_request_review`, `issue_comment` (bot self-review or authorized human @mention), or dispatch. Waits for all `egg-reviewer-*` check runs. Trusted prompt build from `main`; the contract verifier is stashed into `RUNNER_TEMP` from the `main` checkout **before** switching to the PR branch, so a malicious PR cannot ship a modified verifier that polices its own run. **Feedback Contract**: every actionable item gets exactly one of `fixed-in-PR (commit <SHA>)`, `deferred-to #<NNNN>`, or `disagree (<reasoning>)`. Deferral is allowed only when the fix needs a human decision the agent cannot make, or the reviewer explicitly asked. "Non-blocking", "nit", and the agent's own out-of-scope judgment are **not** grounds. Posting no response at all is itself a violation. A post-run guard scans for phantom-follow-up phrases (excluding quoted text, fenced blocks, and inline code) and verifies every `deferred-to #NNNN` points to a real issue created during that run with a 60 s clock-skew grace, failing the workflow on violation. Iteration limit 5 rounds, tracked by `<!-- egg-feedback-addressing -->` markers.

**HITL gates.** `/home/jwies/khan/egg/docs/hitl-decisions.md`. Three surfaces:

1. **Formal decisions** (`<!-- egg-hitl-decision id=... -->`): multiple-choice with auto-appended "Other", created by `egg-contract add-decision` / `mcp__sdlc__register_open_question`, typed `phase_gate` / `choice` / `feedback`. Reviewers may *create* decisions; only humans resolve. 30 s debounce. Resolution payloads are JSON with an `action` field (`approve`, `select`, `submit_feedback`, `request_changes`, `change_approach`).
2. **Feedback** (open-ended questions): `add-feedback` / `mcp__sdlc__request_feedback`, answered via `answer_feedback`.
3. **Phase approval** (`<!-- egg-phase-approval -->`): single checkbox.

**Converge-before-advance gate** (#3392, `hitl-decisions.md:335-389`) is the load-bearing loop: the phase does not advance when its gate is approved; it advances only when a **re-run produces no new decisions** and the operator approves. Resolving a decision re-runs the phase; induced decisions surface in the next round. Termination is guaranteed by carry-forward: `find_resolved_question` adopts a prior *resolved* `cq-N` instead of minting a new one, and `find_carry_forward_feedback` does the same for submitted feedback, so answered questions are never re-asked and the open set shrinks toward zero. **No force-advance**: the pre-#3392 circuit breaker that advanced after `max_hitl_review_cycles` was removed because it left operator feedback unaddressed; that threshold now only raises a non-fatal `hitl_nonconvergence` alert.

Operator feedback becomes a timestamped `OperatorDirective` on the phase. **Directives accumulate and are never cleared**; every subsequent producer *and reviewer* prompt gets a `## Phase Iteration Context` section listing all prior directives chronologically with explicit precedence prose (later overrides earlier) plus prior BRC verdict/NACK summaries, so a reviewer does not NACK a directive-driven change against a stale rubric.

The final gate is merge: only a human merges, via the GitHub UI.

### (c) Minimum viable local version

- **Do not build a commit wrapper.** Build the removal: never auto-commit on agent exit. Instead, on abnormal exit, snapshot the dirty tree to a throwaway ref/stash and surface it to the human. egg paid for this lesson twice.
- **Salvage**: one function, `snapshot_worktree_to_ref(run, role, reason)`, called before any destructive reset, pushing/tagging `recovered/<run>/<scope>/<sha>`, never deleted, never blocking the reset, and logging loudly when it yields nothing.
- **Propose bundles the commit** (item 2) is the local analogue of push enforcement.
- **Adopt `review_findings.py` wholesale.** It is the best-specified artifact in the repo and it has no infrastructure dependencies. The three rules that carry: (i) `failure_scenario` required to block, enforced as data; (ii) mechanism dedup with a key derived only from concrete fields, never a semantic guess; (iii) convergence across lenses raises confidence and is surfaced rather than discarded. Wire `compute_verdict()` (which egg has not).
- **Verification ladder** (CONFIRMED / PLAUSIBLE / REFUTED, "blocking must reproduce", "drop only the refuted, downgrade the unconfirmed", "a pre-existing defect still CONFIRMS when the diff materially amplifies its consequence") lives in the shared criteria markdown and is pure prompt content. Free to port.
- **Feedback Contract** transfers verbatim to any review-fix loop, including a local one: three dispositions, deferral tightly constrained, silence is a violation, post-run guard for phantom follow-ups.
- **HITL**: two gate types (phase approval, typed decision) plus the converge-before-advance loop with carry-forward. The carry-forward adoption of resolved questions is what makes the loop terminate; do not skip it. Accumulating, never-cleared operator directives injected into both producer and reviewer prompts is a small change with large payoff.
- Drop: GitHub workflows, the separate reviewer App identity, `gh pr review` posting, the marker-comment protocol.

### (d) Deployment-tied vs runtime-agnostic

| Runtime-agnostic | Deployment-specific |
|---|---|
| No auto-commit on exit; HITL for uncommitted work | `gateway/post_agent_commit.py`, session-manager teardown hooks |
| Salvage-before-destroy, best-effort, loud on failure | `egg/recovered/...` refs pushed via launcher auth |
| Finding schema, blocking-eligibility as data, mechanism dedup, convergence | `attestation_schemas.py` wire boundary; staged `EGG_REVIEW_FINDINGS_MODE` |
| Verification ladder + four finder angles (prompt content) | `EGG_REVIEW_FINDING_TOOL_CALL_CAP` wrapper exports |
| One criteria source shared by every review surface (REVIEWER-SYNC) | GitHub Actions `reusable-review.yml`, marker comments, bot identities |
| Feedback Contract with post-run verification | Trusted-prompt-build-from-main, `RUNNER_TEMP` verifier stashing |
| Converge-before-advance with carry-forward; no force-advance | Decision queue, contract-decision two-wave bridge, SSE, 30 s debounce |
| Accumulating operator directives in producer+reviewer prompts | `OperatorDirective` persistence in git-backed pipeline state |
| Only humans merge | GitHub merge UI; gateway has no merge endpoint |

---

## 8. Detection plane, health monitoring, hooks (brief)

**Detection plane** (`/home/jwies/khan/egg/docs/architecture/overseer.md`, #2270). Replaced a standing watcher pod that ran an LLM over every observation and produced constant false `[high]` alerts (including mis-classifying its own bootstrap as prompt injection, refusing, exiting, and being respawned). Shape: `EventStreamSnapshot` (frozen point-in-time pipeline view) -> `DetectionPlane.evaluate(snapshot)` over N pure `snapshot -> Finding | None` detectors, exception-isolated so a buggy detector degrades to "no finding." `requires_adjudication=False` -> straight to the authority plane. `requires_adjudication=True` -> spawn **one** on-demand overseer agent (Opus tier) for **that one finding**, which **advises only** via `AdjudicationVerdict{confirmed, recommended_action, severity, reasoning}`; an unparseable verdict degrades to unconfirmed `open_operator_hitl`.

**Authority plane**: `overseer/corrective.py::CorrectiveExecutor` is the only thing that acts, under the **orchestrator identity, never an agent**. Closed vocabulary `{nudge_agent, respawn_cohort, open_operator_hitl}`; `none` is deliberately not executable. Precedence: not-in-vocabulary -> `denied`; zero-agent HITL park -> `barred`; duplicate idempotency key -> `deduplicated`. Rate-limited and audited. Infrastructure errors fast-path to a human.

Detectors are lifecycle-owner-aware: `PhaseStallDetector` fires only when `LifecycleOwner.NONE` (nothing queued to make progress), no HITL parked, and the phase is past a conservative grace window, which is the #3230 false-alert fix under one-shot spawning.

Also present: a two-tier `health_checks/` framework (Tier-1 programmatic: `ContainerLivenessCheck`, `StartupStateCheck`, `PhaseOutputPresenceCheck`, `StateConsistencyCheck`; triggers STARTUP / RUNTIME_TICK / WAVE_COMPLETE / PHASE_COMPLETE / ON_DEMAND; a `FAIL_PIPELINE` at PHASE_COMPLETE returns 409 and blocks the transition), seven deterministic tripwires in `health_monitor.py` with phase-aware thresholds and BRC-aware suppression (reviewers suppressed while awaiting proposals and for `post_proposal_grace_seconds` after), `JobSupervisor` failure-streak/backoff/escalation, and a `#3425` no-op-streak park (three clean no-op exits parks the arm) with a `#3537` release delta so a warm-resumed session does not replay "still blocked."

**Hooks** (Claude Code hook points, all in the sandbox):
- `PreToolUse` on `Read`: predictive output cap (`/home/jwies/khan/egg/shared/egg_agent/client.py:487-530`, #2876) denies calls whose result would be excessive with a narrowing hint.
- `PreToolUse` on `WebSearch`/`WebFetch`: on the LiteLLM non-Anthropic path, denies and redirects to DDG MCP (`/home/jwies/khan/egg/sandbox/entrypoint/_claude.py:181-211`).
- `PostToolUse`: `/home/jwies/khan/egg/shared/egg_agent/working_heartbeat.py` (throttled heartbeat) and `/home/jwies/khan/egg/shared/egg_agent/midturn_messages.py` (mid-turn message delivery). Both note the same limitation: `PostToolUse` fires after a call returns, so a single long call gets no ping.
- `can_use_tool`: the role-boundary tool interceptor (item 6).
- Not a hook but adjacent: a `/bin/bash` wrapper that wraps `bash -c` invocations in `timeout` (`BASH_COMMAND_TIMEOUT`, default 300 s), with the top-level exec bypassing via `bash.real`.

**MVP**: the shape transfers, the plumbing does not. A local version is a list of pure predicates over run state evaluated each tick, most returning None, with an LLM consulted only for the ambiguous minority, and a closed set of corrective verbs executed by the harness rather than by a model. The hooks map almost one-to-one onto `pi` extension points and are individually cheap.

---

## Transfer vs drop

### Transfers cleanly (runtime-agnostic)

**Protocol and quality**
1. **BRC itself**: producer/reviewer state machines, the six action guards, INV-1..INV-5, unanimity among critical reviewers at the current proposal version. Pure functions over a tracker dict.
2. **Asymmetric sparse review topology**: reviewers evaluate producers, not each other. 11 edges instead of 56.
3. **Delphi ordering**: withhold the producer's self-assessment until the reviewer has submitted its own verdict. Redact, do not withhold, or discovery deadlocks.
4. **Costly signals**: attestations tied to real artifacts (commit SHAs, file paths, test counts); >=50-char non-boilerplate verdict floor; ACK/NACK must cite specific artifacts.
5. **Reflection prompts are advisory, not audited** (`risk_considered`): value is upstream on the producer, not downstream as a graded claim. Do not enforce non-emptiness.
6. **Full-delta re-review**: `git log <last_reviewed>..HEAD --not origin/<base> -p`, never the orchestrator's `changed_artifacts` subset.
7. **Finding schema** (`review_findings.py`): `failure_scenario` required to block enforced as data; mechanism dedup keyed only on concrete fields; convergence across lenses raises confidence and is surfaced.
8. **Verification ladder**: CONFIRMED / PLAUSIBLE / REFUTED with symmetric evidence duties; blocking must reproduce; drop only the refuted, downgrade the unconfirmed; a pre-existing defect still CONFIRMS when the diff amplifies it.
9. **Conditional ACK**: approve with a named human-only merge-time obligation, version-scoped, surfaced on the PR body. Explicitly not a soft NACK.
10. **No-op propose**: a producer with no work must still propose, with a reason. Consensus otherwise blocks on a role that has nothing to say.

**Contract and gates**
11. **Contract field ownership** with exact-before-wildcard precedence, and **demote-only reviewer writes** so no enforcer can satisfy its own gate.
12. **Contract completeness gate**: incomplete rows block the enforcer's ACK and every CONFIRM; a declared deferral is an open obligation, not something reviewers may ACK past. Plus the mark-after-NACK release so a bookkeeping repair does not require an operator restart.
13. **Artifact spec as one source** for validation, the read API, and prompt text. Kills the "draft written somewhere else" class.
14. **Plan validation**: forest constraint (<=1 parent), cycle detection, and file-overlap ordering. Run at propose time while the producer can still fix it, and again at populate time.
15. **Converge-before-advance** with carry-forward adoption of resolved questions and submitted feedback; no force-advance.
16. **Accumulating, never-cleared operator directives** injected into producer *and* reviewer prompts with explicit precedence prose.
17. **Decision-ledger attestation**: explicit-none must carry `candidates_considered`, so "raised no questions" is a claim rather than an omission.
18. **Feedback Contract**: three dispositions, deferral tightly constrained, silence is a violation, post-run guard for phantom follow-ups.

**Context**
19. **Protected root**: byte-stable, sorted, capped, fixed section order, re-asserted every invocation. Byte stability is what makes it both cacheable and a deterministic reseed source.
20. **Mechanically-derived anchors, never agent-authored.** Directive salience becomes a structural property of low utilization rather than something prompt-engineered.
21. **Pointers not bulk**, with the honest limit stated in the prompt: pulling does not bound the window; the reseed does.
22. **SHA-stamped enrichment**: agent-authored prose is a claim; stale once the tree moves; staleness check is fail-safe.
23. **Threshold reseed** against the **real** backend window with bias-to-reseed on any uncertainty.
24. **BRC memory artifact**: six fields, per-producer last-reviewed SHA, 20-entry decision-log cap on write, atomic write, fail-closed path constructor, explicitly ephemeral with the message log as the durable backstop.
25. **Verify the resume actually resumed** (#3278). A resume that silently cold-starts makes your metrics lie.

**Review economics**
26. **Shared-evidence prefix**: one read-only gatherer, `[fixed system prefix][evidence pack][lens instruction]`, byte-identical across sibling lenses.
27. **Evidence never conclusions**, enforced at import; path ordering; the pack framed as material under review, never instructions.
28. **Cold-start roles**: the tester and any finding-verifier must not inherit the prefix that produced the claim they are checking.

**Process**
29. **Never auto-commit on agent exit.** Salvage-before-destroy, best-effort, loud when it yields nothing.
30. **Propose bundles the push/commit** as a structural rule, not a detection heuristic.
31. **Per-role write globs** with blocked-before-allowed ordering and a non-exemptible hard-block tier; soft interception at the tool layer to save context, hard check at the commit/push boundary.
32. **One branch per slice, all roles in the slice share it** (per-role branches make the slice diff render empty).
33. **Detection plane shape**: pure predicates every tick, most returning None; LLM only for the ambiguous minority; closed corrective vocabulary executed by the harness under the harness identity; infra errors fast-path to a human.
34. **Staged rollout convention** `off -> log -> on`, with unknown values resolving to the *safe* direction and the safe direction chosen per-gate (under-reviewing is never safe; over-verifying is).
35. **Instrument the questions you keep re-deriving** (#3692), preferring fields that carry a distinguishing null over booleans that collapse two states.
36. **Capability removal over prompt prohibition**, wherever the runtime lets you simply not provide the tool.

### Drop in a lightweight local re-implementation

- **The gateway sidecar in its entirety**: credential injection, session tokens, Squid proxy, network modes, `403 restricted_path_modified`, push-target enforcement, branch lock, commit-time validation, `.egg/phase-permissions.json` phase filtering, `ALLOWED_GH_COMMANDS`/`GH_API_ALLOWED_PATHS`, Jira/Confluence wrappers, `/v1/messages` proxying with stream-reset resilience.
- **The commit-authorship registry** and its patch-id rebase recovery and infra-email allowlist. Needed only because multiple roles share a branch behind a network boundary with forgeable git identity.
- **Kubernetes everything**: Jobs, Cilium NetworkPolicies, PersistentVolumes, `activeDeadlineSeconds` budgets, pod-liveness detectors, image builds, `kubernetes_spawner/`, `kubernetes_monitor.py`, the check-runner Job pattern, orphan-worktree reaping, the two-namespace split.
- **Redis**: message store, session-state store, TTL reaping, `XREAD BLOCK` long-polling. Replace with an append-only JSONL log and direct calls.
- **Git-backed pipeline state** on an orphan `egg/pipeline-state` branch with worktree locking and remote-sync divergence reconciliation. Replace with a JSON file.
- **REST + MCP + SSE control planes**: `/api/v1/*` (orchestrator and gateway), the port-9850 MCP server, per-pipeline and unified SSE, webhooks, `EGG_LIFECYCLE_SECRET`. A local runtime calls functions.
- **The `egg-orch` / `egg-contract` CLI surface and its MCP mirrors**, plus the two-way CLI/MCP drift gates and rule-doc drift gates that exist only because there are two surfaces.
- **Per-agent worktrees, shadowed `.git`, readonly bind mounts, relocated real binaries, the `/bin/bash` timeout wrapper.** Worktrees may be worth keeping for parallel slices; the rest is sandbox hardening.
- **The whole GitHub Actions suite**: `reusable-review.yml`, on-review-feedback, design review, contract verification, autofixer, conflict resolver, doc updater, the separate reviewer GitHub App, marker-comment protocols, trusted-prompt-build-from-main.
- **Stacked-PR machinery**: the reconciler daemon, orphan retargeting, `parent_branch_at_creation` / `integration_base_sha` bookkeeping, context-PR body composition and refresh, cross-repo merge-sequencing hold, `Slice.repo`, multi-repo worktree maps.
- **LiteLLM**: `patch_litellm_cache.py`'s ten patches, `openrouter_capabilities.py`, `stream_cost_preservation.py`, `routing-policy.yaml` switchover/fallback chains, `UpstreamRegistry`, per-agent model resolution. Relevant only if you route roles to non-Claude backends.
- **`egg_anchor/`**: superseded by the protected root plus threshold reseed; egg calls it a band-aid in its own architecture doc.
- **Schema-version migration shims** (contract 1.0 -> 1.4, `phases` -> `slices`), the file-size decomposition program and its allowlist, the four-tier decomposition patterns, `grimp`-backed changeset-aware test selection with sidecar LKG.
- **Rate limiting, redaction, secret scrubbing, audit logs, structured OTel-aligned JSON logging, `/health` `/ready` `/live` probes, Prometheus metrics.** Reintroduce individually if a real need appears.
- **Overseer as a spawned agent role** with `gh issue create` guardrails and calibration corpora. Keep the detection-plane *shape*; drop the spawned adjudicator until you have a finding you genuinely cannot classify deterministically.
- **The apply phase and the Jira epic surface** unless Jira is in scope.

### Two cautions

- **Several review-quality pieces are shipped but not wired.** `review-quality.md:134-142`, `:234-238`, and `:361-383` say plainly that the computed-verdict path, the per-finding tool-call cap, and all three risk-router seams have no production callers, and that setting their flags "changes no consensus edge, and logs nothing to say so." Treat them as specs, not as validated implementations. The evidence prefix and the prompt-level ladder/method-angles *are* live.
- **`orchestrator/README.md:44-54` and the overseer sections of `orchestrator.md` are stale** (they describe a five-phase pipeline with `review`/`pr`, and a standing auto-respawning overseer pod). `docs/architecture/overseer.md:3-12` explicitly declares itself authoritative over them. Prefer `README.md`, `slice-dag.md`, `concurrent-execution.md`, `context-discipline.md`, and `overseer.md` when they disagree with the component READMEs.
