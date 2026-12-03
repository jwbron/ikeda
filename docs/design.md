---
title: "ikeda: a sandboxed pi with a deterministic plane and a judged plane"
status: accepted for implementation, revision 14, 2026-12-03 (revision 14 folds in P2b as built, from G-2b.1, its reviews, and the P2a follow-up fixes, with every change recorded in ledger.md. Revision 13 folded in the linux results of G-0.8, G-0.11, and G-0.12, and P2a as built: G-2a.1, its reviews, and the real pi test. Revision 12 folded in G-0.9, G-0.10, G-0.13, G-0.14, G-0.15, F-0.17, and the macos spike kit's srt findings). Second link in the chain: problem statement (problem.md), design (this doc), plan (plan.md), phased implementation
---

# ikeda: design

## Summary

This doc dials in how ikeda meets the requirements in `problem.md` (R-1 to R-12): what each part guarantees, which approach was chosen and why, what was rejected, what v0 includes and defers, and which assumptions could still change the design. Exact lists, mechanisms, file layouts, procedures, and pass and fail criteria live in [plan.md](plan.md). Where the plan stands today is in [status.md](status.md).

The shape: pi runs on the host with the ikeda extension. Every shell command and every file-tool operation runs inside srt. Credentials live only in brokers on the host. A model judge in each pi process decides what the deterministic plane leaves open. The extension owns its tools, its subagent spawn path, and its fail-closed state.

Facts about srt come from sandbox-runtime 0.0.83 (`@anthropic-ai/sandbox-runtime`), facts about pi from pi 1.7.0 (`@earendil-works/pi-coding-agent`). The API inventory ([F-0.1](evidence/F-0.1.md)) read both from source, the spikes ([G-0.6](evidence/G-0.6.md), [G-0.7](evidence/G-0.7.md), [G-0.8](evidence/G-0.8.md), [G-0.9](evidence/G-0.9.md), [G-0.10](evidence/G-0.10.md), [G-0.11](evidence/G-0.11.md), [G-0.12](evidence/G-0.12.md), [G-0.13](evidence/G-0.13.md), [G-0.14](evidence/G-0.14.md), [G-0.15](evidence/G-0.15.md), [F-0.17](evidence/F-0.17.md)) ran them on linux, P2a's gate ([G-2a.1](evidence/G-2a.1.md)) and real pi test ([P2a-real-pi](evidence/P2a-real-pi.md)) ran the built sandbox, and P2b's gate ([G-2b.1](evidence/G-2b.1.md)) ran the built file worker. Every deviation from this design or the plan, and everything built that the plan does not call for, is listed in [ledger.md](ledger.md). A sentence that changed because of that evidence names it in brackets. "Assumptions that gate the design" lists what the plan must still prove.

## Approach at a glance

```
host: launcher -> one pi process per session (root or subagent child), ikeda loaded at user scope
  ikeda extension
    bash tool and ! commands -----> srt, narrow profile (or a one-off widened profile), wrapped in operations.exec
    file tools -------------------> ikeda-fs worker inside srt, narrow profile
    background tool --------------> long-running commands inside srt, tracked
    tool_call gate ---------------> ownership of the eight built-in names, declared tool classes, egress accounting, judge
    post-command scan ------------> revert new protected files, quarantine, deny
    subagent tool ----------------> child pi, handshake, root-held session-tree state
    srt proxy --------------------> first contact and budgets ---> judge
    brokers (credentials in memory, per-session capability) ---> floor, judge for writes
    judge ------------------------> pi's model registry
sandboxed: no credentials, no DNS, no keychain or socket IPC, allowlisted environment
```

## The two planes (R-3)

Every action passes the deterministic plane first. Only what it leaves open reaches the judged plane.

| Action | Deterministic plane | Judged plane |
|---|---|---|
| Write inside the allowlist (shell or file tool) | narrow profile allows it | none |
| Write outside the allowlist, not on a protected list | narrow profile refuses | widening request, judged |
| Write to a persistence surface (shell startup files, git hooks, agent config, `PATH` directories) | refused | human approval lane, never the judge |
| Read or write of a credential store, ikeda's own state, or pi's agent directory | refused | never reached |
| First contact with a host (from the sandbox or a declared foreign tool) | none | judged before the name is resolved |
| Unauthenticated GET to a seen host within budget | allowed | none |
| Unauthenticated traffic past budget, or any other method | none | judged, never cached |
| WebSocket upgrade, raw TCP, unterminated TLS | refused in v0 | never reached |
| Destination resolving to loopback, private, link-local, or metadata addresses | refused | never reached |
| Authenticated call to a service | through the session's own broker | reads pass within a budget, writes judged |
| Write to a public target after private data was read in the session tree | none | goes to the human |
| git push or API write to a repository | repository floor: default branch, deletions, foreign force-updates, and administration refused, CI changes to the human | the rest judged |
| Tool from another extension or an MCP server | refused unless the user declared its class | declared `judged` tools are judged |
| Off-machine write from a subagent | refused by default | judged only if the policy opts in |

The deterministic plane makes no model calls. The judged plane is one judge with one policy, and its only source of authority is text the user typed.

R-3 is met with one bound: unjudged reads (GETs to seen hosts, broker reads, read-only foreign tools) can carry data out within the budgets. That is the price of R-1 and R-4, and the budgets are the control.

## When the human is asked (R-1)

In every mode, the human sees a prompt for: a write to a persistence surface, a CI configuration change, a write to a public target after private data was read, a `hostExec` foreign tool call, and escalation after repeated judge denials or a long judge outage. In `strict` mode, judged actions also go to the human.

Routine work in a repository (editing code, tests, builds, installs, web reads, pushing a branch, opening a PR) should prompt only when it edits agent configuration (`AGENTS.md`, `.pi`) or editor and hook configuration, which the persistence list covers by design. Routine work in the home directory prompts for shell startup files and `PATH` directories, and is otherwise judged without prompts, including dotfiles commits. R-1 is therefore met for routine work except those named edits.

## Components and approach

### pi integration and the launcher (R-10, R-11, R-8)

pi is installed at a pinned path in ikeda's state directory that nothing updates automatically and the sandbox cannot write, and started through a launcher (a shell alias). The launcher checks pi's version, strips secret-looking variables from pi's environment (keeping only names the policy lists for pi's own model providers), strips `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, and `https_proxy` (srt would otherwise adopt them as a parent proxy, and traffic through a parent proxy skips srt's address check [F-0.1, G-0.7]), refuses to start unless the realpath of `HOME` equals the realpath of the home directory in the password database (srt resolves `~` and its built-in credential denies from `HOME`, so a changed `HOME` would protect the wrong directory) [G-0.13 review], passes ikeda a random value, and kills pi if ikeda has not written that value to a ready file within a timeout. That catches the case where ikeda fails to load, which nothing inside pi can catch. srt opens its proxy bridge socket in that private directory, and a unix socket path has a fixed length limit (107 usable bytes on linux, 103 on macos), so the directory's path must stay short whatever the length of `HOME`. The launcher therefore puts it under a per-user root outside the home directory (`/var/tmp/ikeda-<uid>` on linux, `/private/var/tmp/ikeda-<uid>` on macos), which it creates with mode 0700 and refuses if it is a symlink, belongs to another user, or has another mode, and startup closes the session before srt starts if srt's longest socket path there would pass the limit [P2a-real-pi]. A clean quit removes its own temp directories, and startup removes those of dead runs, removing nothing when it cannot tell which runs are alive [P2a-real-pi].

pi's process does not keep the launch directory as its working directory. srt finds its mandatory denies (`.bashrc`, `.gitconfig`, `.mcp.json`, `.claude/commands`, and the like) at the working directory of the process that runs it, and creates a placeholder for each absent one under a writable root, so with pi in the project those placeholders appeared in the human's working tree during every command. So at session start pi changes into an empty anchor directory of its own, `~/.ikeda-sandbox/anchor/<session id>`, outside every writable root, where srt creates nothing. pi resolves its tools against the session's directory, not its process working directory, so the tools still work in the launch directory. A few pi commands write to the process working directory (`/export` with no path, `/import` copies, the bug-report zip): those files sit in the anchor until shutdown and then move to the launch directory, never overwriting (a taken name gets a numbered suffix). The empty anchors of dead sessions are removed at the next start. Every wrap checks that pi is still in its anchor and closes the session if not [G-2a.1].

ikeda is installed at user scope, so every pi start loads it. At load it checks the pi version and its own environment, and closes the session on either. A pi started without the launcher still loads ikeda, but nothing then guards against ikeda failing to load, so `/ikeda doctor` reports other ways pi can be started.

The extension uses documented pi APIs: the bash tool factory with replaced operations, same-name registration for every built-in tool, tool registration and the tool registry with source information for ownership, the tool-call, tool-result, user-bash, input, session-start, and before-agent-start events, the UI context, the session manager, and the model registry. The judge takes the user's typed text from pi's documented `input` event rather than the session file, so no undocumented coupling remains (orchestrator decision on F-0.16, see "Decisions"). The conformance suite checks every one of these on each pin bump.

pi has no API to unregister a built-in tool. An extension replaces one only by registering a tool of the same name, and pi 1.7.0 registers eight built-ins on linux and macos: read, write, edit, grep, find, ls, bash, and powershell. So ikeda registers all eight, and each one decides inside its own `execute`, on a copy of its arguments [F-0.1]. A same-named tool from any top-level user or project extension loads ahead of a package and wins, so the ownership gate turns that into a closed session [F-0.1 review].

Rejected: building on pi-permission-system or pi-subagents (the coupling that broke), and patching pi (R-10).

### Shell commands inside srt (R-2, R-3, R-8)

Every `bash` call and every `!` command is wrapped by srt with a per-command profile, and each wrap is recorded against its tool call. A bash result with no wrap record closes the session.

The wrap happens in the per-call bash tool's `operations.exec`, not in pi's spawn hook, because the hook is synchronous and srt's wrap is async. The tool call id is captured in a closure when ikeda builds the bash tool for that call [G-0.6]. pi runs the tool calls of one model message in parallel by default, and srt serializes the wraps inside one process (about 25 to 90 ms each), while the wrapped commands still run in parallel [G-0.6].

srt's per-wrap configuration replaces its settings field by field rather than merging them, so every wrap passes the full read and write lists. srt's cleanup is a process-wide count, and a wrap with no restrictions does not increment it, so ikeda calls cleanup exactly once for each wrap that did, including a wrap whose command never ran, and never for a wrap that threw [G-0.6 review, G-0.9]. A missed call keeps every later command's deny stubs on the host, and an extra call while another command runs deletes that command's stub under it, so it can write a path that should be denied [G-0.9]. The file worker's wrap holds one count for the worker's whole life, so srt's count never reaches zero while the session runs, and srt removes its placeholders only at shutdown [G-2b.1]. That is why ikeda passes srt no absent-path deny outside a git directory (see "Protected paths and the post-command scan").

srt also makes some paths writable by default: `/tmp/claude` (shared by every srt user on the host), `~/.npm/_logs`, `~/.claude/debug`, and a `/tmp/claude-http-<hash>.sock`. ikeda denies or removes each of them, and points srt's temp directory at the session temp directory instead [F-0.1, G-0.6, G-0.7]. srt writes its ephemeral TLS CA private key under the temp directory of the process that runs it (pi's host `TMPDIR`) and does not deny it, so ikeda points that at a private directory and read-denies it in every profile [macos P0a kit, srt dist/sandbox/mitm-ca.js:421]. srt removes that key only on a clean exit, so at startup ikeda removes the private temp directories that killed runs left, with any key in them [G-0.11 review, P2a-real-pi].

Because pi runs from its anchor, srt no longer finds the project's own git hooks and config, or its own mandatory names, in the project. ikeda passes them itself: the hooks of every git directory under the writable roots are write-denied whether they exist or not, each existing `config`, `config.worktree`, `commondir`, `gitdir`, and module `hooks` and `config` in those git directories are write-denied, and srt's mandatory names join the at-any-depth working-tree names [G-2a.1].

On linux srt creates a network namespace only when `network.allowedDomains` is set, so ikeda always sets it [F-0.1 review]. srt's unix-socket block depends on its `apply-seccomp` helper and turns into a warning when the helper is missing, so ikeda's startup treats that warning as fatal [F-0.1]. Without the helper the sandbox also reaches the D-Bus session bus and, on hosts running systemd-resolved, resolves names through its unix socket despite the empty network namespace, so the canary probes name resolution as well as a unix socket [G-0.10].

Two profiles. The narrow profile writes only to the allowlist and reads everything except the read list. The allowlist is the launch directory when it is a git repository or a folder the policy names as a workspace, the common git directory when the launch directory is a linked worktree (minus protected names), a private session temp directory, ikeda-managed toolchain caches and tool state, and the policy's additions. Launched anywhere else (the home directory, for example), the launch directory is not writable, and writes there go through widening. A widened profile adds specific paths for one approved command, never `/`, the home directory or an ancestor of it, a path that is, holds, or lies in a write-list entry (a persistence surface or a credential store) or ikeda's own directories, or a directory too large to scan. Protected names under a widened path stay denied [G-2a.1].

Widening runs the command fresh in the widened profile. ikeda never retries automatically, and the hint for a refused command says the narrow run may have had partial effects, so agents should request widening before running a command they know writes outside the allowlist. A judged path grant lasts until the next user message, so repeated commands on the same path are judged once. While a widened command runs, no other command, file write, or spawn starts in that pi process. A `!` command the user typed that the narrow profile refused can be rerun widened from a dialog, without the judge, because the user typed it.

Each command's whole process tree is killed when its call ends. On linux srt's pid namespace and die-with-parent do this, and both are needed when a command is aborted, so the startup check asserts both are in the wrapped command [G-0.9]. A process that survives the kill closes the session, and its wrap keeps srt's cleanup count for good, because srt's cleanup would remove mount points a survivor may still use, so srt's placeholders stay on the host until pi exits [G-2a.1]. On macos ikeda must find processes by their sandbox identity rather than anything in their environment, which is a gate. On linux commands may bind local ports inside the sandbox (binding is not egress). Long-running processes (dev servers, watchers) use a separate `background` tool that tracks them, rescans while they run, and kills them at session end. On linux every wrap gets its own network namespace, so a later command cannot reach a server an earlier one started, and the `background` tool runs a server and its client in one wrap (G-0.15's fallback, taken on linux) [G-0.15]. The host cannot reach a wrap's loopback either, so a dev server cannot be opened from the human's browser on linux [G-0.15]. On macos binding needs srt's `allowLocalBinding`, which also opens every host loopback port, an open question for the human.

Toolchain caches and tool state are redirected into ikeda-managed directories with the same layout on both platforms, because the host runs code from its own caches (`npx`, `uvx`, build outputs), so those stay out of the allowlist. The session temp directory and these directories sit under one dedicated sandbox root in the home directory, outside every protected path. Each session's temp directory is readable only to that session.

The caches are shared by every session, so a package fetched once is not fetched again. What a shared cache must not carry is configuration, so the files in it that change how a tool behaves or hold its credentials (cargo's config and credentials, go's env file, the npm and pnpm rc files, pip's config, gradle's properties and init scripts) are created empty at start and write-denied. cargo reads either of two names for each of its files, and srt binds a deny on a symlink at its target, leaving the link itself replaceable, so the real files carry the names cargo prefers and the links are restored at every start [G-2a.1]. Each session also gets its own runtime directory (`XDG_RUNTIME_DIR`), so no tool in one session can leave a socket or lock another session sees. The cost is that two sessions installing into the shared pnpm store take no common lock, which five rounds of two parallel offline installs found harmless [G-0.12, G-2a.1]. Tool data that would otherwise land under `~/.local/share` (uv's managed pythons, pnpm's global packages) goes to a data directory under the tool state, go's module path and env file go under the caches with telemetry off, and nothing of rustup's is passed, so a `rust-toolchain.toml` cannot install a toolchain on the host and rustup-managed toolchain switching does not work inside the sandbox [G-2a.1].

Facts from the previous setup and older pi and srt sources that the implementation relies on are kept in [reference/pi-and-srt-notes.md](reference/pi-and-srt-notes.md), each marked verified, refuted, or unverified.

Rejected: srt as one sandbox around all of pi. It forces pi's own state, sessions, and credentials into the sandbox or through holes in it, and the human prefers per-directory sandboxing with pi on the host.

Rejected: docker sandboxes. Heavier, not identical on macos (a VM there), and they move work out of place, which conflicts with R-2's in-place host edits.

### File tools inside srt (R-3, R-9)

pi's built-in file tools (read, write, edit, grep, find, ls) would otherwise run in pi's own process on the host. ikeda registers its own tool under each of those names, and its `execute` sends requests to a long-lived `ikeda-fs` worker running inside srt with the narrow profile, so the kernel enforces the same rules for file tools as for bash. Passing replaced operations to pi's own tools is not enough: grep always runs the host `rg`, and read, write, and edit check paths on the host before calling their operations [F-0.1]. Inside the worker, read, write, edit, and ls are pi's own tools over a verified file layer, so their output is pi's. grep and find are ikeda's own code modeled on pi's, because pi's grep and find offer no operation that changes how rg and fd run, and the worker needs a root check, name excludes inside the walk, and a filter on results. They keep pi's arguments, output, and messages, with two differences: find counts results itself, so a dropped result does not count toward the limit, and a file the kernel denies to rg (which pi on the host would have read) is skipped with a notice in the result instead of failing the search [G-2b.1].

pi's process does nothing with a file tool's path. One visible cost: pi's edit renderer computes its diff preview by reading the file from pi's process, so ikeda renders an edit call as if its arguments were still streaming, which skips the preview. The diff in the result, computed in the worker, still shows [G-2b.1].

rg and fd are host requirements. The host finds `rg`, and `fd` or `fdfind`, on its `PATH` at each worker start and passes their canonical paths to the worker. The worker runs with pi's offline switch and a private agent directory, so pi cannot download a missing one, and grep or find then fails with pi's own "not available" text [G-2b.1].

The worker's kernel profile is the narrow profile as of the worker's start, so it carries only the write denies whose paths existed then. Paths created after the worker started are not in its kernel profile, so the worker also checks every canonical path against the current policy (the read list, denied names, and write denies) and refuses denied names itself, both as explicit paths and inside grep's and find's walks (rg reads a named file whatever its ignore rules say), and refuses to follow symlinks it did not check. It verifies every path component before and after it opens a file, opens the final component relative to a verified parent directory descriptor, and creates or truncates a file only after the second check, since creating by full path lets a new file land outside the root when a parent is swapped. Every open is nonblocking and refuses anything but a regular file (or a directory where one is expected), so a FIFO cannot wedge the worker [G-0.8]. A file-tool write outside the allowlist is sent to the judge, and on allow runs in a one-off widened worker. File-tool reads never reach the judge.

The worker's own check stays current. After every rebuild of the secret-file index whose result changes the worker's policy, the host pushes the new policy to the worker, and calls already running use it for their remaining checks. The worker must acknowledge each update within the hang deadline, or the session closes. The worker is not respawned for an update, so its kernel profile stays as it started (respawning is deferred, see "v0 scope") [G-2b.1].

Tool calls run in a thread inside the worker process, apart from the thread that speaks the protocol, because pi's edit computes its diff in one synchronous piece that takes longer than the hang deadline on a large file. The host pings the worker every 2 s, and 15 s with no answer counts as a crash: the worker is killed, restarted once, and a second crash or hang closes the session [G-2b.1].

The verified open uses `/proc/self/fd` and works on linux only. The macos worker is not built: it needs `O_NOFOLLOW_ANY` or another descriptor-relative open, which the first macos checkpoint must settle before the worker can be called cross-platform (R-9) [G-0.8, G-2b.1].

There is no fallback that moves file access back into pi's process. On linux one worker served a 10 KB read in a median of 0.95 ms with p99 at 5.00 ms, and grep and find within 1.15 times pi's own time, so the pool of workers is not needed [G-0.8].

Rejected: checking paths in pi's process and opening files there. Node exposes no race-free no-symlink open, so a symlink swap between check and open would escape.

Rejected: a sandboxed process per file operation. Too slow for the hundreds of reads a turn makes.

### Protected paths and the post-command scan (R-2, R-3, R-5)

Three lists, maintained in code. The user policy can extend them. A project policy file can only narrow (add denies, remove allowlist entries) and can never carry judge text, credentials, or network allowances.

Credential stores and secrets are never readable: key and token directories, keychains and keyrings, browser profiles, app data stores (on macos the Application Support, Containers, Group Containers, and Cookies trees under `~/Library` by default, with an allowlist inside them, and on linux the known app data directories), shell and REPL histories, package-manager configuration that can hold tokens (pnpm, uv, go), pi's whole agent directory (`auth.json`, the sessions, and `models.json`, which can hold provider keys), ikeda's state, other sessions' temp directories, and `.env` files by name (example-style names exempt, never exempt by git-tracked status, which the agent controls). On macos srt matches names with patterns in the kernel profile. On linux srt would expand each name pattern with its own walk of the whole home directory at every wrap, which took 17 s per command on the human's home, so ikeda never passes srt a home-wide pattern. ikeda keeps its own index of matching files instead and passes them as concrete paths: a synchronous walk in a worker thread, built at session start (the first wrap waits for it, about 1.4 s for 1.97 million entries), rebuilt at each user turn and every 5 minutes, and extended by the post-command scan with new matches under the writable roots. Under the writable roots the index is current at every wrap. Elsewhere in the home directory a new matching file is readable until the next rebuild finishes, which "Security model" lists [G-0.13].

Persistence surfaces are never writable without the human: shell startup and environment files, user service and autostart directories, git and package-manager configuration, `PATH` directories, and executable caches. A relative `PATH` entry (`.`, or an empty one) names whatever directory a host process runs in, so it cannot be protected, and it stops startup with a message naming the entry [G-2a.1]. Inside every git directory (recognized by structure, so submodule, bare, and dotfiles repositories count): hooks, the files that redirect git directories, and per-worktree config. In working trees at any depth: hook-manager configs, `.envrc`, editor and devcontainer config, and agent config (`.pi`, `.claude`, `AGENTS.md`, `CLAUDE.md`, `.mcp.json`, and the like). A git directory's objects, refs, and index are ordinary files: inside the allowlist they are writable, and in the home directory (the dotfiles repository) they are judged.

Everything else in the home directory is judged, including tracked dotfiles and editor configs.

srt on linux takes no write patterns, so names at any depth are enforced by concrete denies for paths that exist when a command is wrapped and a post-command scan that compares the writable roots before and after each command and reverts new or changed protected files from host-side copies. ikeda passes srt no absent-path write deny outside a git directory. srt's stub for an absent path is an empty file on the host until the last running sandbox exits, and from P2b the file worker keeps a sandbox running for the whole session, so every such stub would sit in the human's working tree until pi exits and a human's `git add -A` would stage it [G-0.13 review, G-2b.1]. Inside a git directory a stub is harmless (git ignores it), so an absent `hooks` there is still kernel-denied. Every other absent path is left to the scan (P3a), which catches a new protected file, and to the file worker's own check. This covers working-tree names and also absent entries of the home write lists under a writable root and of the policy's `denyWrite`. So until P3a's scan, a bash command can create a path that a policy `denyWrite` names when that path does not exist yet: only the file tools refuse it, and the kernel does not [G-2b.1]. A deny on a path that exists is kernel-enforced for bash at every wrap. ikeda still sweeps any stubs srt leaves for its own mandatory denies after a crash, and never while a wrap is active [G-0.9].

The scan does not walk every writable root twice per command, which cost up to 2.1 s at p95 on the human's largest repository. It relists only directories whose mtime or ctime changed since the last index, compares every `.git/config` with its host copy on every scan (under 1 ms), and runs a full walk every 20 commands in a worker between commands, with the next wrap waiting for it. This is correct because existing protected files are kernel-denied, so the scan only needs to find new files [G-0.14].

The scan cannot tell a sandbox write from the user's own write to a path no kernel deny covered, so every revert keeps the reverted content in a quarantine the user can restore from, and the footer says what was reverted. A change to a path a kernel deny covered for the whole command cannot have come from the sandbox, so it refreshes the copy instead. New git directories are normal (`git init`, `git clone`, `git worktree add`, test fixtures). One whose config passes the allowlist, whose hooks are only git's inert samples, and whose redirect files point inside the same repository is accepted, and protected names in a fresh clone that match the cloned commit are accepted as part of it. Updating a tracked protected file in an existing repository (a `pull` that touches `AGENTS.md`) goes through the human lane. Reverts count toward closing the session only outside the session temp directory, and a refused write never counts.

From P3a, `.git/config` is writable by foreground commands, so routine git (`push -u`, `checkout --track`, `remote` reads, `worktree add`, submodules) works as usual, and the scan reverts any change outside a key allowlist that excludes everything executable or redirecting and every remote URL change. Background processes get it read-only, because they run between scans. A foreground command can therefore plant a bad key that a host tool acts on before the command ends, which is a residual risk. Until P3a's scan can revert a change, every existing `.git/config` under the writable roots is read-only to every profile, so `push -u`, `checkout --track`, `remote` changes, and submodule setup fail inside the sandbox [G-2a.1].

Host-side code that touches sandbox-writable paths (reverts, stub sweeps, worktree creation) never follows symlinks and never runs git with that repository's own hooks or fsmonitor.

The human approval lane: a write to a persistence surface goes to a dialog showing the exact diff or command, in every mode, and is refused when no UI is present. Credential stores, ikeda's own state, and pi's agent directory have no lane.

Rejected for v0: an always-on filesystem watcher. It has the same attribution problem, needs very large watch counts on linux, and the scan with kernel denies covers the same ground except the windows listed as residual risks.

### Network (R-4, R-3)

The network is open. srt's proxy, with TLS termination on, sees each request, and its request decider has the whole body before anything reaches the upstream [G-0.7]. Sandboxed processes have no DNS of their own (seen on linux in G-0.7, a gate on macos), so names are resolved only by the proxy, and only after a host is allowed. Node's fetch ignores the proxy unless `NODE_USE_ENV_PROXY=1` is set, and srt sets it on neither linux nor macos, so ikeda sets it in the sandbox environment on both [G-0.7, macos P0a kit]. srt points eleven trust variables at one bundle holding its CA, and on linux every client tried (curl, git, node, npm, pnpm, python urllib and requests, pip, uv) works through them with no extra variable. Code that passes `certifi.where()` directly as `cafile` overrides every variable and cannot reach the network under termination, so it is unsupported inside the sandbox [G-0.11].

First contact with a host (the exact hostname) is judged before the name is resolved, so a hostname cannot carry data out before the judge sees it. First-contact state lasts for the session tree. After that, unauthenticated GETs to the host pass until a small per-host budget of client-chosen bytes is used, and a session-wide cap bounds the total. Past a budget, requests are judged, and a judged allow grants another increment. Package registries the policy lists are exempt from the per-host budget for GETs but still count toward the session cap, and only registries that never fetch from an upstream the request names are eligible (so not the Go module proxy, esm.sh, or jsDelivr's GitHub path).

srt's resolved-address check refuses names that resolve to loopback, link-local, metadata, and this host's own addresses, and ikeda adds private and carrier-grade NAT ranges. The check skips IP literals and lets `localhost` names through, so ikeda's ask callback canonicalizes each host the way srt will dial it and refuses any IP literal and any name equal to or ending in `localhost` [G-0.7 review]. srt's `requireHostMatch` refuses a request whose Host header or TLS server name differs from the host it connected to [F-0.1]. WebSocket upgrades, raw TCP, and hosts excluded from TLS termination are refused in v0.

Rejected: a fixed domain allowlist (R-4). Rejected: per-registrable-domain budgets and named-host tiers, for complexity. Each new subdomain is a first contact, which the judge sees.

### Credentials and brokers (R-5, R-6)

No credential enters the sandbox. Each credentialed service is reached through a broker in the pi process that holds the credential in memory and injects it into its own outbound request headers.

Brokers are bound to their session. Each pi process's brokers accept only requests carrying that process's capability token, which ikeda puts in that process's sandbox environment. A child's sandbox gets the child's token, so it cannot use the root's broker (and the root's permissions), and another pi session cannot use either. Brokers are reached through the proxy by reserved hostnames (`<broker>.ikeda.internal`, with the port in the URL), so clients that skip proxies for loopback addresses still reach them. srt maps those names to the host listener through its `network.resolve` seam, which is not in srt's published types, so a pin bump that drops it fails P5's broker-hostname test [G-0.7 review]. Brokers serve TLS, because node tunnels even `http://` requests through the proxy unseen [G-0.7].

