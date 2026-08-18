---
title: "observability and cost"
status: spec, 2026-08-17; expands "Spend and telemetry", "Spend enforced at the model lane", "Prompt-cache-aware layout and scheduling", "Attach and steer", "Two journals, distinct jobs", the #3692 instruments in "pi mapping", "Caching economics", "Cost holds by arithmetic", the v0 acceptance test's cost and cache-hit clause, and decisions 0008 and 0009 in goals-and-shape.md; citation conventions in ../README.md
---

# Observability and cost

This doc fixes what ikeda measures, where each number is recorded, how a call is priced, how ceilings refuse, what the ledger and the run summary contain, which spans exist, and what the tests check. It expands `goals-and-shape.md`: the "Spend and telemetry" bullet under "Context, durability, and cost", "Spend enforced at the model lane", the metrics half of "Prompt-cache-aware layout and scheduling", the fleet widget in "Attach and steer", "Two journals, distinct jobs", the four #3692 instruments in "pi mapping", "Caching economics" as facts, the thesis paragraph "Cost holds by arithmetic", the cost and cache-hit reporting clause of the v0 acceptance test, and decisions 0008 and 0009. The model lane itself (the reverse proxy, the token check, the srt allowlist) is specified in `sandbox-and-brokers.md`; the run log is in `protocol.md`; the eval metrics that consume the summary are in `evals.md`. Citations follow `../README.md`.

## Principles

- Price from usage, never from estimates: every dollar in a ledger entry is `calculateCost(model, usage)` over the provider's own usage record (`pi-mono packages/ai/src/models.ts:878-899`); estimates appear only in ceiling projections and are labeled as such.
- One writer per file, one process that sees the data: the model lane writes the ledger because it sees every request and every response; the executor writes the run log and the summary; nothing is recorded twice as authoritative (`goals-and-shape.md`, "Two journals, distinct jobs").
- The ledger and the run log are authoritative; spans are a view. Nothing in v0 depends on OpenTelemetry (OTel) being on.
- Everything below is provider-generic: rates come from pi-ai's catalog per (provider, model id), never from multipliers in ikeda code (decision 0008).

## What is measured and where

The table gives each metric, its source of truth, the process that records it, and the file. "Lane" is the model lane in the extension process (or the headless executor process); "executor" is ikeda-core; "session" means the child's pi session file under `<run>/sessions/<role>[-<n>]/`.

| Metric | Source of truth | Recorded by | File |
|---|---|---|---|
| Per-call usage (`input`, `output`, `cacheRead`, `cacheWrite`, `cacheWrite1h`, `reasoning`) | The provider response body or terminal stream event; the field set is pi-ai's `Usage` (`pi-mono packages/ai/src/types.ts:368-389`) | Lane; under the degradation route (decision 0014) the executor, from the assistant message `usage` in the session file (`pi-mono packages/ai/src/types.ts:422`) | `<run>/ledger.jsonl` |
| Cost per call | `calculateCost(model, usage)` (`pi-mono packages/ai/src/models.ts:878-899`) | Lane (or executor under degradation) | `<run>/ledger.jsonl` |
| Per-role and per-model rollups of tokens and cost | Sum over ledger entries keyed by `role` and by `model.provider/model.id`; the same arithmetic as pi's `addUsageToTotals` (`pi-mono packages/coding-agent/src/core/usage-totals.ts:22-27`) | Executor at run end and on `ikeda status` | `<run>/summary.json` |
| Cache-hit rate per role and per model | `cacheRead / (input + cacheRead + cacheWrite)` over the summed tokens (definition below) | Executor | `<run>/summary.json`, the status line |
| Tools count and `tool_choice` per call | The request body at the lane (gate (d) of decision 0014) | Lane | `<run>/ledger.jsonl` (`request`) |
| Endpoint and build attribution | The upstream host the lane forwarded to and ikeda's own version string | Lane | `<run>/ledger.jsonl` (`endpoint`, `build`) |
| Prompt-token delta per call | Occupancy of call n minus occupancy of call n-1, occupancy being `input + cacheRead + cacheWrite` from the session's usage records | Executor, on read, from RPC (remote procedure call) `get_entries since` (`pi-mono packages/coding-agent/src/modes/rpc/rpc-client.ts:404`) or the session file | Not stored; usage never enters the run log (`protocol.md`), so `ikeda status`, `ikeda replay`, and `ikeda eval` compute the series from the session file's usage records when asked (`context-discipline.md`, "Two journals") |
| Transcript provenance at proposal | Session file path, leaf id, and run log `seq` at the moment the executor derives a proposal (`agent_end` with the worktree HEAD moved, or an explicit `propose`; decision 0018) | Executor (v0.5) | `<run>/log.jsonl` |
| Commit-tier spend | Ledger entries of instances the run log's `spawn.plan` entries mark `tier: "commit"`, summed; the count of `commit` entries and of commit-tier reviews run or skipped | Executor, joining the ledger with the run log | `commitTier` in `<run>/summary.json` |
| Per-lens tally | Findings shown per `(lens, model)` and their in-session dispositions (`accepted`, `fixed`, `dismissed`, `wrong`) from the `render` and `disposition` entries | Executor | `perLens` in `<run>/summary.json`, printed at the end of every run (decision 0020) |
| Spawn counts, reseed and resume outcomes | `spawn`, `reseed`, `resume {verified: true or false}` events | Executor | `<run>/log.jsonl`, rolled up in `<run>/summary.json` |
| Guard rejections | Coordination service rejections with the guard token (`protocol.md`) | Coordination service | `<run>/log.jsonl`, rolled up per model in `<run>/summary.json` |
| Escalation events | The executor's escalation decision per the model plan (`roles-and-swarms.md`) | Executor | `<run>/log.jsonl`, `escalations` in `<run>/summary.json` |
| Decisions opened and resolved, human minutes | `waiting` and resolution entries with timestamps and `source` | Executor | `<run>/decisions/<key>.json`, `<run>/log.jsonl`, `<run>/summary.json` |
| Wall clock per role and per run | Spawn and exit timestamps per instance; run start and end | Executor | `<run>/summary.json` |

