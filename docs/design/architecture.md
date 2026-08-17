---
title: "architecture"
status: spec, 2026-08-17; expands "Architecture skeleton", "The plugin suite", and "Human gates" in goals-and-shape.md; citation conventions in ../README.md
---

# Architecture

This doc fixes the processes, the trust boundaries, the data flow, and the four seams through which the packages compose. It expands `goals-and-shape.md` ("Architecture skeleton", "The plugin suite", "Human gates") and does not restate its reasoning; where a claim comes from a file the file is cited as `<repo> <path>:<line>` per the conventions in `../README.md`. Package responsibilities are in `packages.md`; the wire formats are in `protocol.md`; the sandbox and the lanes are in `sandbox-and-brokers.md`.

## The system in one paragraph

A human works in an interactive pi session (the parent) that loads ikeda-pi. ikeda-pi hosts the executor (ikeda-core) and starts the coordination service (ikeda-comms) and the credential broker with its lanes (ikeda-sandbox) inside the pi extension process. On `/review` or `/swarm`, the executor loads a swarm spec, creates a run dir, and spawns each role as a pi child process launched whole inside srt with a run-owned config dir and a policy rendered from the role spec; children load only ikeda-client and reach the model API, git, gh, and the coordination service through lanes on the `127.0.0.2` alias with a per-child session token. Children propose, review, and ask through the coordination service; the executor reacts to those events, runs review edges through the review plane (ikeda-review), computes verdicts, and pauses on keyed decisions that a human answers in the parent session (or policy answers when unattended). Everything the executor decides is a pure function of the run log plus the referenced session files, so a run replays and resumes.

## Processes