The sandbox cannot reach credentials by other routes: its environment is built from an allowlist (srt hands the command pi's whole environment, provider keys included, unless ikeda passes one, so ikeda always does and the canary runs `printenv` in the command itself) [G-0.10 review], and a secret-looking name never enters it even when the policy lists it [G-2a.1], credential source files are on the read list automatically, keychain, keyring, and agent-socket IPC (ssh-agent, gpg-agent, Docker, 1Password) and host loopback listeners are unreachable (linux by srt's unix-socket block and network namespace [G-0.10, G-0.15], macos by Seatbelt rules, a gate that srt 0.0.83 cannot meet as written, see "Open questions"), and reading other processes' environments is blocked (linux pid namespace [G-0.10], macos Seatbelt, a gate). pi's own environment may hold its model provider keys, and that block is what keeps them out of reach.

Secrets in arbitrary files outside the known stores cannot be listed exhaustively. The budgets bound what an unknown secret could leak. A secret scan that adds findings to the read list is deferred. R-5 is therefore met for the known stores and every probed route, and bounded, not met, for unknown files.

The git broker handles fetch and push for configured hosts. The gh broker serves a `gh` shim that translates a small set of commands into REST calls, plus `gh api` for REST. API brokers serve other services, passing GETs within a read budget of request bytes and judging other methods. A narrow command set and refused GraphQL are v0 capability gaps, not service rules.

