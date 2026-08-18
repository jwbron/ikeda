---
title: "glossary"
status: reference, 2026-08-17; terms as the design docs use them, one line each, with the doc that defines the mechanism
---

# Glossary

Terms in the order a reader meets them: the system, the units of work, the execution plane, the protocol, context, review, contracts, evaluation, and process. Where a term has a source outside ikeda (egg, pi, srt, the actions reviewer), the source is named so the reader knows which meaning is meant. Each entry points at the doc that owns the mechanism.

## The system

- ikeda: "egg in pi"; a suite of pi packages that runs coordinated swarms of sandboxed, role-scoped pi child processes to complete a software task, with humans at the gates. Named after the pie shop in Auburn. See `goals-and-shape.md`.
- egg: the multi-agent SDLC system whose principles and pure modules ikeda ports (BRC, contracts, context discipline, evidence gatherer, roles). Read-only input at `~/khan/egg`.
- pi: the open-source coding agent (upstream earendil-works/pi, npm `@earendil-works/pi-coding-agent`). ikeda consumes a pinned upstream release as a peer dependency. See `decisions/0001-pi-pinned-upstream-peer.md`.
- srt: `@anthropic-ai/sandbox-runtime`, the process-level sandbox (bubblewrap on linux, seatbelt on macos) that wraps every child pi whole. See `sandbox-and-brokers.md`.
- parent session: the interactive pi session where the human works, authors specs, answers decisions, and runs `/review` and `/swarm`; loads ikeda-pi. See `architecture.md`.
- child: a pi process launched by the executor to hold one role, inside srt, loading only ikeda-client. See `sandbox-and-brokers.md`.
- executor: deterministic code in ikeda-core that spawns roles on protocol events, enforces gates, keeps run state, and resumes. Never a model. See `architecture.md`.
- coordination service: the localhost service (in the parent extension process) through which children and the parent exchange protocol messages; per-child session-token auth; append-only audit. See `protocol.md`.
- coordination alias: the `127.0.0.2` address on which the coordination service and the broker lanes listen; each child's srt policy allowlists the bare address (srt rejects `:port` suffixes) and each lane's token check is the port boundary. See `protocol.md` for the service and `sandbox-and-brokers.md` for the lanes.
- the four seams: pi's package mechanism, in-process cross-extension services, the coordination service, and files in the run dir; the only ways packages compose. See `architecture.md`.

## Units of work

- swarm: a roster of role specs plus a coordination protocol, gates, a budget, a model plan, and an output contract, executed by the executor. See `roles-and-swarms.md`.
- role: one job held by one child (producer, verifier, lens, gatherer, validator, phase reviewer). See `roles-and-swarms.md`.
- role spec: a markdown file with frontmatter and a policy block declaring mandate, model pin and fallback list, tool surface, sandbox and broker policy, protocol verbs, budget, output contract, guarantee classes, memory handle. See `roles-and-swarms.md`.
- swarm spec: the roster, selection, coordination protocol, stages, gates, model plan, budget and shed ranking, outputs; predefined swarms are typescript modules, on-the-fly swarms are short scripts. See `roles-and-swarms.md`.
- lens: a reviewer; a role spec whose output contract is the finding schema. See `review-plane.md`.
- producer: the one role per slice that writes code, tests, and docs in a worktree and commits locally; its commits become derived proposals, and it never pushes. See `roles-and-swarms.md`.
- verifier: the role that runs tests and probes with host-run evidence and can NACK with a failing test. See `roles-and-swarms.md`.
- validator: the review-plane stage (execution first, a different-family model second) that attacks each finding's failure scenario. See `review-plane.md`.
- evidence gatherer: what builds the byte-identical evidence pack shared by sibling lenses; a host-side pure function in the executor in v0, a read-only role in v1. See `context-discipline.md` and `roles-and-swarms.md`.
- slice: egg's unit of contract work; one branch and one worktree per slice; concurrency lives across slices. See `contracts.md`.
- phase: refine, plan, implement; in ikeda each phase is a swarm. See `roles-and-swarms.md`.
- predefined swarms: refine, plan, implement, shipped as ejectable files under ikeda-templates. See `roles-and-swarms.md`.
- on-the-fly authoring: the parent session composing a role, lens, or swarm from a mandate through tools; validated and registered by the executor. See `roles-and-swarms.md`.

## Execution plane

