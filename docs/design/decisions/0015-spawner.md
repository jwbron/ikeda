---
title: "0015: spawner, owned versus pi-subagents versus pi-extensible-workflows"
status: open
date: 2026-08-17
call: "Spawner"
---

# 0015: spawner, owned versus pi-subagents versus pi-extensible-workflows

## Context

A thin owned spawner is a few hundred lines launching `pi --mode rpc` or `--mode json` inside srt with executor-supplied policy; pi-subagents 0.50.0 overlaps heavily but is single-maintainer with 112 releases since january; pi-extensible-workflows 5.5.0 has deterministic jobs with approval pauses (`../goals-and-shape.md`, "Open calls", "Spawner"). srt plus the broker stay ikeda's either way.

## Options

- Owned spawner, per-child srt CLI (the plan's working assumption and `../sandbox-and-brokers.md`'s default): `srt --settings <run>/srt/<role>.json <pi> ...` once per child, N children means N proxy sets and N settings files, no srt state in the parent.
- Owned spawner, shared proxy: the parent process initializes srt's `SandboxManager` once and wraps each child with `wrapWithSandboxArgv(command, binShell?, customConfig?, abortSignal?, cwd?)` (srt 0.0.67 `dist/sandbox/sandbox-manager.d.ts:40`), passing the child's rendered policy as `customConfig`, so one proxy set serves every child; the spike measures this against the per-child CLI. It carries a singleton-ownership question: srt's manager is one per process, and the agent-settings sandbox extension claims it under `SANDBOX_CLAIM_KEY` when it is loaded in the same parent, so ikeda-pi must either reuse that extension's initialized manager (whose config is the parent's bash policy, not a child policy) through its accessor, or refuse to spawn when both are loaded, or the two must agree on an owner; the record that closes this decision names the owner.
- pi-subagents as the spawner, with ikeda's launcher underneath.
- pi-extensible-workflows as the spawner.

## Decision

Open; a one-day spike measures how each composes with fail-closed srt, the broker, and the executor-supplied policy override, and produces the record. Whichever loses, pi-subagents' agent frontmatter, `MEMORY.md`, and handoff-manifest conventions stay compatible so roles are portable.

## Consequences

- Owned: ikeda-core's spawn contract calls ikeda-sandbox's launcher directly. pi-subagents: ikeda-core drives pi-subagents' in-process RPC (`subagents:rpc:v1:*`) and the launcher becomes a `PI_SUBAGENT_PI_BINARY`-style hook; the context discipline still runs in ikeda-core, and the isolation pi-subagents provides is not counted as a security boundary. pi-extensible-workflows: the executor's job runner is theirs and the run log references their persistence; replay depends on their exports.
- Blocked on the call: v0's spawner slice starts after the spike; the context-discipline slice (pure functions) and the review-plane stages do not wait.

## Evidence

`../../research/pi-084-api-and-pi-subagents.md`, section 8; the spike's record when it lands. From `../reviews/founding-docs.review.md` ("Sandbox and lanes"), verified against srt 0.0.67 and relevant to the two owned routes: `wrapWithSandbox(command, binShell?, customConfig?, abortSignal?)` and `wrapWithSandboxArgv(...)` (`dist/sandbox/sandbox-manager.d.ts:39-40`) merge a per-exec `customConfig` over the initialized config (`dist/sandbox/sandbox-manager.js:1041,1107-1110`), which makes the shared route able to carry per-child network and filesystem policy; the CLI route's `-s, --settings <path>` (`dist/cli.js:114`) treats a settings file that fails to load as a hard error (`:130-134`); unix sockets are blocked by default with `allowUnixSockets` macos-only and `allowAllUnixSockets` on both (`dist/sandbox/sandbox-config.js:576-583`); `filesystem.allowRead` re-allows paths inside a `denyRead` region (readme:119,333; `dist/sandbox/linux-sandbox-utils.js:631-663`), which the run dir boundary uses; `getDefaultWritePaths` still grants `/tmp/claude` (`dist/sandbox/sandbox-utils.js:362`) and `TMPDIR` is set from `CLAUDE_CODE_TMPDIR` first (`:406-411`), so the launcher can give each child a private temp dir under either route; a linux violation monitor exists in code (`dist/sandbox/linux-violation-monitor.js`, wired at `sandbox-manager.js:1190`) though the readme still says none; `HTTP_PROXY` may carry `srt:<token>@` proxy auth (`sandbox-utils.js:395-398`) and `NO_PROXY` has no `127.0.0.0/8` (`:430-438`), so alias lanes are reachable under both routes; and `:port` suffixes in `allowedDomains` are rejected at config load (`dist/sandbox/sandbox-config.js:12-14,566-568`), so neither route fences lane ports and the lanes' token checks do. Still unverified: macos seatbelt whole-process wrap; anything specific to 0.0.73.