The repository floor is an R-3 hard limit and holds in both the git lane and the API lane: no write to the default branch (push, ref update, contents write, merge, auto-merge), no ref deletion, no push outside `refs/heads/` (tags, `refs/pull/*`), no force-update of a branch the session tree did not create, and no administration change (settings, secrets, protections, keys, hooks, collaborators). A CI configuration change goes to the human through a dialog showing the changed paths, and a child's is refused. Facts the floor uses (the default branch, existing branches, branches the session tree created, changed paths) come from the service API, ikeda's own records, and a host-side mirror, never from repository files the sandbox can write.

Private to public. Brokers know whether what they read is private (a private repository, an internal API), and a session launched in a private repository (or one with no remote) starts as having read private data. Once that is so, a write to a public target (a public repository, a gist, a public issue) goes to the human. The judge also sees both facts for every write. Private data read from local disk outside the launch repository does not set the flag, so this rule is a strong default, not a guarantee.

The GitHub credential should be a fine-grained token without the workflows permission, so GitHub itself backstops the CI rule. `/ikeda doctor` warns otherwise, and warns that a pushed branch can trigger existing CI that runs changed code with repository secrets unless GitHub environment rules prevent it.

Broker code is written fresh in ikeda from the previous setup's behavior (the git lane's in-protocol push denials, the gh translator's fail-closed parsing), with a `// modeled on` header naming the source, never copied, which keeps R-12's no-vendoring rule.

