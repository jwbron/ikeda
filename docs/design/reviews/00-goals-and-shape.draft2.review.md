---
title: "review of 00-goals-and-shape.md (draft 2)"
status: review notes, 2026-08-17; every internal claim below was checked against the local checkouts (pi-mono 0.84.1, egg b4f0c5c5f, agent-settings tip 4fcbfe4, actions jwies/review-spend-ceiling 1b2ead2, plans/reviewer-migration) and a sample of the external claims against the live sources
---

# Review of draft 2

## Overall

The doc is in good shape as a design doc: the calls are real calls, the leans follow from the evidence cited, and the fact base is unusually solid. Of roughly 90 checkable internal claims, all but a handful hold at the file:line level, and the external spot-check (20 arxiv IDs, all package versions, pricing and cache minimums, claude code and MCP version claims) found nothing materially wrong. The problems are structural, not factual: two sandboxing designs for children are adopted at once (one makes the other's centerpiece patch redundant), the model credential for children is never placed, a couple of adopted ideas interact badly (observation masking vs the byte-stable cache prefix; the provenance gate vs plan and refine lenses), the eval loop that the doc leans on to promote ad-hoc lenses has no ground-truth source in v0, and the scope is a bit wide for something with no code. The doc also says it "does not change" the reviewer-migration docs while revising at least three of their decisions.

## Design findings, ranked

### 1. Drop the exec-seam patch, or scope it to "only if whole-process wrap fails"

The doc adopts two things that overlap:

- "Sandboxing" bullet under external landscape: "wrap the whole child pi process, not only its bash."
- "New ideas": a uniform exec seam patch to pi so "pi's own tools [are] sandboxable at the mount level," listed third in the build order, and the thing that "closes" what pi in pi loses versus the actions engine's tool boundary.

If the whole child pi process runs inside srt (bwrap on linux, seatbelt on macos), every in-process tool (`read`, `grep`, `write`, ...) is already mount-constrained. The exec-seam patch only buys mount-level enforcement for a pi process that is *not* wrapped, which is the parent session (already covered by #50's file-tools gate) or the actions engine's CI runner (a different project). Two more facts weaken the patch's premise:

- pi 0.84.1 already exposes pluggable `operations` for `read`, `write`, `edit`, `ls`, `find` (custom `glob` avoids the `fd` spawn) and `bash` (`BashOperations.exec` plus `spawnHook`). Only `grep`'s `rg` spawn is hardwired (`packages/coding-agent/src/core/tools/grep.ts:177,226`). The bundled gondolin example already routes read/write/edit/bash/ls/find through `operations` and reimplements only grep's `execute` (`examples/extensions/gondolin/index.ts:448-514`). The doc's line "grep spawns rg directly, `read` is in-process fs.readFile, only bash has a spawn hook (verified against 0.83.0/dist by the reviewer)" is true of the *defaults* but is presented as if there were no seam at all; the doc's own pi research report (section 5.2) lists every `*Operations` interface.
- srt on linux removes the netns and bridges proxies over bind-mounted unix sockets, and pi's http dispatcher honors `HTTP_PROXY`/`HTTPS_PROXY` (`packages/coding-agent/src/core/http-dispatcher.ts:81-98`, `undici.EnvHttpProxyAgent`), so a wrapped child can still reach the model API. srt's readme says it sandboxes "agents, local MCP servers, bash commands and arbitrary processes." The nested-namespace concern in `migrating-off-gh-aw.md:150` only applies when the *parent* is already inside bwrap (CI), not on a laptop.

So let's just pick whole-process wrap for children, treat the exec-seam patch as an upstream nice-to-have (it stays a `[TODO]` in engine-and-hosts.md for the CI engine), and pull it out of the build order. If the whole-process spike fails (e.g. macos seatbelt plus pi's extension loading), the fallback is the #50 gate plus a grep override, still no patch. Note the agent-settings extension calls `wrapWithSandbox(command)` bare; srt already accepts per-exec `customConfig` overrides on linux and macos, so "swarm-sandbox" is a small fork either way.

### 2. Where does the child's model API key live?

The doc lists credentials as a guarantee-class resource, cites the field's "tokens never reachable from the sandbox" consensus (managed agents, openshell's inference credential swap, docker sandboxes' sentinel injection), and reuses the broker so github tokens stay outside. But nothing says how a child pi authenticates to anthropic. Today pi reads `~/.pi/agent/auth.json`, which the agent-settings policy puts in `denyRead`; a wrapped child would either fail to authenticate or the executor would inject `ANTHROPIC_API_KEY` into the sandbox, which is the credential-inside-the-sandbox posture the rest of the doc avoids. Options worth naming: srt 0.0.73's experimental TLS termination with credential injection (the doc mentions it exists), a local model proxy (the LiteLLM/cllm proxy already on this machine would also give per-role cost accounting for free), or explicitly accepting "the model key is inside the child, egress is allowlisted to the API host only" as a declared degradation. Any of the three is fine; silence isn't.

### 3. "Reviewers: checkout read-only, network denied" needs one more sentence each

- Network: a wrapped reviewer must reach the model API (through srt's proxy) and the coordination service (127.0.0.2 alias on srt's allowlist, the broker's path; unix sockets are blocked by srt's seccomp by default). "Network denied" should read "allowlist = model API host plus the coordination alias, nothing else."
- Filesystem: srt's model is reads deny-then-allow, writes allow-only, and "an empty allow list means no write access," so a read-only checkout is expressible. Two caveats: srt always grants `/tmp/claude` and a few dev/log paths (`sandbox-utils.js:353-365`) and sets `TMPDIR=/tmp/claude`; and a read-only `.git` breaks `git status`/`git diff` (index lock), while the review recipe `git log A..B --not origin/base -p` is fine. Either say reviewers only get the recipe and the evidence pack, or give them a writable `.git` copy.

### 4. The doc revises the companion docs; say which decisions

The header says the reviewer-migration docs are built on "and not changed." In practice this doc revises: engine-and-hosts.md gate I (pi plugin drives the engine as a subprocess) in favor of pi in pi; pi-agent-stack-design.md's bash-only srt posture and "srt singleton stays single-owner per process" (`:14-17`, `:209-221`) in favor of whole-process wrap for children; the exec-seam upstream request (engine-and-hosts.md:208-214) from "root cause" to "optional." That's fine, but the doc should list the deltas so the companion docs can be annotated instead of silently contradicted. Also: the "hermeticity contract" is defined only in engine-and-hosts.md:74-86 and is engine-enforced (hosts may narrow, never widen); the doc's phrasing under "Patterns questioned" reads as if the engine had it as a consumer-facing feature.

### 5. The eval loop has no ground-truth source in v0

The doc leans hard on "the eval suite decides, config enables," "an ad-hoc lens may block only when it has a replay corpus or the human promotes it," clean-diff controls, and a useful-ratio target. But posting, the thumbs sweep, and thread reconciliation are all deferred, and `/review` renders findings in-session. So where do labels come from? Without an in-session thumbs or "resolved/dismissed" capture per finding, the replay corpus is diffs plus model output with no human signal, and no ad-hoc lens can ever earn promotion. Two smaller points: the actions eval already has `cleanFalseBlock` over `category === "clean"` corpus cases (`eval/metrics.ts:170-188`), so "clean-diff controls" is reuse, not new; and the rule "an official run uses a pinned roster that has a replay corpus and is the only kind CI may post" has no source in the actions repo (README, review.md, eval/README, lib were grepped), so either cite where it lives or mark it as this doc's proposal.

### 6. Observation masking and the byte-stable prefix pull against each other

The doc adopts both "children mask old bulk tool results (keep the recent tail verbatim)" and "append-only conversation, byte-stable up to the last breakpoint, cache-hit rate as a first-class metric." A sliding-window mask (mask everything older than the last N turns, re-evaluated per turn) rewrites the prefix at a moving point every turn, so each call re-writes roughly N turns of context at 1.25x instead of reading them at 0.1x. The JetBrains number (52% cheaper) was measured without a caching-aware baseline. Specify the cadence: mask in batches at fixed occupancy steps (e.g. every 25K tokens, mask everything older than the last K turns as of that step and leave it), so the prefix stays stable between steps. Same section: `session_before_compact` cancels pi's compaction in children, but there's no stated fallback if a single tool result overflows the window before the executor's reseed fires (an overflow should be a reseed, not a failed call).

### 7. The provenance gate is diff-review specific; plan and refine lenses mostly report omissions

"The provenance gate makes a finding anchorable to a real changed line before it may block" is right for code diffs. reviewer_refine, reviewer_plan and reviewer_contract's most valuable blocking findings are things *missing* from the draft (an unhandled requirement, a task with no acceptance criterion), which anchor to nothing changed. egg's schema has `slice_level` anchors for this. State that slice-level anchors bypass the line-provenance gate for non-diff artifacts, or the "one plane for every reviewer" claim quietly makes plan reviewers advisory-only.

### 8. Two journals, and spend enforcement is in the wrong process

- "The run log ... recording every model call, tool call, clock read" duplicates the children's own session JSONL files, which the doc already puts in the run dir. Say which is authoritative for what: the run log records spawn/exit/decision/protocol events and *references* child session files; child sessions carry model and tool calls. Otherwise the replay reducer has two sources of truth.
- "Per-run and per-role ceilings are checked before each call with at most one call of overshoot": the executor doesn't sit in front of a child's model calls (the child pi calls the API itself). One-call overshoot requires the check inside the child (swarm-client on `agent_start`/`turn_start` with `ctx.abort()`), the executor can only kill after the fact from RPC usage events. Same for two of the four #3692 instruments (tools count and tool_choice per call, endpoint and build attribution): those need `before_provider_request`/`after_provider_response` in the child, not "the executor sees every child call."

### 9. Name v0 and cut it

The suite is seven components plus a CLI with six subcommands, an MCP server mode, attach/steer, a fleet widget, a replay runner, guarantee classes as schema, on-the-fly authoring in a quickjs interpreter, and three predefined swarms. The build order sequences it but there is no "v0 is done when X" with an acceptance test, and the doc's own second-system mitigation ("two real consumers before each piece") argues against several of these existing before the first swarm runs. A candidate: v0 = spawner plus context discipline plus `/review` on the review plane over a local diff, with the coordination service and BRC-lite as v0.5. Explicitly later: MCP server mode, A2A cards, attach/fork, the fleet widget beyond a status line, quickjs (parent-authored scripts reviewed by the human can run in the worker plus vm pattern until a third party authors one).

### 10. Smaller design notes

- pi-permission-system in children: with whole-process srt, a fixed tool allowlist, the broker and gh shim, and no interactive judge, what does pi-permission-system add inside a child? Its bash-policy value (deny `git push`, env dumpers) is mostly covered by the broker and denyRead. It's a 20 MB grammar dependency shipping majors 24 to 26 in two weeks. Worth a "patterns questioned" entry; keep it in the parent regardless.
- The per-agent policy resolution the doc cites ("it resolves policy per agent name") works via `permission:` frontmatter on agent files and an `<active_agent>` system-prompt tag, and native ask-forwarding is only for @gotgenes/pi-subagents; other child runners get asks auto-denied. Fine for "children run fully resolved," but the phrase oversells it.
- Warm-child lifecycle: each idle child is a node process (roughly 100 to 200 MB); with concurrency across slices that's the practical cap on "idles for free." Also state what "reseed at threshold" does to a warm RPC child (kill and respawn from the root, or `new_session` on the same process).
- Rule of two: "propose bundles the push already provides [a human gate] for producers" is a stretch, propose is a code gate plus review, not a human. It's still fine because producers hold two of three (untrusted input, external state change) and no credential; say that instead.
- The judge package's upstream default is `openai-codex` / `codex-auto-review`; agent-settings overrides to `anthropic/claude-sonnet-5`. The libraries report quotes the default, the stack report the override; the doc should say both.
- Deferred tool loading is Sonnet/Opus/Fable 4.5+ and gpt-5.4+, explicitly not Haiku (`docs/extensions.md:2365-2372`); tools with `promptSnippet`/`promptGuidelines` still bust the cache when activated. Matters for the "haiku for triage helpers" tiering if those helpers get lazy tools.
- The actions checkout under review is 24 commits behind origin/main; "dedup by defect identity" (#312) and "the adjudicated suppression corpus from human thumbs" (#332, #333) exist only on main. Cite main or the PRs.
- srt pins: actions pins exact `0.0.67`; agent-settings main is still `^0.0.26` and `^0.0.67` is only on the unmerged stack (#65). "Moves in step" is a plan (stacked-plan.md F/G), not a mechanism today.
- The doc says the sandbox reuse call might "force a fork ... whole-process wrap plus the executor policy override and no interactive judge." Given finding 1, that fork looks like the plan rather than the contingency; say so.

## Factual corrections (small, but the doc claims file-level accuracy)

- Salvage ref namespace is `egg/recovered/<pipeline_id>/<scope>/<short_sha>` (`orchestrator/agent_salvage.py:26,637`), not `recovered/...`.
- The memory artifact is written by `brc_ack` and `brc_nack` only (`sandbox/egg_agent_tools/handlers/brc.py:718,785`), never by propose. The concept map's ~505/~586 line refs are stale.
- Transcript provenance at push was added by #3692 (`016c25ba9`), not #3278; #3278 is the redis session-state store and the "resume decisions that all cold-started" lesson.
- #1480 appears nowhere in egg docs or commit messages; only #1481 (landed via PR #1494) is citable for the auto-commit removal.
- Code has six BRC invariants (INV-6 `ack_commit_sha` consistency, `action_guards.py:703-715`); docs list five.
- The re-review delta command in code is `git log {sha}..{proposal_commit_sha} --not origin/{base} -p` (`_render_delta.py:69-70`, #3076); `..HEAD` is the legacy form the docs still print.
- "egg measured about 0.996 root-cache hits on warm resume" is opus-only (`context-discipline.md:127`); the same doc rounds to ">90%" elsewhere, and cold reseeds hit ~0.972.
- Composer caps: task description and iteration feedback are 4000 chars, memory excerpt 2000 chars, envelope 10240 bytes (`_caps.py`); the doc mixes KB and chars.
- pi: `--mode json -p` works but `-p` is redundant with `--mode json`; the model catalog lives in `packages/ai/src/providers/data/anthropic.json`, not `models.generated.ts`.
- External paraphrases presented as quotes: "39 to 70% degradation" isn't verbatim in 2512.08296 (abstract gives the -70.0% floor); "verify peer answers rather than aggregate them" isn't in 2606.01637's abstract; 2605.24660's 93.1% vs 87.1% is adaptive-short-list vs always-five, not a decline; anthropic's 2026-01-23 post says the verification pattern "consistently works well" (not "best") and calls "problem-centric decomposition" and "sequential phases of the same work" problematic (the doc's "phase-based decomposition is counterproductive" is a fair gloss, not a quote).
- The actions README.md:43 still names a `reviewer-mapper` sub-agent that no longer exists; the doc doesn't repeat it, noting for the roster count.

## Research-report hygiene

- `research/agent-settings-pi-stack.md` and `research/pi-084-api-and-pi-subagents.md` still open with agent chatter ("I have a complete picture. Here is the report." / "I have everything I need."). Trim.
- The agent-settings report dates the restack and the two live judge denials to 2026-08-19, two days after this doc's date; the commits are dated 2026-08-13 (the PR #68 body itself carries the odd date). Worth a `[sic]` or a fix, since the doc claims file-level verification.
- The pi report treats `message_start {display: false}` / `message_end {displayContent}` as upstream 0.84.1 API; those come from the local display-filter patch. Harmless here (nothing in the design uses them) but flag it in the report.

## What holds and doesn't need another look

pi 0.84.1 API surface (events, RPC commands, `get_entries since`, `SourceInfo`, tool `usage` roll-up, per-message usage with cacheRead/cacheWrite, `--session`/`--fork`/`--session-dir`, `--append-system-prompt`, `--tools`, `parseFrontmatter`, `RpcClient`, `fauxProvider`, bundled typebox/yaml/proper-lockfile versions, compaction defaults, containerization doc, pi-telemetry). agent-settings stack (bash-only exec-time wrap, failClosed, either/or config with no env override, broker mechanics, gh verb policy, url-gate, reusable `.mjs` libs with no pi imports, delivery and installer, probe test pattern, merge order). egg (reseed formula and the 400k to 800k raise, `[1m]` bug, compute_verdict unwired, stale orchestrator README, guards, Delphi filter, evidence gatherer import assertion and cold-start roles, completeness gate and demote-only writes, Feedback Contract, converge-before-advance, write-glob ordering, finding schema, detection plane, #3692, the ~50 to 130k per-call working set, and the absence of any accuracy-vs-occupancy measurement). actions (lib module set, 22-agent roster, budgets/shed/investigation cap, provenance gate, dispatch-conformance gate and the 07-21 run 29865480728, config surface, eval metrics, #305 and #323 open). actionable-plans (`schemas/plan-contract-1.0.json`, C1 to C7 conformance bot). External: all 20 arxiv IDs, all package versions and dates, pricing and cache minimums, claude code workflow limits and versions, MCP 2026-07-28 changes, managed agents limits, sandbox versions.
