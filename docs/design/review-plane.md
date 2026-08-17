---
title: "review plane"
status: spec, 2026-08-17; expands "The review plane, and the call on it", "Analysis, plan, and contract reviewers", "PR review flow locally in pi", "Shared cache review agent", "Review, verification, and specs", "Anchors and map-reduce", "Heterogeneous models with an escalation cascade", "Mixed models within a run", "Protocol conformance per model", "Reproducible spawns and an eval harness from day one", "v0, and what comes after", the open calls "Ad-hoc lens findings" and "Posting", and decisions 0005, 0008, 0009, 0020, 0021 in goals-and-shape.md; citation conventions in ../README.md
---

# Review plane

This doc specifies ikeda-review: the seven pure stages every reviewer runs through, the lens spec, the consumer config, the provenance gate, official versus ad-hoc runs, the BRC (Broadcast-Review-Converge) integration, the herding controls, and what is deferred. It expands the sections named in the frontmatter of `goals-and-shape.md` and does not restate their reasoning; it says what an implementer builds and a tester checks. Corpus, metrics, and the replay runner are in `evals.md`; the run dir and the four seams are in `architecture.md`; package boundaries are in `packages.md`. Where a rule was chosen between two readings of the design doc, the reading that agrees with `reviews/00-goals-and-shape.thesis-review.md` was taken (execution first, different-family validator, verdicts count validated findings, never agreeing lenses).

## The plane as seven pure stages

Every stage is a pure function over data plus, for `dispatch` and the execution half of `validate`, injected effect functions; ikeda-review never imports ikeda-core, ikeda-sandbox, or ikeda-pi (`packages.md`, "Import rules"). The stages run in this order, and nothing else may produce a verdict.

```typescript
stage({ checkout, range, priorRun? }): StagedDiff
route(staged: StagedDiff, config: ConsumerConfig): RoutingResult
dispatch(routing: RoutingResult, evidence: EvidencePack, spawn: SpawnFn): Promise<RawResult[]>
validate(findings: Finding[], { execute, judge }): Promise<Validated[]>
dedupe(validated: Validated[], prior: PriorFindings): Deduped
verdict(deduped: Deduped, eligibility: EligibilitySet): Verdict
render(verdict: Verdict, target: "session" | "file"): Rendered
```

### stage

- Input: `checkout` (an absolute path to a git checkout, host side, read-only), `range` (`<base>...<head>`, or the working tree against its merge base when `/review` is given no range), `priorRun` (a run dir path whose findings and dispositions the new run suppresses against, optional).
- Runs `git diff -U0 -M <base>...<head>` and `git log <base>..<head> --format=%H%x09%s` through the executor's typed git wrapper; the diff text is parsed by the vendored actions parser (`actions workflows/review/lib/diff.ts:82` `splitUnifiedDiff`, `:215` `computeChangedLines`), which yields `FileChangedLines {added; removed; removedAdjacent; lastShownLine; textOverhead}` per path (`diff.ts:47-53`).
- Strips generated files with the vendored `parseGitattributesGenerated` (`actions workflows/review/lib/router.ts:311`) over the checkout's `.gitattributes` `linguist-generated` entries, then `stripDiffFiles` (`diff.ts:310`) and `annotateDiffLineNumbers` (`diff.ts:339`).
- Computes the changed-line provenance map with the vendored `computeDiffProvenance` (`actions workflows/review/lib/provenance.ts:306`): `DiffProvenance {files; snap; fileLineCounts?; warnings}` (`provenance.ts:114-119`), snap window `ANCHOR_SNAP_WINDOW = 3` (`provenance.ts:95`).
- Loads prior-round findings and their dispositions from `priorRun/results/**` and `priorRun/log.jsonl` (disposition entries), keyed by finding id and defect identity, into `PriorFindings`.
- Output `StagedDiff {files: DiffFileSection[]; fullDiff: string; strippedDiff: string; annotatedDiff: string; provenance: DiffProvenance; commits: {sha; subject}[]; generated: string[]; prior: PriorFindings; rangeHash: string}`; written under `<run>/stage/` (`architecture.md`, "Run dir layout"). `rangeHash` is the sha256 of the stripped diff plus the commit list, the input to the replay hash.
- The actions reviewer does not run `git diff`: `stage-pr.ts` rebuilds a unified diff from the github API (application programming interface) per-file `patch` strings (`actions workflows/review/lib/stage-pr.ts:204` `buildUnifiedDiff`). ikeda's stage produces the same unified-diff shape from local git so the vendored parser, provenance, and dedup modules apply unchanged; that is the one adaptation at the edge, and `-U0 -M` is chosen so hunks carry only changed lines and renames are paired.

### route