Rejected: srt's credential masking. It substitutes the real value anywhere in a request, so an endpoint that stores or echoes content (an issue tracker, a model API) can hand it back. Rejected: running `gh` on the host with the token in its environment, which process listings can read.

### Tools from other extensions and MCP (R-3, R-1)

Tools that ikeda does not own run in pi's process on the host, outside the sandbox, and their network calls do not pass through srt. So they are refused unless the user policy declares each one (or each MCP server) with a class. `local` tools have no host side effects beyond pi's own state (a todo list, a planner) and pass. `readOnly` tools read from the network (search, fetch) and pass within a per-tool argument budget. `judged` tools act on external services and are judged on every call. A tool that can execute code or write host files is declared `hostExec` and goes to the human on every call.

For `readOnly` and `judged` tools, the gate parses URLs and hostnames out of the arguments and applies the same first-contact judging, address check, and session cap as sandboxed traffic. A call whose destination the gate cannot determine is judged. A declared remote MCP server's own endpoint counts as named by the user. Running stdio MCP servers inside srt is deferred.

### The judge (R-3, R-6, R-1)

One judge library in each pi process, calling a pinned model through pi's model registry with a pinned timeout. The judge's provider receives untrusted content, so the human signs off on the provider before the judge is used.

Inputs: the plain-language policy from the user's policy file, deterministic facts computed on the host (including target visibility and whether the session tree has read private data), the user's typed messages and the user's answers to the agent's questions (matched to the tool call that asked) as the only authority, and everything else (commands, scripts, bodies, tool arguments, pasted blocks, file expansions, `!` output) in one clearly delimited untrusted section with any truncation stated. Instructions to follow a file or URL confer no authority beyond reading it. Typed text comes from pi's `input` event with source `interactive`, which fires before template and skill expansion. Pasted text is already merged into it, so pastes are found by heuristic: fenced blocks, quoted lines, and blocks over 40 lines move to the untrusted section [F-0.1]. A child's own `input` events carry its task, not the human's words, so children take typed text from the root through the tree service [F-0.1 review]. If this proves unreliable, the fallback is that only an explicit `/ikeda grant` command carries authority for off-machine writes.

