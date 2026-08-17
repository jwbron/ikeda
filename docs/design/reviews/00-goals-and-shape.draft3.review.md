---
title: "review of 00-goals-and-shape.md (draft 3), second look"
status: review notes, 2026-08-17; follows reviews/00-goals-and-shape.draft2.review.md
---

# Second look, draft 3

## Outcome

Draft 3 applies every item from the draft 2 review and the applied text is accurate: whole-process wrap for children with the exec-seam patch dropped, the model lane as an eleventh call, reviewer network and filesystem policy spelled out (srt's deny-then-allow reads, allow-only writes, `/tmp/claude`, `GIT_INDEX_FILE` into scratch), masking in 25K-token batches with overflow as reseed, slice-level anchors bypassing the line-provenance gate, three in-band ground-truth sources, two journals with distinct jobs, spend and instruments at the process that sees the calls, a v0 with an acceptance test and staged v0.5/v1/later, pi-permission-system parent-only, the "official run" rule labeled as this doc's proposal, and the four companion-doc deltas listed. The eleven calls count matches. The factual corrections landed (memory artifact writers, `egg/recovered/` refs, #1481 via #1494, INV-6, the `..<proposal_sha>` recipe, opus-only 0.996 and 0.972 cold, 4000/4000/2000 chars in a 10240-byte envelope, the paraphrase labels), and the three research reports carry review notes (the 2026-08-19 date, the concept-map corrections, the display-filter patch note).

The mechanics the new text depends on exist: `srt --settings <file> <command>` (srt readme, "Specify custom settings file"); pi's `PI_CODING_AGENT_DIR` (`docs/environment-variables.md:76`), `--no-extensions`/`-ne` with explicit `-e` paths still honored (`src/cli/args.ts:154,280`), `--no-skills`, `--session-dir`; and models.json's "Overriding Built-in Providers" (`docs/models.md:300-335`): `providers.anthropic.baseUrl` routes every built-in anthropic model through a proxy while keeping the catalog, with `apiKey` overridable.

## Two new gaps

### 1. Say how a child gets an isolated pi config, or every child inherits the user-global stack

A child launched with the default `~/.pi/agent` loads the user's packages: the agent-settings sandbox extension (which will call `SandboxManager.initialize()` inside the srt-wrapped child, so bwrap-in-bwrap, and with `failClosed: true` block every bash call), pi-subagents, pi-permission-system (asks auto-denied for non-pi-subagents children), pi-web-access, and so on. Draft 3 says "children do not load the agent-settings sandbox extension at all" but not how. The launcher needs, per child: `PI_CODING_AGENT_DIR=<run>/agent/<role>` containing a `settings.json` with no packages, a `models.json` with `providers.anthropic.baseUrl` set to the model lane on the coordination alias and `apiKey` set to the per-child token, no `auth.json`; then `pi --mode rpc -ne -e <swarm-client> --no-skills --session-dir <run>/sessions/<role> ...` inside `srt --settings <run>/srt/<role>.json`. That also makes the acceptance test's "`~/.pi/agent/auth.json` unreadable" stronger than stated: the child's agent dir doesn't contain one, and denyRead covers the real path. Worth adding to swarm-sandbox's launcher description and to the v0 acceptance test (probe: the child's loaded extension list is exactly swarm-client).

Note the srt CLI per child starts its own proxy pair and socat bridge, so N children means N proxy sets and N alias ports to allowlist; the draft's alternative (the parent extension's singleton `wrapWithSandbox(childCommand, customConfig)`) shares one proxy set and is worth trying first in the spike.

### 2. The model lane is on v0's critical path with four unverified prerequisites

The lane is a streaming reverse proxy (SSE passthrough) plus usage parsing, pricing, and ceilings. Before v0 commits to it, the spawner spike should confirm: (a) pi-ai's anthropic provider accepts an `http://127.0.0.2:<port>` `baseUrl` and the per-child token as `apiKey`, and the request leaves through srt's proxy to the alias; (b) streaming and `cache_read_input_tokens` survive the hop unchanged (the whole cache layout depends on the lane not touching the body); (c) which credential the lane injects. If `~/.pi/agent/auth.json` holds an OAuth token from `pi login` rather than an API key, the upstream request shape differs (bearer auth plus the headers pi-ai adds for that path), which is not verified here; an API key for the lane is the simple case. (d) per-call instruments (tools count, `tool_choice`) come from the request body the lane forwards, so the lane must read bodies, not just pipe them. If (a) or (b) fails, v0 falls back to the declared-degradation route the doc already lists (key inside the child, egress allowlisted to the API host only) and the lane moves to v0.5; the doc should say that ordering so v0 isn't blocked on the lane.

## Nits

- "swarm-sandbox: ... `srt pi --mode rpc ...` with the executor's policy path" reads as if srt took the policy positionally; it's `srt --settings <path> pi ...`.
- The launcher description says children reach both brokers "through the alias on srt's proxy allowlist"; the model lane's `baseUrl` is plain http on that alias, so also state that srt's proxy allowlist entry is `127.0.0.2:<port>` per lane (srt supports `:port` suffixes) rather than the bare host, or the child can reach any lane's port.
- v0 lists "swarm-pi's `/review` and a status line" and later "the fleet widget beyond a status line"; fine, but the status line's contents (per-role cost, cache-hit rate) come from the lane, so the status line depends on gap 2 as well.
