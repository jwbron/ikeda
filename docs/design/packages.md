---
title: "packages"
status: spec, 2026-08-17; expands "The plugin suite" in goals-and-shape.md and decision 0003; citation conventions in ../README.md
---

# Packages

Seven packages in one monorepo under `packages/`, one lockstep version, delivered as one git pi package with two extension entry points (decisions 0002 and 0003). This doc gives each package's responsibility, public interface, dependencies, and tests, then the import rules the lint enforces and the ownership table the docs check reads. Layout and tooling are in `../engineering/repo-layout.md`. The docs name packages by directory (`ikeda-comms`); the npm workspace name carries the internal scope `@ikeda/` (`@ikeda/ikeda-comms`), which is what import specifiers and package.json dependencies use; nothing is published (decision 0002).

## Summary table

- ikeda-comms: protocol schemas (including the finding schema and the model plan), tracker and guards, run log and replay reducer, coordination service, client, the masking plan, MCP mode. Loads in the parent and in every child. Depends on: typebox (peer), pi-ai (peer, types only, for `AgentMessage`), node builtins. Consumers: every other package.
- ikeda-core: executor library and CLI, spawn contract, context discipline, gates and keyed decisions, policy generation, run dir. Parent side only. Depends on: ikeda-comms, ikeda-review, ikeda-sandbox, ikeda-contracts (dir), ikeda-templates (dir), pi-ai (peer, for `calculateCost` and the catalog), pi-coding-agent (peer, for `RpcClient` and `parseFrontmatter`).
- ikeda-pi: the parent-session extension: commands, authoring tools, decision answering, status line. Depends on: ikeda-core, ikeda-comms, pi-coding-agent (peer).
- ikeda-client: the child-side extension: protocol tools bound to the session token, `submit_result`, the decision link, compaction cancel (defense in depth; the config dir already sets `compaction.enabled: false`), masking through ikeda-comms's `maskingPlan`, policy override. Depends on: ikeda-comms, pi-coding-agent (peer, types and `ExtensionAPI` only). Never imports ikeda-core, ikeda-pi, ikeda-sandbox, or ikeda-review.
- ikeda-sandbox: the whole-process srt launcher, policy renderer, per-child config dir, the credential broker with git, gh, and model lanes. Depends on: ikeda-comms (for token minting and audit shapes), `@anthropic-ai/sandbox-runtime` (exact pin, for the settings type; the CLI is invoked as a subprocess), vendored agent-settings libraries.
- ikeda-review: the review plane as pure stages taking an injected spawn function, the predefined lens files, the consumer config loaders. Depends on: ikeda-comms (finding schema is defined there and re-exported), vendored actions lib modules. Never imports ikeda-core, ikeda-pi, or ikeda-sandbox.
- ikeda-contracts (directory): contract schema, field ownership, completeness gate, plan parser, artifact registry. Depends on: ikeda-comms (typebox schemas). Becomes a package when a consumer outside the suite needs it.
- ikeda-templates (directory): predefined review, refine, plan, implement swarms as role files (producer, verifier, documenter, evidence-gatherer) and swarm modules; lenses and the phase reviewers are ikeda-review lens files referenced by name. Depends on: the executor interface type from ikeda-core (types only). Becomes a package when someone ejects it.

## ikeda-comms

Responsibility: everything two processes must agree on. Versioned on its own inside the lockstep (a `PROTOCOL_VERSION` constant in every message envelope).

Public interface (`packages/ikeda-comms/src/index.ts`):