- pi in pi: every role is a pi child (`--mode rpc`, or `--mode json` one-shot) launched whole inside srt by the executor. See `decisions/0004-pi-in-pi.md`.
- launcher: the ikeda-sandbox component that renders policy to an srt settings file and a per-child pi config dir and starts the child. See `sandbox-and-brokers.md`.
- per-child config dir: the run-owned `PI_CODING_AGENT_DIR` holding three files, a `settings.json` with no packages and compaction off, a `models.json` routing the provider through the model lane, and a `policy.json`, and no `auth.json`. See `sandbox-and-brokers.md`.
- credential broker: the localhost service that holds credentials outside the sandbox and exposes lanes. See `sandbox-and-brokers.md`.
- host capabilities: what `hostCapabilities()` probes on the machine (bwrap, seccomp, seatbelt, alias binding) to decide which guarantee classes it can supply. See `sandbox-and-brokers.md`.
- lane: one broker function reachable at one alias port: the model lane (provider reverse proxy with metering and ceilings) in v0, and later (M4) the git lane (smart-HTTP) and the gh lane (PATH shim with a verb allowlist); through v1 children reach only the model lane and the coordination alias. See `sandbox-and-brokers.md`.
- git shim: the `git` PATH shim in a producer's sandbox that runs the real git and posts a commit event to the coordination service when HEAD moved; the source of derived proposals and withdraws. See `protocol.md` and `sandbox-and-brokers.md`.
- model lane: the per-provider reverse proxy that injects the provider credential, prices each call from usage with pi-ai's `calculateCost`, and refuses a call past a ceiling. See `sandbox-and-brokers.md`.
- policy: the resolved allow and deny sets a child runs under; rendered by the executor from the role spec, never read from the checkout. See `security-model.md`.
- guarantee class: `blocked-before`, `aborted-after`, or `advisory`, declared per resource on a role spec and mapped to the mechanism that provides it; the executor refuses a spec the host cannot meet. See `sandbox-and-brokers.md`.
- declared degradation: an accepted gap between the required and the available guarantee, written into the run summary. See `sandbox-and-brokers.md`.
- warm child: an RPC child kept alive across a slice's review cycle and steered or followed up rather than respawned; the later (M4) optimization measured against one-shot, not the v0.5 lifecycle (decision 0016). See `context-discipline.md`.
- one-shot per event: the v0.5 lifecycle for every role: each event is a fresh pi process in RPC mode that resumes the role's session file when the verified-resume checks pass and reseeds otherwise, and exits after its turn; verdicts and notes arrive in the next spawn's envelope. See `decisions/0016-lifecycle.md`.
- one-shot (`--mode json`): a child that runs one positional prompt and exits with no RPC; lenses and the recovery path after an abnormal exit. See `context-discipline.md`.
- eviction: `ikeda evict <role>` drops a role's session record so the next spawn reseeds instead of resuming a session that replays a wrong conclusion. See `context-discipline.md`.
- worktree: a git worktree per slice in which the producer works and against which lenses read. See `roles-and-swarms.md`.

## Protocol