- Parent pi session: the user's interactive `pi` (upstream 0.84.x, the user's own config dir). Loads ikeda-pi as a package extension (root `package.json` `pi.extensions`), plus whatever else the user has (the agent-settings sandbox extension, pi-permission-system, url-gate); ikeda does not change the parent's stack. Lifetime: the user's session.
- Extension process services (in the parent process, outside any sandbox): the executor as a library, the coordination service (`node:http` on `127.0.0.1:<port>` and `127.0.0.2:<port>`, ephemeral port, the way agent-settings' broker binds `127.0.0.1:0` and an alias listener on `127.0.0.2` (`agent-settings pi/extensions/sandbox/github-broker.mjs:405-432`)), the broker lanes (git, gh, model; each its own listener and port on the alias), and the fleet status line. Lifetime: from `session_start` to `session_shutdown`; a run outlives them on disk.
- Headless executor: `ikeda run|resume|status|evict|replay|eval|doctor` (`packages/ikeda-core/src/cli.ts`) hosts the same library, the same coordination service, and the same lanes in its own node process; it renders decisions to the terminal and to files. Two executors never own one run at once: the run dir carries a lock file taken with `proper-lockfile` (pi core's own dependency, `pi-mono packages/coding-agent/package.json:45-66`), and `ikeda status` and `ikeda replay` are read-only and take no lock.
- Children: one pi process per role instance, `srt --settings <run>/srt/<role>.json pi --mode rpc -ne -e <path-to-ikeda-client> --no-skills --no-prompt-templates --no-themes --no-context-files --no-approve --session-dir <run>/sessions/<role> ...` (flags: `pi-mono packages/coding-agent/src/cli/args.ts:151-171,196-198`; `srt --settings` per the srt readme "Specify custom settings file"), environment `PI_CODING_AGENT_DIR=<run>/agent/<role>` (`pi-mono packages/coding-agent/src/config.ts:495-521`), model routed by that dir's `models.json` (`pi-mono packages/coding-agent/docs/models.md:300-336`), started from an explicit pi binary and version (decision 0001). One-shot roles use `--mode json` (`pi-mono packages/coding-agent/src/main.ts:117-129`; `-p` is not needed). Lifetime: warm within a slice cycle for producers, one prompt for lenses, killed on reseed or eviction (`context-discipline.md`).
- Providers: the model API hosts, reached only from the model lane; github, reached only from the git and gh lanes. Children have no route to either.

## Trust boundaries

Each boundary names what it separates, the mechanism, and the guarantee class the mechanism supplies (`blocked-before`, `aborted-after`, or `advisory`; see `sandbox-and-brokers.md`, "Guarantee classes").

- Child sandbox boundary: separates a child's process from the host filesystem, network, and IPC. Mechanism: srt (bubblewrap on linux with the network namespace removed and unix sockets blocked by seccomp; seatbelt on macos with a localhost proxy port), one settings file per child rendered by the executor. Class: `blocked-before` for reads and writes of paths that exist at launch, network hosts, and unix sockets on linux; `advisory` for paths that do not exist at launch on linux (srt readme: "mandatory deny paths only block files that already exist"). The parent session's own bash sandbox is agent-settings' concern and unchanged.
- Credential boundary: separates credentials from every child. Mechanism: the broker lanes hold the provider key and the github token in the extension process; a child holds only its session token, which is a capability handle for its lanes and the coordination service, never the credential (agent-settings' invariant, `agent-settings pi/extensions/sandbox/github-broker.mjs:4-11`); the child's config dir has no `auth.json`, and `~/.pi/agent/auth.json` and the other credential paths are in `denyRead`. Class: `blocked-before` when the model lane runs; `advisory` under the declared-degradation route (key in the child, egress allowlisted to the provider host; decision 0014).
- Authority boundary: separates proposing from deciding. Mechanism: only the executor advances run state, and it does so from protocol events validated by the tracker's guards; only a human or a policy resolver resolves a keyed decision; verbs that change policy, roster, or gates require human or executor provenance (`security-model.md`, "Provenance labels"). Class: `blocked-before` (the coordination service rejects an unauthorized verb before any state changes).
- Checkout boundary: separates a repository's contents from a child's policy. Mechanism: policy is rendered from the role spec into the run dir and never read from the checkout's `.pi/`; children run with `--no-approve` so project resources do not load (`pi-mono packages/coding-agent/docs/settings.md:16`), `-ne` so no discovered extension loads (`-e` paths still do, `args.ts:154`), and `PI_CODING_AGENT_DIR` pointing at a dir with no packages; per-directory `REVIEW.md` and payloads read from the checkout are guidance to lenses, never rules for the plane. Class: `blocked-before`.
- Run dir boundary: separates one run's state from the checkout and from other runs. Mechanism: run dirs live under `~/.ikeda/runs/<run-id>` (configurable, never inside the checkout), owned by the executor's process user, mode 0700; a child's srt policy grants `allowWrite` on its own worktree and scratch and `denyRead` on every other run dir. Class: `blocked-before` for existing paths.

## Data flow

The `/review` flow (v0):

- ikeda-pi's `/review` command resolves the diff range (current branch against its base, or an explicit range) and calls the executor with the predefined review swarm.
- The executor creates the run dir, writes `run.json`, appends the first log entry, and calls the review plane's stage function, which runs `git diff -U0 -M` and `git log` in the checkout (host side, read-only) and writes the diff surface, the provenance map, and prior-round findings under `<run>/stage/`.
- The plane's route function selects lenses, depth, and budget from the touched paths and the consumer's `ROUTING`; the executor records the roster and the shed list.
- The evidence gatherer (a host-side pure function in v0, a role later) writes the evidence pack under `<run>/evidence/<pack-id>/`; the executor renders each lens's spawn (protected root, envelope, evidence tail) through the spawn contract, writes the child's srt policy and config dir, and launches the child.
- Each lens child reads the pack and the checkout (mounted read-only), reasons, and calls `submit_result` (an ikeda-client tool whose schema is the finding schema). In v0 there is no coordination service yet: ikeda-client validates the payload against the schema, writes it to the child's own `<run>/results/<role>-<n>/<seq>.json` (the one run-dir path its policy allows it to write), and the executor, which is driving the child over RPC, sees the `tool_execution_end` event and reads the file. From v0.5 ikeda-client posts the same payload to the coordination service (`POST /v1/result`), which validates it against the schema and the token's role and appends it to the log; both transports produce the same `protocol.message` log entry, so replay does not care which one ran.
- The plane's validate stage runs each finding's repro in a sandboxed host-run step (a verifier child in v0.5, a host-side `srt` invocation in v0), then consults the validator model for findings without a repro; dedup and verdict are pure functions over the validated set; render writes `<run>/review.md` and returns the findings to ikeda-pi, which shows them and captures a disposition per finding into the log.
- The run summary (`<run>/summary.json`) reports cost and cache-hit rate per role and model from the model lane's ledger (or from the children's session usage records under the degradation route), the declared degradations, and the replay hash.

The Broadcast-Review-Converge flow (BRC, egg's protocol; v0.5) adds producers: a producer child works in its worktree, commits, and calls `propose`; the coordination service runs the propose guard, appends `CONSENSUS_PROPOSE`, and the executor schedules one review-plane run per review edge; each edge's computed verdict is appended as `CONSENSUS_ACK` or `CONSENSUS_NACK` by the executor (never by a lens); a NACK re-invokes the producer with the NACK payload in its envelope; when every critical edge is ACKed at the current version the tracker reports convergence and the executor either advances or opens the phase gate as a keyed decision (`protocol.md`).

The decision flow: a child's `ask_decision` (or a policy `ask` inside a child, forwarded by the `ikeda-decision` authorizer link) becomes a keyed decision record under `<run>/decisions/<key>.json` and a `waiting` log entry; the parent renders it (`/decide`, or the fleet line's pending count); a human answer or a policy resolution writes the resolution and a log entry; the executor resumes the waiting step. Unattended runs resolve from policy by key or stop; nothing auto-approves.

The spawn flow: `spawn(role, event)` reads the role spec, the run state, the event, and the role's memory artifact; renders the protected root and the envelope (pure); writes `<run>/agent/<role>/settings.json` and `models.json`, `<run>/srt/<role>.json`, and the memory excerpt; records the spawn inputs' hashes in the log; launches the child; connects to its RPC stdio; and streams RPC events into the log as references (session file path plus leaf id from `get_entries`, `pi-mono packages/coding-agent/src/modes/rpc/rpc-client.ts:404`).

## The four seams

- pi's package mechanism. The root `package.json` carries `"pi": { "extensions": ["packages/ikeda-pi/extensions/ikeda-pi.ts", "packages/ikeda-client/extensions/ikeda-client.ts"] }` and `keywords: ["pi-package"]` (`pi-mono packages/coding-agent/docs/packages.md:118-131`); a consumer's `settings.json` entry filters to the parent extension (`{"source": "git:github.com/jwbron/ikeda@<sha>", "extensions": ["packages/ikeda-pi/extensions/ikeda-pi.ts"]}`, filter semantics at `packages.md:190-216`), and the launcher passes the client entry point to children with `-e <absolute path>` so a child never depends on the user's packages. pi loads packages with separate module roots, so runtime dependencies other than the bundled pi packages must be real dependencies of the root package (`packages.md:169-188`).
- In-process cross-extension services. Inside the parent process the suite exposes accessors under `globalThis[Symbol.for("ikeda.<service>.v1")]` (the pattern pi-permission-system and the agent-settings sandbox extension use, `agent-settings pi/extensions/sandbox/sandbox.ts:145,156`) for the executor handle, the coordination service handle, and the lane registry, and emits `pi.events` channels `ikeda:run`, `ikeda:decision`, `ikeda:cost` for the status line and any third-party extension (`pi.events` is in-process only, `pi-mono packages/coding-agent/src/core/event-bus.ts:3-33`). Versioned symbols; a second load of ikeda-pi in the same process no-ops the way agent-settings' `SANDBOX_CLAIM_KEY` guard does.
- The coordination service. Cross-process, HTTP with bearer tokens on the alias, append-only audit; the API is in `protocol.md`. Children reach it through srt's proxy on `127.0.0.2:<port>`; the parent and the CLI reach it on `127.0.0.1:<port>`; nothing else listens.
- Files in the run dir. Anything that must survive a process: the run log, decisions, memory artifacts, policies, config dirs, session files, evidence packs, the ledger, the summary. Layout below.

## Run dir layout

`~/.ikeda/runs/<run-id>/` with `<run-id>` = `<utc timestamp>-<8 hex>`:

- `run.json`: run id, swarm spec hash, role spec hashes, checkout path and base ref, model plan, ceilings, executor version, pi version, srt version, status.
- `log.jsonl`: the run log (`protocol.md`, "Run log").
- `lock`: the executor's lock file.
- `tokens.json`: the per-child session tokens, mode 0600, read on resume (`protocol.md`).
- `audit.jsonl`: the coordination service's append-only audit lines (`protocol.md`).
- `decisions/<key>.json`: keyed decisions.
- `memory/<role>/<slice>/<phase>.md`: memory artifacts.
- `srt/<role>[-<n>].json`: rendered srt settings per child.
- `agent/<role>[-<n>]/settings.json`, `models.json`, `policy.json`: the child's config dir and the resolved policy ikeda-client reads through `IKEDA_POLICY`; no `auth.json`, no `extensions/`, no `packages`.
- `scratch/<role>[-<n>]/`: the child's writable scratch (`GIT_INDEX_FILE` and `TMPDIR` for reviewers).
- `sessions/<role>[-<n>]/`: pi session files (`--session-dir`), the session-state record `state.json`, and `stderr.log`.
- `stage/`: diff surface, provenance map, prior findings.
- `evidence/<pack-id>/pack.md`, `tails/<lens>.md`: evidence packs and per-lens tails.
- `results/<role>[-<n>]/<seq>.json`: raw `submit_result` payloads as received.
- `ledger.jsonl`: the model lane's per-call usage and cost records.
- `summary.json`: cost, cache-hit rate, degradations, replay hash, human minutes.
- `worktrees/`: never here; worktrees live next to the checkout under `<checkout>/../<repo>-ikeda-worktrees/<run-id>/<slice>/` (git worktrees must share the repository's `.git`).

## Failure model

- Executor crash: `ikeda resume <run>` replays the log to the last event and continues; children that were alive are found through their session files and either resumed (verified resume) or reseeded.
- Child death: the RPC stdio closes; the executor appends an `exit` event with the exit code and the last leaf id; the recovery path is a one-shot respawn from the root with the recovery notice.
- Coordination service down: children's calls fail closed (the client retries with backoff for 30 seconds then reports the failure as its result); the executor restarts the service on resume with the same tokens read from the run dir.
- Unattended: every decision resolves from the policy file by key or the run stops with a `waiting` entry; there is no default answer.
- Ceiling reached: the model lane refuses the next call and the executor ends the run with a `ceiling` status; at most one call overshoots.

## Discrepancies

- `goals-and-shape.md` ("Third-party libraries", "Coordination service transport") proposes `node:http` on a unix socket in a 0700 directory. srt blocks unix sockets by default on linux (srt readme, "Unix sockets are blocked by default on both platforms"), so children cannot use one; the same doc's sandbox bullet routes children through the `127.0.0.2` alias. This spec uses TCP on the alias for children and on `127.0.0.1` for the parent and the CLI, and drops the unix socket.
- `goals-and-shape.md` says the launcher allowlists lanes as `127.0.0.2:<port>` because "srt supports `:port` suffixes". The locally installed srt (0.0.49 at `/usr/lib/node_modules/@anthropic-ai/sandbox-runtime`) documents no port suffix in its readme, and agent-settings pushes the bare `127.0.0.2` (`agent-settings pi/extensions/sandbox/sandbox.ts:808-812`). The claim comes from the 0.0.73 changelog in `../research/external-sandbox-security.md` and is unverified against source here; it is a gate in the model-lane spike (decision 0014), with the fallback that a child can reach every lane's port on the alias and each lane authorizes by token.
- `goals-and-shape.md` cites "agent-settings' invariant 4" for policy not coming from the checkout in CI. The numbered invariants live in the companion doc `~/khan/plans/reviewer-migration/pi-agent-stack-design.md:93-131` (invariant 4 at :113-115), not in the agent-settings repo, which has no numbered invariant list.
