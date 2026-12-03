---
title: "ikeda: status"
status: updated 2026-12-03, after P0 on linux, P1, P2a on linux, P2b on linux, and the fixes from the P2b real pi test, with P2c in progress
---

# ikeda: status

This page says where the plan stands, in plain words. The detail lives in [problem.md](problem.md) (what ikeda must do), [design.md](design.md) (how), [plan.md](plan.md) (the phases and their tests, called gates), and the evidence files under [evidence/](evidence/F-0.1.md). Every place the build departs from the plan or design, everything built that the plan does not call for, and everything deferred is listed in [ledger.md](ledger.md), with its effect on security and who decided it.

A gate is a test with a pass condition, and a gate passes only when its evidence file is committed. A finding (F-) records a fact and cannot fail. A fallback is the named plan B a gate takes when it fails.

## Where the plan is

P0, the throwaway experiments (spikes) that check pi and srt (the sandbox) behave as the design assumes, is complete on linux. P1, the project skeleton and test tooling, is complete. P2a, every shell command inside srt, passed its gate on linux. P2b, the file tools (read, write, edit, grep, find, ls) inside a worker in srt, passed its gate on linux, so no tool ikeda owns runs outside the sandbox now. A test with the real pi then found two bugs, and both are fixed: the first shell command of a turn could read a secret file created since the previous turn, and in print mode a stop signal could leave pi running with the sandbox torn down.

P2c is in progress: the check that ikeda owns every built-in tool name, the modes, the channel brokers will use, and the service that holds state for a tree of sessions.

