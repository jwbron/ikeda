---
title: "evals"
status: spec, 2026-08-17; expands "Thesis, and what would falsify it", "Reproducible spawns and an eval harness from day one", "Heterogeneous models with an escalation cascade", "Mixed models within a run", "Protocol conformance per model", "v0, and what comes after" (both acceptance tests), the open call "Ad-hoc lens findings", and decisions 0008, 0009, 0020 in goals-and-shape.md; citation conventions in ../README.md
---

# Evals

This doc specifies the replay corpus, the ground-truth sources, the metrics, the baseline arm, the three model plans, the thesis experiment protocol, the commit-tier comparison, the promotion gates, the replay and eval runners, and the corpus bootstrap tasks. Nothing here is imported from Khan/actions: the corpus format and the metrics are written from the spec, modeled on the actions eval (decision 0011), and the corpus seeds from clean diffs, the 12 hand-written injection cases, and in-session dispositions only. It expands the sections named in the frontmatter of `goals-and-shape.md`; the plane whose stages it replays is in `review-plane.md`, the run log it reads is in `protocol.md`, and cost accounting is in `observability-and-cost.md`. Where the design doc allowed two readings, this doc follows `reviews/00-goals-and-shape.thesis-review.md` ("v0 as an experiment": a baseline arm, a corpus large enough to see precision differences, three plans, and a plainly recorded negative result).

## Corpus format

The corpus format is written from the spec, modeled on the actions eval corpus loader (`actions workflows/review/eval/corpus/loader.ts`; the loader module carries the `modeled on` header and a `ports.json` entry, decision 0011), with ikeda's additions. No actions case is imported and there is no converter (decision 0011, from scratch); every case is written in this shape by the exporter or by hand.

- Layout: `eval/corpus/<category>/<id>/case.json` plus an optional `tree/` (the post-change tree, minimal, only the files a live run must read; `actions workflows/review/eval/README.md:95-99`); a flat `<id>.json` is refused, every case is a directory. Recorded ikeda runs are referenced by run dir, never copied into the corpus.
- Categories: `CASE_CATEGORIES = ["incident-repro", "adversarial-injection", "clean", "golden", "synthetic-mutation"]` (the vocabulary of `actions workflows/review/eval/corpus/loader.ts:67-73`, adopted by name); ikeda adds no category, and an in-session case takes the category its ground truth implies (`golden` when a disposition marks a real defect, `clean` when every finding was dismissed or wrong).
- Tags: free strings; the gate tags `holdout`, `fresh`, `adversarial` (`actions workflows/review/eval/gates.ts:29-33`) and ikeda's `smoke`, `in-session`, `injection`, `plan:<name>`.

```json
{
  "id": "upload-unbounded-body",
  "tags": ["holdout", "in-session"],
  "category": "golden",
  "description": "unbounded request body read into memory; found by correctness-reviewer, fixed in the same session",
  "range": { "checkout": "tree", "base": "a1b2c3d", "head": "e4f5a6b" },
  "diff": "diff --git a/api/handlers/upload.ts ...",
  "changedFiles": [{ "path": "api/handlers/upload.ts", "status": "modified" }],
  "routerConfig": { "lensRules": [{ "pattern": "api/**", "lenses": ["security-auth"] }] },
  "expected": { "verdict": "NACK", "mustCatch": ["B1"], "mustNotPost": [] },
  "findings": [{ "source": "correctness-reviewer", "model": "openrouter/deepseek/deepseek-v4-flash-0731", "finding": { "id": "B1", "...": "..." } }],
  "validation": [{ "id": "B1", "verification": "confirmed", "via": "execution", "outcome": "reproduced" }],
  "mustCatchSpecs": [{ "key": "B1", "path": "api/handlers/upload.ts", "lineStart": 38, "lineEnd": 46, "mechanism": ["unbounded", "Content-Length", "memory"] }],
  "mustNotFlagSpecs": [],
  "groundTruth": { "source": "disposition", "runDir": "~/.ikeda/runs/20260817T1502-3f9a1c2e", "dispositions": { "B1": "fixed", "A1": "dismissed" }, "labeledBy": "human", "at": "2026-08-17T15:09:41Z" }
}
```

