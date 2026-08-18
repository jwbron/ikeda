# ikeda

ikeda runs coordinated swarms of sandboxed, role-scoped agents inside pi, the open-source coding agent, to complete a software task with humans at the gates that matter. It is a suite of pi plugins rather than a standalone service: the interactive pi session is where a person works, authors swarms, and answers decisions, and the work itself runs in pi child processes that each hold one role.

## Intent

The design carries egg's principles into pi. Authority is structural rather than prompted (no merge path, no direct push, reviewers that can demote but not complete, a completeness gate on every unit of work). Review is evidence rather than agreement (a finding blocks only with a failure scenario or an executable repro, verdicts are computed from validated findings, reviewers judge before they see a producer's self-assessment). Mechanics live in code and judgment lives in models (a deterministic executor spawns roles on events, a deterministic review pipeline stages, routes, dispatches, validates, dedups, and renders). Context is a budgeted resource (a byte-stable protected root, bulk served through handles, a per-role memory artifact, threshold reseed instead of compaction, resume that verifies it resumed).

Two things are new relative to egg. Roles, reviewers, phases, and whole swarms can be defined on the fly from the parent session, with predefined refine, plan, and implement swarms as the starting set. And the thesis is that inexpensive, capable child models can produce output of higher quality and trust than a single expensive model: trust holds by construction and cost by arithmetic, quality is the hypothesis, and the first milestone is the experiment that can falsify it.

## Shape

The suite, as designed:

- ikeda-comms: the agent communication protocol (message schemas, the consensus tracker and its guards, the append-only run log and its replay reducer, the coordination service, the client, an MCP server mode).
- ikeda-core: the executor as a library and CLI (run dir, scheduling and spawning on protocol events, gates and keyed decisions, the spawn contract and the context discipline, per-role policy generation).
- ikeda-pi: the parent-session extension (commands, authoring tools, decision answering, a status view).
- ikeda-client: the child-side extension (protocol tools, structured result submission, the child-ask-to-parent-decision link, executor-supplied policy).
- ikeda-sandbox: what stands between a child and the outside world (the whole-process sandbox launcher and the credential broker; the model lane is what children reach through v1, the git and gh lanes are specified for later).
- ikeda-review: the review pipeline as a library plus the predefined lenses and consumer config loaders.
- ikeda-contracts and ikeda-templates: the contract schema and gates, and the predefined swarms, both starting as directories.

## Current state

Design phase, no code. `docs/design/goals-and-shape.md` is the founding design doc: goals, the plugin suite, the architecture, the review pipeline, the external landscape, questioned patterns, new ideas, the open calls, and the definition of v0 and what follows it. It went through four review rounds before this repo existed; the review notes are under `docs/design/reviews/`, and git history covers revisions from here on. The research behind it is under `docs/research/`: three internal reports on the inputs it draws from and five external reports on orchestration, sandboxing and security, review and verification, context and cost, and libraries, with `docs/design/references.md` indexing the external sources by topic.

The founding doc is expanded into a design document set under `docs/design/` (architecture, packages, protocol, sandbox and brokers, context discipline, review plane, contracts, roles and swarms, evals, observability and cost, security model, a glossary, and decision records under `docs/design/decisions/`), an engineering design under `docs/engineering/` (how the repo is built, checked, tested, released, and documented), and a plan-as-contract under `docs/plan/` that splits the work into milestones and one-PR slices. `docs/README.md` indexes everything and states the citation conventions. The eleven open calls (0011 to 0021) are decided and recorded as accepted decision records; `docs/design/decisions/README.md` lists each call and its outcome, and the plan follows those decisions.

The repo runs no continuous integration, by design: every check is a local npm script (`npm run check`, `npm run check:all`) plus the git hooks, the PR (pull request) body pastes the tail of the run, and after the MVP ikeda validates itself (`ikeda review` before every PR from v0, the verifier role running the chain on the plan's own slices from v0.5); `docs/engineering/ci.md` is the reasoning. All model-backed testing runs on deepseek-v4-flash-0731 through openrouter on the developer's own key.

## Working in this repo

`AGENTS.md` (and `CLAUDE.md`, a symlink to it) is the short form of the norms for humans and agents; `docs/engineering/onboarding.md` goes from clone to first `/review` once milestone 0 has landed; `docs/plan/ikeda-plan.md` is where a contributor picks a slice.
