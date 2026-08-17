# External libraries for the pi swarm plugin suite

Research date 2026-08-17. Baseline: pi-mono 0.84.1 at `/home/jwies/khan/pi-mono`, installed pi packages under `/home/jwies/.pi/agent/npm/node_modules/`. Versions and dates come from `npm view <pkg> version time` (raw output in `data/npmview.json` beside this file), stars and pushed_at from `gh api repos/<owner>/<repo>`, dl/mo from `api.npmjs.org/downloads/point/last-month`, or the cited URL or file; "unverified" marks claims not confirmed live.

## Part 1: pi ecosystem

Method: npm search API `keywords:pi-package` paged to exhaustion (5,247 unique packages; https://pi.dev/packages lists 5,346), GitHub topics `pi-package` and `pi-extension` (`gh search repos --topic`), local reads. Installed here (`~/.pi/agent/npm/package.json`): pi-subagents 0.47.1, pi-mcp-adapter 2.23.0, pi-web-access 0.22.0, pi-worktree 1.3.3, @gotgenes/pi-permission-system 24.0.0, @mzwing/pi-permission-auto-review 0.2.0, @juicesharp/rpiv-ask-user-question 2.4.0. Of 60+ messaging, 50+ sandbox and 300+ orchestration packages, the table keeps the required ones plus the most adopted.

| Package | Version, author, last publish | Stars, dl/mo | Purpose | Fit | Risk |
|---|---|---|---|---|---|
| pi-subagents | 0.50.0, Nico Bailon, 2026-08-15 | 3,183 (nicobailon/pi-subagents), 245k | Child pi delegation: markdown agents with frontmatter (`tools`, `model`, `memory`, `acceptance`, `turnBudget`), `workflowScript`, worktrees, missions, FleetView, capability ceilings, delegation API with JSON-schema results (`docs/extension-api.md`), per-agent `MEMORY.md` (first 200 lines injected) | Closest spawn, memory and fleet-view substrate (`pi-subagents/delegation`, `capability-ceiling` entry points) or the reference design | 3.7 MB; 112 releases since January; API churn; one lead |
| @gotgenes/pi-permission-system | 26.2.1, Chris Lasher, 2026-08-17 (installed 24.0.0) | 154 (gotgenes/pi-packages), 26k | allow/ask/deny over tools, bash, MCP, skills, paths; bash parsed with `web-tree-sitter` + `tree-sitter-bash` wasm (`src/access-intent/bash/parser.ts`); authorizer chain; forwards `ask` from subagents | Per-role tool policy and bash-policy building block | 181 versions since May, majors 24 to 26 in two weeks; 20 MB grammar |
| @mzwing/pi-permission-auto-review | 0.2.0, mzwing, 2026-08-10 | 1, 1k | Authorizer link asking OpenAI `codex-auto-review` (Codex Guardian policy) to settle `ask` prompts | Unattended approval of low-risk asks | Peer pins pi ^0.80.10 or ^0.81 (0.84 unverified) |
| @juicesharp/rpiv-ask-user-question | 2.6.1, juicesharp, 2026-08-17 | 624 (rpiv-mono), 60k | `ask_user_question`: up to four typed questions in a tabbed dialog; host dialogs under RPC/ACP; removed when non-interactive (README) | Human phase gates | Pulls `rpiv-config`/`rpiv-i18n`; lockstep monorepo |
| pi-mcp-adapter | 2.26.0, Nico Bailon, 2026-08-14 | 1,248, 454k | One proxy tool over MCP servers; deps `@modelcontextprotocol/client` and `core` 2.0.0, ajv, zod, keyring (package.json) | Give roles `mcp:` tools (pi-subagents `tools` accepts `mcp:` names) | Heavy tree; moot if we speak MCP directly |
| pi-web-access | 0.23.0, Nico Bailon, 2026-08-15 | 1,138, 258k | Search, fetch, PDF, YouTube across 20+ providers | Researcher role tool | 7 MB; provider keys |
| pi-worktree | 1.3.3, xiaoyu2er, 2026-03-14 | no repo, 171 | `/worktree` create/destroy with db, env, deps; peerDeps still `@mariozechner/*` (package.json) | Low; use pi-subagents worktrees or `git worktree` | Stale five months, solo |
| pi-intercom | 0.10.1, Nico Bailon, 2026-08-12 | 439 (nicobailon/pi-intercom), 24k | 1:1 session messaging via a local IPC broker, `intercom` tool + Alt+M; pi-subagents supplies the `contact_supervisor` bridge | Child-to-parent escalation, or a model for ours | Broker daemon; pi-subagents has a native fallback |
| pi-messenger; @nicknisi/pi-relay; pi-mesh-extension; @bacnh85/pi-a2a | 0.15.0 (2026-07-30); 0.3.2 (2026-08-16); 0.5.3 (2026-08-17); 0.6.1 (2026-08-17) | 683; 26; 2; 8 | Room presence and file reservations; brokerless file mailbox with ask/reply; zero-dep broker with delivered/read receipts; A2A v1.0 | Mailbox and receipt semantics worth copying; A2A only for external exposure | Author-specific protocols |
| @anthropic-ai/sandbox-runtime | 0.0.73, Anthropic, 2026-08-13 | 4,991, 1.1M | bwrap (Linux) or seatbelt (macOS) plus domain-allowlist proxy; pi ships `examples/extensions/sandbox` pinned to 0.0.26 | Default child sandbox (2a) | 0.0.x, 69 releases, 8 MB, needs `rg` and bwrap |
| pi-sandbox (carderne); @erichll/pi-sandbox; pi-landstrip; @christianmoesl/pi-sbx; pi-container-sandbox | 0.6.5 (2026-08-16); 0.7.0 (2026-08-17); 0.18.32 (2026-08-17); 0.4.2 (2026-07-28); 0.2.2 (2026-05-09) | 199; 2; 66; 1; 13 | sandbox-runtime wrappers with allow prompts (carderne on a fork, erichll with auto-review); Landlock/Seatbelt bash sandbox; Docker `sbx` per call; per-session container; bubblewrap-direct wrappers also exist (@jerryan/pi-bash-wrap 0.1.5, pi-os-guard 0.1.2) | Wiring references only | Solo authors, several stale |
| @earendil-works/gondolin; @the-agency/vmpi | 0.12.0 (2026-05-19); 0.4.1 (2026-05-20) | 1,987 (pushed 2026-07-06); 22 | QEMU micro-VM with `RealFSProvider` mount; pi ships `examples/extensions/gondolin`; vmpi (and pi-gondolin-mount 0.1.2) run pi or its tools inside | Strong-isolation tier where QEMU exists | npm publish 3 months old; slower start |
| pi-observational-memory; pi-hermes-memory; pi-memory; pi-cache-optimizer | 3.0.4 (2026-08-11); 0.9.6 (2026-08-17); 0.4.2 (2026-08-11); 2.8.3 (2026-08-17) | 452; 344; 120; 69 | Tiered compaction; persistent memory + session search; qmd semantic search; stable prompts and cache keys (pi-sessions 0.12.1 adds handoff) | Precedents for reseed and handoff, not our deterministic memory file; cache-optimizer confirms the byte-stable prompt goal | Own stores |
| @quintinshaw/pi-dynamic-workflows; pi-extensible-workflows | 3.6.0 (2026-08-16); 5.5.0 (2026-08-16) | 422, 28k; 180, 5k | Fan-out to hundreds of subagents with cost accounting, resume, worktrees; deterministic named jobs with approval pauses, markdown roles with minimatch selectors, exported runtime and persistence APIs | Nearest prior art for swarm specs, roles and resume | Scripts run as trusted host code |
| pi-agent-fleet; @nicknisi/pi-subagents; @gotgenes/pi-subagents (+ -worktrees); @tintinweb/pi-subagents; pi-crew; @giladbarnea/pi-simple-team | 0.5.0 (2026-08-09); 0.3.1 (2026-08-15); 19.3.2 (2026-08-14); 0.16.1 (2026-08-14); 0.9.68 (2026-08-13); 1.0.31 (2026-08-17) | 3; 26; 154; 897, 40k; 50; 1 | DAG-of-agents with per-worker output contracts and reviewer-gated loops (fleet); pi-subagents-free fan-out; in-process subagents with typed API and `pi.events` lifecycle bus (gotgenes forks tintinweb); "team" runtimes with tmux panes, DAGs, mailboxes (also pi-maestro-flow, pi-squad, pi-messenger-swarm, zob-harness) | pi-agent-fleet's contract-checked DAG is closest to our validators; in-process models conflict with sandboxed children, though the `pi.events` bus is a good pattern | Young or forked, no shared spec |
| @zhushanwen/pi-structured-output; @fyeeme/pi-hooks; @ryan_nookpi/pi-extension-claude-hooks-bridge | 5.0.1 (2026-08-10); 1.0.2 (2026-08-08); 0.3.1 (2026-08-08) | n/a; 1; 22 | JSON Schema enforced via tool call + Ajv; Claude-style `.pi/hooks.json` runner; `.claude/settings.json` hooks bridged into pi events (also @pedro_klein/pi-baml 0.2.0, pi-yaml-hooks 2026.8.11) | Patterns only: pi-subagents offers `result.kind: "structured"`, we validate reviewer JSON ourselves, pi's `tool_call`/`session_*` events cover hooks | Tiny, solo |
| pi-agent-board; @blackbelt-technology/pi-agent-dashboard; Herdr (@andrewjacop/pi-herdr) | 0.2.5 (2026-08-03); 0.7.0 (2026-07-24); n/a | 4; 249; n/a | Dispatch/monitor/peek board; web dashboard over sessions; terminal pane manager tracking idle/working/blocked | Fleet UI beyond pi-tui; pi-subagents and pi-extensible-workflows integrate Herdr | Web UIs 2 to 7 MB, single-team |
| @earendil-works/pi-telemetry; @damngamerz/pi-otel; @grafana/agento11y-pi; @estebanforge/pi-token-cost-ledger | 0.84.2 (2026-08-14); 0.1.3 (2026-08-05); 0.22.0 (2026-08-06); 1.2.1 (2026-08-07) | 92,267 (earendil-works/pi); 0; 56; 0 | pi's vendor-neutral span contract (no exporter); community OTel exporters; per-day JSONL cost ledger; vendor tracing exists (@braintrust/pi-extension 1.0.0, @langchain/langsmith-pi-extension 0.2.0, @narumitw/pi-langfuse 0.49.4) as do single-file viewers (@raquezha/notrace 0.2.2) | Emit via pi-telemetry, adapt to OTel (2i) | Community OTel packages are 0.x |
| pi-lens; @howaboua/pi-subagent-review; earendil-works/pi-review-loop | 4.0.1 (2026-08-16); 0.2.17 (2026-08-16); git-only (pushed 2026-07-27) | 327, 38k; 319; 144 | LSP/linter/type feedback per edit; isolated review subagent; human incremental diff review window (also pi-pr-review 1.11.8, @mrclrchtr/supi-review 5.0.0 at 53 MB) | pi-lens is a cheap claim-validation signal; pi-review-loop is a human-gate UI; nobody ships a deterministic route, dispatch, dedup, verdict pipeline | Solo authors |

## Part 2: general TypeScript and Node libraries

Baseline (`packages/coding-agent/package.json` 0.84.1): pi bundles typebox 1.3.7, diff 8.0.4, yaml 2.9.0, minimatch 10.2.5, ignore 7.0.5, glob 13.0.6, proper-lockfile 4.1.2, undici 8.9.0, jiti 2.7.0, and tests with vitest 4.1.9.

### (a) OS sandboxing from Node
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| @anthropic-ai/sandbox-runtime | 0.0.73 (2026-08-13) | 4,991 stars, pushed 2026-08-17, 33 contributors | bwrap + seccomp on Linux, Seatbelt on macOS, proxy-enforced domain allowlists; `SandboxManager.initialize(cfg)`, `wrapWithSandbox(cmd)`; no root, needs userns, bwrap, socat, ripgrep; Linux drops the netns, so host localhost is reachable only via the proxy allowlist or a bind-mounted unix socket (`allowAllUnixSockets`, unverified) |
| @earendil-works/gondolin | 0.12.0 (2026-05-19) | 1,987 stars, pushed 2026-07-06, bus factor 1 | QEMU micro-VM: `VM.create({httpHooks})`, `vm.exec()`, VFS mounts, snapshots; node >= 23.6, 200 MB guest image |

Recommendation: sandbox-runtime (Claude Code's engine, Linux and macOS, domain allowlists, no root); gondolin as the strong-isolation tier; Docker or Podman when the whole child must be immutable. Bubblewrap v0.11.2 (2026-04-23) is srt minus proxies; @landstrip/landstrip 0.18.32 (2026-08-17) adds Landlock and AppContainer but no network filter.

### (b) Schema and validation
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| typebox (unscoped 1.x) | 1.3.15 (2026-08-17) | 6.9k stars, pushed daily, 73 of last 100 commits by one author | JSON Schema 2020-12 types; `typebox/value` Check/Parse/Errors, JIT `Schema.Compile`; zero deps; changelog warns of `Value.*` breaks "later in the year" |
| zod; valibot; ajv | 4.4.3 (2026-05-04); 1.4.2 (2026-06-28); 8.20.0 (2026-04-24) | 43.5k stars, 44 authors; 8.9k; 14.8k stars but 8 commits/yr | zod `z.toJSONSchema()` (2020-12), Standard Schema V1, 4.56 MB; valibot draft-07 via to-json-schema 1.7.1; ajv validator only; @standard-schema/spec 1.1.0 is types only |

Recommendation: TypeBox 1.x pinned to pi's 1.3.7 line (already JSON Schema, validation built in, zero deps, one in-process copy); zod 4 only if refinements outweigh single-maintainer risk.

### (c) Frontmatter
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| gray-matter | 4.0.3 (2021-04-24) | 4.5k stars, 0 commits/yr, 78 open issues incl. js-yaml DoS #189 | js-yaml 3.x, `---js` blocks are `eval`ed, unbounded global cache |
| hand-rolled split + `yaml` | yaml 2.9.0 (bundled) | pi core does this (`src/utils/frontmatter.ts`, exported as `parseFrontmatter`) | 15 lines, precise errors, JSON front matter is valid YAML |

Recommendation: hand-rolled split + `yaml` + TypeBox validation (or pi's exported `parseFrontmatter`); front-matter 4.0.2 (2020-05-29) is unmaintained and unified + remark-frontmatter 11.0.5 / 5.0.0 (2023 to 2024) costs 55 packages, so remark only when the body AST is needed.

### (d) Unified diff parsing and changed-line provenance
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| parse-diff | 0.12.0 (2026-04-17) | 99 stars, pushed 2026-06-13, 1.5M weekly | Each change carries `ln` (add/del) or `ln1`/`ln2` (context), chunk ranges, rename and mode data; 34 KB, zero deps |
| diff (jsdiff) | 9.0.0 (2026-04-13); pi bundles 8.0.4 | 9.2k stars, pushed daily | `parsePatch` gives hunk ranges plus raw lines (count +/- yourself); 9.0.0 parses git extended headers, 8.x does not |

Recommendation: produce `git diff -U0 -M` (exact ranges; `git blame --porcelain` maps lines to commits) plus a context diff for the model, parse with parse-diff; jsdiff `parsePatch` is the zero-dep fallback; diff2html 3.4.56 (3.3 MB), gitdiff-parser 0.3.1 and unidiff 1.0.4 (both 2023) lose on size or maintenance.

### (e) Git from Node
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| child_process execFile of system git | git 2.55.0 | pi bundles cross-spawn | worktree add/remove/prune, `apply --3way`, rerere, blame; argv arrays, per-worktree cwd |
| simple-git | 3.36.0 (2026-04-12) | 3.9k stars, pushed 2026-08-14 | Shells out anyway; typed parsers; worktrees only via `.raw` |
| isomorphic-git; dugite | 1.41.4 (2026-08-13); 3.2.3 (2026-08-11) | 8.3k stars, 311 issues; 515 stars (GitHub Desktop) | Pure JS with no worktree, apply, rebase, blame or rerere, slow on big repos; dugite downloads an embedded git 2.53.0 (23 MB) |

Recommendation: execFile system git behind a small typed wrapper; simple-git only for its parsers, dugite only for a bundled binary, isomorphic-git never here.

### (f) Append-only JSONL log, locking, durable resume
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| proper-lockfile; Node built-ins | 4.1.2 (2021-01-25); Node 24 | last commit 2021, 284 stars, 15.7M weekly; pi core uses it (`src/core/settings-manager.ts`) | mkdir lock dir + mtime refresh + stale detection, frozen not deprecated; `fs.open(p, "wx")` or `mkdir` lock dirs are atomic on local FS, staleness is about 40 lines |
| better-sqlite3; node:sqlite | 13.0.3 (2026-08-05); built-in | 7,442 stars, N-API prebuilds (27 MB); `node:sqlite` is "Stability: 1.2 - Release candidate" since v24.15.0 (https://nodejs.org/docs/latest-v24.x/api/sqlite.html) and backs pi's sqlite session backend | Sync API, WAL via pragma |
| Durable execution: @restatedev/restate-sdk 1.16.6 (2026-08-14); @dbos-inc/dbos-sdk 4.25.14 (2026-07-30); inngest 4.18.1 (2026-08-13); @temporalio/worker 1.22.0 (2026-08-05); workflow (Vercel) 4.8.3 (2026-08-14); @upstash/workflow 1.3.3 (2026-07-14) | see left | 4,304 / 1,322 / 993 / 896 / 2,324 / 150 stars | None runs embedded: Restate and Temporal need a server binary; DBOS is in-process but needs Postgres (SQLite PR #1288 open since 2026-06-30); Inngest needs its dev server; Vercel's `@workflow/world-local` is dev-only; Upstash needs QStash |

Recommendation: hand-rolled append-only JSONL with `fs.open("wx")` lock dirs (or proper-lockfile, matching pi core) and a replay reducer; better-sqlite3 13 in WAL mode as an index if scans get slow; skip the durable-execution SDKs and @event-driven-io/emmett 0.42.4 (2026-08-12, 527 stars, bus factor 1, no LICENSE file, open AGPL/SSPL RFC #260).

### (g) Sandboxed execution of user-authored swarm scripts
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| quickjs-emscripten (+ @jitl/quickjs-ng-wasmfile-release-sync) | 0.32.0 (2026-02-16) | 1,691 stars, pushed 2026-07-23, single maintainer | Pure wasm, memory and interrupt limits, sync or asyncify, no Node APIs, 0.65 to 1.3 MB; @sebastianwessel/quickjs 3.1.0 (2026-06-08, 927 stars) adds a virtual FS |
| isolated-vm | 7.0.1, 6.2.0 backport (2026-08-05/06) | 2,887 stars, README "maintenance mode" | Real V8 isolates with memory and CPU limits; 20.9 MB prebuilds (no darwin-x64); Node 24 maps to 6.x; needs `--no-node-snapshot`, awkward inside pi |
| ses (Hardened JS) | 2.3.0 (2026-08-13) | 1,046 stars, Agoric-backed | `lockdown()` + `Compartment`; no CPU or memory limits |
| node:vm, worker_threads, `--permission` | Node 24 | vm docs: "not a security mechanism"; permission model stable but process-wide | pi-subagents' `workflowScript` (`src/workflows/scripted-workflow.ts`, read locally): `worker_threads` Worker + `vm.createContext` with `codeGeneration: { strings: false, wasm: false }`, only `runs`, `prompts`, `Promise`, `emit`, `console`, `state` exposed, JSON-only values, `worker.terminate()` on timeout; 0.50 adds an Acorn pre-parse |

Recommendation: quickjs-emscripten (quickjs-ng sync variant) for untrusted swarm scripts; pi-subagents' worker + vm pattern is a capability boundary for trusted scripts, not a security boundary; isolated-vm only if V8 speed matters.

### (h) MCP and A2A SDKs
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| @modelcontextprotocol/server, /client, /core (v2) | 2.0.0 (2026-07-27) | typescript-sdk 13,193 stars; README "v2 is the stable release line" | 2026-07-28 spec; Standard Schema inputs; stdio (`serveStdio`) + Streamable HTTP; SSE and WebSocket server transports removed; pi-mcp-adapter already depends on client/core 2.0.0; v1 `@modelcontextprotocol/sdk` 1.30.0 (2026-07-27, 17 deps) gets fixes for six months; fastmcp 4.16.3 (2026-08-17) is still on v1 |
| @a2a-js/sdk | 1.0.1 (2026-07-28) | 586 stars, 40 contributors, Linux Foundation | A2A 1.0.0 over JSON-RPC, HTTP+JSON, gRPC; other A2A packages dead or tiny |

Recommendation: v2 `@modelcontextprotocol/server` + `client` over stdio or Streamable HTTP; `@a2a-js/sdk` only if children must be reachable by external agents.

### (i) OpenTelemetry, GenAI semconv, local trace viewers
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| @opentelemetry/api; sdk-trace-node; exporter-trace-otlp-http; sdk-node | 1.9.1 (2026-03-25); 2.10.0 (2026-07-21); 0.221.0; 0.221.0 | api and sdk-trace-node stable; exporters 0.x | pi-ai depends on @opentelemetry/api 1.9.0 and ships `@earendil-works/pi-telemetry` (callback span contract, no exporter) |
| @opentelemetry/semantic-conventions | 1.43.0 (2026-07-09) | `/incubating` "MAY contain breaking changes in minor releases" | zero `ATTR_GEN_AI_*` in stable, 115 in incubating (agent id/name, tool.*, conversation.id, cache token counts); spec repo open-telemetry/semantic-conventions-genai has no releases; gen-ai and agent spans are "Status: Development" |
| Viewers: otel-desktop-viewer v0.4.1 (2026-07-31, 941 stars, DuckDB); otel-tui v0.7.4 (2026-08-10, 1,065 stars); Jaeger v2.20.0 (2026-07-20, 23,108 stars); Arize Phoenix v20.2.1 (2026-08-14); Langfuse v4.12.0 (multi-container compose) | see left | | Single Go binaries suit solo offline use; Phoenix is LLM-span aware; Langfuse is heavy |

Recommendation: emit through `@earendil-works/pi-telemetry` adapted to sdk-trace-node 2.10 + OTLP/HTTP with incubating gen_ai.* attributes (pinned minor); view with otel-desktop-viewer or otel-tui, Jaeger for the classic UI.

### (j) Model pricing and cost catalogs
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| pi-ai catalog (`packages/ai/src/models.generated.ts`; note added on review 2026-08-17: the anthropic entries live in `packages/ai/src/providers/data/anthropic.json`) | 0.84.x | generated from https://models.dev/api.json plus corrections (`scripts/generate-models.ts` line 1289) | `cost: { input, output, cacheRead, cacheWrite, tiers? }` in $/M (types.ts 767-780), `calculateCost(model, usage)` (models.ts 878); Anthropic usage reports `cacheWrite1h`; already in-process |
| @opencode-ai/models (models.dev); LiteLLM model_prices_and_context_window.json | 0.0.46 (2026-08-17, daily); rolling, 71 commits in 30 days | 6,448 stars, MIT; 56.5k stars, MIT | models.dev: 189 providers, offline `/snapshot`, cache fields on all 13 Anthropic and 68 of 119 Bedrock models; LiteLLM: 3,040 entries, cache_read on 745, cache_creation on 245, 1h and >200k tiers, prefixed ids |

Recommendation: pi-ai's `Model.cost` + `calculateCost` (same numbers pi shows), LiteLLM JSON as the cross-check for prefixed ids and cache tiers; skip tokencost 0.1.26 (Python, dormant since 2025-08), tokenlens 1.3.1 (stale snapshot) and llm-pricing 0.16.0 (0 stars).

### (k) Bash parsing for command policy
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| web-tree-sitter + tree-sitter-bash wasm | 0.26.12 (2026-08-08); 0.25.1 (2025-12-02) | tree-sitter 26.7k stars; grammar 325 stars, pushed 2025-12-02 | What @gotgenes/pi-permission-system uses (`Parser.init` with `web-tree-sitter.wasm`, `Language.load(tree-sitter-bash.wasm)`); grammar tarball 20 MB; no native build. Alternatives: native tree-sitter 0.25.1 (2026-07-28, node-gyp); mvdan-sh 0.10.1 (npm build from 2022); bash-parser 0.5.0 (2022); shell-quote 1.10.0 (tokenizer only); bash-ast 0.1.3 (2026-08-13, unproven) |

Recommendation: web-tree-sitter + tree-sitter-bash wasm (same stack as pi-permission-system, one grammar copy), failing closed on unparseable or wrapped commands (`bash -c`, `eval`, `xargs`).

### (l) Local coordination service
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| node:http | Node 24 built-in | core | `server.listen({ path })` for a unix socket; bearer check is ten lines |
| hono + @hono/node-server; fastify; express | 4.13.2 / 2.1.1 (2026-08-13/14); 5.12.0 (2026-08-13); 5.2.1 (2025-12-01) | 31.7k, 37.0k, 69.4k stars | hono `createAdaptorServer(app).listen({ path })` + `bearerAuth`, zero deps; fastify `listen({ path })` with schemas, 15 deps; express slowest cadence |
| Files, stdio, pipes | n/a | | pi RPC mode is JSONL over stdio with an exported `RpcClient`; mailbox dirs with `fs.rename` work through srt bind mounts even with the netns removed |

Recommendation: node:http on a unix socket in a 0700 directory with per-child bearer tokens; hono only when routes multiply; pi RPC stdio parent-to-child, files child-to-service under srt on Linux.

### (m) TUI helpers within pi for a fleet view
| Candidate | Version | Notes |
|---|---|---|
| @earendil-works/pi-tui exports | 0.84.1 (`packages/tui/src/index.ts`) | `Box`, `Text`, `TruncatedText`, `Markdown`, `SelectList`, `SettingsList`, `ScrollView`, `HStack`, `VStack`, `Spacer`, `Loader`, `CancellableLoader`, `Input`, `Editor`, `Image`, `Container`, `TUI`, overlay types, `fuzzyFilter`, keybindings |
| `ctx.ui` extension surface | docs/extensions.md, docs/tui.md | `setWidget` (above or below editor), `setStatus`, `setFooter`, `custom()` with `{ overlay: true, overlayOptions }`, `select`, `confirm`, `input`, `notify` |
| pi-subagents FleetView | 0.50.0 | `src/tui/fleet-status.ts` plus `/subagents-fleet` inspector; external-job push API since 0.50 |

Recommendation: build the fleet widget on pi-tui `VStack`/`Text` via `ctx.ui.setWidget` and an overlay inspector via `ctx.ui.custom({ overlay: true })`; borrow pi-subagents' FleetView layout rather than depending on it.

### (n) YAML and glob matching
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| yaml (eemeli); js-yaml | 2.9.0 (2026-05-11); 5.3.0 (2026-08-14) | 1.7k / 6.6k stars | yaml: YAML 1.2, comment-preserving Document API, bundled by pi; js-yaml 5.0 (2026-06-20) is a breaking TS rewrite |
| picomatch; minimatch; micromatch; ignore; Node `path.matchesGlob` and `fs.glob` | 4.0.5 (2026-07-02); 10.2.6 (2026-07-27); 4.0.8 (2024-08-23); 7.0.6 (2026-07-10); stable since v24.8.0 and v24.0.0 | 1.3k / 3.5k / 3.0k / 498 stars | picomatch 93 KB zero deps, `scan()` splits base/glob; minimatch and ignore 7.0.5 bundled by pi; micromatch stale on picomatch 2; `ignore` gives exact .gitignore semantics (order, `!` negation); matchesGlob has no dot or nocase options |

Recommendation: `yaml` for YAML; picomatch with `{ dot: true }` for ROUTING glob lists, or `ignore` if rules should read like .gitignore with ordered negations.

### (o) Test tooling and headless pi
| Candidate | Version (publish) | Signals | Notes |
|---|---|---|---|
| vitest; node:test + tsx | 4.1.10, 5.0.0-rc.2 (2026-07-06 / 2026-08-17); tsx 4.23.12 (2026-08-10) | 16,966 stars, pi-mono devDependency 4.1.9; Node 24 strips types by default (stable in v24.12.0, https://nodejs.org/docs/latest-v24.x/api/typescript.html) | vitest: ESM/TS native, mocks; `node --test *.test.ts` needs no loader |
| pi headless drivers | @earendil-works/pi-coding-agent 0.84.2 (2026-08-14) | 92,267 stars, 6.4M dl/mo | `pi --mode rpc` (JSONL over stdio, exported `RpcClient`, docs/rpc.md); `createAgentSession({ sessionManager: SessionManager.inMemory() })` (docs/sdk.md); scripted `fauxProvider()` and `fauxToolCall()` in pi-ai (`packages/ai/src/providers/faux.ts`); pi's own `test/suite/harness.ts` uses these but is not exported; @danypops/pi-extension-harness 0.7.0 (2026-08-10, 1 star) is in-process only |

Recommendation: vitest 4 plus `createAgentSession` + `fauxProvider` for deterministic plugin tests; `pi --mode rpc` via `RpcClient` for end-to-end smoke tests.

## Implications for the plugin suite

1. Depend on `@anthropic-ai/sandbox-runtime` (0.0.73, 4,991 stars, pinned by pi's own sandbox example) as the default child sandbox, gondolin as an opt-in VM tier; write our own thin wrapper rather than adopting the single-author pi-sandbox wrappers (Part 1, 2a).
2. Design the coordination service around srt: on Linux the child loses the netns, so use mailbox dirs (`fs.rename`) or a bind-mounted unix socket for child-to-service traffic, node:http on a unix socket with per-child bearer tokens on the host, and pi RPC stdio for parent-to-child (2a, 2l).
3. Use `pi-subagents` 0.50.0 as the spawn and fleet substrate through `pi-subagents/delegation` and `capability-ceiling` if its release churn is acceptable; otherwise write our own spawner on `pi --mode rpc` and keep its agent frontmatter, per-agent `MEMORY.md` and worktree handoff manifest as compatible conventions; skip the in-process subagent family (@gotgenes, @tintinweb) and the "team" packages, which conflict with sandboxed children and have no stable spec, but borrow the `pi.events` bus pattern (Part 1, docs/extension-api.md).
4. Write the deterministic review pipeline ourselves: none of 5,247 packages implements route-by-path, dispatch, claim validation, dedup and verdict; reuse pi-lens diagnostics and `git diff -U0 -M` + parse-diff 0.12.0 for changed-line provenance (Part 1, 2d).
5. Standardize on TypeBox 1.x pinned to pi's 1.3.7 line for role and swarm specs and tool contracts, with a hand-rolled frontmatter split + `yaml` 2.9.0 (or pi's `parseFrontmatter`) instead of gray-matter (2b, 2c).
6. Write the append-only JSONL event log ourselves with `fs.open("wx")` lock dirs (or proper-lockfile 4.1.2, already in pi core) and a replay reducer; better-sqlite3 13 only as an index; skip Restate, DBOS, Inngest, Temporal and Vercel Workflow since none runs embedded without a server or Postgres (2f).
7. Run untrusted swarm scripts in quickjs-emscripten 0.32 (wasm memory and interrupt limits); keep pi-subagents' worker + `vm.createContext` pattern for trusted scripts only, since node:vm is documented as not a security mechanism (2g).
8. Speak MCP with v2 `@modelcontextprotocol/server` and `client` 2.0.0 (already pi-mcp-adapter's dependency) and treat pi-mcp-adapter as optional; A2A only via `@a2a-js/sdk` if external exposure is required (2h).
9. Emit spans through `@earendil-works/pi-telemetry` with an OTel adapter (sdk-trace-node 2.10, incubating gen_ai.* pinned by minor), ship an otel-desktop-viewer or otel-tui recipe, and take pricing from pi-ai's `Model.cost` and `calculateCost` so per-child cost matches pi's footer, cross-checked against LiteLLM's JSON; do not depend on the 0.x community pi-otel packages (2i, 2j).
10. Vendor only two things: pi-subagents' FleetView layout and the web-tree-sitter + tree-sitter-bash wasm setup from pi-permission-system (one grammar copy across the suite); everything else is a maintained dependency or ours to write (2k, 2m).