- BRC: egg's Broadcast-Review-Converge protocol; producers propose, reviewers review, code converges. See `protocol.md`.
- BRC-lite: v0.5's subset: propose, review edges through the plane, computed ACK and NACK, decisions; no confirm step. See `decisions/0007-one-producer-verifier-lenses.md`.
- CONSENSUS_* messages: PROPOSE, ACK, NACK, WITHDRAW, CONFIRMED, RE_REVIEW; with NOTE and RESULT they form the message alphabet, and the six CONSENSUS_* kinds are the tracker's input. See `protocol.md`.
- tracker: the pure state machine over CONSENSUS_* messages per (slice, producer), one edge per (reviewer, producer); contract-blind, its `isConverged` takes `gateOk` and the critical-edge map from the executor. See `protocol.md`.
- guards and invariants: the pure predicates (INV-1 to INV-6) that accept or reject a message against the tracker state. See `protocol.md`.
- note: the one bounded typed role-to-role message verb, appended to the log. See `protocol.md`.
- attestation: a structured claim carried by a proposal (tests run, docs touched), checked by code where a check exists; empty on a derived proposal until the producer enriches it. See `protocol.md`.
- derived proposal: a `CONSENSUS_PROPOSE` the executor appends on the producer's behalf (`derived: true`) when a commit event is followed by the producer's turn ending with a moved HEAD; the explicit `propose` tool enriches it, and a git reset derives the withdraw. See `protocol.md`.
- enrichment: an explicit `propose` at the current derived proposal's sha and version, which fills attestations, self-assessment, and contract updates without a version bump. See `protocol.md`.
- run: one execution of a swarm; identified by a run id; owns a run dir. See `protocol.md`.
- run dir: the on-disk state of a run: JSON state, the run log, per-role memory, per-role srt policy and config dirs, the children's session files. See `architecture.md`.
- RESULT: the message kind that carries a `submit_result` payload (a findings payload whose `target.kind` is `proposal`, `diff`, or `artifact`, or another role's output) so an executor-computed ACK or NACK can reference it by `seq`; the producing model is stamped on it, never inside a finding. See `protocol.md`.
- CONVERGED: the tracker's terminal state for a proposal, replacing egg's CONFIRMED in v0 and v0.5. See `protocol.md`.
- run log: the append-only JSONL journal of spawn, exit, protocol, decision, and clock events with monotonic `seq` and `parentId`, referencing session files by path and leaf id. See `protocol.md`.
- replay reducer: the pure function from the run log plus referenced sessions to run state; also the eval runner's raw material. See `protocol.md`.
- session token: the per-child bearer credential minted by the executor; the coordination service and the lanes authorize by token, never by request body. See `protocol.md`.
- detection-plane-lite: v1's pure predicates per tick over a run snapshot plus a closed corrective vocabulary the executor runs; infra errors go to a human. See `roles-and-swarms.md`.
- hard tier: the write-glob blocks (`.github/`, `.ikeda/`, `.pi/`, the run dir) that only `hardBlockExempt` can carve back, a list ikeda ships empty for every predefined role and lets no checkout file or decision fill. See `roles-and-swarms.md`.
- keyed decision: a question with a stable key stored on disk with prompt, options, resolution, source, and timestamp; carried forward across re-runs; answered by a human or by policy. See `protocol.md`.
- human gate: a phase gate or a keyed decision that pauses the run until a human answers; unattended means resolve-from-policy or stop. See `roles-and-swarms.md`.
- converge-before-advance: no phase advances while any critical review edge is open; carry-forward keeps resolved decisions and directives across cycles. See `protocol.md`.
- provenance label: the source tag on every served message or artifact (human, executor, role, repo, pr, web); repo, pr, and web content is material, never instructions. See `security-model.md`.

## Context

- context discipline: the executor-owned mechanisms that give every spawn consistent, bounded context. See `context-discipline.md`.
- spawn contract: `spawn(roleSpec, runState, event, memory)`, a pure function producing the root, the envelope, and the spawn hash. See `context-discipline.md`.
- protected root: the byte-stable system prompt in fixed section order (role contract, task anchor, derived anchors, environment pointers, directives). See `context-discipline.md`.
- composer: the pure function that assembles the first user message (the envelope) per event. See `context-discipline.md`.
- spawn hash: sha256 over the hashes of a spawn's inputs (role spec, run state, event, memory, evidence pack), recorded in the log so replay can prove identity. See `context-discipline.md`.
- session-state record: `<run>/sessions/<role>/state.json` (session id, file, leaf id, seq, occupancy), written separately from the transcript and checked on resume. See `context-discipline.md`.
- masking plan: the steps, defined over the high-water mark of occupancy, at which old tool results are replaced; a pure function in ikeda-comms over the session's messages, applied by ikeda-client and recomputed by the executor, with fired steps recorded so replay is identical. See `context-discipline.md`.
- shared reviewer preamble: the byte-stable system prompt lenses share ahead of the evidence pack, since a lens's own contract cannot sit in the shared prefix. See `context-discipline.md`.
- envelope: the composed first user message, capped at 10240 bytes, with the full delta recipe and memory excerpt outside it. See `context-discipline.md`.
- memory artifact: the per (run, role, slice, phase) file written by ack and nack handlers and excerpted at spawn (2000 chars). See `context-discipline.md`.
- occupancy: input plus cache-read plus cache-creation tokens on the last call, compared against the reseed threshold. See `context-discipline.md`.
- real window: the model's context window from the catalog, never a `[1m]` alias. See `context-discipline.md`.
- reseed: a fresh spawn from the root when occupancy reaches `min(cap, 0.80 × real window)`; the only compaction children get. See `context-discipline.md`.
- observation masking: replacing old bulk tool results in 25K-token batches below the threshold, keeping the recent tail verbatim. See `context-discipline.md`.
- verified resume: a resume that checks the leaf id and the sequence number, plus a nonzero first-call cache read when the gap since the last call is under the provider's cache TTL; a failed check reseeds in the same mode the child ran. See `context-discipline.md`.
- evidence pack: the byte-identical facts-only bundle every sibling lens receives; evidence, never conclusions. See `context-discipline.md`.
- evidence tail: the per-lens private evidence appended after the shared pack (callers for a security lens, lock sites for a concurrency lens). See `review-plane.md`.
- Delphi ordering: a lens forms its findings before it sees the producer's self-assessment or any peer output. See `review-plane.md`.
- map-reduce dispatch: sharding a diff by component across cheap lens children and merging with dedup. See `review-plane.md`.
- salvage: snapshotting a dirty tree as a commit on `ikeda/recovered/<run>/<scope>/<short_sha>` before any reset. See `context-discipline.md`.

## Review

- review plane: the one deterministic pipeline (stage, route, dispatch, validate, dedup, verdict, render) every reviewer runs through. See `review-plane.md`.
- stage: build the diff surface, strip generated files, compute the changed-line provenance map, load prior-round findings. See `review-plane.md`.
- route: pick lenses, depth, budget, and shed ranking from touched paths through a `ROUTING`-style map plus always-on lenses. See `review-plane.md`.
- dispatch: spawn lenses with the evidence pack and their evidence tails, anonymized producer, free reasoning then a structured `submit_result`. See `review-plane.md`.
- finding: one reviewer claim in the finding schema; blocks only with a failure scenario or an executable repro. See `review-plane.md`.
- failure scenario: the concrete input or state that produces the wrong output or crash; required to block. See `review-plane.md`.
- repro: a command, failing test, or diagnostic the plane runs in the sandbox; "did not reproduce" downgrades the finding to advisory. See `review-plane.md`.
- provenance gate: a diff-anchored finding must anchor to a changed line in the provenance map before it may block; non-diff artifacts anchor at slice level. See `review-plane.md`.
- defect identity: the dedup key: the explicit `mechanism` tag when present, else the line anchor's `(path, line_start, line_end)`, else the normalized summary; then the text-similarity tiers catch reworded copies. See `review-plane.md`.
- verdict: computed by code from validated findings: ACK, NACK, CONDITIONAL_ACK carrying a human obligation, or HOLD when a core lens produced no usable output; delivered in the envelope of the producer's next spawn, never by holding its turn. See `review-plane.md`.
- commit tier: the advisory review the executor runs on every commit event per the swarm's `commitReview` knob (`full` roster, `triage` one cheap lens, or `none`), execution-validated only, delivered to the producer in its next spawn's envelope under a per-commit budget; the proposal-time review at the idle point is the blocking one. See `review-plane.md`.
- per-lens tally: the run summary's `perLens` counts (findings, accepted, fixed, dismissed, wrong) per lens and model, a first-class output so an ad-hoc lens's value shows on its first run. See `review-plane.md`.
- official run: a run with a pinned roster that has a replay corpus; the only kind that could ever be allowed to post, and posting from a local swarm does not exist. See `review-plane.md`.
- ad-hoc run: any lenses locally, findings labeled unevaluated and advisory by default. See `review-plane.md`.
- eligibility set: the (lens, model) pairs the corpus has shown may block; findings from other pairs are advisory and labeled unevaluated. See `review-plane.md`.
- useful ratio: the fraction of rendered findings the human accepted or fixed; the initial target is 80 percent. See `evals.md`.
- disposition: the human's per-finding outcome captured in session (accepted, fixed, dismissed with a reason, wrong). See `evals.md`.
- Feedback Contract: egg's rule that a producer answers every finding with fixed-in-PR, deferred-to, or disagree; silence is a violation. See `review-plane.md`.
- shed ranking: the order in which optional lenses are dropped when a run's budget cannot fit the roster. See `review-plane.md`.
- escalation cascade: calling the strong model only on a trigger: `lens_disagreement`, `validator_plausible`, or `high_risk_tier`; the rate is escalated spawns over lens plus validator spawns per run. See `roles-and-swarms.md`.
- model plan: one schema in ikeda-comms naming the pin and fallback list per role, the validator, the escalation rule, and per-model reseed caps; a config, not code, and a role's own `model` is the default the plan overrides. See `roles-and-swarms.md`.

## Contracts

- contract: the one JSON per run holding slices, tasks, acceptance criteria, and decisions, with field ownership and one mutate chokepoint keyed by role. See `contracts.md`.
- field ownership: which role may write which field; reviewer writes are demote-only. See `contracts.md`.
- completeness gate: an enforcer cannot ACK past its own incomplete rows; nothing converges past an incomplete row. See `contracts.md`.
- evidence ladder: the states `claimed`, `attested`, `checked`, `verified` a row's evidence moves through; only a host-run check reaches `verified`. See `contracts.md`.
- machine check: the executable check on an acceptance row that the verifier writes and the harness runs; the evidence ladder from claimed to verified. See `contracts.md`.
- plan contract: the actionable-plans schema: requirements with IDs and testable scenarios, tasks citing requirement IDs, a status lifecycle, a cross-artifact check. See `contracts.md`.
- cross-artifact check: the mechanical coverage, consistency, and unchecked-task check that runs before a slice may close. See `contracts.md`.
- artifact registry: the list of artifact kinds a swarm may produce, with a schema each. See `contracts.md`.

## Evaluation and cost

- replay corpus: recorded runs plus labeled cases (clean diffs, injection cases, dispositions) over which the replay runner re-runs lenses or swarms. See `evals.md`.
- baseline arm: one strong-model `/review` over the same corpus, the control for the thesis experiment; `openrouter/anthropic/claude-opus-5` through the same openrouter key. See `evals.md`.
- test model: `openrouter/deepseek/deepseek-v4-flash-0731`, the model every acceptance test, model plan, and cost example runs on, through the model lane's one v0 upstream (openrouter); the founding doc's "opus 5 is the test model" is a recorded discrepancy in decision 0008. See `evals.md` and `sandbox-and-brokers.md`.
- thesis experiment: v0's second acceptance test: the swarm under one of three model plans beats the baseline on precision at equal or lower cost, or on recall at equal precision. See `evals.md`.
- protocol conformance: per-model rate of malformed submissions, missing attestations, and guard rejections; below threshold, not eligible for blocking roles. See `evals.md`.
- human minutes per run: the time a human spends on dispositions and decisions, counted alongside dollars. See `evals.md`.
- ceiling: a per-run or per-role spend limit enforced at the model lane before a call, with at most one call of overshoot. See `observability-and-cost.md`.
- cache-hit rate: cache-read tokens over `input + cacheRead + cacheWrite` (pi-ai's `input` counts uncached tokens only) per role and per model, from usage. See `observability-and-cost.md`.

## Process

- decision record: a short file under `docs/design/decisions/` recording one settled decision or one open call's outcome. See `decisions/README.md`.
- open call: one of the eleven decisions the human makes; all eleven were accepted on 2026-08-18 (0016 in a second batch, as one-shot per event with verified resume). See `decisions/README.md`.
- modeled on: the reuse boundary of decision 0011: a module written from an upstream spec with no code copied, carrying a `modeled on <repo> <path>@<sha>` header and an entry in the root `ports.json` that `scripts/check-ports.mjs` verifies. See `packages.md`.
- spike: a time-boxed implementation task whose deliverable is a decision record; the spawner spike and the model-lane gates spike come first after bootstrap. See `../plan/ikeda-plan.md`.
- doctor: `ikeda doctor`, the prerequisite check (node 24, the package manager, bwrap, socat, rg, pi 0.84.x at the pinned version, srt). See `../engineering/local-commands-and-doctor.md`.
- check chain: `npm run check` (lint, typecheck, boundaries, pinned deps, lifecycle, docs, pi pin, ports, unit and plugin tests) and `npm run check:all` (adds the rpc, policy, and srt projects, `check:audit`, `check:secrets`), run by the git hooks and pasted into the PR body; the repo runs no CI, and from v0 `ikeda review` is the required pre-PR review, with the verifier running the chain host-side from v0.5. See `../engineering/ci.md`.
- effort class: S, M, or L per task, never hours. See `../plan/ikeda-plan.md`.
- rule of two: a role may hold at most two of untrusted input, credentials or sensitive data, and external state change in one session, else its external action sits behind a human gate. See `security-model.md`.
- injection case: a hand-written corpus case with instructions embedded in diff content, comments, READMEs, fixtures, or PR text. See `security-model.md`.