- `schemas/`: typebox schemas and derived types for `Envelope`, the six `CONSENSUS_*` messages plus `NOTE` and `RESULT`, `Finding` and `FindingsPayload` (the finding schema, one definition for the plane and for BRC, defined in `protocol.md` and re-exported by ikeda-review), `Decision` and `DecisionResolution`, `Attestations`, `ContractUpdate`, `ModelPlan` (`roles-and-swarms.md`, "The swarm spec"), `RunLogEntry` (discriminated on `kind`, the closed union in `protocol.md`), `SessionToken` claims, `RoleRef`. Exported as `Schemas.<Name>` and `type <Name>`; validation through typebox's built-in `Value.Check` and `Value.Errors` (pi bundles typebox 1.3.7, `pi-mono packages/coding-agent/package.json:45-66`).
- `tracker/`: `createTracker(edges: ReviewEdge[], options)` returning a pure state object; `applyMessage(state, msg): { state, rejection? }`; guards `checkPropose`, `checkAck`, `checkNack`, `checkWithdraw`, `checkReReview` (the last ikeda's own, for the executor's `CONSENSUS_RE_REVIEW`) each returning `{ allowed, reason, guard }` with stable guard tokens; `validateInvariants(state): InvariantViolation[]` implementing INV-1 to INV-6 (INV-4 per slice); `isConverged(state, inputs: { gateOk: boolean, critical: Record<edgeId, boolean> }): boolean`, contract-blind: the executor computes `gateOk` from the completeness gate and `critical` from the roster and passes both in. Ported from `egg orchestrator/action_guards.py` (see `protocol.md`).
- `log/`: `openRunLog(path)`, `append(entry)` (write, fsync, then return), `readAll(path)`, `reduce(entries, sessionReader): RunState` (the replay reducer), `snapshot` entries every N events, `hashRunState(state)`.
- `service/`: `createCoordinationService({ runDir, tokens, onEvent })` returning `{ start(): { port, altPort }, stop(), url }`; route handlers per verb (`protocol.md`, "Coordination service API"); constant-time token check; append-only audit.
- `client/`: `createClient({ baseUrl, token })` with one method per verb, retries with backoff, and typed results; used by ikeda-client and by the CLI.
- `masking/`: `maskingPlan(messages: AgentMessage[], opts: { stepTokens, keepTurns, highWater }): MaskingPlan`, a pure function over pi-ai's `AgentMessage[]` defining the masking steps over the high-water mark of occupancy and recording fired steps; ikeda-client applies it in the child's `context` handler and the executor recomputes the same plan from RPC `get_entries` (`context-discipline.md`).
- `mcp/`: `createMcpServer(client)` exposing the verbs as MCP (Model Context Protocol) tools with `outputSchema` (later milestone; the module exists as an interface from v0.5).

