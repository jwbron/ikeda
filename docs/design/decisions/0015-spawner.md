---
title: "0015: spawner, owned versus pi-subagents versus pi-extensible-workflows"
status: accepted
date: 2026-08-18
call: "Spawner"
---

# 0015: spawner, owned versus pi-subagents versus pi-extensible-workflows

## Context

A thin owned spawner is a few hundred lines launching `pi --mode rpc` or `--mode json` inside srt with executor-supplied policy; pi-subagents 0.50.0 overlaps heavily but is single-maintainer with 112 releases since january; pi-extensible-workflows 5.5.0 has deterministic jobs with approval pauses (`../goals-and-shape.md`, "Open calls", "Spawner"). srt plus the broker stay ikeda's either way.

## Options

- Owned spawner, per-child srt CLI (chosen; `../sandbox-and-brokers.md`'s default): `srt --settings <run>/srt/<role>.json <pi> ...` once per child, N children means N proxy sets and N settings files, no srt state in the parent.
- Owned spawner, shared proxy: the parent process initializes srt's `SandboxManager` once and wraps each child with `wrapWithSandboxArgv(command, binShell?, customConfig?, abortSignal?, cwd?)` (srt 0.0.67 `dist/sandbox/sandbox-manager.d.ts:40`), passing the child's rendered policy as `customConfig`, so one proxy set serves every child; the spike measures this against the per-child CLI. It carries a singleton-ownership question: srt's manager is one per process, and the agent-settings sandbox extension claims it under `SANDBOX_CLAIM_KEY` when it is loaded in the same parent, so ikeda-pi must either reuse that extension's initialized manager (whose config is the parent's bash policy, not a child policy) through its accessor, or refuse to spawn when both are loaded, or the two must agree on an owner; the record that closes this decision names the owner.
- pi-subagents as the spawner, with ikeda's launcher underneath.
- pi-extensible-workflows as the spawner.

## Decision

An owned launcher with the per-child srt CLI as the default; the human decided on 2026-08-18. S-9 still measures the shared-proxy `wrapWithSandboxArgv` variant against the per-child CLI as an implementation measurement (proxy count, startup time, the singleton-ownership question), not as a reopening of the call; pi-subagents and pi-extensible-workflows are not the spawner. pi-subagents' agent frontmatter, `MEMORY.md`, and handoff-manifest conventions stay compatible so roles are portable (`../roles-and-swarms.md`, the mapping table).

## Consequences

- ikeda-core's spawn contract calls ikeda-sandbox's launcher directly; the launcher runs `srt --settings <run>/srt/<role>.json <pi> ...` once per child. If S-9 shows the shared-proxy variant is materially cheaper, the launcher may adopt it behind the same interface, and the record of that measurement names the srt singleton's owner; the choice of an owned launcher does not change.
- Not chosen, for the record: pi-subagents would have had ikeda-core drive its in-process RPC (`subagents:rpc:v1:*`) with the launcher as a `PI_SUBAGENT_PI_BINARY`-style hook, and its isolation would not have counted as a security boundary; pi-extensible-workflows would have made replay depend on its persistence exports.
- Plan tasks that depend on it: v0's spawner slice starts after S-9's measurement lands; the context-discipline slice (pure functions) and the review-plane stages do not wait.

## Evidence

The human's decision of 2026-08-18; `../../research/pi-084-api-and-pi-subagents.md`, section 8; S-9's measurement record when it lands. From `../reviews/founding-docs.review.md` ("Sandbox and lanes"), verified against srt 0.0.67 and relevant to the two owned routes: `wrapWithSandbox(command, binShell?, customConfig?, abortSignal?)` and `wrapWithSandboxArgv(...)` (`dist/sandbox/sandbox-manager.d.ts:39-40`) merge a per-exec `customConfig` over the initialized config (`dist/sandbox/sandbox-manager.js:1041,1107-1110`), which makes the shared route able to carry per-child network and filesystem policy; the CLI route's `-s, --settings <path>` (`dist/cli.js:114`) treats a settings file that fails to load as a hard error (`:130-134`); unix sockets are blocked by default with `allowUnixSockets` macos-only and `allowAllUnixSockets` on both (`dist/sandbox/sandbox-config.js:576-583`); `filesystem.allowRead` re-allows paths inside a `denyRead` region (readme:119,333; `dist/sandbox/linux-sandbox-utils.js:631-663`), which the run dir boundary uses; `getDefaultWritePaths` still grants `/tmp/claude` (`dist/sandbox/sandbox-utils.js:362`) and `TMPDIR` is set from `CLAUDE_CODE_TMPDIR` first (`:406-411`), so the launcher can give each child a private temp dir under either route; a linux violation monitor exists in code (`dist/sandbox/linux-violation-monitor.js`, wired at `sandbox-manager.js:1190`) though the readme still says none; `HTTP_PROXY` may carry `srt:<token>@` proxy auth (`sandbox-utils.js:395-398`) and `NO_PROXY` has no `127.0.0.0/8` (`:430-438`), so alias lanes are reachable under both routes; and `:port` suffixes in `allowedDomains` are rejected at config load (`dist/sandbox/sandbox-config.js:12-14,566-568`), so neither route fences lane ports and the lanes' token checks do. Still unverified: macos seatbelt whole-process wrap; anything specific to 0.0.73.