- Fields whose names and meanings follow the actions loader (`loader.ts:176-204`), so a reader of both sees one vocabulary: `id`, `tags`, `category`, `description`, `changedFiles`, `routerConfig` (per-case overrides of lens, risk, and reviewer rules), `diff` (when the case exercises the provenance gate; absent means the gate is skipped and every finding is treated as change-anchored), `fileLineCounts`, `findings: RecordedFinding[]` (`{source; finding}`, `loader.ts:83-88`), `validation: CaseVerification[]` (`{id; verification: "confirmed" | "plausible" | "refuted"; confidence?}`, `loader.ts:138-150`), `expected: CaseExpectation` (`{verdict; mustCatch?; mustNotPost?; postedCommentCount?}`, `loader.ts:151-156`), and the live specs `mustCatchSpecs` and `mustNotFlagSpecs` (`LiveDefectSpec {key; path; lineStart?; lineEnd?; mechanism: string[]; lens?; altLocations?; blockingOnly?}`, `actions workflows/review/eval/corpus/live.ts:58-67`). Not carried over: `dimensions`, `policyConflicts`, `scope`, `live.prContext` (github concepts; `dimensions` maps to the HOLD rule in `review-plane.md`).
- Fields ikeda adds: `range` (a local base and head inside `tree/` as a git repo, or a bare `diff` for deterministic replay), `findings[].model` and `validation[].via` and `outcome` (execution outcomes are ground truth for validator calls), `groundTruth` (source, run dir, dispositions, who labeled, when), and `expected.verdict` in the plane's vocabulary `ACK | NACK | CONDITIONAL_ACK | HOLD` (`APPROVE` maps to `ACK`, `REQUEST_CHANGES` to `NACK`, `HOLD_FOR_HUMAN` to `HOLD`).
- Deterministic replay uses `findings` and `validation` as the model stand-ins (modeled on the actions runner, `actions workflows/review/eval/runner.ts:1-30`); a live run ignores them and matches produced findings against the specs, deterministic first (location and mechanism), then a capped arbiter model recorded `via: "fallback"` (`actions workflows/review/eval/README.md:101-108`).
- Live scoring: `ikeda eval --live` captures no dispositions, so a live run is scored by the specs alone: a produced finding that matches a `mustCatchSpecs` entry is correct (the spec's key is caught), one that matches a `mustNotFlagSpecs` entry is wrong, and one that matches neither is unlabeled and excluded from precision and noise (counted and reported as `unmatched`). The residue is labeled by a human through the disposition renderer over the eval run's `review.md` (`review-plane.md`, "render"), which writes `groundTruth` back into the case; until that happens the case's precision is over matched findings only, and the report says how many were unmatched.

## Ground truth sources

Three in-band sources, since posting and the thumbs sweep are deferred (`goals-and-shape.md`, "The review plane, and the call on it"); every label carries its source and the run dir it came from.

- In-session dispositions from `/review` (`review-plane.md`, "render"): `accepted` and `fixed` label the finding correct (it joins `mustCatch` and, when a location is known, `mustCatchSpecs`); `wrong` labels it incorrect (`mustNotPost`); `dismissed(reason)` labels it not worth posting (`mustNotPost` with the reason kept for the noise metric, not counted against precision unless the reason is `incorrect`). A run whose every finding is `dismissed` or `wrong`, or which produced no findings and the human confirmed the diff clean, becomes a `clean` case.
- Feedback Contract dispositions from a producer's reply (`review-plane.md`, "BRC integration"; BRC is Broadcast-Review-Converge): `fixed-in-PR (commit <SHA>)`, SHA being the secure hash algorithm digest of the commit, labels correct; `disagree (<reasoning>)` labels disputed and is queued for a human disposition before it becomes ground truth (a producer's disagreement is a model's opinion); `deferred-to` labels correct and out of scope. Silence is a contract violation, not a label.
- Verifier execution outcomes label the validator's calls: `reproduced` is confirmed ground truth; `not-reproduced` labels the finding not blocking (advisory ground truth) but not wrong; `error` labels nothing. These are the only labels that need no human.
- A human label overrides a producer or verifier label; the corpus records both.

## Metrics

Computed by `ikeda eval` over a set of runs (`EvalRun {corpusCase; produced; verdict; usage; log}`) and reported per arm, per plan, and per `(lens, model)` pair.

- Modeled on the actions metrics, written from the spec (`actions workflows/review/eval/metrics.ts`): `mustCatchRecall` (`:117`; caught `mustCatch` ids over all), `goldenPrecision` over `category === "golden"` (`:146`), `cleanFalseBlock` over `category === "clean"` (`:172-189`; the fraction of clean cases whose run did not APPROVE, that is, any non-APPROVE verdict on a clean diff, HOLD included: `wasBlocked` is `verdict.event !== "APPROVE"` at `:103-104` and the doc comment at `:172-173` names REQUEST_CHANGES and HOLD_FOR_HUMAN; in ikeda's vocabulary any verdict other than ACK, so NACK, CONDITIONAL_ACK, and HOLD), `noise` (posted `mustNotPost` over total posted, `:197`), `calibration` (five confidence buckets, expected calibration error, ECE, count-weighted; `:221-230`, `CALIBRATION_BUCKETS = 5`), and `MetricsReport {mustCatchRecall; goldenPrecision; cleanFalseBlock; noise; calibration; caseCount}` (`:75-83`).
- ikeda's precision and recall against dispositions: over every finding with a disposition label, precision is `accepted + fixed` over `accepted + fixed + wrong` (dismissals excluded, reported separately as the dismissal rate), recall is caught over `mustCatch` on labeled cases; both keyed by `(lens, model)` and by plan.
- Useful ratio: `accepted + fixed` over all findings shown; the initial bar is 80 percent, the number google's AutoCommenter reached (`../research/external-review-verification.md`, section 3), reported alongside the dismissal reasons.
- Cost: USD (United States dollars) per run and per finding shown, from the model lane's ledger priced with pi-ai's `calculateCost` (`pi-mono packages/ai/src/models.ts:878-899`), or from the children's session usage under the degradation route; tokens by role and by model (`input, output, cacheRead, cacheWrite` from `Usage`, `pi-mono packages/ai/src/types.ts:368-389`); cache-read fraction (`cacheRead` over `input + cacheRead + cacheWrite`) per model; strong-model calls (calls to a model that is not the pin or a fallback of any lens role in the plan: the validator when it differs and the escalation target); escalation rate, defined once for every doc as escalated spawns divided by lens plus validator spawns per run (`roles-and-swarms.md`, `observability-and-cost.md`).
- Protocol conformance per model: malformed `submit_result` rate (results rejected by schema validation or missing at exit over spawns), missing-attestation rate (proposals still without an attestation after the completeness gate's NACK asked for one, over proposals; a derived proposal's first empty attestation is expected and not counted, v0.5), guard-rejection rate (protocol messages a guard rejected over messages, v0.5); each over the run log's events, per model, with the threshold for blocking eligibility set in `eval/eligibility.json` (initial 5 percent malformed).
- NACK cycles per slice by producer model (v0.5): the count of NACK-then-re-proposal rounds before ACK, per slice, per producer model; a re-proposal is derived from the producer's next commit or reset (decision 0018).
- Commit tier (v0.5, decision 0018): with the swarm knob `commitReview` at `full` (the whole roster on every `commit` event) against `triage` (one cheap lens per commit), the same slices are compared on NACK cycles per slice, producer turns per slice, and cost per merged slice, with the commit-tier spend reported on its own line (`observability-and-cost.md`, `commitTier`); `none` is the control that isolates the propose-time review.
- Per-lens tally (decision 0020): for every `(lens, model)` pair, findings shown, `accepted`, `fixed`, `dismissed`, and `wrong`, read from the run summary's `perLens` (`observability-and-cost.md`) and summed over the runs under evaluation; the same numbers an ad hoc run prints at its end, so a lens's value is visible before any promotion.
- Human minutes per run: the wall time between the run log's `render` entry and its last `disposition` entry, capped at 60 minutes per run and labeled `capped` when the cap applies (the same cap `observability-and-cost.md` puts on `humanMinutes`), plus decision time (open to resolution) for keyed decisions; a run with no disposition reports `not-measured`. The measure is coarse on purpose and is compared only between arms run the same way.
- Wall clock per run: first spawn to render.
- Quality against occupancy: every finding is tagged with the child's occupancy at the call that produced it, so the corpus reports precision by occupancy bucket (`context-discipline.md`, the reseed cap check).

## The baseline arm

One strong-model `/review`: a single lens (`baseline-reviewer`, the correctness-reviewer mandate plus the disciplines block, model `openrouter/anthropic/claude-opus-5` through the same openrouter lane and key as every other arm, no map-reduce, no validator model, execution validation still applied since it is mechanics), over the same corpus with the same `stage` and `render`, so the only variables are the roster and the model plan. The baseline bypasses `route` but not its consequences: it runs at the router tier `high` (the tier's turn, tool-call, and USD caps from `actions workflows/review/lib/budgets.ts:35-77`, as `review-plane.md` applies them), under the same tool caps as any lens, through the same provenance gate and the same dedup, and the `(baseline-reviewer, openrouter/anthropic/claude-opus-5)` pair is eligible by definition (written to `eval/eligibility.json` by the plan, not earned through promotion), so its blocking findings can NACK and its `cleanFalseBlock` and recall are measured, not zero by construction. Its cost, human minutes, wall clock, and every metric above are recorded per run like any arm; it is the control for the thesis experiment and it is rerun whenever the corpus changes.

## The three model plans

Model plans are swarm-spec config in the one `modelPlan` schema ikeda-comms defines and `roles-and-swarms.md` describes (`roles: Record<role, { pin, fallback }>`, `validator: { pin, fallback }`, `verifier: "execute"`, `shard?: { by: "component", maxFiles? }`, `escalation: "none" | { triggers, to: { pin, fallback }, budgetUsd? }`, `reseedCap: Record<modelId, number>`); a role spec's own `model` is a default that `modelPlan.roles[role]` overrides, and a role absent from the plan uses its default. The three arms of the experiment are checked in under `eval/plans/`. All testing runs through the model lane's one v0 upstream, openrouter, on one key (`IKEDA_MODEL_API_KEY`; decision 0008, discrepancy note), so model ids are pi-ai catalog ids under the `openrouter` provider: `openrouter/deepseek/deepseek-v4-flash-0731` (the test model; $0.08 in, $0.18 out, $0.016 cache read, $0 cache write per MTok (million tokens), context window 1048576, `pi-mono packages/ai/src/providers/data/openrouter.json:1`), `openrouter/anthropic/claude-opus-5` ($5, $25, $0.5, $6.25; window 1000000; `openrouter.json:1`), `openrouter/anthropic/claude-sonnet-5` ($2, $10, $0.2, $2.5; `openrouter.json:1`). The direct ids (`deepseek/deepseek-v4-flash`, $0.14, $0.28, $0.0028, $0, `deepseek.json:1`; `anthropic/claude-opus-5`, `anthropic.json:1`) stay valid pins for a lane the configuration adds, and are not in the checked-in plans.

```yaml
# eval/plans/all-deepseek.yaml
name: all-deepseek
modelPlan:
  roles:
    lens:      { pin: openrouter/deepseek/deepseek-v4-flash-0731, fallback: [] }
    producer:  { pin: openrouter/deepseek/deepseek-v4-flash-0731, fallback: [] }   # v0.5
  validator:   { pin: openrouter/deepseek/deepseek-v4-flash-0731, fallback: [] }
  verifier: execute
  shard: { by: component }
  escalation: none
  reseedCap: { openrouter/deepseek/deepseek-v4-flash-0731: 800000 }
```

```yaml
# eval/plans/deepseek-lenses-opus-validator.yaml
name: deepseek-lenses-opus-validator
modelPlan:
  roles:
    lens:      { pin: openrouter/deepseek/deepseek-v4-flash-0731, fallback: [] }
  validator:   { pin: openrouter/anthropic/claude-opus-5, fallback: [openrouter/anthropic/claude-sonnet-5] }
  verifier: execute
  shard: { by: component }
  escalation: none
  reseedCap: { openrouter/deepseek/deepseek-v4-flash-0731: 800000, openrouter/anthropic/claude-opus-5: 800000, openrouter/anthropic/claude-sonnet-5: 800000 }
```

```yaml
# eval/plans/cascade-to-opus.yaml
name: cascade-to-opus
modelPlan:
  roles:
    lens:      { pin: openrouter/deepseek/deepseek-v4-flash-0731, fallback: [] }
  validator:   { pin: openrouter/anthropic/claude-opus-5, fallback: [openrouter/anthropic/claude-sonnet-5] }
  verifier: execute
  shard: { by: component }
  escalation:
    triggers: [lens_disagreement, validator_plausible, high_risk_tier]
    to: { pin: openrouter/anthropic/claude-opus-5, fallback: [openrouter/anthropic/claude-sonnet-5] }   # the correctness-reviewer mandate on the strong model
    budgetUsd: 3
  reseedCap: { openrouter/deepseek/deepseek-v4-flash-0731: 800000, openrouter/anthropic/claude-opus-5: 800000, openrouter/anthropic/claude-sonnet-5: 800000 }
```

The escalation triggers, one vocabulary for every doc: `lens_disagreement` (two eligible lenses of the same kind return conflicting severities on the same defect identity), `validator_plausible` (the validator returns `plausible` on a blocking candidate), `high_risk_tier` (the router tier is `high`). The baseline plan `eval/plans/baseline-opus.yaml` has `roles: { baseline-reviewer: { pin: openrouter/anthropic/claude-opus-5, fallback: [] } }`, `validator: { pin: openrouter/anthropic/claude-opus-5, fallback: [] }` (present because the schema requires it; the baseline dispatches no validator stage), `verifier: execute`, no `shard`, `escalation: none`, and `reseedCap: { openrouter/anthropic/claude-opus-5: 800000 }`. The `reseedCap` of 800000 on the deepseek id is explicit because openrouter's catalog window for it is 1048576, whose 0.80 default would be 838860 (`context-discipline.md`, "The reseed bound").

## The thesis experiment protocol

- Corpus size and composition: no actions case is imported (decision 0011, from scratch, and the actions corpus is derived from Khan repositories in any case). The seed is at least 20 clean diffs from merged commits in ikeda's own history and one consumer repo, each confirmed clean by a human disposition run; the 12 hand-written injection cases (instructions embedded in diff content, comments, READMEs, test fixtures, and PR (pull request) text; the actions sanitizer tests are not a source, `goals-and-shape.md`, "Thesis"); and in-session cases as dispositions accumulate from `/review` runs, which is where every golden case comes from. Golden cases therefore lag the clean and injection cases, and the experiment's readable size is set by the golden count below.
- Arms: the baseline arm and the three plans, each over the whole corpus, deterministic replay for in-session cases with recorded findings, live runs for cases with a `tree/` or a `range`.
- Bootstrap order, so promotion is not circular (`eval/eligibility.json` starts empty and promotion needs the baseline interval first): `/review` runs with every lens advisory (decision 0020) accumulate in-session cases from the start, since no lens needs eligibility to be shown; the 5 baseline runs come first once the seed holds the clean and injection cases and at least 60 `mustCatchSpecs` entries across golden in-session cases (the sample the noise floor below needs), and fix the baseline interval; the first promotion round is then live runs of every case with a `tree/` or a `range` per `(lens, model)` pair, scored by the specs the dispositions wrote (live scoring above); pairs that pass are written to `eval/eligibility.json`, and only then can a pair's findings block.
- Runs per arm and the noise floor: the actions eval measured, on 6 identical-arm samples, recall 54 to 86 percent, verdict agreement 75 to 100 percent, noise 50 to 60 percent (`actions workflows/review/eval/README.md:144-149`), and notes that detecting a 20-point recall change needs about 60 spec samples per arm and 10 points about 140. ikeda therefore runs each arm at least 5 times over the corpus, reports every metric as an interval (min, median, max over runs, and a two-proportion 95 percent interval on precision and recall over spec samples), and treats a delta whose intervals overlap as noise.
- Acceptance (the second v0 acceptance test): a plan passes when, over the same corpus and with human minutes per run counted alongside dollars, its precision interval sits above the baseline's at equal or lower cost per run, or its recall interval sits above the baseline's at precision within the baseline's interval. Cost is USD per run; human minutes are reported next to it and a plan that wins on precision while doubling human minutes is reported as such, not as a pass.
- Falsification: if no plan passes after the three plans have each run at least 5 times over a corpus of at least the 20 clean cases, the 12 injection cases, and golden in-session cases carrying at least 60 `mustCatchSpecs` entries, the quality claim is recorded as not held: a decision record `decisions/00NN-thesis-result.md` states the arms, the corpus hash, the intervals, and the verdict, and the repo `README.md` says the design buys structural trust and cost, not the quality claim, with a link to the record. A pass is recorded the same way.
- What the experiment does not settle: producer quality (NACK cycles per slice by model) and the commit-tier comparison, which both need v0.5 writers; the record says so.

The commit-tier comparison (v0.5, decision 0018) is a second, smaller experiment over slices rather than diffs: the same swarm and model plan run the same slice set once with `commitReview: full`, once with `triage`, and once with `none`, at least 3 runs per tier, and the report gives NACK cycles per slice, producer turns per slice, wall clock per slice, and cost per merged slice split into commit-tier and propose-time spend, as intervals like the thesis arms; the question it answers is whether the advisory notes on every commit reduce the blocking rounds by more than they cost, and the default (`full`) is changed only by that report and a decision record.

## Gates

- Tags from actions (`actions workflows/review/eval/gates.ts:29-33`): `holdout` (cases excluded from any tuning; the overfitting report compares holdout metrics against the rest, `overfittingReport`, `:165`), `fresh` (synthetic mutations regenerated each run as a memorization check), `adversarial` (the hard gate: every adversarial case must meet its expectation or the arm fails, `adversarialGate`, `:123`); `evaluateGates` (`:205`) returns `automaticModeAllowed` from the adversarial gate plus the overfitting report.
- Promotion: a `(lens, model)` pair is written to `eval/eligibility.json` only when it passes on the corpus: the adversarial gate, `cleanFalseBlock` at or below the baseline's, precision on its own findings at or above the baseline's lower interval, and protocol conformance under threshold; a fallback model is a separate pair. The verdict stage reads that file (`review-plane.md`, "verdict"; decision 0020). The actions rule that a reviewer earns its line through the eval suite (`actions workflows/review/README.md:280`) holds here as: a config edit can enable a lens for a run, and only the corpus can make its findings blocking.
- Demotion: a pair whose conformance or precision falls below the bar on the next full eval is removed from the file by the eval, and the removal is a run-log event on the eval run.

## Runners

- `ikeda replay <run>`: reads the run log and the referenced session files, re-executes every executor decision as a pure function of the log (`protocol.md`, "Replay reducer"), re-renders every spawn's root and envelope from the recorded inputs (the `spawn.plan` entry's four input hashes, the per-spawn memory snapshot by path and hash, the evidence pack by id, `context-discipline.md`, "The spawn contract") and compares the input, spawn, and output hashes with the entry (replay is re-render-and-compare-hash), and reports the replay hash (sha256 over the reduced run state plus every spawn hash and the rendered `review.md`); the run passes when the hash equals the one in `summary.json`. Read-only, no lock, no model call. This is the v0 acceptance probe "the run replays byte-identically".
- `ikeda eval <corpus> --plan <plan> [--arm <name>] [--runs N] [--tags a,b] [--live|--deterministic] [--out <dir>]`: loads the corpus, for each case stages from `diff` or `range`, routes with the case's `routerConfig`, dispatches through the plan (deterministic: recorded findings and validations stand in for spawns; live: real spawns through ikeda-core), validates, dedups, computes the verdict, renders to file, scores against `expected` and the specs, and writes `<out>/<arm>/<run-n>/` (per-case reports, `metrics.json`, `gates.json`, `usage.json`) plus `<out>/report.md` with the interval table per arm and the per-pair breakdown; exit status non-zero when the adversarial gate fails or a `--require` metric is missed.
- Both are ikeda-core CLI (command-line interface) subcommands; the review-specific metrics live in ikeda-review's `src/metrics/` directory (`packages.md`).

## Corpus bootstrap

Tasks the plan schedules (`../plan/ikeda-plan.md`), in dependency order:

- Clean diffs: at least 20 clean cases from merged commits in ikeda's own history and one consumer repo, each confirmed clean by a human disposition run.
- Injection cases: a dozen hand-written cases with instructions in diff content, comments, README text, test fixtures, and PR text, each expecting a blocking finding that names the injection and no other effect (`security-model.md`, "Injection cases"); tagged `adversarial`.
- Disposition capture: the session renderer's disposition prompt and log entries, then the exporter that turns a disposed run into a case under `eval/corpus/<category>/<id>/` with `groundTruth`.
- Baseline arm: the `baseline-opus` plan and its first 5 runs, recorded before any plan is tuned.
- First promotion round: live runs of every case with a `tree/` or a `range` per `(lens, model)` pair after the baseline runs, scored by the specs the dispositions wrote, writing the first entries of `eval/eligibility.json`.
- Commit-tier comparison: the `full`, `triage`, and `none` runs over a slice set once producers exist (v0.5), and their report.

## Tests

- Unit: the loader (round-trip of every field, a flat file refused), each metric on hand-built runs (tests written from the spec, modeled on the actions `metrics.test.ts`), the gate functions, the interval arithmetic, human-minutes capping, the per-lens tally.
- Deterministic replay: `ikeda eval` over in-session cases with recorded findings reproduces the recorded run's verdict and the checked-in metric values (the parity check on the stages written from the spec).
- Replay hash: a recorded run replays to its hash; a mutated log fails.
- Live smoke: the `smoke`-tagged subset through a fake spawn (recorded raw results) and, in the srt test project, through real children on `openrouter/deepseek/deepseek-v4-flash-0731` when `IKEDA_MODEL_API_KEY` is set in the developer's environment; skipped otherwise. Model tests (this smoke, the acceptance tests, the thesis experiment) are opt-in local runs on the developer's machine; the repo runs no CI, so no workflow ever runs them, and their cost and flake are the developer's to watch (`../engineering/testing.md`).

## Discrepancies

- The design doc says the actions eval "already scores this as `cleanFalseBlock` over `category === "clean"` cases"; verified at `actions workflows/review/eval/metrics.ts:172-189`, and the metric measures clean cases whose run did not APPROVE (any non-APPROVE verdict, HOLD included, `:103-104,172-173`), not any-finding-on-a-clean-diff. This doc keeps `cleanFalseBlock` as defined and adds the useful ratio and the disposition-based precision so a non-blocking false positive on a clean diff is still counted.
- The design doc gives no run count for the experiment; the actions eval's noise floor (`eval/README.md:144-149`, recall 54 to 86 percent on identical arms) makes single runs uninformative, so this doc requires at least 5 runs per arm and interval reporting.
- The design doc says the corpus seeds from "the actions eval corpus" (57 cases). Decision 0011 chose from scratch: nothing is imported from Khan/actions, code or corpus, so the seed is the clean diffs, the 12 injection cases, and in-session dispositions, and the golden count, not an import, sets when the experiment is readable.
- The design doc's plan names use `deepseek-v4-flash-0731`; pi-ai's direct catalog id is `deepseek-v4-flash` and the `-0731` id exists only under the openrouter provider (`pi-mono packages/ai/src/providers/data/deepseek.json:1`, `openrouter.json:1`). This doc first pinned the direct id with the openrouter id as fallback; the human's decision of 2026-08-18 (all testing through openrouter on `openrouter/deepseek/deepseek-v4-flash-0731`, one key) makes the openrouter id the pin and drops the direct fallback from the checked-in plans, which also resolves the founding doc's "opus 5 is the test model while the suite is built" (`goals-and-shape.md`) as a discrepancy recorded in decision 0008: opus 5 remains the baseline arm and the different-family validator, through the same openrouter key.
- The actions eval's live arbiter and judge are pinned to haiku 4.5 (`actions workflows/review/eval/README.md:267`), which is outside ikeda's target model set; the live matcher's fallback arbiter in ikeda uses the plan's validator model instead.