Tests: unit (schemas round-trip, every guard token, INV-1 to INV-6 with egg's 72 guard tests ported, reducer determinism, fsync ordering with an injected fs), plugin-free.

## ikeda-core

Responsibility: the executor. Deterministic code that turns a swarm spec plus protocol events into spawns, gates, decisions, and a run dir.

Public interface (`packages/ikeda-core/src/index.ts`):

- `run/`: `createRun({ swarm, checkout, options }): Run`, `resumeRun(runDir)`, `Run.step()` (process the next event), `Run.status()`, `Run.evict(role)`, `Run.stop(reason)`; the executor interface `Executor { spawn, review, gate, decide, log }`, `defineSwarm(spec): SwarmModule`, and the types `SwarmSpec`, `SwarmModule`, `SwarmContext` (`roles-and-swarms.md`, "The swarm spec") that predefined swarm modules and on-the-fly scripts call; the swarm module's `run(x: Executor, ctx: SwarmContext)` is what `Run.step()` drives.
- `spawn/`: `spawn(roleSpec, runState, event, memory): SpawnPlan` (pure: root bytes, envelope bytes, delta recipe, evidence tail, memory excerpt, policy, config dir contents, spawn hash; the signature is `context-discipline.md`'s) and `launch(plan): ChildHandle` (impure, delegates to ikeda-sandbox); `ChildHandle` wraps pi's `RpcClient` (`pi-mono packages/coding-agent/src/modes/rpc/rpc-client.ts:56`) or a one-shot json child.
- `context/`: `renderProtectedRoot`, `composeEnvelope`, `readMemoryExcerpt`, `writeMemory` (ack and nack handlers only), `decideSessionAction` (reseed or resume), `verifyResume`, all pure; the masking plan is ikeda-comms's `maskingPlan`, which the executor recomputes from `get_entries`; see `context-discipline.md`.
- `gates/`: `openDecision(key, prompt, options)`, `resolveDecision(key, resolution, source)`, `carryForward(previousRun)`, `resolveFromPolicy(policyFile)`, `convergeBeforeAdvance(trackerState)`.
- `policy/`: `renderRolePolicy(roleSpec, run): { srt: SrtSettings, lanes: LanePolicy, tools: string[], degradations: Degradation[] }` and `checkGuaranteeClasses(roleSpec, hostCapabilities): Refusal | null`.
- `cli.ts`: `ikeda run|resume|status|evict|attach|steer|replay|eval|doctor|mcp`; `attach`, `steer`, and `mcp` are later milestones and print "not yet" until then.

Tests: unit for every pure module (byte stability of the root across shuffled inputs, cap enforcement, reseed threshold arithmetic per model, replay determinism over recorded logs), plugin tests for the executor loop with a fake child handle, rpc tests for `launch` with the real pi and the faux provider, srt tests for the launcher.

## ikeda-pi

Responsibility: the parent-session surface. UI and tools only; no run state of its own.

Public interface (`packages/ikeda-pi/extensions/ikeda-pi.ts` default export, the extension factory):

- Commands: `/review [range] [--official]`, `/swarm <name|file> [args]`, `/attach <role>` (later), `/decide [key] [answer]`, `/ikeda status`.
- Tools (parent session, for on-the-fly authoring): `ikeda_define_role`, `ikeda_define_lens`, `ikeda_define_swarm`, `ikeda_run_swarm`, `ikeda_answer_decision`, `ikeda_list_runs`; each validates through ikeda-core and writes files under `.ikeda/` in the checkout or under the user's ikeda dir, never inside a run dir.
- Status line: `ctx.ui.setStatus("ikeda", ...)` with run id, phase, pending decisions, spend, cache-hit rate; a widget later.
- Services: starts the coordination service and lanes on `session_start`, stops them on `session_shutdown`; publishes the `Symbol.for("ikeda.*.v1")` accessors and `ikeda:*` events (`architecture.md`, "The four seams").

Tests: plugin tests through pi's `createAgentSession` with `DefaultResourceLoader({ extensionFactories })` and the faux provider (`pi-mono packages/coding-agent/src/core/sdk.ts:169`; `packages/coding-agent/src/core/resource-loader.ts:158-193`; `packages/ai/src/providers/faux.ts:685-708`).

## ikeda-client

Responsibility: what a child needs and nothing else.

Public interface (`packages/ikeda-client/extensions/ikeda-client.ts`):

- Reads `IKEDA_RUN`, `IKEDA_ROLE`, `IKEDA_TOKEN`, `IKEDA_COORD_URL`, and `IKEDA_POLICY` from the environment the launcher set, and `IKEDA_PROBE` when the launcher runs the acceptance probes (`sandbox-and-brokers.md`); refuses to load without the first five.
- Tools: `propose` and `withdraw` (v0.5), `update_contract` (v1, `POST /v1/contract/mutate`), `read_peer_artifact` (backed by `GET /v1/artifact`, gated by the token's role, not a verb), `ask_decision`, `note`, `read_state`, and `submit_result` whose `parameters` schema is the role's output contract (loaded from `IKEDA_POLICY`); there is no `review` tool, a lens posts findings on a proposal with `submit_result` and `target.kind = "proposal"` (`protocol.md`); tools return the service's typed result or throw (pi requires thrown errors, `pi-mono packages/coding-agent/src/core/extensions/types.ts:449-497` and the research report section 5.3).
- Events: `before_agent_start` returns `{ systemPrompt }` with the protected root read from the run dir (chained, `pi-mono packages/coding-agent/src/core/extensions/runner.ts:1121-1183`); `session_before_compact` returns `{ cancel: true }` for `threshold` and `overflow` reasons and lets the executor reseed (`agent-session.ts:2092-2111`; defense in depth, since the child config dir sets `compaction.enabled: false`); `context` applies ikeda-comms's `maskingPlan` over the event's `messages` (`runner.ts:1024-1055`); `tool_call` blocks anything outside the role's tool allowlist as defense in depth (the launcher already passes `--tools`); `agent_end` posts the run's terminal state.
- The `ikeda-decision` authorizer link (v0.5): when a permission-system service is present in the child (not in v0), registers an authorizer that forwards `ask` to `ask_decision`.

Import rule: ikeda-comms and pi types only. A lint rule and the boundary script fail on anything else.

Tests: plugin tests with the faux provider (tool registration, `submit_result` schema enforcement, compaction cancel, masking) and rpc tests against a real child launched by ikeda-sandbox in the srt project.

## ikeda-sandbox

Responsibility: what stands between a child and the outside world.

Public interface (`packages/ikeda-sandbox/src/index.ts`):

- `launcher/`: `renderSrtSettings(policy): SrtSettings` (pure), `renderChildConfigDir(policy, lanes): { settingsJson, modelsJson, policyJson }` (pure; the three files of the child's config dir, `sandbox-and-brokers.md`), `launchChild({ runDir, role, plan, piBinary, srtBinary }): ChildProcess` (impure; builds argv, environment, and stdio), `probeChild(handle)` (the v0 acceptance probes).
- `broker/`: `createBroker({ token providers, config, auditAppend })` with `startLane("git" | "gh" | "model", options)`; the git and gh lanes vendored from `agent-settings pi/extensions/sandbox/github-broker.mjs` and `github-broker-lib.mjs` (decision 0011) with ikeda's per-role branch patterns and phase locks layered on; the model lane new (`sandbox-and-brokers.md`).
- `guarantees/`: `hostCapabilities(): HostCapabilities` (probes bwrap, seccomp, seatbelt, alias binding) and `classFor(resource, mechanism)`.
- vendored: `vendor/agent-settings/sandbox-lib.ts` (config resolution, deny lists, mount pre-creation, `.mcp.json` repair), `github-broker-lib.ts`, `github-broker.ts`, with provenance headers.

Tests: unit for the renderers, srt project for the launcher and probes (skipped without bwrap), unit plus e2e for the lanes (the broker e2e pattern from `agent-settings pi/extensions/sandbox/github-broker-git-e2e.test.mjs`).

## ikeda-review

Responsibility: the review plane and the predefined lenses.

Public interface (`packages/ikeda-review/src/index.ts`):

- `stages/`: `stage(input): StagedDiff`, `route(staged, config): RoutingResult`, `dispatch(routing, evidence, spawn): Promise<RawResult[]>` (the spawn function is injected), `validate(findings, provenance, { execute, judge }): Promise<Validated[]>`, `dedupe(validated, prior): Deduped`, `verdict(deduped, eligibility): Verdict`, `render(verdict, target: "session" | "file"): Rendered` (the type names are `review-plane.md`'s); every stage pure except `dispatch` and the execution half of `validate`, which take injected effect functions.
- `lenses/`: the predefined lens files (markdown with frontmatter; the actions roster in v0, the three egg phase reviewers `reviewer_refine`, `reviewer_plan`, `reviewer_contract` in v1) and `loadLens(path)`, `validateLens(spec)`.
- `config/`: `parseRouting(text)` (the actions `ROUTING` grammar, vendored parser), `loadPayloads(dir)`, `loadReviewMd(dir)`.
- `metrics/`: review-specific eval metrics (`evals.md`), used by `ikeda eval`.
- vendored: `vendor/actions/{diff,provenance,router,routing-config,glob-match,budgets,dispatch-roster,investigation-cap,dedup,dedup-text,dedup-cluster,dedup-crossfile,dedup-adjudicated,verdict,render-comment}.ts` at a pinned sha, adapted at the edges (local `git diff` instead of github patches; the ikeda finding schema from ikeda-comms instead of the label contract, so `finding-schema.ts` is not vendored).

Tests: unit per stage with the actions tests ported where the module was vendored, replay tests over the corpus (`ikeda eval`), plugin tests for `dispatch` with a fake spawn.

## ikeda-contracts (directory)

Responsibility: the contract schema and its gates, readable by tools that do not speak the protocol.

Contents (`packages/ikeda-contracts/`): `schema/contract.schema.json` (egg's 1.4 shape reduced to slices, tasks, acceptance criteria, decisions, plus the actionable-plans plan-contract 1.0 fields), `src/ownership.ts` (field ownership, demote-only), `src/completeness.ts` (the gate), `src/plan-parser.ts` (yaml-tasks fence and the actionable-plans grammar), `src/artifacts.ts` (the artifact registry), `src/crosscheck.ts` (the cross-artifact check). See `contracts.md`.

## ikeda-templates (directory)

Responsibility: ejectable predefined swarms.

Contents (`packages/ikeda-templates/`): `roles/*.md` (producer, verifier, documenter, evidence-gatherer), `swarms/{review,refine,plan,implement}.ts` (typescript modules against the `Executor` interface), `README.md` on ejecting; no `lenses/` directory (a symlink or copy of ikeda-review's predefined lenses is not allowed; templates reference lenses and the phase reviewers, which are ikeda-review lens files, by name). See `roles-and-swarms.md`.

## Import rules

Allowed edges (everything else fails `scripts/check-import-boundaries.mjs` and the biome override for that directory; `../engineering/lint-and-format.md`):

- ikeda-comms -> (nothing in the suite); peers: typebox, pi-ai (types only, `AgentMessage` for `maskingPlan`).
- ikeda-client -> ikeda-comms; peers: pi-coding-agent (types and `ExtensionAPI`), typebox.
- ikeda-review -> ikeda-comms; peers: typebox.
- ikeda-sandbox -> ikeda-comms; deps: `@anthropic-ai/sandbox-runtime` (types).
- ikeda-core -> ikeda-comms, ikeda-review, ikeda-sandbox, ikeda-contracts, ikeda-templates; peers: pi-coding-agent, pi-ai, typebox.
- ikeda-pi -> ikeda-core, ikeda-comms; peers: pi-coding-agent, pi-tui.
- ikeda-contracts -> ikeda-comms.
- ikeda-templates -> ikeda-core (types only).

Two rules the script also checks: no package imports another package's `vendor/` directory (vendored code is private to the package that vendored it; shared pieces move to ikeda-comms), and no package imports pi's internal paths (only the package's public exports).

## Ownership table (for the docs check)

`scripts/check-doc-touch.mjs` maps a changed path to the design docs a PR must touch or waive:

- `packages/ikeda-comms/**` -> `protocol.md`.
- `packages/ikeda-core/src/context/**` -> `context-discipline.md`; `src/gates/**` -> `protocol.md` and `roles-and-swarms.md`; `src/policy/**` -> `sandbox-and-brokers.md` and `security-model.md`; `src/spawn/**` -> `context-discipline.md` and `architecture.md`; `src/cli.ts` -> `../engineering/local-commands-and-doctor.md`.
- `packages/ikeda-pi/**` -> `roles-and-swarms.md` (authoring) or `architecture.md`.
- `packages/ikeda-client/**` -> `protocol.md` and `context-discipline.md`.
- `packages/ikeda-sandbox/**` -> `sandbox-and-brokers.md` and `security-model.md`.
- `packages/ikeda-review/**` -> `review-plane.md`; `src/metrics/**` -> `evals.md`.
- `packages/ikeda-contracts/**` -> `contracts.md`.
- `packages/ikeda-templates/**` -> `roles-and-swarms.md`.
- `scripts/**`, `.github/**`, `.githooks/**` -> the matching `../engineering/*.md`.

## Discrepancies

- `goals-and-shape.md` lists `ikeda run|resume|status|evict|attach|mcp` as the CLI; this spec adds `replay`, `eval`, `steer`, and `doctor` (the doc names `ikeda evict`, `ikeda attach`, `ikeda steer`, the replay subcommand, and the doctor command in other sections, so this is a consolidation, not a change).