Output: allow or deny with a reason, never "ask". Failures deny with a retry reason, a circuit breaker opens after repeated failures, and a long outage escalates to the human.

Caching: action allows and path grants are dropped on every new user message, off-machine write allows are never cached, model denies last until the next user message, and judge-unavailable denials are never cached.

Rejected: off-the-shelf judges (pi-verdict, pi-automode-classifier) and egress proxies with their own judges (CrabTrap, pipelock, iron-proxy). Each covers one surface and would need the same integration work plus a second policy format. One owned judge across all surfaces is smaller than the glue. Their prompt ideas are reused.

### Modes and escalation (R-1, R-8)

`auto` (the default) sends judged actions to the judge. `strict` sends them to the human, and denies when there is no UI. `sandbox-only` denies every judged action without a model call. The prompts listed in "When the human is asked" happen in every mode. Repeated judge denials, or a long judge outage, pause the root session with a dialog. A child fails with a report instead, which its parent relays.

### Subagents (R-7)

ikeda owns a `subagent` tool, modeled on pi's bundled subagent example, that spawns child pi processes through the launcher with a fixed argument list. `--no-approve` turns project trust off, so a child never loads the directory's `.pi/`, and `--no-context-files` keeps it from loading `AGENTS.md` [F-0.1, F-0.17]. A child proves its ikeda loaded by recording a per-child random value with pi's `appendEntry` at session start, which reaches the parent before any model call and is never sent to the model (`sendMessage` would put the value in the model request) [F-0.17]. The parent matches the value itself, not only the line's position, since another user-scope extension may emit first, and kills a child that reaches a model call without it [F-0.17 review].

