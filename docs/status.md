---
title: "ikeda: status"
status: updated 2026-12-03, after the linux results of G-0.9, G-0.10, G-0.13, G-0.14, G-0.15, and F-0.17, and the P1 tooling
---

# ikeda: status

This page says where the plan stands, in plain words. The detail lives in [problem.md](problem.md) (what ikeda must do), [design.md](design.md) (how), [plan.md](plan.md) (the phases and their tests, called gates), and the evidence files under [evidence/](evidence/F-0.1.md).

A gate is a test with a pass condition, and a gate passes only when its evidence file is committed. A finding (F-) records a fact and cannot fail. A fallback is the named plan B a gate takes when it fails.

## Where the plan is

Phase P0, the throwaway experiments (spikes) that check pi and srt (the sandbox) behave as the design assumes, before any real code is written.

Linux goes first. macos no longer holds up linux (the human's call): the macos gates run whenever the human runs `spikes/macos-p0a` on the work Mac, and macos must pass them by P9, before ikeda replaces the old setup on that machine.

Linux P0b: G-0.9 and G-0.10 passed, G-0.13, G-0.14, and G-0.15 took their fallbacks, and F-0.17 is recorded. G-0.8 (file worker), G-0.11 (TLS clients), and G-0.12 (cache redirection) are still being written up.

P1, the project skeleton, has started: the tooling, check scripts, hooks, and test layout are committed.

## Done

F-0.1, API inventory: done. Every pi and srt API the plan uses was read from source, and the gaps were folded into the design. [Evidence](evidence/F-0.1.md).

G-0.6, sandboxing each shell command: passed on linux. Parallel tool calls each get their own sandbox settings, tied to the right call. [Evidence](evidence/G-0.6.md).

G-0.7, the network proxy, linux half: passed with two changes. ikeda refuses raw IP addresses and `localhost` names itself, and broker hostnames go through srt's `network.resolve` hook. [Evidence](evidence/G-0.7.md).

G-0.9, process cleanup on linux: passed. No process a command starts survives, whether the command ends or is aborted. [Evidence](evidence/G-0.9.md).

G-0.10, IPC, other processes, and DNS on linux: passed. All of it depends on srt's seccomp helper, so its absence stops startup. [Evidence](evidence/G-0.10.md).

F-0.17, subagent startup: `--no-approve` and `--no-context-files` keep the project's `.pi/` and `AGENTS.md` out of a subagent, so spawning one never needs a prompt. The subagent proves ikeda loaded with a hidden session entry the model never sees. [Evidence](evidence/F-0.17.md).

## Fallbacks taken

G-0.15 on linux: each sandboxed command gets its own private network, so a later command cannot reach a server an earlier one started. The background tool runs a server and its client in one command instead. [Evidence](evidence/G-0.15.md).

G-0.13 on linux: letting srt search the whole home directory for secret files took 17 s per command. ikeda keeps its own list of those files instead, rebuilt at session start, at each message the human types, and every 5 minutes. A secret file created elsewhere in the home directory is readable to the sandbox until the next rebuild. [Evidence](evidence/G-0.13.md).

G-0.14 on linux: comparing the whole repository before and after each command took up to 2.1 s. The scan now checks only changed directories, with a full pass every 20 commands, run between commands. [Evidence](evidence/G-0.14.md).

## Waiting on the human

G-0.1 to G-0.5a, the macos gates (keychain, process info, process cleanup, TLS, DNS, local IPC): run `spikes/macos-p0a` on the work Mac. Not blocking linux.

G-0.7 macos half: run on the work Mac with the same spike. Not blocking linux.

`npm audit` reports 8 advisories in the pinned pi and srt dependencies (cross-spawn, minimatch, zod with no fix yet, @stablelib). Only a pin bump fixes them, and pins are the human's, so `npm run check:all` fails today.

gitleaks is not installed on this machine, so `npm run check:all` cannot pass here until the human installs it.

cargo and go are not installed on the linux machine, so their checks (the G-0.7 go client, the cargo and go parts of G-0.11 and G-0.12) are not run. Installing them is the human's step.

## Decisions so far

By the human, 2026-12-02: the requirements in problem.md, the answers recorded in design.md "Decisions" (one package on main, agent config edits always prompt, no lane for default-branch pushes, Go on macos unsupported in v0), and that macos does not block linux.

By the orchestrator, 2026-12-02, each resting on evidence:

- The sandbox wrap happens in the bash tool's `operations.exec`, because pi's spawn hook cannot wait for srt ([G-0.6](evidence/G-0.6.md)).
- Every wrap passes the full allow and deny lists, and srt's cleanup is called exactly once for each wrap that counted, because a second call can lift another running command's deny ([G-0.6](evidence/G-0.6.md) review, [G-0.9](evidence/G-0.9.md)).
- srt's default writable extras (`/tmp/claude`, `~/.npm/_logs`, `~/.claude/debug`, a `/tmp/claude-http-*.sock`) are denied or removed ([G-0.6](evidence/G-0.6.md), [F-0.1](evidence/F-0.1.md)).
- ikeda overrides all eight built-in tools (read, write, edit, grep, find, ls, bash, powershell), since pi cannot unregister them, and another extension claiming one of those names closes the session ([F-0.1](evidence/F-0.1.md)).
- ikeda always gives srt a domain list, so linux always gets a private network, and a missing srt seccomp helper (which blocks unix sockets) stops startup ([F-0.1](evidence/F-0.1.md)).
- The ask callback refuses IP addresses and `localhost` names, the launcher strips the `HTTP_PROXY` family from pi's environment, brokers use srt's `network.resolve` and serve TLS, and the sandbox sets `NODE_USE_ENV_PROXY=1` ([G-0.7](evidence/G-0.7.md)).
- F-0.16, open to the human's revision: the judge takes the human's typed text from pi's documented `input` event, pastes inside it are caught by heuristics (fenced blocks, quoted lines, blocks over 40 lines), and subagents get the typed text from the root ([F-0.1](evidence/F-0.1.md)).
- The repo targets node 22.19 or later rather than node 24: the human's machine has 22.23, and pi 1.7.0 needs 22.19 or later.
- ikeda never gives srt a home-wide file pattern, builds its own list of secret files in the background, and the launcher refuses a changed `HOME` ([G-0.13](evidence/G-0.13.md)).
- ikeda does not ask srt to block not-yet-existing files such as `.envrc` in the working tree, because srt does that with empty placeholder files a `git add -A` would pick up. The scan catches them instead, so the first dogfood day moves after the scan is built (P3a) ([G-0.13](evidence/G-0.13.md) review).
- The scan's full pass runs between commands, not during one ([G-0.14](evidence/G-0.14.md)).
- srt keeps its TLS signing key in pi's temp directory, so ikeda gives pi a private temp directory and hides it from the sandbox. Node's proxy switch is set on macos too, since srt does not set it there (macos spike kit).
- typebox is the `typebox` package 1.3.27, the one pi uses, and install scripts are off in `.npmrc`.

## Open questions for the human

macos keychain: srt cannot add sandbox rules on macos and its own profile allows the keychain, so G-0.1 cannot pass as written. Options: edit the profile srt generates, wrap srt in a second macos sandbox, or ask srt upstream for a change. Blocks macos only.

macos loopback: on macos, letting a command open local ports (`allowLocalBinding`) also lets it reach every service on the machine's loopback, unlike linux. Default until decided: off on macos, so test suites that open local ports fail there. Blocks macos only.

F-0.16, pasted text: pi merges a paste into the typed message, so a paste the heuristics miss counts as the human's own words. The orchestrator chose to accept that (above). The alternative is requiring an explicit `/ikeda grant` before anything leaves the machine.

Not yet decided by anyone: srt's ask callback is not told which command opened a connection, so when commands run in parallel the first request to a new host cannot be pinned to one tool call ([F-0.1](evidence/F-0.1.md)). P5 must pick an answer.

## For the human after the build

These wait until the build is done, as the human asked on 2026-12-03.

Dev servers in the browser: on linux each command has its own network namespace, so the human cannot open a server the agent started. Proposed: a host-side port forward the human asks for by port, after cutover. Alternative: accept it as a v0 limit.

Typed text and pastes (F-0.16): the orchestrator chose pi's `input` event as the source of typed text, with pastes detected only by heuristics (fenced blocks, quoted lines, blocks over 40 lines move to the untrusted section). The human may prefer to stop for a decision instead.
