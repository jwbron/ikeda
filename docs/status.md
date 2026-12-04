---
title: "ikeda: status"
status: updated 2026-12-03, after P0 on linux, P1, P2a on linux, P2b on linux, the fixes from the P2b real pi test, the first macos run on the work Mac, the P2c review, the human's macos decisions, the macos file worker, the pi 1.8.0 bump, and P3a (Unit 1 and Unit 2)
---

# ikeda: status

This page says where the plan stands, in plain words. The detail lives in [problem.md](problem.md) (what ikeda must do), [design.md](design.md) (how), [plan.md](plan.md) (the phases and their tests, called gates), and the evidence files under [evidence/](evidence/F-0.1.md). Every place the build departs from the plan or design, everything built that the plan does not call for, and everything deferred is listed in [ledger.md](ledger.md), with its effect on security and who decided it.

A gate is a test with a pass condition, and a gate passes only when its evidence file is committed. A finding (F-) records a fact and cannot fail. A fallback is the named plan B a gate takes when it fails.

## Where the plan is

P0, the throwaway experiments (spikes) that check pi and srt (the sandbox) behave as the design assumes, is complete on linux. P1, the project skeleton and test tooling, is complete. P2a, every shell command inside srt, passed its gate on linux. P2b, the file tools (read, write, edit, grep, find, ls) inside a worker in srt, passed its gate on linux, so no tool ikeda owns runs outside the sandbox now. A test with the real pi then found two bugs, and both are fixed: the first shell command of a turn could read a secret file created since the previous turn, and in print mode a stop signal could leave pi running with the sandbox torn down.

P2c is built, reviewed, and committed: the check that ikeda owns every built-in tool name, the modes, the channel brokers will use, and the service that holds state for a tree of sessions. An independent reviewer (`gpt-6.2-sol`) approved it with notes after two rounds of fixes by the builder (`claude-opus-5-5`). The review's one open note, a directory mode check that ignored the setuid, setgid, and sticky bits, is fixed ([ledger](ledger.md) L-104). On the work Mac on 2026-12-03, with pi 1.8.0 and the macos file worker, `npm run check` passed: `unit` 575 of 575 and `plugin` 68 of 68, the file-tool tests included. unverified: its gate, G-2c.1, waits for `npm run check:all` and `npm run check:pi` on linux, which also re-checks every network refusal now that the sandbox's proxy actually works.

P3a is code-complete and approved with notes by `gpt-6.2-sol`: Unit 1 (`86a69a5`: git directory detection, redirect verification, and `core.hooksPath` resolution in `src/paths/gitdirs.ts`, the `.git/config` key allowlist in `src/git/config-allow.ts`, symlink-safe host file operations in `src/scan/hostfs.ts`, and `unlinkAt`, `renameAt`, and `AT_REMOVEDIR` in `src/fs/addon/openat.c`) and Unit 2 (`src/scan/scan.ts`, `dirindex.ts`, `git-host.ts`, `node-fs.ts`, `quarantine.ts`, `walk-worker.ts`, `/ikeda restore <id>`, foreground `.git/config` unlock on the narrow profile, and session/bash integration) ([ledger](ledger.md) L-106 to L-120). On macos, `npm run check` passes (1,181 tests across `unit` and `plugin`) and `rpc` passes (35 tests). Three P2 review notes stay open ([ledger](ledger.md) L-114, L-115, and L-120). unverified: the linux `hostfs.ts` paths (`/proc/self/fd`), the linux `srt` gates (G-2c.1 and G-3a.1), and the linux dogfood days (G-2c.2 and G-3a.2) have not run on linux yet. P3a Unit 2 is uncommitted in the working tree, next to be committed before P3b.

The file worker now runs on macos too. macos has no `/proc/self/fd`, so the worker opens files relative to a checked folder through a small C addon ikeda carries, pinned by its sha256, with no new npm dependency (the human approved it). Only the arm64 build exists, and the symlink-swap tests have not run inside srt on macos yet ([ledger](ledger.md) L-065). Alongside it, deny checks on macos ignore letter case, since the Mac's disk opens `.ENV` as `.env`, a trailing slash on a path can no longer slip past a check, and the addon's folder is write-protected from every sandbox ([ledger](ledger.md) L-101 to L-103).

pi moved from 1.7.0 to 1.8.0 at the human's request. The pins and lock file say 1.8.0, 4 of the 6 accepted `npm audit` advisories are fixed in 1.8.0, and no pi API ikeda uses changed. unverified: `npm run check:pi` with 1.8.0 on linux ([ledger](ledger.md) L-090).