A child runs its own sandbox, worker, brokers, and judge with the same policy. Its judge gets the root's typed text through the tree service. Its mode is the stricter of the root's current mode and the policy default. Budgets, first-contact state, private-data state, violation counts, and escalation counts belong to the session tree and are held by the root on a host-only channel that child pi processes reach and no sandbox can. Branches the agent creates are recorded across sessions, so it can keep updating its own branch the next day. A child that cannot reach the root denies everything and closes. Closing the root kills every child. Depth and concurrency are capped. Writer children get worktrees that the host creates. Children are intentionally stricter than the root: off-machine writes and CI changes are refused by default, and the human pushes a child's work, and escalation ends the child instead of prompting.

Rejected: pi-subagents and ferrying approvals to the parent (the fragility this replaces).

### Fail closed (R-8)

A session is `active`, `degraded` (containment holds, the judge does not, so judged actions are denied), or `closed` (containment cannot be trusted, every tool call is blocked, every sandboxed process and every child killed). A closed runtime never reopens. Reloading starts a new runtime that reruns every startup check.

Startup checks cover the pi version and environment (a relative `PATH` entry is fatal), the launcher handshake, the policy files, srt and its helpers (a missing `apply-seccomp` is fatal), the anchor directory, the sandbox root, brokers, the file worker, tool ownership, and a canary that tries each forbidden thing (writes outside the allowlist, reads of credential stores, DNS, keychain IPC, other processes' environments, symlink escapes through bash and through the file worker, process escapes, another session's broker) and must see each fail. Children reuse the root's canary result when the binaries and policy are unchanged.

During the session, an ownership change, a missing wrap record for any bash result, pi leaving its anchor directory, a lost srt manager, a dead or hung worker after one restart, a worker that does not acknowledge a policy update, an unkillable sandboxed process, a lost root (for a child), or repeated protected-name reverts close the session.

R-8 is met except when pi runs without the launcher and ikeda then fails to load. That case is unguarded, and doctor's report of other pi entry points is the mitigation.

### Linux and macos parity (R-9)

Allowed actions and security outcomes are the same on both platforms, as the conformance suite asserts them. Error messages and mechanisms may differ. A platform may add a tightening the other cannot, if it never changes an allowed action's outcome. A security property one platform cannot enforce is a gate for that platform, except the accepted asymmetries listed below.

One policy schema, one conformance suite with identical security assertions, and three small platform interfaces (applying the sandbox, cleaning up processes, and reporting denials). The differences that drove the design: srt masking and Go TLS behavior (both avoided by brokers), keychain and keyring IPC (blocked differently, same outcome), process visibility and cleanup (pid namespace versus sandbox identity), name patterns (kernel patterns versus expansion at wrap), where app data lives, per-user temp and runtime directories, and how a denied operation looks to a command.

The employer-managed mac adds a constraint linux does not have: srt's TLS termination must work there without admin rights and behind any employer proxy. Clients that trust only the system keychain cannot work under termination without a keychain change, so they are unsupported inside the sandbox on macos in v0, as Go module fetches are. Excluding hosts from termination was rejected because it would leave writes to those hosts unjudged on macos only.

Accepted asymmetry, pending the human's acceptance: on linux, a secret file created during a running command (or after a background process started) is readable by that process until the next wrap, and one created in the home directory outside the writable roots is readable until the next index rebuild, while macos kernel patterns cover it at once [G-0.13]. For file tools the worker's own check covers the first case on linux, and the second once the rebuild's policy reaches the worker [G-2b.1].

## Security model