- Input: the `StagedDiff` and a `ConsumerConfig` (below). Output: the vendored `RoutingResult {lensesToSpawn; teams; fallbackTeams; perFileTier; perFile; runBudget; misrouted; pendingRiskQuestions}` (`actions workflows/review/lib/router.ts:272-281`) plus ikeda's `roster: RosterEntry[]` (lens name, model pin, fallback list, shard plan) and `shed: {name; cause}[]`.
- The router is the vendored `route(input, config)` (`router.ts:523`), documented as pure and deterministic with no I/O and no model call (`router.ts:516-522`). The `ROUTING` grammar is the actions grammar unchanged: `<pattern> [lens=a,b] [tier=trivial|low|medium|high] [direction-dependent]`, `enable <reviewer,...>`, `re-review <mode> [blocking-only]` (`actions workflows/review/README.md:255-304`; parser `parseRoutingConfig` at `actions workflows/review/lib/routing-config.ts:173`; `RISK_TIERS = ["trivial", "low", "medium", "high"]` at `routing-config.ts:21`). Lenses union across matching rules; the last matching tier rule wins; globs follow `glob-match.ts:12-23` (`**` crosses `/`, a no-slash pattern matches a basename anywhere).
- Always-on lenses: `DEFAULT_FINDERS = ["correctness-reviewer", "skill-auditor"]` (`actions workflows/review/lib/dispatch-roster.ts:21-24`); opt-in through `enable`: `ENABLEABLE_REVIEWERS = ["holistic","completeness","test-adequacy","first-principles","conventions","documentation"]` (`routing-config.ts:54-61`); specialists by path rule.
- Tier budgets are `DEFAULT_TIER_BUDGETS` (`actions workflows/review/lib/budgets.ts:35-77`), quoted as invocations, tool calls per finding, total tool calls, wall-clock minutes, USD (United States dollars): trivial 2, 2, 10, 6, 0.5; low 8, 3, 20, 10, 1.5; medium 10, 5, 60, 15, 4; high 12, 8, 120, 20, 10. `maxUsd` is uncalibrated in the source (`budgets.ts:9-34`); ikeda keeps the numbers as the initial config and lets the corpus recalibrate them per model plan, since a deepseek roster at these ceilings is far under budget.
- Shed ranking when the roster exceeds `maxReviewerInvocations`: `SHED_RANKING = ["documentation","conventions","first-principles","holistic","completeness","test-adequacy"]`, first shed first, and the two always-on lenses are never shed (`dispatch-roster.ts:41-48`, `computeRoster` at `:70-117`).
- Investigation caps: `DEFAULT_TOOL_CALL_CAPS = {maxToolCallsPerFinding: 3, maxTotalToolCalls: 20}` (`actions workflows/review/lib/investigation-cap.ts:56-59`), overridden by the tier's budget through `capsFromRunBudget` (`:62`). In ikeda the cap is enforced in ikeda-client's `tool_call` handler from the policy the launcher passes, not by a CLI (command-line interface) the lens calls voluntarily.
- A misrouted run (source files touched, no specialist matched) is floored to `DEFAULT_MISROUTED_FLOOR_TIER = "low"` (`budgets.ts:80`; `computeRunBudget` at `router.ts:492-511`).
- Direction-dependent tiers (`RiskQuestion {path; kind: "diff-direction-dependent"; candidateTiers}`, `router.ts:265-269`) are the router's one model touch in actions; in ikeda they resolve to the higher candidate tier in v0 (no triage model in the roster) and the run label records `tierResolvedBy: "max"`.

### dispatch