The four #3692 instruments named in `goals-and-shape.md` ("pi mapping") therefore land in two files plus one derived series: tools count, `tool_choice`, endpoint, and build in the ledger; transcript provenance in the run log; the prompt-token delta computed on read from the session file, never written anywhere. If a child ever bypasses the lane, ikeda-client's `before_provider_request` and `after_provider_response` hooks are the fallback recorder for the first two, writing to the same ledger shape with `source: "client"`; v0 does not use that path.

Cache-hit rate is `cacheRead / (input + cacheRead + cacheWrite)`. The denominator is the whole prompt as billed, which is also the occupancy number the reseed threshold compares (`context-discipline.md`); pi-ai's `input` is only the uncached share (`pi-mono packages/ai/src/api/anthropic-messages.ts:581-582` maps `cache_creation_input_tokens` and the 1h split into `cacheWrite` and `cacheWrite1h`, separate from `input`), so a ratio over `input` alone would exceed 1 on a warm call and say nothing about the prefix. Written tokens count in the denominator because a write is a miss that was paid for. Rates are computed over summed tokens per key, never averaged per call, so one large cold call and many small warm calls weigh by tokens. A key with a zero denominator reports `null`. `reasoning` tokens are a subset of `output` and are reported but not summed into anything.

## The ledger

`<run>/ledger.jsonl` is JSONL (one JSON object per line) with one entry per model call, in the order the lane completed them.

```typescript
type LedgerEntry = {
  seq: number;                       // 1-based, monotonic per run, assigned by the writer
  ts: string;                        // ISO 8601 UTC, the writer's clock at response end
  run: string;                       // run id
  role: string;                      // role name from the role spec
  instance: string;                  // "<role>" or "<role>-<n>", matches the sessions/ and srt/ names
  model: { provider: string; id: string };   // catalog key, e.g. { "deepseek", "deepseek-v4-flash" }
  request: {
    toolsCount: number;              // length of the tools array in the request body
    toolChoice: string | null;       // "auto" | "any" | "none" | "required" | a tool name, as sent; null when absent
    streaming: boolean;
    bytes: number;                   // request body length in bytes
  };
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number; reasoning?: number };
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };  // USD, calculateCost output
  cacheHit: number | null;           // cacheRead / (input + cacheRead + cacheWrite) for this call
  endpoint: { host: string; path: string };  // upstream host and path the lane forwarded to
  build: { ikeda: string; pi: string };      // ikeda version, pi version the child runs
  upstreamStatus: number;            // HTTP status from the provider; 0 when the lane refused before forwarding
  latencyMs: number;                 // request received to response complete at the lane
  ceilingCheck: {
    runRemaining: number;            // run ceiling minus run spend, before this call
    roleRemaining: number;           // role ceiling minus role spend, before this call
    projected: number;               // spent + estimate for this call (below)
    decision: "allow" | "refuse";
  };
  source: "lane" | "session" | "client";
};
```

Rules:

- One writer. The lane owns the file handle for the life of the run; the executor never appends to it. Under the degradation route the executor is the one writer instead, appending an entry per assistant message it observes through the RPC cursor, with `source: "session"`, `request` fields set to `null`-equivalents (`toolsCount: -1`, `toolChoice: null`, `bytes: 0`), `endpoint.host` from the child's `models.json`, and `upstreamStatus: 200`. A run's ledger has one `source` value throughout, recorded in `summary.json` as `ledgerSource`.
- Durability. Each entry is written and fsynced before the lane returns the response to the child (append, fsync, return, the same order as the run log's `append` in `packages.md`). A run makes tens to low hundreds of calls, so per-line fsync costs nothing measurable; batching would let a crash lose the entry that pushed spend over a ceiling, which is the one entry that matters.
- The in-memory totals the ceiling check uses are rebuilt from the ledger on `ikeda resume`, so a resumed run continues from its recorded spend, not from zero.
- Refused calls are entries too (`decision: "refuse"`, `upstreamStatus: 0`, zero usage and cost) so the summary can count them.
- The pricing catalog is pi-ai's, resolved by `(provider, id)` from the child's request (the model id in the body) and the lane's provider; a model missing from the catalog is priced at zero, flagged `unpriced: true` on the entry (an extra field), counted in the summary, and reported by `ikeda status`; the executor refuses to launch a role whose pinned model is unpriced unless the swarm spec says `allowUnpriced: true`.
- Reconciliation (later milestone). `ikeda cost reconcile <run|YYYY-MM-DD>` sums the ledger per model per UTC day and compares it with anthropic's admin usage report (`/v1/organizations/usage_report/messages`, buckets grouped by model with `uncached_input_tokens`, `cache_creation.ephemeral_5m/1h_input_tokens`, `cache_read_input_tokens`, `output_tokens`) and the daily cost report (`../research/external-context-durability-cost.md`, section 5) when an admin key is present in the environment; it prints the token and USD delta per model and never edits the ledger. deepseek has no equivalent report the research pass found (unverified: whether one exists), so reconciliation for it is the ledger against the provider's console by hand.

## Cost per call

`calculateCost(model, usage)` (`pi-mono packages/ai/src/models.ts:878-899`) is the only pricing function; the lane calls it with the catalog `Model` for the resolved (provider, id) and the parsed usage. Its arithmetic, quoted so the golden tests have a reference:

- Rates are USD per million tokens (`ModelCostRates { input, output, cacheRead, cacheWrite }`, `pi-mono packages/ai/src/types.ts:766-771`).
- Tiering: `inputTokens = usage.input + usage.cacheRead + usage.cacheWrite`; the tier with the highest `inputTokensAbove` below `inputTokens` replaces the base rates (`models.ts:879-887`; `ModelCostTier`, `types.ts:773-776`).
- `cost.input = rates.input × input / 1e6`; `cost.output = rates.output × output / 1e6`; `cost.cacheRead = rates.cacheRead × cacheRead / 1e6`.
- `cost.cacheWrite = (rates.cacheWrite × shortWrite + rates.input × 2 × longWrite) / 1e6` where `longWrite = usage.cacheWrite1h ?? 0` and `shortWrite = usage.cacheWrite − longWrite` (`models.ts:889-895`); the 2x for 1-hour writes is the one constant in code, with anthropic named in the comment; the short-write rate is the catalog's `cacheWrite`.
- `cost.total` is the sum; the function mutates and returns `usage.cost`.

Catalog values this doc and the tests use (single-line JSON files under `pi-mono packages/ai/src/providers/data/`; verified 2026-08-17):

| Provider / id | Input | Output | Cache read | Cache write | Window / max out |
|---|---|---|---|---|---|
| deepseek `deepseek-v4-flash` (`deepseek.json`) | 0.14 | 0.28 | 0.0028 | 0 | 1,000,000 / 384,000 |
| deepseek `deepseek-v4-pro` (`deepseek.json`) | 0.435 | 0.87 | 0.003625 | 0 | (not used) |
| openrouter `deepseek/deepseek-v4-flash` (`openrouter.json`) | 0.14 | 0.28 | 0.028 | 0 | 1,048,576 / 393,216 |
| openrouter `deepseek/deepseek-v4-flash-0731` (`openrouter.json`) | 0.08 | 0.18 | 0.016 | 0 | 1,048,576 / 384,000 |
| anthropic `claude-opus-5` (`anthropic.json`) | 5 | 25 | 0.5 | 6.25 | 1,000,000 / 128,000 |
| openrouter `anthropic/claude-opus-5` (`openrouter.json`) | 5 | 25 | 0.5 | 6.25 | 1,000,000 / 128,000 |
| openrouter `anthropic/claude-sonnet-5` (`openrouter.json`) | 2 | 10 | 0.2 | 2.5 | 1,000,000 / 128,000 |

Two consequences of the catalog being per (provider, id): the same weights cost differently through openrouter (deepseek-v4-flash cache read is 10x the direct rate under the undated id), so the summary keys cost by `provider/id`, never by id alone; and a role spec's model pin names the provider (`roles-and-swarms.md`). The rows the tests run on are the openrouter ones: all testing goes through the model lane's one v0 upstream, openrouter, with `openrouter/deepseek/deepseek-v4-flash-0731` as the test model and `openrouter/anthropic/claude-opus-5` as the baseline arm and validator (decision 0008, discrepancy note); the direct rows stay in the table because the lane supports those providers as configuration.

The anthropic caching facts in `goals-and-shape.md` ("Caching economics") are list-price multipliers (write 1.25x for the 5-minute TTL (time to live), 2x for 1 hour, read 0.1x; 512-token minimum cacheable prefix on opus 5, 1,024 on sonnet 5; batch 50% off; `../research/external-context-durability-cost.md`, section 4). They explain the catalog numbers (6.25 = 1.25 × 5, 0.5 = 0.1 × 5) but ikeda never computes with them; a catalog change lands through the pi pin, not through an ikeda constant.

## Ceilings

Two ceilings, both USD, both checked at the lane before a call is forwarded:

- The run ceiling comes from the swarm spec's budget (`roles-and-swarms.md` owns the field name; this doc calls it `budget.maxUsd`) and is copied into `run.json` at run creation.
- The role ceiling comes from the role spec's budget, or from the swarm spec's per-role default, or from the review plane's route (the actions tier budgets are the prior art: trivial $0.5, low $1.5, medium $4, high $10, uncalibrated, `actions workflows/review/lib/budgets.ts:35-77` and `:9-34`); the resolved value per instance is in `run.json`.

The check, per call, in the lane:

- `spentRun` and `spentRole` are the sums of `cost.total` over ledger entries so far (in memory, rebuilt from the file on resume).
- `estimate = request.bytes / 4 × rates.input / 1e6` for the resolved model, no cache discount (a deliberate overestimate; bytes over 4 approximates tokens for english and code).
- `projected = spentRun + estimate` (and the same for the role).
- `decision = "refuse"` iff `spentRun >= runCeiling` or `spentRole >= roleCeiling`; otherwise `"allow"`. Refusing on spent, not on projected, means a call is never refused that would have fit, and the overshoot is bounded by one call per instance (the design doc's "one-call overshoot at most", the managed agents budgets pattern in `../research/external-context-durability-cost.md`, section 5). `estimate` and `projected` are recorded on the entry and are the only estimates in the system (the principle above); when `projected > ceiling` the lane emits an `ikeda:cost` event with `warn: true`, and the executor's response is to shed only roster entries not yet spawned, in `shedRanking` order (`roles-and-swarms.md`), logging a `shed` entry per role dropped; children already running are never stopped by a projection, only by a refusal at their next call, so mid-run shedding trims what has not started and the overshoot bound stays one call per running instance.
- A refusal returns HTTP 402 with body `{ "error": "ceiling", "scope": "run" | "role", "spent": n, "ceiling": n }` to the child, appends the refused ledger entry, and emits an `ikeda:cost` event with `refused: true`; the lane writes only the ledger. The executor, on that event, appends `ceiling` to the run log, kills the instance, and ends the run with status `ceiling` (`architecture.md`, "Failure model"; the same division of labor as `sandbox-and-brokers.md`). unverified: whether pi's auto-retry retries a 402 from the provider path; the executor's kill makes the answer moot, and the srt tests assert the child does not receive a second forwarded call after a refusal.

The commit tier (v0.5, decision 0018) has its own budget line: the swarm spec's `commitReview` tier (`full`, `triage`, `none`) comes with a per-commit budget in USD (`roles-and-swarms.md` owns the field name; this doc calls it `commitReviewBudget.usd`), and on every `commit` event the executor runs a preflight over the commit-tier roster the same way it does for the run: each commit-tier instance's role ceiling is set from the lens's route tier, the sum is checked against the per-commit budget, and lenses past the budget are shed in `shedRanking` order (under `triage` the roster is one cheap lens, so the check is a single ceiling); the lane then enforces those ceilings per instance exactly as above, and commit-tier spend counts against the run ceiling like every other call. `summary.json` reports it under `commitTier` (`usd`, `commits`, `reviewsRun`, `reviewsSkipped`), and `ikeda status` prints it as its own line next to the propose-time spend, so the `full` versus `triage` comparison in `evals.md` reads both numbers from the same file.

The preflight, before launch: `projectedSpend = Σ over the roster of the instance's role ceiling`. `ikeda run` and `/review` print the roster with each ceiling and the sum against the run ceiling; when the sum exceeds the run ceiling the run refuses to start with the table and the two knobs to turn (shrink the roster through routing depth or raise `budget.maxUsd`); there is no force flag in v0. The preflight also refuses when any pinned model is unpriced (above).

Two contrasts the design doc draws:

- The actions engine has no in-process ceiling: `credit-cap.ts` clamps the tier's soft targets to 0.75 of the discovered credit cap (`LANDING_TARGET_RATIO`, `actions workflows/review/lib/credit-cap.ts:34`, `clampBudgetToCreditCap` at `:50`, the gh-aw default at `:21`) so the run sheds before the hard cap, and the hard cap is gh-aw's api-proxy outside the runner; per-agent `usd`, `turns`, `wallMs` in `AgentResult` (`dispatch.ts:148-160`) are observations, not stops. ikeda enforces the ceiling in the lane because the child is a separate process the executor cannot interpose on (`reviews/00-goals-and-shape.draft2.review.md`, the ceiling note), and the executor can only kill after the fact from RPC usage events.
- pi-subagents' `usageBudget { tokens?: { soft?, hard }, costUsd?: { soft?, hard } }` is root-only, and its hard limit prevents later launches after reported usage is reconciled, with running children not stopped and no reservations (pi-subagents 0.50.0, docs/tool-reference.md line 50, cited through the factsheet). ikeda's role ceiling stops the child itself, at the next call, per instance.

Under the degradation route (decision 0014 fallback) the ceiling is `aborted-after`: the executor computes spend from session usage as entries arrive and kills the child when a ceiling is crossed; the overshoot is bounded by the calls the child completes between the executor's observation and the kill, and `summary.json` records `degradations: [{ resource: "model-credential", required: "blocked-before", available: "aborted-after" }]` (`sandbox-and-brokers.md`, "Declared degradations").

## Spans (OpenTelemetry)

Spans are for a local viewer; naming follows the OTel GenAI semantic conventions (semconv), which are `Status: Development` and moved repos in v1.42.0 on 2026-06-12 (`../research/external-context-durability-cost.md`, section 5); ikeda pins the semconv package by minor and records the pinned version on every resource as `ikeda.semconv.version`, so a rename lands as a deliberate pin bump.

Spans and their attributes:

- `invoke_agent {role}` per spawn, kind INTERNAL, emitted by the executor from `spawn` to `exit`: `gen_ai.operation.name = "invoke_agent"`, `gen_ai.agent.name = <role>`, `gen_ai.provider.name`, `gen_ai.request.model`, `ikeda.run.id`, `ikeda.role`, `ikeda.instance`, `ikeda.spawn.hash`, `ikeda.model_plan` (pin or fallback index used), and at exit `ikeda.exit.reason` (`done`, `reseed`, `evict`, `ceiling`, `error`).
- `{operation} {model}` per lane call, kind CLIENT, emitted by the lane and parented under the instance's `invoke_agent` span through the session token to instance map: `gen_ai.operation.name` (`"chat"`), `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model` when the response names one, `gen_ai.usage.input_tokens = input + cacheRead + cacheWrite` (the semconv's anthropic note requires cache tokens to be added into input tokens; research doc, section 5), `gen_ai.usage.output_tokens`, `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_creation.input_tokens` (both present in the pinned semconv per the research pass), and ikeda-namespaced attributes for what the semconv lacks: `ikeda.usage.input_uncached_tokens`, `ikeda.usage.cache_write_1h_tokens`, `ikeda.usage.reasoning_tokens`, `ikeda.cost.usd`, `ikeda.cache_hit`, `ikeda.request.tools_count`, `ikeda.request.tool_choice`, `ikeda.ledger.seq`, `ikeda.ceiling.decision`. Status `error` on a non-2xx upstream or a refusal.
- `execute_tool {name}` per child tool call, kind INTERNAL, emitted by the executor from the RPC stream's `tool_execution_start` and `tool_execution_end` events (`pi-mono packages/agent/src/types.ts:441-443`): `gen_ai.tool.name`, `gen_ai.tool.call.id`, `ikeda.role`, `ikeda.instance`, and `error` status on `isError`.
- Metric `gen_ai.client.token.usage` (histogram) recorded by the lane per call with `gen_ai.token.type` = `input` or `output` plus `gen_ai.provider.name`, `gen_ai.request.model`, `ikeda.role`; `ikeda.client.cost.usd` (counter) alongside it.

How they are emitted: ikeda-core's telemetry module exposes one `TelemetryContext` to the executor and the lane. The interface is pi-telemetry's vendor-neutral contract, `TelemetryContext { startSpan(options, cb) }` and `TelemetrySpan { addEvent, setAttributes, setStatus }` (`pi-mono packages/telemetry/src/index.ts:14-22`), which ships no OpenTelemetry dependency or exporter (`pi-mono packages/telemetry/README.md:9-13`; the package is consumed by pi-agent-core and pi-ai, `pi-mono packages/agent/package.json:39`, `pi-mono packages/ai/package.json:65`). ikeda writes the adapter, `ikeda-core/src/telemetry/otel-adapter.ts`, mapping that contract onto `@opentelemetry/sdk-trace-node` (2.10 per the design doc; unverified: the exact pin is set in `../engineering/dependencies-and-pinning.md` when the milestone lands). Off by default: the context is `NOOP_TELEMETRY_CONTEXT` (`index.ts:24`). On with `IKEDA_OTEL_EXPORTER=otlp` plus the standard `OTEL_EXPORTER_OTLP_ENDPOINT` (OTLP is the OpenTelemetry protocol); `IKEDA_OTEL_EXPORTER=console` prints spans to stderr for debugging. Tests use `InMemoryTelemetryContext` (`pi-mono packages/telemetry/src/memory.ts:192`) and assert span names and attributes without any OTel package. Local viewers: otel-desktop-viewer or otel-tui, both OTLP receivers on localhost; nothing is exported off the machine unless the endpoint says so. Using pi-telemetry's contract rather than the OTel API directly keeps the option of handing the same context to pi's own hooks later without a second adapter.

## The run summary and the status line

`<run>/summary.json` is written by the executor at run end (and rewritten by `ikeda status` for a live run, marked `partial: true`). It is a pure rollup of the ledger and the run log; `ikeda replay` recomputes it and the tests compare.

```typescript
type RunSummary = {
  run: string; swarm: string; swarmHash: string;
  status: "done" | "ceiling" | "stopped" | "failed" | "waiting";
  partial: boolean;
  startedAt: string; endedAt: string | null; wallMs: number;
  wallMsByRole: Record<string, number>;               // sum over instances of a role, spawn to exit
  ceilings: { run: number; roles: Record<string, number> };
  ledgerSource: "lane" | "session" | "client";
  calls: number; refusedCalls: number; unpricedCalls: number;
  tokens: {
    total: TokenSums;
    byRole: Record<string, TokenSums>;
    byModel: Record<string, TokenSums>;               // key "provider/id"
    byRoleModel: Array<{ role: string; model: string; tokens: TokenSums; usd: number; calls: number }>;
  };
  cost: { total: number; byRole: Record<string, number>; byModel: Record<string, number> };   // USD
  cacheHit: { run: number | null; byRole: Record<string, number | null>; byModel: Record<string, number | null> };
  strongModelCalls: number;                           // calls to a model that is no lens role's pin or fallback (the validator when it differs, the escalation target)
  escalations: number; escalationRate: number;        // escalated spawns / (lens spawns + validator spawns), per run (evals.md, roles-and-swarms.md)
  spawns: number; reseeds: number;
  resumes: { verified: number; failed: number };
  guardRejections: number; guardRejectionsByModel: Record<string, number>;
  decisions: { opened: number; resolved: number; byHuman: number; byPolicy: number; humanMinutes: number };
  dispositions: { count: number; humanMinutes: number };
  perLens: Array<{ lens: string; model: string; findings: number; accepted: number; fixed: number; dismissed: number; wrong: number; undisposed: number }>;   // decision 0020: the first-class output of any ad hoc run
  commitTier: { mode: "full" | "triage" | "none"; commits: number; reviewsRun: number; reviewsSkipped: number; usd: number; perCommitBudgetUsd: number } | null;   // v0.5, decision 0018; null when the swarm has no producers
  degradations: Array<{ resource: string; required: string; available: string }>;
  replayHash: string;                                 // hashRunState over the reduced run log
  build: { ikeda: string; pi: string; srt: string };
};
type TokenSums = { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number; reasoning: number };
```

Human minutes are computed from run-log timestamps: for each keyed decision resolved with `source: "human"`, resolution time minus the time the parent rendered it; for dispositions, the last disposition's time minus the render time; each of `decisions.humanMinutes` and `dispositions.humanMinutes`, and their sum, is capped at 60 minutes per run and labeled `capped` when the cap applies (`evals.md`, "Metrics", the same cap), because a human may walk away. Policy-resolved decisions contribute zero.

The status line in v0 is `ctx.ui.setStatus("ikeda", text)` (`pi-mono packages/coding-agent/src/core/extensions/types.ts:148`), refreshed on every `ikeda:run`, `ikeda:decision`, and `ikeda:cost` event (`architecture.md`, "The four seams") and cleared when no run is active. Rendered form, one line: `ikeda 3f9a1c2e review children 5/8 decisions 1 $0.19/$4.00 cache 66%`, that is the short run id, the phase, active children over roster size, pending decisions, spend against the run ceiling, and the run cache-hit rate; when spend is projected past the ceiling the dollar field gains a `!`. Nothing else in v0.

The later widget (`ctx.ui.setWidget`, `types.ts:170`) renders from a DTO (data transfer object) kept shape-compatible with pi-subagents' fleet DTO idea, `{ version, entries, totalActive, omitted }` with bounded entries and no ids exposed (pi-subagents 0.50.0, docs/extension-api.md lines 49-51, through the factsheet), so a fleet view that already knows that shape can show ikeda runs:

```typescript
type FleetStatus = {
  version: 1;
  run: { id: string; phase: string; status: string; spentUsd: number; ceilingUsd: number; cacheHit: number | null; pendingDecisions: number };
  entries: Array<{ key: string; role: string; instance: string; model: string; state: "spawning" | "running" | "waiting" | "done" | "reseeding" | "refused"; usd: number; cacheHit: number | null; tokens: { input: number; output: number; total: number }; startedAt: string }>;
  totalActive: number;
  omitted: number;
};
```

## The arithmetic, as a worked example

Illustrative only: the token counts are assumptions, the rates are the catalog values above, and a real run reports its own numbers in `summary.json`. A review run with 8 lenses on `openrouter/deepseek/deepseek-v4-flash-0731` (0.08 in, 0.18 out, 0.016 cache read per MTok, `openrouter.json`), each with a 60,000-token prompt of which 70 percent is a cache hit (42,000 `cacheRead`, 18,000 `input`, 0 `cacheWrite`) and 3,000 output tokens, plus one `openrouter/anthropic/claude-opus-5` validator call (5 in, 25 out) at 30,000 uncached input tokens and 2,000 output tokens; the baseline arm is one opus 5 pass through the same lane over the same diff at 60,000 uncached input tokens and 4,000 output tokens.

| Arm | Calls | Input USD | Cache read USD | Output USD | Total USD | Cache-hit rate |
|---|---|---|---|---|---|---|
| 8 deepseek lenses | 8 | 8 × 18,000 × 0.08 / 1e6 = 0.01152 | 8 × 42,000 × 0.016 / 1e6 = 0.00538 | 8 × 3,000 × 0.18 / 1e6 = 0.00432 | 0.02122 | 0.70 |
| plus one opus 5 validator | 1 | 30,000 × 5 / 1e6 = 0.15 | 0 | 2,000 × 25 / 1e6 = 0.05 | 0.20 | 0 |
| swarm total (deepseek lenses plus validator) | 9 | 0.16152 | 0.00538 | 0.05432 | 0.22122 | 0.659 |
| baseline: one opus 5 pass | 1 | 60,000 × 5 / 1e6 = 0.30 | 0 | 4,000 × 25 / 1e6 = 0.10 | 0.40 | 0 |

Read across: the all-deepseek plan is about 19x cheaper than the baseline (0.021 against 0.40) even though it spends 8x the prompt tokens; the one opus validator call is 90 percent of the swarm's spend and pulls the ratio to 1.8x, which is why `strongModelCalls` and `escalationRate` are first-class fields and why the escalation cascade calls the strong model on disagreement rather than on every run. The run cache-hit rate (0.659) is lower than the deepseek rate (0.70) because the cold validator call is in the denominator; per-model rates are what the cache scheduling is tuned against. The human-minutes column is not derivable from tokens: if the swarm surfaces 12 validated findings and the baseline 6, at one minute of disposition each the swarm costs 12 human minutes against 6, and that number sits next to the dollars in the summary and the eval report (`evals.md`), which is the thesis review's condition for the comparison to be honest (`reviews/00-goals-and-shape.thesis-review.md`, item 5). On the direct `deepseek/deepseek-v4-flash` row (0.14, 0.28, 0.0028) the same run would be 0.02782 for the lenses (input 0.02016, cache read 0.00094, output 0.00672), about 14x cheaper than the baseline; through openrouter's undated id the cache read line would be 0.0094; the openrouter `-0731` row is the one the tests run and the one above.

## Alerts and counters (later)

No dashboards in v0. A later milestone adds `<run>/counters.json`, a pure aggregation over the run dir the way the actions reviewer's counters module aggregates per-run artifacts with no new logging mechanism (`actions workflows/review/lib/counters.ts`, `computeRunCounters` and `readRunArtifactsFromDir`; the actions thumbs sweep also posts a "why?" follow-up per downvote and its reason labels calibrate the eval judge, `actions workflows/review/README.md:614-635,656-657`, which ikeda defers with posting; only the counters half is the model here): calls and cost per depth, refusal counts, unpriced calls, validator drop rate per lens, disposition mix, and cache-hit by model over the last N runs, plus `ikeda counters <dir>` to print them across runs. Alerts, if any, are `ctx.ui.notify` (`types.ts:142`) on three conditions only: a ceiling refusal, a projected overshoot, and an unpriced model; nothing pages anyone.

## Tests

- `calculateCost` golden tests: for each catalog row in the table above, a fixed `Usage` (including a `cacheWrite1h` split for the anthropic rows and a tiered model fixture) produces the expected `cost` to the cent-fraction; the fixtures pin the numbers so a pi pin bump that changes the catalog fails loudly and the test comment says which row moved.
- Ceiling refusal boundary tests: spend exactly at the ceiling refuses; one micro-dollar below allows; the allowed call may push spend past the ceiling and the next call refuses (exactly one overshoot per instance); role and run ceilings independently; resume rebuilds spend from the ledger and refuses on the first call when the recorded spend is at the ceiling; the preflight refuses when the roster sum exceeds the run ceiling and prints the table.
- Ledger writer determinism: given a recorded sequence of (request, response) pairs through the lane with a fixed clock, the ledger bytes are identical across two runs; `seq` is gapless; the entry is on disk (fsync observed through an injected fs) before the response is released; a refused call produces its entry.
- Usage parsing per api family: anthropic messages (streaming `message_start` and `message_delta` usage, the 1h split), openai completions with `stream_options.include_usage` (`pi-mono packages/ai/src/api/openai-completions.ts:708`), against recorded fixtures; the parsed `Usage` equals what pi-ai's own provider parses for the same bytes.
- Summary rollup: from a recorded run dir (ledger plus run log) the summary equals a checked-in expected file; `ikeda replay` recomputes the same summary; cache-hit rates are token-weighted, `null` on empty keys; human minutes honor the caps; `perLens` counts every shown finding once under its final disposition and `undisposed` for the rest; `commitTier.usd` equals the sum of ledger entries for instances marked `tier: "commit"` and is `null` for a run without producers.
- Spans: with `InMemoryTelemetryContext`, one `invoke_agent` per spawn, one `chat` span per ledger entry parented under it, one `execute_tool` per RPC tool event, attribute values equal to the ledger fields, and the pinned semconv version on the resource; with the exporter off, no OTel module is loaded (asserted through the module cache).
- Status line: the rendered string for a fixture run state matches the format above.

## Discrepancies

- The design doc's anthropic formula (`goals-and-shape.md`, "Spend and telemetry": `input × P_in + cache_5m_write × 1.25 × P_in + cache_1h_write × 2 × P_in + cache_read × 0.1 × P_in + output × P_out`) uses list-price multipliers. `calculateCost` prices cache reads at the catalog's `cacheRead` rate and short cache writes at the catalog's `cacheWrite` rate, with only the 1-hour write at `2 × rates.input` in code (`pi-mono packages/ai/src/models.ts:889-895`). The numbers agree for the anthropic catalog rows (6.25 = 1.25 × 5, 0.5 = 0.1 × 5); this spec uses `calculateCost` and the catalog only, as the same bullet's "no multipliers are hard-coded" intends and the thesis review asked (`reviews/00-goals-and-shape.thesis-review.md`, the cost formula item).
- The design doc's thesis paragraph quotes `deepseek-v4-flash` direct at $0.14 in, $0.28 out, cache read $0.0028, and "`deepseek/deepseek-v4-flash-0731` is $0.08 and $0.18 on openrouter". The catalog has no direct `-0731` id (`pi-mono packages/ai/src/providers/data/deepseek.json` lists `deepseek-v4-flash` and `deepseek-v4-pro`); openrouter lists both `deepseek/deepseek-v4-flash` (0.14, 0.28, cache read 0.028) and `deepseek/deepseek-v4-flash-0731` (0.08, 0.18, cache read 0.016) (`openrouter.json`). So the direct pin is provider `deepseek`, id `deepseek-v4-flash`, and its cache read differs 10x from openrouter's undated id; this spec keys every cost by `provider/id` and lists all three rows. Since 2026-08-18 the test model is the openrouter `-0731` row (all testing through openrouter on one key; decision 0008's discrepancy note against the founding doc's "opus 5 is the test model"), so the worked example is computed on it and the direct row is the comparison.
- `goals-and-shape.md` says "spans through `@earendil-works/pi-telemetry` with an OTel adapter". pi-telemetry ships no OpenTelemetry dependency or exporter (`pi-mono packages/telemetry/README.md:9-13`), so the adapter is ikeda's own module in ikeda-core, specified above.
- The assignment's phrase "cache token attributes as `ikeda.*` until the semconv has them" conflicts with the research pass, which lists `gen_ai.usage.cache_creation.input_tokens` and `gen_ai.usage.cache_read.input_tokens` in the current GenAI semconv (`../research/external-context-durability-cost.md`, section 5). This spec emits the semconv names for those two and `ikeda.*` only for the 1-hour split, uncached input, reasoning, cost, and cache-hit, and pins the semconv minor so the choice is checked at bump time.
- The design doc's "pi mapping" bullet lists occupancy fields as `input, output, cacheRead, cacheWrite`; pi-ai's `Usage` also carries `cacheWrite1h` and `reasoning` (`pi-mono packages/ai/src/types.ts:368-389`). Occupancy is unchanged (`cacheWrite` includes the 1h subset), and this spec records both extra fields.
- pi's RPC `get_session_stats` returns whole-session `tokens { input, output, cacheRead, cacheWrite, total }` and one `cost` number with no per-model split (`pi-mono packages/coding-agent/src/core/agent-session.ts:262-279`), so the degradation route reads per-message usage through `get_entries`, not the stats command; the design doc does not name either, so this is a choice, not a contradiction.
- The design doc names `sdk-trace-node 2.10` as the OTel SDK; unverified against a lockfile here, since no ikeda package manifest exists yet; the pin lands with the milestone.