Guaranteed on both platforms, given the gates pass: no credential reachable from the sandbox through the known stores, the environment, IPC, other processes, or another session's brokers. Persistence surfaces unwritable by the agent without the human. Nothing off the machine without first contact judged and budgets enforced, whether from the sandbox or a declared foreign tool. No default-branch writes, deletions, administration changes, or unapproved CI changes through the brokers. No private-to-public write through a broker without the human once the session is known to hold private data. No undeclared foreign tool runs. At least the same for every subagent.

Residual risks: pi, its extensions, and in-process MCP clients run unsandboxed (declared tools only), and another extension's `pi.exec` runs outside srt. A repository's `.pi/settings.json` can try to override the ikeda package, which the launcher's ready-file check turns into a closed session rather than an unprotected one, and any top-level extension can claim a built-in tool name, which the ownership gate turns into a closed session. Repository code the user later runs (scripts, tests, Makefiles) is writable. The judged zone of home (editor and compositor configs, dotfiles) relies on the judge. Data within the budgets can leave to hosts the judge allowed. Secrets in unknown files are readable. On linux a file matching the read patterns that appears in the home directory outside the writable roots is readable to the sandbox until the index rebuild after it appears finishes (at the next user turn or within 5 minutes), and the index follows a symlinked directory only when it leads out of the home directory [G-0.13, G-2a.1]. The linux asymmetry above. A policy `denyWrite` (or a home write-list entry under a writable root) on a path that does not exist yet has no kernel deny: until P3a a bash command can create it and only the file tools refuse it, and from P3a the scan reverts it after the command [G-2b.1]. A foreground command can plant a protected file or a bad `.git/config` key that a host tool acts on before the command ends, and a background process can plant a protected file before the next rescan. The toolchain caches are shared across sessions: their configuration files are write-denied, but any other cache entry (a planted package in the shared npm cache or go module cache) is visible to every later session, though to nothing on the host [G-2a.1]. A pushed branch can trigger existing CI with repository secrets. Pasted blocks may be mistaken for typed authority if detection misses them. The judge can be wrong in both directions, bounded by the floors and recovered by git. Same-user processes outside the sandbox can reach the proxy and brokers, which the capability token limits.

## v0 scope

In v0: everything above.

Deferred, each with the reason. A Go module broker (Go module fetches on macos break under TLS termination, so Go on macos is unsupported in v0). Clients that trust only the macos keychain. Read-only POSTs for API brokers and GraphQL parsing (GraphQL refused in v0). Raw TCP, WebSocket, and TLS exclusions. The secret scan. Stdio MCP servers inside srt. Snapshots. The always-on watcher. Respawning the file worker to refresh its kernel profile when the deny set grows (the worker's own check is refreshed on every index rebuild from P2b, only its kernel profile is not). Pinning grep's and find's root directory for rg and fd (srt confines the walk) [G-2b.1]. A docker read broker. A richer gh command set, grown from audit-log denials.

Size, as an estimate before any code: about 20 modules (launcher, policy, states, bash wrap, profiles, lists, cleanup, canary, file worker and client, scan, approval lane, background tool, judge, tool gate, network decider, tree service, three brokers, subagent tool) plus three platform interfaces and possibly a small macos helper. That is the trade R-12 makes for R-3, R-5, and R-7: more owned code than a plugin stack, but no forks and no dependency on other plugins' internals.

## Assumptions that gate the design

The plan's first phase proves these. If one fails, the named fallback applies, or the platform is not supported until an upstream srt change lands, never a patch. The linux gates decide whether the linux build proceeds. The macos gates do not block the linux phases (the human's call, 2026-12-02): they run when the human runs the macos spikes on the work Mac, and macos must pass them by P9, before cutover on that machine.

Confirmed on linux: srt's per-command configuration works from the bash tool's `operations.exec`, and each wrap is tied to its tool call [G-0.6]. Every built-in tool can be taken over by same-name registration [F-0.1].

Confirmed on linux: the file worker under srt refuses every symlink swap tried and is fast enough, given P2b's conditions (open relative to a verified parent, create only after the second check, nonblocking regular-file opens, denied names refused in grep and find) [G-0.8], and the built worker meets them with no escape in 66,800 deterministic swaps and a 10,000-run soak [G-2b.1]. macos needs its own verified open.

Confirmed on linux, macos pending: srt's proxy lets ikeda decide first contact before resolution, see request methods and bodies before forwarding any byte, apply its resolved-address check with added ranges for hostnames, and route reserved hostnames to the brokers through `network.resolve` [G-0.7]. Sandboxed processes cannot resolve names on their own (linux seen in G-0.7, macos is G-0.5).

Confirmed on linux: srt's pid namespace and die-with-parent leave no process behind on return or abort [G-0.9], and the unix-socket block, the network namespace, and the pid namespace close IPC, DNS, and other processes' environments [G-0.10]. Expanding the read patterns over the home directory at each wrap is not fast enough (17 s), so ikeda's index replaces it [G-0.13].

Commands can bind local ports. A later command cannot reach a background server on linux, so the fallback (server and client in one command) applies there [G-0.15]. macos is pending.

The post-command scan is fast enough on the largest repository in daily use: on linux only with the incremental fallback and the full walk off the command path [G-0.14]. macos is pending.

macos: Seatbelt through srt can deny keychain and agent-socket IPC and host loopback listeners without breaking TLS trust evaluation (srt 0.0.83 has no way to add Seatbelt denies and allows the keychain services itself, so this waits on the human [F-0.1]), can deny reading other processes' environments, and ikeda can find and kill every process under a command's profile regardless of its environment, with whatever native helper that needs running on the managed mac without a build step. srt's TLS termination works on the managed mac without admin rights. No fallback for these.

Confirmed on linux, macos pending: toolchain cache redirection and TLS termination work for npm, pnpm, pip, uv, go, and cargo, and for curl, git, node, and python clients, with the environment in plan.md P2a, except code that passes `certifi.where()` as `cafile` [G-0.11, G-0.12, G-2a.1].

pi's `input` event gives typed text with its source before expansion, and `!` output arrives separately [F-0.1]. Pastes are merged in, so they are found by heuristic (decided, see "Decisions"). Fallback: `/ikeda grant`.

## Requirement trace