Linux goes first. macos does not hold up linux (the human's call): the macos gates run whenever the human runs `spikes/macos-p0a` on the work Mac, and macos must pass them by P9, before ikeda replaces the old setup on that machine.

## Done

F-0.1, API inventory: done. Every pi and srt API the plan uses was read from source, and the gaps were folded into the design. [Evidence](evidence/F-0.1.md).

G-0.6, sandboxing each shell command: passed on linux. Parallel tool calls each get their own sandbox settings, tied to the right call. [Evidence](evidence/G-0.6.md).

G-0.7, the network proxy, linux half: passed with two changes. ikeda refuses raw IP addresses and `localhost` names itself, and broker hostnames go through srt's `network.resolve` hook. [Evidence](evidence/G-0.7.md).

G-0.8, the file worker: passed on linux. Results match pi's own tools, no symlink swap got out in tens of thousands of tries, and a 10 KB read takes about 1 ms. The worker now opens files relative to a checked parent folder, because the plan's original order let a new file land outside the project. [Evidence](evidence/G-0.8.md).

G-0.9, process cleanup on linux: passed. No process a command starts survives, whether the command ends or is aborted. [Evidence](evidence/G-0.9.md).

G-0.10, IPC, other processes, and DNS on linux: passed. All of it depends on srt's seccomp helper, so its absence stops startup. [Evidence](evidence/G-0.10.md).

G-0.11, TLS clients on linux: passed for curl, git, node, npm, pnpm, python, pip, and uv. Python code that hands `certifi.where()` straight to the TLS library cannot reach the network inside the sandbox, and is unsupported. [Evidence](evidence/G-0.11.md).

G-0.12, cache redirection on linux: passed once pnpm got two more settings (its store location and a per-session runtime folder). go and cargo were checked in P2a and write nothing to the home directory. [Evidence](evidence/G-0.12.md).

F-0.17, subagent startup: `--no-approve` and `--no-context-files` keep the project's `.pi/` and `AGENTS.md` out of a subagent, so spawning one never needs a prompt. The subagent proves ikeda loaded with a hidden session entry the model never sees. [Evidence](evidence/F-0.17.md).

P1, skeleton: the launcher, policy files, session states, audit log, extension skeleton, check scripts, git hooks, and test layers are committed.

G-2a.1, bash in the sandbox: passed on linux. Every `bash` call and `!` command runs inside srt, writes outside the project fail, credential files are unreadable, the environment holds only allowed names, npm, go, and cargo builds work, and a broken sandbox closes the session. A real pi run through the launcher confirmed it. Independent reviews found 22 problems, all fixed, most of them tightenings now in the design. [Evidence](evidence/G-2a.1.md), [real pi test](evidence/P2a-real-pi.md).

G-2b.1, file tools in the sandbox: passed on linux with deviations. The six file tools run in a worker inside srt with pi's own results, every one of 66,800 scripted symlink swaps was refused, a 10,000-run random soak found no escape, a `.env` created mid-session is refused by every tool, and a crashed or hung worker restarts once and then closes the session. A correctness review found six problems, all fixed. A real pi run through the launcher then found the two bugs named above, both fixed in ebd3f1e. [Evidence](evidence/G-2b.1.md), [real pi test](evidence/P2b-real-pi.md).

## Fallbacks taken

G-0.15 on linux: each sandboxed command gets its own private network, so a later command cannot reach a server an earlier one started. The background tool runs a server and its client in one command instead. [Evidence](evidence/G-0.15.md).

G-0.13 on linux: letting srt search the whole home directory for secret files took 17 s per command. ikeda keeps its own list of those files instead, rebuilt at session start, at each message the human types, and every 5 minutes. Each turn's first command and every file tool wait for that turn's rebuild, so a secret file created elsewhere in the home directory is readable only until the turn begins, or for up to 5 minutes when it is created during a turn. A rebuild that fails or takes over 60 s closes the session. [Evidence](evidence/G-0.13.md), [real pi test](evidence/P2b-real-pi.md).

G-0.14 on linux: comparing the whole repository before and after each command took up to 2.1 s. The scan now checks only changed directories, with a full pass every 20 commands, run between commands. [Evidence](evidence/G-0.14.md).

## Heads-up for the human

Relative PATH entries now stop startup. If pi's `PATH` holds `.` or an empty entry (a stray `::` or a trailing `:`), the session closes at start with a message naming the entry, because a file the agent writes in the project could then run on the host. Fix `PATH` and start again.

Until P3a, git commands that change `.git/config` (`git push -u`, `git checkout --track`, `git remote add`, submodule setup) fail inside the sandbox. Run them from your own terminal for now.

Until P5, the sandbox reaches only the package registries and git hosts in the policy, and only to read. Other hosts are refused.

pi itself no longer runs in the project folder: each session runs from its own empty folder under `~/.ikeda-sandbox/anchor`, so srt leaves no placeholder files in the project. `/export` with no path writes there, and the file moves into the project when pi exits.

Until P3a, a policy `denyWrite` entry on a path that does not exist yet does not stop bash. The file tools refuse it, but a shell command can create the path, because srt would otherwise leave an empty placeholder file in the project for the whole session. P3a's scan reverts such a file after the command. A deny on a path that already exists holds for bash too. This is a loosening against P2a ([ledger](ledger.md) L-061).

grep and find need `rg` and `fd` (or `fdfind`) on pi's `PATH`. pi cannot download them inside the sandbox, so without them grep and find fail with pi's "not available" message.

An edit no longer shows its diff preview while the call is pending, because pi would read the file outside the sandbox to draw it. The diff still shows in the result.

ikeda now handles SIGINT, SIGTERM, and SIGHUP whenever pi does not, so a signal to a print or rpc pi resets the sandbox and cleans up before pi exits. One side effect is open ([ledger](ledger.md) L-081): `kill -INT` sent to an interactive pi is now ignored, where plain pi would have died without cleanup. Ctrl-C in the terminal and SIGTERM work as before.

The long-`HOME` failure found by the P2a real pi test is fixed: pi's private temp folder now lives under `/var/tmp/ikeda-<uid>`, and leftover temp folders from earlier runs are removed at startup.

## Waiting on the human

G-0.1 to G-0.5a, the macos gates (keychain, process info, process cleanup, TLS, DNS, local IPC): run `spikes/macos-p0a` on the work Mac. Not blocking linux.

The macos halves of G-0.7, G-0.12, G-0.13, and G-0.15: run on the work Mac with the same spike. Not blocking linux.

Independent agent security reviews of two commits are owed: the P2a follow-up (45cb47a) and P2b (11e3209). Reviewer agents stalled on permission prompts while the machine was unattended, so the orchestrator reviewed both directly ([ledger](ledger.md) L-058 and L-075).

About 240 orphaned srt socat processes from killed spike runs on 2026-12-02 are still running (sockets /tmp/claude-http-*.sock, reparented to the systemd user manager). They were left alone for the human to remove.

## Decisions so far

By the human, 2026-12-02: the requirements in problem.md, the answers recorded in design.md "Decisions" (one package on main, agent config edits always prompt, no lane for default-branch pushes, Go on macos unsupported in v0), and that macos does not block linux. On 2026-12-03 the human approved six `npm audit` advisories in the pinned pi and srt dependencies as exceptions in `audit-exceptions.json`, each expiring with its pins, and `npm run check:all` checks against that list.

By the orchestrator, 2026-12-02 and 2026-12-03, each resting on evidence:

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
- srt keeps its TLS signing key in pi's temp directory, so ikeda gives pi a private temp directory, hides it from the sandbox, and removes keys killed runs left behind. Node's proxy switch is set on macos too, since srt does not set it there (macos spike kit, [G-0.11](evidence/G-0.11.md) review).
- typebox is the `typebox` package 1.3.27, the one pi uses, and install scripts are off in `.npmrc`.
- The file worker opens files relative to a checked parent folder, never blocks on a special file such as a FIFO, and grep and find refuse secret file names even when named directly ([G-0.8](evidence/G-0.8.md) review).
- Python code that passes `certifi.where()` directly as its certificate file is unsupported inside the sandbox ([G-0.11](evidence/G-0.11.md)).
- Each session gets its own runtime folder, pnpm's store is set by `pnpm_config_store_dir`, and tool data that would go to `~/.local/share` goes under ikeda's sandbox folder ([G-0.11](evidence/G-0.11.md), [G-0.12](evidence/G-0.12.md)).
- From the P2a reviews ([G-2a.1](evidence/G-2a.1.md)): a relative `PATH` entry stops startup, each session runs from its own anchor folder, pi's whole agent folder is hidden from the sandbox, toolchain caches stay shared between sessions with their settings files locked, widening never opens a protected path, `.git/config` is read-only until P3a, and a process that cannot be killed closes the session and keeps srt's count held.
- From P2b ([G-2b.1](evidence/G-2b.1.md)): tool calls run in a separate thread so a long edit never looks like a hung worker, the worker holds srt's count for the whole session, so absent write denies reach srt only inside git folders (the loosening above, until P3a), the worker's own deny list is refreshed whenever the secret-file index is rebuilt, grep and find are rewritten from pi's code with denied files skipped and a notice, and the macos worker waits for P3b.
- From the P2b real pi test ([P2b-real-pi](evidence/P2b-real-pi.md)): each turn's first command and every file tool wait for the turn's index rebuild, a failed or slow rebuild closes the session, ikeda removes srt's own signal listener and owns the stop signals when pi has none, and a check once a second closes the session if srt was reset behind ikeda's back.

## Open questions for the human

macos keychain: srt cannot add sandbox rules on macos and its own profile allows the keychain, so G-0.1 cannot pass as written. Options: edit the profile srt generates, wrap srt in a second macos sandbox, or ask srt upstream for a change. Blocks macos only.

macos loopback: on macos, letting a command open local ports (`allowLocalBinding`) also lets it reach every service on the machine's loopback, unlike linux. Default until decided: off on macos, so test suites that open local ports fail there. Blocks macos only.

F-0.16, pasted text: pi merges a paste into the typed message, so a paste the heuristics miss counts as the human's own words. The orchestrator chose to accept that (above). The alternative is requiring an explicit `/ikeda grant` before anything leaves the machine.

Not yet decided by anyone: srt's ask callback is not told which command opened a connection, so when commands run in parallel the first request to a new host cannot be pinned to one tool call ([F-0.1](evidence/F-0.1.md)). P5 must pick an answer.

## For the human after the build

These wait until the build is done, as the human asked on 2026-12-03.

Dev servers in the browser: on linux each command has its own network namespace, so the human cannot open a server the agent started. Proposed: a host-side port forward the human asks for by port, after cutover. Alternative: accept it as a v0 limit.

Typed text and pastes (F-0.16): the orchestrator chose pi's `input` event as the source of typed text, with pastes detected only by heuristics (fenced blocks, quoted lines, blocks over 40 lines move to the untrusted section). The human may prefer to stop for a decision instead.
