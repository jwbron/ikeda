---
title: "ikeda: status"
status: updated 2026-12-02, after F-0.1, G-0.6, and the linux half of G-0.7
---

# ikeda: status

This page says where the plan stands, in plain words. The detail lives in [problem.md](problem.md) (what ikeda must do), [design.md](design.md) (how), [plan.md](plan.md) (the phases and their tests, called gates), and the evidence files under [evidence/](evidence/F-0.1.md).

A gate is a test with a pass condition, and a gate passes only when its evidence file is committed. A finding (F-) records a fact and cannot fail. A fallback is the named plan B a gate takes when it fails.

## Where the plan is

Phase P0, the throwaway experiments (spikes) that check pi and srt (the sandbox) behave as the design assumes, before any real code is written.

Linux goes first. macos no longer holds up linux (the human's call): the macos gates run whenever the human runs `spikes/macos-p0a` on the work Mac, and macos must pass them by P9, before ikeda replaces the old setup on that machine.

Linux P0b gates G-0.8 to G-0.15 and finding F-0.17 are being run now. Once they pass or take their fallbacks, linux moves to P1, the project skeleton.

## Done

F-0.1, API inventory: done. Every pi and srt API the plan uses was read from source, and the gaps were folded into the design. [Evidence](evidence/F-0.1.md).

G-0.6, sandboxing each shell command: passed on linux. Parallel tool calls each get their own sandbox settings, tied to the right call. [Evidence](evidence/G-0.6.md).

G-0.7, the network proxy, linux half: passed with two changes. ikeda refuses raw IP addresses and `localhost` names itself, and broker hostnames go through srt's `network.resolve` hook. [Evidence](evidence/G-0.7.md).

## Fallbacks taken or expected

G-0.15 on linux, expected: each sandboxed command gets its own private network, so a later command cannot reach a server an earlier one started. The background tool runs a server and its client in one command instead. Rests on [F-0.1](evidence/F-0.1.md) until G-0.15's own evidence lands.

F-0.17, no fallback needed: pi's `--no-approve` and `--no-context-files` flags keep a subagent from loading the project's `.pi/` and `AGENTS.md`, so spawning one never needs a prompt. Rests on [F-0.1](evidence/F-0.1.md) until F-0.17's own evidence lands.

## Waiting on the human

G-0.1 to G-0.5a, the macos gates (keychain, process info, process cleanup, TLS, DNS, local IPC): run `spikes/macos-p0a` on the work Mac. Not blocking linux.

G-0.7 macos half: run on the work Mac with the same spike. Not blocking linux.

G-0.7 linux go check: go is not installed on the linux machine, so the go client was never tried. Installing go is the human's step.

## Decisions so far

By the human, 2026-12-02: the requirements in problem.md, the answers recorded in design.md "Decisions" (one package on main, agent config edits always prompt, no lane for default-branch pushes, Go on macos unsupported in v0), and that macos does not block linux.

By the orchestrator, 2026-12-02, each resting on evidence:

- The sandbox wrap happens in the bash tool's `operations.exec`, because pi's spawn hook cannot wait for srt ([G-0.6](evidence/G-0.6.md)).
- Every wrap passes the full allow and deny lists, and srt's cleanup is called only for wraps that counted ([G-0.6](evidence/G-0.6.md) review).
- srt's default writable extras (`/tmp/claude`, `~/.npm/_logs`, `~/.claude/debug`, a `/tmp/claude-http-*.sock`) are denied or removed ([G-0.6](evidence/G-0.6.md), [F-0.1](evidence/F-0.1.md)).
- ikeda overrides all eight built-in tools (read, write, edit, grep, find, ls, bash, powershell), since pi cannot unregister them, and another extension claiming one of those names closes the session ([F-0.1](evidence/F-0.1.md)).
- ikeda always gives srt a domain list, so linux always gets a private network, and a missing srt seccomp helper (which blocks unix sockets) stops startup ([F-0.1](evidence/F-0.1.md)).
- The ask callback refuses IP addresses and `localhost` names, the launcher strips the `HTTP_PROXY` family from pi's environment, brokers use srt's `network.resolve` and serve TLS, and the sandbox sets `NODE_USE_ENV_PROXY=1` ([G-0.7](evidence/G-0.7.md)).
- F-0.16, open to the human's revision: the judge takes the human's typed text from pi's documented `input` event, pastes inside it are caught by heuristics (fenced blocks, quoted lines, blocks over 40 lines), and subagents get the typed text from the root ([F-0.1](evidence/F-0.1.md)).
- The repo targets node 22.19 or later rather than node 24: the human's machine has 22.23, and pi 1.7.0 needs 22.19 or later.

## Open questions for the human

macos keychain: srt cannot add sandbox rules on macos and its own profile allows the keychain, so G-0.1 cannot pass as written. Options: edit the profile srt generates, wrap srt in a second macos sandbox, or ask srt upstream for a change. Blocks macos only.

macos loopback: on macos, letting a command open local ports (`allowLocalBinding`) also lets it reach every service on the machine's loopback, unlike linux. Default until decided: off on macos, so test suites that open local ports fail there. Blocks macos only.

F-0.16, pasted text: pi merges a paste into the typed message, so a paste the heuristics miss counts as the human's own words. The orchestrator chose to accept that (above). The alternative is requiring an explicit `/ikeda grant` before anything leaves the machine.

Not yet decided by anyone: srt's ask callback is not told which command opened a connection, so when commands run in parallel the first request to a new host cannot be pinned to one tool call ([F-0.1](evidence/F-0.1.md)). P5 must pick an answer.