R-1: met for routine work except the named edits in "When the human is asked". R-2: profiles, widening with path grants, home zones, protected lists, the human lane. R-3: the two planes, the judge, the repository floor and private-to-public rule as hard limits, met with the budget bound. R-4: met for HTTP and HTTPS. WebSocket, raw TCP, GraphQL, Go on macos, and keychain-only clients on macos are refused or unsupported in v0, a partial gap. R-5: met for known stores and every probed route, bounded by budgets for unknown files. R-6: judge policy text for service rules, with the floor and the private-to-public rule as R-3 hard limits and the gh command set as a capability gap. R-7: subagents, intentionally stricter than the root. R-8: met except an unlaunched pi whose ikeda fails to load. R-9: parity, with one accepted asymmetry pending. R-10: pi integration through documented APIs, the launcher and pin. R-11: one package. R-12: one owned judge, srt and pi unpatched, broker code rewritten not vendored, the size estimate above.

## Decisions

The human's answers of 2026-12-02. The repository holds only ikeda, one pi package at its root, developed on main. Edits to agent instruction files, `.pi`, editor configuration, and hook configuration always go to the human lane, as the cost of keeping persistence surfaces safe. The repository floor has no human lane, so pushes to a default branch (dotfiles included) happen from the human's own terminal. Go on macos is unsupported in v0, since the human's work is mostly typescript. The work mac showed no TLS interception, so G-0.4 runs against srt's proxy alone.

The orchestrator's decisions of 2026-12-02, each a tightening or a result the evidence forced. The bash wrap lives in `operations.exec` [G-0.6]. Every wrap passes the full lists, and cleanup runs only for wraps that counted [G-0.6 review]. ikeda overrides all eight built-in tool names [F-0.1]. The ask callback refuses IP literals and `localhost` names, and broker hostnames use `network.resolve` [G-0.7 review]. Children run with `--no-approve` and `--no-context-files`, so F-0.17's fallback is not needed [F-0.1, F-0.17]. The repository targets node 22.19 or later instead of node 24, because the human's machine has node 22.23 and pi 1.7.0 needs 22.19 or later. For F-0.16, revisitable by the human: root typed text comes from pi's `input` event (source `interactive`), pasted content in it is detected by the heuristics in "The judge", with the residual risk listed under "Security model", and children take typed text from the root through the tree service [F-0.1].

The linux P0b results of 2026-12-03, decided by the orchestrator. G-0.9 and G-0.10 passed. G-0.15 took its fallback on linux: the `background` tool runs a server and its client in one wrap [G-0.15]. G-0.13 took its fallback on linux: no home-wide pattern ever goes to srt, ikeda's index (session start, each user turn, every 5 minutes, plus P3a's scan) supplies concrete paths, the readable window is stated in "Security model", and the launcher checks the realpath of `HOME` [G-0.13]. ikeda passes no absent-path denies for working-tree names, and the first dogfood gate (G-2c.2) moves after P3a, whose scan catches new protected files [G-0.13 review]. G-0.14 took its fallback: an incremental scan, with the full walk every 20 commands run in a worker between commands [G-0.14]. F-0.17: the handshake uses `appendEntry`, and the parent matches the value [F-0.17]. srt cleanup is called exactly once per counted wrap [G-0.9].

The G-0.8, G-0.11, and G-0.12 results and the P2a reviews of 2026-12-03, decided by the orchestrator, each a tightening or a result the evidence forced. G-0.8 passed with the open order changed (open relative to a verified parent, create after the second check), and P2b carries three conditions: nonblocking regular-file-only opens, grep and find refusing denied names, and a fixed soak harness [G-0.8 review]. Code passing `certifi.where()` as `cafile` is unsupported under termination [G-0.11]. `XDG_RUNTIME_DIR` is per session, `pnpm_config_store_dir` replaces `PNPM_STORE_DIR`, and `XDG_DATA_HOME` points under the tool state [G-0.11, G-0.12]. Any relative `PATH` entry stops startup. Each session gets its own anchor directory, and files pi leaves there move to the launch directory at shutdown. pi's whole agent directory is denied to the sandbox. The toolchain caches stay shared, with their behavior-changing configuration files write-denied and the residual risk listed under "Security model". Widening refuses any path that is, holds, or lies in a persistence surface. `.git/config` stays read-only to every profile until P3a. A failed kill holds srt's cleanup count and closes the session [G-2a.1].

P2b as built, decided by the orchestrator on 2026-12-03 [G-2b.1]. Tool calls run in an executor thread, and a worker silent for 15 s counts as a crash. The worker holds srt's cleanup count for the session, so absent write denies go to srt only inside git directories, a loosening for bash against P2a that lasts until P3a's scan and is listed under "Security model". The worker's policy is pushed on each index rebuild and must be acknowledged. grep and find are reimplemented from pi's code, skipping kernel-denied files with a notice. The edit diff preview is skipped. rg and fd must be on the host `PATH`. The macos worker is not built.

The human's call of 2026-12-02: macos does not block the linux build. The macos gates (G-0.1 to G-0.5a, the macos halves of G-0.7, G-0.12, G-0.13, and G-0.15, and the macos checkpoints) run when the human runs the macos spikes on the work Mac, and P9 is where macos must pass before cutover there.

## Open questions

Each has a default that the plan builds on until the human says otherwise.

Private to public: the rule stays as written (default), including that a session launched in a private repository prompts before any public write.

R-4 gaps besides Go: WebSocket, raw TCP, GitHub GraphQL, and keychain-only clients on macos stay unsupported in v0 (default).

R-5: secrets in files outside the read list are bounded by budgets in v0, and the secret scan is the first item after cutover (default).

The linux asymmetry in "Linux and macos parity" is accepted (default).

F-0.16, decided by the orchestrator and open to the human's revision: pasted text is merged into pi's `input` event, so a paste is found only by heuristic, and an undetected paste counts as typed authority (default). The alternative is the `/ikeda grant` fallback for off-machine writes [F-0.1].

macos keychain, waiting on the human: srt 0.0.83 cannot add Seatbelt denies, and its own profile allows the keychain services, so G-0.1 cannot pass through srt configuration [F-0.1]. The candidates are editing the profile srt returns inside its command string, an outer `sandbox-exec` layer around srt, or an upstream srt change. G-0.1 has no fallback, so macos cannot reach P9 until the human chooses, and the linux build does not wait (default).

macos loopback parity, waiting on the human: on macos `allowLocalBinding` both lets a command bind local ports and opens every host loopback port, while linux isolates each wrap [F-0.1]. Without it, test suites that bind 127.0.0.1 fail on macos. The default is to leave it off on macos and treat binding as a parity gap until the human decides. Neither macos question blocks the linux build.

Judge model: deepseek-v4-flash through openrouter on the linux machine (default). The work mac's provider and key are chosen at G-4.0 from what the employer allows.

Subagents never push or open PRs, and the human pushes their work (default).