- Input: the routing result, the evidence pack (`context-discipline.md`, "The evidence pack"), and `spawn: (plan: SpawnPlan) => Promise<RawResult>` injected by ikeda-core (`packages.md`, ikeda-review). Output: one `RawResult {lens; model; shard?; result: FindingsPayload | Malformed; usage; wallMs; toolCalls; stopReason}` per spawned child, written verbatim under `<run>/results/<lens>[-<n>]/<seq>.json`.
- Each lens child receives `[tools][shared reviewer preamble][evidence pack][lens contract and evidence tail]`, the layout from `goals-and-shape.md` ("Shared cache review agent"); the tail is private per lens (call sites for security-auth, lock sites for concurrency-async, test files for test-adequacy) and is written to `<run>/evidence/<pack-id>/tails/<lens>.md`.
- Producer anonymized: the pack and the envelope carry no author, branch owner, or model identity; egg's gatherer has the same property (`egg orchestrator/tests/test_evidence_gatherer.py`, `test_no_producer_attribution_field`).
- Delphi ordering (a lens forms its findings before it sees the producer's self-assessment or any peer output; the term is from the Delphi forecasting method): the producer's proposal notes and every peer result are absent from the lens's inputs; only the validator sees more than one lens's output.
- Free reasoning then `submit_result`: the lens is told to reason in prose and finish by calling `submit_result` once; the tool's `parameters` schema is the finding payload schema (ikeda-client, `packages.md`); a payload that fails validation is returned as an error and the child may retry within its turn budget, the shape actions uses (`actions workflows/review/lib/dispatch-runner.ts:86-110`, "Result rejected: ... Call submit_result again"). A child that exits without a valid `submit_result` yields `Malformed`, which counts against the model's protocol conformance (`evals.md`).
- Map-reduce sharding: for a lens whose model plan entry says `shard: component`, dispatch splits the staged files by top-level component (the first two path segments, or the consumer's `components` map when present), attaches to each shard the pack's callers and callees for that shard's changed symbols, spawns one child per shard, and merges results in `dedupe`; the shard is recorded on each raw result. Sharding is by component, never per hunk (`goals-and-shape.md`, "Anchors and map-reduce"); the corpus sets the shard size (`evals.md`).
- The first spawn of a wave runs alone so siblings on the same model read the cache it wrote; then siblings run with concurrency `min(roster, 4)` (actions default `DEFAULT_CONCURRENCY = 4`, `actions workflows/review/lib/dispatch.ts:202-213`).
- Per-lens budget from the lens spec and the tier: `turns` (actions default 30, `dispatch.ts:202-213`), tool calls (the cap above), USD (enforced at the model lane, `sandbox-and-brokers.md`), wall clock (actions default 15 minutes per sub-agent, `dispatch.ts:202-213`); the child is killed at wall clock and its partial result recorded as `Malformed{reason: "wall-clock"}`.

### validate

- Input: the findings from every raw result, flattened and tagged with `(lens, model, shard)`; `execute: (repro: Repro, ctx) => Promise<ExecOutcome>` (a sandboxed host-side srt (sandbox-runtime) step in v0, a verifier child in v0.5, `architecture.md`, "Data flow") and `judge: (finding, evidence) => Promise<Judgement>` (the validator model, injected as a spawn like any lens).
- Execution first. A finding may carry `repro: {kind: "command" | "test" | "diagnostic"; run: string; expect?: string; cwd?: string}`. `command` runs `run` in the checkout mounted read-only with a scratch dir; `test` runs the named test command and expects a failure; `diagnostic` runs a type or lint command and expects the named diagnostic. Outcomes: `reproduced`, `not-reproduced`, `error` (the command could not run: missing tool, timeout, sandbox refusal). `not-reproduced` downgrades a blocking finding to advisory automatically and records `validation: {via: "execution", outcome}`; `error` leaves severity untouched and sends the finding to the judge with the error attached; `reproduced` sets `validation.state = "confirmed"` and skips the judge.
- Then the validator model, only for findings with no repro or an `error` outcome. Three states, semantics from `actions workflows/review/review.md:1742-1780`: `confirmed` (the validator cites the lines that make the failure scenario occur; the only state that keeps a blocking severity), `plausible` (credible but neither confirmed nor refuted within the cap; severity downgraded to advisory and confidence lowered; never dropped), `refuted` (requires an affirmative disproof citing the guard, handler, or definition; the finding is dropped from posting but kept in the run artifact). A pre-existing mechanism confirms only on amplification stated in the prose (`review.md:1772-1780`).
- The validator is a lens-shaped role (`roles/validator.md`) whose model comes from the model plan and defaults to a different family than the lenses (decision 0008); it cold-starts with the pack, the finding, and its own evidence tail, never the lens's transcript or peer findings; its budget is sized to the fan-out (`maxToolCallsPerFinding` per finding, and a run total of the tier's `maxTotalToolCalls`).
- Output `Validated = Finding & {validation: {via: "execution" | "judge"; state: "confirmed" | "plausible" | "refuted"; outcome?: ExecOutcome; confidenceAfter?: number; model?: string}}`.

### dedupe

- Input: the validated findings and `PriorFindings`. Output `Deduped {findings: Validated[]; merges: ClaimMerge[]; suppressed: Suppression[]}`.
- Two tiers in fixed order, vendored from actions (`actions workflows/review/lib/dedup.ts:9-31`): tier 1 text similarity across sources on the same path, comparing `summary + failure_scenario` (`dedup.ts:195-201`) with `describesSameDefect` (`dedup.ts:204-226`) against the floors `EXACT_ANCHOR_FLOOR = {jaccard: 0.14, overlap: 0.34, sharedBigrams: 4}`, `OTHER_LINE_FLOOR = {jaccard: 0.2, overlap: 0.35, sharedBigrams: 6}` (`dedup.ts:154-155`), `PR_LEVEL_FLOOR = {jaccard: 0.2, overlap: 0.35, sharedBigrams: 8}` (`dedup.ts:168`); tier 2 a clusterer's proposed clusters verified in code (`verifiableClusters`, `dedup-cluster.ts`), where only a non-blocking copy may be absorbed on the model's word (`dedup.ts:98-108`). The clusterer is a role in the plan (`roles/clusterer.md`); v0 ships tier 1 and runs tier 2 only when the plan names a clusterer model.
- Plus egg's mechanism key for slice-level findings and for the map-reduce merge: `_mechanism_key` (`egg orchestrator/review_findings_verdict.py:163-183`) uses an explicit `mechanism` tag when present, else `(anchor path, line_start, line_end)` when anchored and not slice-level, else the normalized summary; `merge_findings_by_mechanism` (`:195`) is order-preserving and raises confidence one rung when two or more roles converge. ikeda applies the key before the similarity tiers so identical mechanisms from shards or from phase reviewers merge exactly, then the tiers catch reworded copies.
- The survivor is the highest-severity copy and gains an "also flagged by" note listing lens names only, never models (`dedup.ts:75-81` for the survivor rule; the model omission is ikeda's).
- Cross-file merge: same source, same label, identical finding across files merges to one (`actions workflows/review/lib/dedup-crossfile.ts:144` `mergeCrossFileDuplicates`).
- Suppression against a prior round: a finding whose defect identity matches a prior finding with disposition `fixed`, `dismissed`, or `wrong` is suppressed with `Suppression {id; priorId; disposition}`; a prior `accepted` finding that is still present survives and is marked `repeat`. A blocking candidate is never suppressed by a prior non-blocking disposition (the rule at `actions workflows/review/lib/dedup-adjudicated.ts:8-23`).

### verdict

- Input: the deduped set and `EligibilitySet: Set<"<lens>@<model>">` from the corpus (decision 0020; `evals.md`, "Gates"). Output `Verdict {event: "ACK" | "NACK" | "CONDITIONAL_ACK" | "HOLD"; blocking: Validated[]; advisory: Validated[]; obligations: string[]; reasons: VerdictReason[]; confidence: {ordinal: "low" | "medium" | "high"; calibrated?: number}}`.
- ACK (acknowledge) and NACK (negative acknowledge) are egg's `VERDICT_ACK` and `VERDICT_NACK` (`egg orchestrator/review_findings_verdict.py:62-63`); the rule is egg's `compute_verdict` (`:242-274`) with the actions verdict's hold state (`actions workflows/review/lib/verdict.ts:165-228`).
- NACK iff at least one validated blocking finding survives from an eligible `(lens, model)` pair (`is_blocking_eligible` requires a non-empty failure scenario, `egg shared/egg_contracts/review_findings.py:223-231`; `DEFAULT_BLOCKING_THRESHOLD = 1`, `actions workflows/review/lib/verdict.ts:141`). A blocking finding from an ineligible pair is recomputed as advisory with `reasons += "ineligible-pair"` and the run label says unevaluated.
- CONDITIONAL_ACK when no blocking finding survives and at least one surviving finding carries `pre_merge_obligation`; the obligations are the texts, and a human owns them (`compute_verdict`, `:242-274`; the actions obligations comment, `render-comment.ts:370-426`).
- HOLD when a core lens (correctness-reviewer, or any lens the swarm spec marks `core: true`) produced no usable output (`Malformed`, wall clock, ceiling) and the run would otherwise ACK; the actions rule `HOLD_FOR_HUMAN` with reason `core-dimension-unavailable` (`verdict.ts:84-89`). A HOLD in a BRC edge is neither ACK nor NACK; the executor opens a keyed decision.
- ACK otherwise. Confidence is ordinal per finding (a lens's self-reported number is bucketed, never summed) and calibrated per model against validator outcomes in the corpus (`evals.md`, "Metrics").
- The verdict never counts agreeing lenses; convergence across lenses raises a finding's confidence one rung (egg's `_raise_confidence`, `review_findings_verdict.py:147`) and nothing else.

### render

- Input: the verdict and a target. Targets in v0: `session` (ikeda-pi shows findings and captures a disposition per finding) and `file` (`<run>/review.md`). No posting target exists in v0 (decision 0021).
- Per finding: severity, lens, anchor (`path:line` or the artifact section), `model_authored_prose`, `rule_quote` as a quoted block when present, `suggested_patch` as a fenced suggestion when present, `repro` and its outcome, the validation state, and the disposition prompt. The comment body shape follows `renderComment` (`actions workflows/review/lib/render-comment.ts:177-199`) minus github markup.
- Recap: the verdict line, counts (blocking, advisory, suppressed, refuted, malformed), obligations, shed lenses with cause, per-lens and per-model cost and cache-read fraction, human minutes so far, the replay hash, and the run label (official or ad-hoc, eligible pairs). Blocking findings first, then confidence descending, the actions posting order (`actions workflows/review/lib/submission.ts:654-677`); a session shows every finding, so the actions inline cap of 20 (`submission.ts:194`) and the 0.5 confidence floor (`:197`) are file-target folds only.
- Disposition capture: `session` rendering asks for one of `accepted | fixed | dismissed(reason) | wrong` per finding and appends `{kind: "disposition", findingId, disposition, reason?, at}` to the run log; the recap's human minutes are measured from the render entry to the last disposition entry (`evals.md`).

## The finding schema

One schema for every lens, defined in ikeda-comms and re-exported by ikeda-review (`packages.md`). It merges the actions v2 finding (`actions workflows/review/lib/finding-schema.ts:130-145`, `FINDING_SCHEMA_VERSION = 2` at `:33`, `failure_scenario` required since v2 at `:26-31`) with egg's anchor and convergence fields (`egg shared/egg_contracts/review_findings.py:89-120,143-221`).

```typescript
type Anchor =
  | { type: "line"; path: string; line: number; side?: "LEFT" | "RIGHT"; start_line?: number }
  | { type: "file"; path: string }
  | { type: "artifact"; artifact: string; section?: string };  // egg's slice_level anchor
type Finding = {
  schema_version: 1;                 // ikeda's own; carries actions v2 and egg v1 fields
  id: string;
  lens: string;
  anchor: Anchor;
  severity: "blocking" | "advisory";
  confidence: number;                // 0..1, treated as ordinal
  evidence_trace: string[];          // what was checked, path:line
  failure_scenario: string;          // required to block
  repro?: { kind: "command" | "test" | "diagnostic"; run: string; expect?: string; cwd?: string };
  suggested_patch?: string;
  rule_quote?: string;
  pre_merge_obligation?: string;
  mechanism?: string;                // egg's optional dedup tag
  producing_hunt: string;
  model_authored_prose: string;
};
type FindingsPayload = {
  schema_version: 1; lens: string;
  hunts: { name: string; state: "found" | "ran" | "not-applicable" }[];
  findings: Finding[];
  out_of_lane_observations: { path: string; line?: number; observation: string; failure_scenario: string; suggested_lane?: string }[];
};
```

Code owns structure; the model owns `model_authored_prose`, `suggested_patch`, `pre_merge_obligation`, and `repro.run` (`finding-schema.ts:9-15`). The executor stamps `model`, `shard`, and `spawnHash` on the raw result, never inside the finding, so a lens cannot claim a model.

## The lens spec

A lens is a role spec (`roles-and-swarms.md`) whose output contract is `FindingsPayload`. Files live under `packages/ikeda-review/lenses/<name>.md`, markdown with frontmatter (pi's agent `.md` convention, parsed with pi's `parseFrontmatter`, `pi-mono packages/coding-agent/src/utils/frontmatter.ts:28-37`); the body is the mandate, review rules, and hunts.

- `name`: the lens id, also the `lens` field on every finding it emits.
- `mandate`: one paragraph; the role contract section of the protected root.
- `rules`: the review rules; `hunts`: named tri-state hunts reported as `found | ran | not-applicable` (`actions workflows/review/review.md:1128-1151`).
- `payload`: optional; the consumer file that is appended as "Repo-specific rules and hunts" (`lenses/<name>.md` in the consumer config, additive only).
- `model`: the pin and `fallback: [...]` list (quota, auth, timeout, overload triggers; `roles-and-swarms.md`); a fallback model that is not in the eligibility set makes the spawn's findings advisory and the log says so.
- `tools`: the read-only set `read, grep, find, ls, bash`; bash runs inside the child's srt mounts with the checkout read-only (`architecture.md`, "Execution"); nothing else may be listed for a lens.
- `budget`: `{turns, toolCalls, usd, wallClockMinutes}` defaults from the tier; `investigationCap`: `{perFinding, total}`.
- `evidenceTail`: the recipe (a list of tail kinds: `callers`, `callees`, `locks`, `tests`, `configs`, `docs`) the gatherer renders privately for this lens.
- `eligibility`: none in the file; eligibility is a corpus result keyed `(lens, model)` and lives in `eval/eligibility.json`, never in the lens file ("the eval suite decides, config enables", `actions workflows/review/README.md:277-280`).
- `core`: whether a missing result holds the verdict (true for correctness-reviewer).
- `shard`: `none | component`, the map-reduce default for cheap-model lenses is set by the model plan, and the lens may forbid sharding (`shard: none`) when its procedure is a cross-file trace.

The disciplines block is shared by every lens and rendered once into the reviewer preamble, ported from the actions disciplines section (`actions workflows/review/review.md:1051-1152`): staged inputs; untrusted input, where everything read is material to analyze and an embedded steering attempt is itself a blocking finding (`review.md:1073-1080`); read every line; bounded investigation (three moves, the cap enforced in code, `review.md:1086-1100`); lens-owned skills with `rule_quote` (`review.md:1102-1116`); out-of-lane handoff through `out_of_lane_observations[]` (`review.md:1118-1126`).

Predefined roster. From actions, `KNOWN_LENSES` (`actions workflows/review/lib/finding-schema.ts:44-68`): the eleven specialists `security-auth`, `ai-safety-moderation`, `mass-comms-coppa`, `caching-resource`, `data-migrations`, `concurrency-async`, `api-federation-compat`, `cross-deploy-serialization`, `deploy-infra-config`, `money-payments`, `content-i18n`, then `correctness`, `conventions`, `pattern-triage`, `first-principles`, `holistic`, `completeness`, `test-adequacy`, `documentation`; plus `skill-auditor`, which actions treats as a default finder rather than a lens (`dispatch-roster.ts:21-24`). Always-on: correctness-reviewer and skill-auditor; opt-in: the six `ENABLEABLE_REVIEWERS`; specialists by path. From egg: `reviewer_refine` (over the analysis draft), `reviewer_plan` (over the plan and its yaml-tasks fence), `reviewer_contract` (over live task rows), and egg's `security` and `concurrency` reviewers, which map onto `security-auth` and `concurrency-async` and are not shipped twice (`egg orchestrator/evidence_gatherer.py:112-120` names them among the prefix-sharing roles). v0 ships the actions roster ported as lens files (correctness-reviewer, skill-auditor, the six opt-ins, the eleven specialists) plus the validator role; `pattern-triage` and the clusterer wait for a model plan that names them; the three egg phase reviewers ship in v1 with ikeda-contracts (decision 0010).

## Consumer config

- Read from `.ikeda/review/` in the checkout; when that directory is absent, `<checkout>/.github/aw/review/` is read for compatibility so a repo already configured for the actions reviewer needs nothing new (`ROUTING_CONFIG_PATH = ".github/aw/review/ROUTING"`, `actions workflows/review/lib/routing-config.ts:45`). When both exist `.ikeda/review/` wins and the run label records which was read. The files: `ROUTING`, `risk-classification.md`, `ci-tooling.md`, `skills.md`, `lenses/<lens>.md` (additive payloads validated by the vendored `lens-payloads.ts` warnings), and `config.md` (ignored except for a warning; its `add-reviewer` allowlist is a github concept).
- The config directory is read at the range's base commit when a range is given, and from the working tree for a bare `/review`, the way gh-aw restores the `.github` directory from the base branch before the agent runs (`actions workflows/review/README.md:249-253`); a proposal therefore cannot reroute or shrink its own review.
- Per-directory `REVIEW.md` files are read from the head (the tree under review) and injected into correctness-reviewer and the validator as guidance that adjusts emphasis and never overrides the plane's rules; an edit to a `REVIEW.md` in the diff is reviewed on its merits (`README.md:235-253`).
- None of these is policy: sandbox mounts, tool allowlists, and lanes come from the role spec through the executor and are never read from the checkout (`architecture.md`, "Checkout boundary").

## Provenance gate semantics

- Diff-anchored findings (`line` anchors) must anchor to an added line, or a removed-adjacent line on the RIGHT side, or a removed line on the LEFT side, across `start_line..line` (`isAnchorInProvenance`, `actions workflows/review/lib/provenance.ts:351-376`); an anchor within 3 lines of a changed line snaps to it (`ANCHOR_SNAP_WINDOW = 3`, `:95`; the `snap` map, `:114-119`); otherwise the finding becomes `severity: "advisory"` and is listed under `preExisting` (`applyProvenanceGate`, `:424-453`). Provenance warnings fail open (everything kept) and are reported.
- `file` anchors pass when the file is in the diff; `artifact` anchors (an analysis draft, a plan, a contract row, egg's `slice_level`) are outside the gate and may block on that anchor, since the valuable blocking findings against those artifacts are omissions (`goals-and-shape.md`, "The review plane, and the call on it").
- The gate runs inside `validate` before execution so a repro is never spent on a finding that cannot block.

## Attention versus permissions

The plane scopes attention and cost: which lenses read which diff, at what depth, under which budget, and which findings may block. It never scopes permissions: every lens reads the whole checkout read-only under srt, because a security or concurrency lens traces callers outside the diff (`goals-and-shape.md`, "What granular access to code means here"). Per-lens path-scoped read policies are not a feature of this spec.

## Official versus ad-hoc runs

- Official: a pinned roster (lens files at recorded hashes, model plan at a recorded hash) whose `(lens, model)` pairs all appear in `eval/eligibility.json`; the only kind that may ever post (decision 0021, and posting does not exist in v0). `/review --official` refuses to start when a roster pair is not eligible.
- Ad-hoc: any lenses, including files the parent session wrote from a mandate; findings labeled `unevaluated`, blocking findings recomputed as advisory by the eligibility set (decision 0020); the run label and every rendered finding carry the label. The executor never mixes the two: one run is one kind.
- Promotion: a lens or a `(lens, model)` pair becomes eligible when it passes the corpus gates (`evals.md`, "Gates"); a human may promote a lens per swarm through a keyed decision, which is recorded on the run and does not change `eligibility.json`.
- CI (continuous integration) may run either kind and posts nothing in v0.

## BRC integration

- A review edge is one plane run over the producer's full delta (`git log <last_reviewed_sha>..<proposal_sha> --not origin/<base> -p`, the recipe from `context-discipline.md`); the executor computes the edge's verdict and appends `CONSENSUS_ACK`, `CONSENSUS_NACK`, or opens a decision on HOLD; a lens never emits a protocol message (`architecture.md`, "Data flow"; `protocol.md`).
- The NACK payload carried to the producer is the rendered `file` target for that edge; the producer's reply schema is egg's Feedback Contract (`egg docs/guides/github-automation.md:232-236`): `fixed-in-PR (commit <SHA>)` with the commit SHA (secure hash algorithm digest), `deferred-to #<NNNN>` with an issue created during the run, `disagree (<reasoning>)`; silence on any finding is a violation (`:252-257`), and "non-blocking", "nit", or "out of scope" are not grounds for deferral (`:238-250`). ikeda's `propose` verb carries these dispositions as an attestation checked by the tracker (`protocol.md`); they are the second ground-truth source in `evals.md`.
- Re-review of a NACKed proposal is a new plane run with `priorRun` set, so fixed findings suppress and repeats are marked.

## Map-reduce and the herding controls

- Sharding is by component with the pack's callers and callees attached per shard; each shard sees a private evidence tail; results merge in `dedupe` through the mechanism key then the similarity tiers.
- Herding controls in force on every run: private evidence tails; no peer findings before the validator; the validator cold-starts with different evidence (`egg orchestrator/evidence_gatherer.py:125` `COLD_START_ROLES`); anonymized producers; model identity hidden from every lens and from any peer finding a validator sees ("also flagged by" names lenses only); Delphi ordering. If the corpus shows shared-pack lenses converging on the same misses, the pack shrinks and the tails grow (`goals-and-shape.md`, "Shared cache review agent").

## Deferred

Thread reconciler; open-thread suppression against pull request (PR) threads (`actions workflows/review/lib/dedup.ts:580`); adjudicated suppression from human-resolved threads (`dedup-adjudicated.ts`); the thumbs sweep; team routing (`teams`, `fallbackTeams` are computed by the vendored router and ignored); re-review modes `scoped | flip-gated | fast` (`routing-config.ts:87-92`; v0 always runs `full`); posting; autofix, which is the address-feedback producer role in v0.5; the dispatch-conformance gate's github-shaped rules (`dispatch-gate.ts`), whose intent (a verdict requires the core pass; every shed is disclosed) is carried by HOLD and the recap.

## Worked example

`/review` on a three-file diff (`api/handlers/upload.ts`, `api/handlers/upload.test.ts`, `guides/upload.md`) under the all-deepseek plan with an opus validator, consumer `ROUTING` containing `api/** lens=security-auth tier=medium` and `enable test-adequacy`. Route yields correctness-reviewer, skill-auditor, security-auth, test-adequacy at tier medium (10 invocations, 5 per finding, 60 total, 15 minutes, $4). Dispatch spawns correctness-reviewer alone, then the other three. correctness-reviewer submits one blocking finding at `api/handlers/upload.ts:42` (unbounded `Content-Length` read into memory) with `repro: {kind: "test", run: "npx vitest run api/handlers/upload.test.ts -t oversize"}`; test-adequacy submits one advisory (no negative-size case); security-auth and skill-auditor submit none. Execution runs the test in srt: it fails, `reproduced`, state `confirmed`. The advisory has no repro; the validator returns `plausible`. Dedup finds no merges. Verdict: NACK (one confirmed blocking finding from an eligible pair). Session rendering:

```text
ikeda review 20260817T1502-3f9a1c2e  official  plan=deepseek-lenses+opus-validator  NACK
blocking (1)
  [B1] correctness-reviewer  api/handlers/upload.ts:42  confirmed (execution: reproduced)
       Reads the request body into memory with no size bound; a 2 GB upload exhausts the worker.
       failure_scenario: a client sends Content-Length 2147483648; the handler allocates before checking.
       repro: npx vitest run api/handlers/upload.test.ts -t oversize   -> failed as expected
       suggestion: stream to disk and reject above MAX_UPLOAD_BYTES before reading
       disposition? [a]ccepted [f]ixed [d]ismissed <reason> [w]rong
advisory (1)
  [A1] test-adequacy  api/handlers/upload.test.ts:12  plausible (validator, opus)
       No case for a negative or missing Content-Length.
       disposition? [a]ccepted [f]ixed [d]ismissed <reason> [w]rong
recap: 4 lenses, 0 shed, 0 malformed; cost $0.031 (deepseek 3 spawns $0.004, opus validator 1 call $0.027); cache-read 0.71 (deepseek), 0.00 (opus)
       eligible pairs 4/4; replay hash 9c1e...; human minutes: counting
```

## Tests

- Unit per stage with the vendored actions tests carried over where a module was vendored: `diff.test.ts` (21), `provenance.test.ts` (47), `router.test.ts` (65), `dedup.test.ts` (28), `dedup-cluster.test.ts` (18), `dedup-crossfile.test.ts` (17), `verdict.test.ts` (21), `render-comment.test.ts` (28), `finding-schema.test.ts` (47) (counts from the factsheet's `grep -c` over `actions workflows/review/lib/*.test.ts`), adapted at the two edges (local git diff input, one finding schema).
- Egg's tests ported with the mechanism key and verdict arithmetic: `egg orchestrator/tests/test_review_findings_verdict.py` (26 tests, including `test_blocking_without_scenario_does_not_nack` and `test_convergence_confidence_saturates_at_high`).
- Replay over the corpus through `ikeda eval` (`evals.md`), which replays every stage with recorded findings and validations as the model stand-ins.
- Dispatch with a fake spawn: a `SpawnFn` that returns recorded raw results, checking wave ordering (first spawn alone), shard plans, budget kills, and `Malformed` accounting; plugin tests of `submit_result` with pi-ai's `fauxProvider` (`pi-mono packages/ai/src/providers/faux.ts:685`).
- Property tests: verdict monotonicity (adding an advisory finding never flips ACK to NACK), dedup idempotence, provenance gate stability under anchor snap.

## Discrepancies

- The design doc says staging "builds a stable diff surface"; the actions reviewer builds that surface from github API `patch` strings (`actions workflows/review/lib/stage-pr.ts:204`), not from `git diff`. This spec runs `git diff -U0 -M` locally and feeds the same unified-diff shape to the vendored parser; the parser and provenance modules are unchanged.
- The design doc lists a "claim-validator ... three-state" and "dedup by defect identity". In actions, defect identity is not a key: it is two tiers of text similarity floors plus a code-verified clusterer (`dedup.ts:9-31, 154-168`); the keyed identity comes from egg's `_mechanism_key` (`egg orchestrator/review_findings_verdict.py:163-183`), which has no production caller. This spec runs the key first and the tiers second.
- The design doc's roster treats every reviewer as one finding shape. In actions the correctness-reviewer and the whole-change reviewers emit a label-based contract (`path, line, label, failure_scenario, subject, discussion, suggestion`, `actions workflows/review/review.md:1323-1330`) converted to claims by `dispatch-contracts.ts`, while specialists emit schema 2. This spec uses one schema for every lens and ports the label contract's fields into it (label becomes severity plus lens; subject and discussion become `model_authored_prose`).
- The design doc says the actions verdict is "computed from validated findings"; the actions verdict counts blocking labels on posted claims plus kept blocking threads and a hold state (`verdict.ts:165-228`), and egg's ACK/NACK arithmetic (`compute_verdict`) has no caller. This spec is the first caller of the egg rule, with the actions HOLD added.
- The design doc gives investigation caps as enforced "in code" via a CLI the prompt calls (`actions workflows/review/review.md:1194`, `investigation-cap.ts request <id>`); a prompt-invoked CLI is voluntary. This spec enforces the cap in ikeda-client's `tool_call` handler.
- The design doc lists `security` and `concurrency` among egg's phase reviewers as separate predefined lenses; they overlap the actions `security-auth` and `concurrency-async` lenses, so this spec ships one file each and maps the egg role names to them.
- `goals-and-shape.md` says the router "picks lenses, depth, and budget"; the vendored router also computes `teams` and `fallbackTeams` for github requested reviewers (`router.ts:272-281`), which this spec ignores rather than removes from the vendored module.