Linux goes first. macos does not hold up linux (the human's call): the macos gates run whenever the human runs `spikes/macos-p0a` on the work Mac, and macos must pass them by P9, before ikeda replaces the old setup on that machine. The human ran it on 2026-12-03: three gates passed, one passed only with a change to srt's generated rules, and four failed. The human decided each open point the same day (below), and two gates need a rerun.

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

## macos, first run on the work Mac (2026-12-03)

The run's full output is `spikes/macos-p0a/results-workmac-2026-12-03.md`, and each gate has its own evidence file.

G-0.5, DNS: passed. Nothing inside the sandbox could resolve a name, by eight different resolvers. [Evidence](evidence/G-0.5.md).

G-0.5a, local sockets: passed with local binding off. The sandbox could not reach Docker, ssh-agent, or a service on the Mac's own loopback. Turning local binding on opened that service. [Evidence](evidence/G-0.5a.md).

G-0.7, the network proxy, macos half: passed, 14 of 14, the same as linux. node needs `NODE_USE_ENV_PROXY=1` on macos too. [Evidence](evidence/G-0.7.md).

G-0.1, keychain: passed, but only by editing the sandbox rules srt generates. srt's own rules let a sandboxed command read a keychain item. Adding a list of keychain services to deny, and hiding `~/Library/Keychains`, stopped it while curl, node, python, and git still worked. Wrapping srt in a second macos sandbox does not work at all, because macos refuses to nest them. The human approved the edit, with the full deny list and a check at every command that the added rules are really there. [Evidence](evidence/G-0.1.md).

G-0.2, other processes' environments: failed. `ps` is blocked, but a lower-level call (`sysctl` `KERN_PROCARGS2`) read the environment of the process that runs srt, which for ikeda is pi itself. A follow-up test on the same Mac found one more rule, `(deny process-info-pidinfo)`, that blocks it. The human approved adding it with the keychain edit, and the gate needs a rerun with that rule. [Evidence](evidence/G-0.2.md).

G-0.3, cleaning up a command's processes: failed on speed. Both methods tried found and killed every process (python in 99 of 100 runs, JXA in 100 of 100), but python took 53.1 ms per command at the median and JXA 213.7 ms, against a 50 ms budget. The human raised the macos budget to 150 ms, and P3b builds a long-running JXA reaper or a fixed python one and measures it again. [Evidence](evidence/G-0.3.md).

G-0.4, TLS clients: failed for two. curl, node, npm, python, git, and uv worked. pip failed to verify certificates, most likely because the keychain rules also block macos's certificate trust service. brew failed writing a lock file in `/opt/homebrew` before it reached the network. python's requests library is not installed on that Mac, so it was not tested. The human took pip (uv covers python packages) and brew out of the macos must-pass set, so both are unsupported inside the sandbox there. python with certifi still needs a rerun. [Evidence](evidence/G-0.4.md).

G-0.15, local ports: failed with local binding off, since a command cannot open a local port at all. With binding on it works, and a later command can even reach an earlier one's server, but every service on the Mac's loopback is then reachable. A rule for one pre-chosen port works without that exposure, but not for the random ports test suites ask for. The human chose: binding stays off on macos, and the background tool uses the one-port rule, so test suites that open a random local port fail inside the sandbox on macos. [Evidence](evidence/G-0.15.md).

## Fallbacks taken

G-0.15 on linux: each sandboxed command gets its own private network, so a later command cannot reach a server an earlier one started. The background tool runs a server and its client in one command instead. [Evidence](evidence/G-0.15.md).

G-0.13 on linux: letting srt search the whole home directory for secret files took 17 s per command. ikeda keeps its own list of those files instead, rebuilt at session start, at each message the human types, and every 5 minutes. Each turn's first command and every file tool wait for that turn's rebuild, so a secret file created elsewhere in the home directory is readable only until the turn begins, or for up to 5 minutes when it is created during a turn. A rebuild that fails or takes over 60 s closes the session. [Evidence](evidence/G-0.13.md), [real pi test](evidence/P2b-real-pi.md).

G-0.14 on linux: comparing the whole repository before and after each command took up to 2.1 s. The scan now checks only changed directories, with a full pass every 20 commands, run between commands. [Evidence](evidence/G-0.14.md).

## Heads-up for the human

Relative PATH entries now stop startup. If pi's `PATH` holds `.` or an empty entry (a stray `::` or a trailing `:`), the session closes at start with a message naming the entry, because a file the agent writes in the project could then run on the host. Fix `PATH` and start again.

Foreground narrow-profile git commands can now update allowlisted keys in `.git/config` (`git push -u`, `git checkout --track`, worktrees, shallow clones, and submodules), lifting L-043 for foreground narrow commands while keeping `.git/config` read-only on `background` and `widened` profiles ([ledger](ledger.md) L-118). Adding a remote or changing an existing remote URL still goes through your own terminal.

Until P5, the sandbox reaches only the package registries and git hosts in the policy, and only to read. Other hosts are refused.

pi itself no longer runs in the project folder: each session runs from its own empty folder under `~/.ikeda-sandbox/anchor`, so srt leaves no placeholder files in the project. `/export` with no path writes there, and the file moves into the project when pi exits.

P3a's post-command scan now catches and reverts new protected working-tree files and absent policy `denyWrite` or home write-list entries created by bash, closing the open bash gaps from P2a and P2b ([ledger](ledger.md) L-018, L-061, and L-119). Reverted files are kept in the session quarantine and can be restored by the human with `/ikeda restore <id>`. A residual window remains while a foreground command is running (documented in [design.md](design.md) "Security model").

In P3a, cloning a repository that tracks protected working-tree files (such as `AGENTS.md`, `.vscode`, `.husky`, or `.npmrc`) quarantines and reverts those files, because matching `HEAD` cannot distinguish `git clone` from a sandbox-controlled `git init` and `git commit` ([ledger](ledger.md) L-116). Accepting tracked protected files from a clone waits on P6's git broker providing host-verified fetched commit OIDs.

grep and find need `rg` and `fd` (or `fdfind`) on pi's `PATH`. pi cannot download them inside the sandbox, so without them grep and find fail with pi's "not available" message.

An edit no longer shows its diff preview while the call is pending, because pi would read the file outside the sandbox to draw it. The diff still shows in the result.

ikeda now handles SIGINT, SIGTERM, and SIGHUP whenever pi does not, so a signal to a print or rpc pi resets the sandbox and cleans up before pi exits. One side effect is open ([ledger](ledger.md) L-081): `kill -INT` sent to an interactive pi is now ignored, where plain pi would have died without cleanup. Ctrl-C in the terminal and SIGTERM work as before.

`!` commands go to whichever extension answers them first, and pi cannot tell ikeda who that is. ikeda always answers, but another installed extension that also handles `!` commands and loads before ikeda would run them its own way, outside the sandbox ([ledger](ledger.md) L-089). Do not install one alongside ikeda.

The long-`HOME` failure found by the P2a real pi test is fixed: pi's private temp folder now lives under `/var/tmp/ikeda-<uid>`, and leftover temp folders from earlier runs are removed at startup.

## Waiting on the human

macos reruns on the work Mac, none blocking linux: the kit with the `(deny process-info-pidinfo)` rule for G-0.2, and requests and certifi installed for G-0.4. The macos decisions themselves were made on 2026-12-03 (see "Decisions so far").

The macos halves of G-0.12, G-0.13, and G-0.14 have not run. Not blocking linux.

G-2c.1 and G-3a.1 on linux: `npm run check:all` and `npm run check:pi` on the linux machine, plus the G-2c.2 and G-3a.2 dogfood days once the linux gates pass (unverified: neither linux gate has run yet).

Independent agent security reviews of two commits are owed: the P2a follow-up (45cb47a) and P2b (11e3209). Reviewer agents stalled on permission prompts while the machine was unattended, so the orchestrator reviewed both directly ([ledger](ledger.md) L-058 and L-075).

About 240 orphaned srt socat processes from killed spike runs on 2026-12-02 are still running (sockets /tmp/claude-http-*.sock, reparented to the systemd user manager). They were left alone for the human to remove.

## Decisions so far

By the human, 2026-12-02: the requirements in problem.md, the answers recorded in design.md "Decisions" (one package on main, agent config edits always prompt, no lane for default-branch pushes, Go on macos unsupported in v0), and that macos does not block linux. On 2026-12-03 the human approved six `npm audit` advisories in the pinned pi and srt dependencies as exceptions in `audit-exceptions.json`, each expiring with its pins, and `npm run check:all` checks against that list. Two remain after the pi 1.8.0 bump.

By the human, 2026-12-03: pi moves from 1.7.0 to 1.8.0 ([ledger](ledger.md) L-090). On macos, ikeda edits the sandbox rules srt generates, with the full keychain deny list, the `(deny process-info-pidinfo)` rule, and a check at every command that they are present (L-092, L-093). The macos process cleanup budget is 150 ms (L-094). pip and brew leave the macos must-pass set (L-095). Local binding stays off on macos, and the background tool uses the one-port rule (L-096). The macos file worker's open is a small C addon pinned by sha256 (L-065). The branches record treats https and ssh remotes as one repository on `github.com` only, since the human uses only GitHub for now (L-105).

By the orchestrator, 2026-12-02 and 2026-12-03, each resting on evidence:

- The sandbox wrap happens in the bash tool's `operations.exec`, because pi's spawn hook cannot wait for srt ([G-0.6](evidence/G-0.6.md)).
- Every wrap passes the full allow and deny lists, and srt's cleanup is called exactly once for each wrap that counted, because a second call can lift another running command's deny ([G-0.6](evidence/G-0.6.md) review, [G-0.9](evidence/G-0.9.md)).
- srt's default writable extras (`/tmp/claude`, `~/.npm/_logs`, `~/.claude/debug`, a `/tmp/claude-http-*.sock`) are denied or removed ([G-0.6](evidence/G-0.6.md), [F-0.1](evidence/F-0.1.md)).
- ikeda overrides all eight built-in tools (read, write, edit, grep, find, ls, bash, powershell), since pi cannot unregister them, and another extension claiming one of those names closes the session ([F-0.1](evidence/F-0.1.md)).
- ikeda always gives srt a domain list, so linux always gets a private network, and a missing srt seccomp helper (which blocks unix sockets) stops startup ([F-0.1](evidence/F-0.1.md)).
- The ask callback refuses IP addresses and `localhost` names, the launcher strips the `HTTP_PROXY` family from pi's environment, brokers use srt's `network.resolve` and serve TLS, and the sandbox sets `NODE_USE_ENV_PROXY=1` ([G-0.7](evidence/G-0.7.md)).
- F-0.16, open to the human's revision: the judge takes the human's typed text from pi's documented `input` event, pastes inside it are caught by heuristics (fenced blocks, quoted lines, blocks over 40 lines), and subagents get the typed text from the root ([F-0.1](evidence/F-0.1.md)).
- The repo targets node 22.19 or later rather than node 24: the human's machine has 22.23, and pi 1.7.0 needed 22.19 or later, as pi 1.8.0 still does.
- ikeda never gives srt a home-wide file pattern, builds its own list of secret files in the background, and the launcher refuses a changed `HOME` ([G-0.13](evidence/G-0.13.md)).
- ikeda does not ask srt to block not-yet-existing files such as `.envrc` in the working tree, because srt does that with empty placeholder files a `git add -A` would pick up. The scan catches them instead, so the first dogfood day moves after the scan is built (P3a) ([G-0.13](evidence/G-0.13.md) review).
- The scan's full pass runs between commands, not during one ([G-0.14](evidence/G-0.14.md)).
- srt keeps its TLS signing key in pi's temp directory, so ikeda gives pi a private temp directory, hides it from the sandbox, and removes keys killed runs left behind. Node's proxy switch is set on macos too, since srt does not set it there (macos spike kit, [G-0.11](evidence/G-0.11.md) review).
- typebox is the `typebox` package 1.3.27, the one pi uses, and install scripts are off in `.npmrc`.
- The file worker opens files relative to a checked parent folder, never blocks on a special file such as a FIFO, and grep and find refuse secret file names even when named directly ([G-0.8](evidence/G-0.8.md) review).
- Python code that passes `certifi.where()` directly as its certificate file is unsupported inside the sandbox ([G-0.11](evidence/G-0.11.md)).
- Each session gets its own runtime folder, pnpm's store is set by `pnpm_config_store_dir`, and tool data that would go to `~/.local/share` goes under ikeda's sandbox folder ([G-0.11](evidence/G-0.11.md), [G-0.12](evidence/G-0.12.md)).
- From the P2a reviews ([G-2a.1](evidence/G-2a.1.md)): a relative `PATH` entry stops startup, each session runs from its own anchor folder, pi's whole agent folder is hidden from the sandbox, toolchain caches stay shared between sessions with their settings files locked, widening never opens a protected path, `.git/config` is read-only until P3a, and a process that cannot be killed closes the session and keeps srt's count held.
- From P2b ([G-2b.1](evidence/G-2b.1.md)): tool calls run in a separate thread so a long edit never looks like a hung worker, the worker holds srt's count for the whole session, so absent write denies reach srt only inside git folders (the loosening above, until P3a), the worker's own deny list is refreshed whenever the secret-file index is rebuilt, grep and find are rewritten from pi's code with denied files skipped and a notice, and the macos worker was left for P3b (it has since been built early, [ledger](ledger.md) L-065).
- From P2c ([ledger](ledger.md) L-083 to L-100): pi trusts the brokers' certificate authority inside its own process, and that authority can vouch only for `*.ikeda.internal` names, never an IP address. srt has to allow the broker channel's local address and port, and ikeda's own checks refuse that address except through the channel's names, a loosening recorded in the ledger (L-085). The two ikeda tokens are reserved names pi's environment may never carry, `/reload` will kill running subagents first, and the git broker's URL in the plan now uses https and a port.
- Alongside the macos file worker ([ledger](ledger.md) L-101 to L-104): deny checks on macos ignore letter case while allow lists still match exactly, the addon's folder is write-protected from every sandbox, trailing slashes are stripped before paths are compared, and private directories must have no special mode bits.
- From the P2b real pi test ([P2b-real-pi](evidence/P2b-real-pi.md)): each turn's first command and every file tool wait for the turn's index rebuild, a failed or slow rebuild closes the session, ikeda removes srt's own signal listener and owns the stop signals when pi has none, and a check once a second closes the session if srt was reset behind ikeda's back.
- From P3a Unit 1 ([ledger](ledger.md) L-106 to L-113): the `.git/config` allowlist accepts real-git writes for local worktree tracking (`branch.<b>.remote = .` and any valid `refs/heads/<x>` merge ref), newly added `submodule.<n>.url` matching `.gitmodules`, relative `core.worktree` in a new submodule clone matching the expected path, and single-branch `remote.<r>.fetch` refspecs, while enforcing order-sensitive value checks, `include` and `includeIf` precedence, safe URL transports only, a 1 MiB config bound, and explicit `configWorktrees` inventory. `openat.c` gains `unlinkAt`, `renameAt`, and `AT_REMOVEDIR` for descriptor-relative macos removals and quarantine moves, `gitdirs.ts` verifies redirects without symlinks and resolves symlinked `core.hooksPath` targets, and `hostfs.ts` walks from `/`, rejects `nlink > 1` on read, bounds reads at 16 MiB, supports a private `stagingDir`, and copies `nlink > 1` or `EXDEV` quarantine files to an independent inode.
- From P3a Unit 2 ([ledger](ledger.md) L-116 to L-120): the clone-HEAD exception is disabled in P3a until P6's git broker can vouch for host-verified fetched commit OIDs (L-116), foreground `bash` and `!` commands serialize through a per-command scan barrier (snapshot, wrap, run, cleanup, post-command review, and secret-index merge) with the 20-command counter counting commands (L-117), widened profiles keep `.git/config` read-only (lifting L-043 for foreground narrow commands only), admit only canonical existing directories outside protected paths, and run a full scan verification on `end()` (L-118), the scan and host git wrapper validate absent-to-present `.git/config` before adoption, run host `git` with `protocol.allow=never`, no system or global config, no `HOME`, rejecting binaries and templates under writable roots, and nonblocking bounded `.sample` reads, cover the full trusted `core.hooksPath` chain including submodule checkouts, symlink-resolved includes, and pre-command refresh of potential inherited hook subtrees, roll back linked-worktree tuples together on failure, freeze `.gitmodules` at snapshot, isolate hard-linked descendants on directory quarantine, account reverts per revert as each completes, and restore files atomically with `O_CREAT | O_EXCL` in `/ikeda restore <id>`, closing L-018 and L-061 (L-119), with one open P2 note on directory restore (L-120).

## Open questions for the human

The macos questions (keychain, process information, process cleanup, TLS clients, and local ports) were decided by the human on 2026-12-03, see "Decisions so far".

F-0.16, pasted text: pi merges a paste into the typed message, so a paste the heuristics miss counts as the human's own words. The orchestrator chose to accept that (above). The alternative is requiring an explicit `/ikeda grant` before anything leaves the machine.

Not yet decided by anyone: srt's ask callback is not told which command opened a connection, so when commands run in parallel the first request to a new host cannot be pinned to one tool call ([F-0.1](evidence/F-0.1.md)). P5 must pick an answer.

## For the human after the build

These wait until the build is done, as the human asked on 2026-12-03.

Dev servers in the browser: on linux each command has its own network namespace, so the human cannot open a server the agent started. Proposed: a host-side port forward the human asks for by port, after cutover. Alternative: accept it as a v0 limit.

Typed text and pastes (F-0.16): the orchestrator chose pi's `input` event as the source of typed text, with pastes detected only by heuristics (fenced blocks, quoted lines, blocks over 40 lines move to the untrusted section). The human may prefer to stop for a decision instead.
