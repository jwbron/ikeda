# ikeda

ikeda is a pi package that lets the pi coding agent run in auto mode without a human approving every step and without the agent's sandbox ever holding a credential. Every shell command and file operation runs inside srt (the sandbox runtime), an LLM (large language model) judge decides anything that leaves the machine or writes outside an allowlist, and credentials stay in brokers on the host. It targets linux and macos.

ikeda is in development and not usable yet. Nothing below is installable today, and every guarantee described here is a design goal that the plan's gates must still prove.

## The problem

An agent that works unattended has to change files across the machine, reach the network freely, and use services such as git hosting and issue trackers. Approving each of those actions by hand defeats the point, and handing the agent tokens means a prompt injection in a web page or an issue can walk off with them.

ikeda replaces an earlier pi security layer that worked but depended on other plugins' internals and patched copies of pi, a subagent plugin, and srt. Every pi upgrade risked breaking it. ikeda keeps the same shape (pi on the host, host files edited in place, per-directory sandboxing, credential brokers) as one package with no forks or patches, so a pi upgrade is a pin bump plus a conformance run.

## How it works

```
host
  launcher (shell alias): checks pi's version, strips secrets and proxy variables, waits for ikeda's ready file
  pi process, ikeda extension loaded at user scope
    bash tool, ! commands ----> srt, one profile per command (bwrap on linux, Seatbelt on macos)
    read, write, edit, grep,
    find, ls -----------------> ikeda-fs worker inside srt
    post-command scan --------> reverts new protected files, keeps a quarantine copy
    srt proxy ----------------> first contact with a host and over-budget traffic go to the judge
    brokers ------------------> hold credentials in memory, inject them into their own requests
    judge --------------------> a pinned model through pi's model registry
    subagent tool ------------> child pi processes with their own sandbox, brokers, and judge
sandbox: no credentials, no DNS, no keychain or socket IPC, an allowlisted environment
```

Every action passes a deterministic plane first, which makes no model calls. It applies the sandbox profile, the lists of protected paths, the address checks on network destinations, and the repository floor (no writes to a default branch, no ref deletions, no force-updates of branches the session did not create, no administration changes). Credential stores, ikeda's own state, and pi's agent directory are never readable or writable from the sandbox, and writes to persistence surfaces (shell startup files, git hooks, agent configuration, `PATH` directories) always go to the human.

What the deterministic plane leaves open goes to the judged plane: one judge with one plain-language policy. It decides writes outside the allowlist, the first request to each new host (before the name is even resolved), traffic past a per-host budget, and writes through the brokers. Its only source of authority is text the human typed. Everything else it sees (commands, request bodies, tool output, pasted blocks) is marked untrusted. It answers allow or deny, never "ask", and a judge outage denies.

Credentials never enter the sandbox. Each service is reached through a broker in the pi process that holds the token in memory and adds it to its own outbound requests. Brokers accept only requests that carry their own session's capability token, so a subagent cannot borrow the root's permissions. Planned v0 brokers cover git fetch and push (with host-regenerated outbound push packs) and a 7-operation `gh` shim plus read-only classified `gh api`, while generic `apis[]` brokers are deferred to after v0.

Subagents get the same guarantees and are stricter than the root: they refuse off-machine writes by default, the human pushes their work, and budgets and first-contact state belong to the whole session tree. If containment cannot be established or is lost, the session closes and every tool call is blocked.

## What it guarantees and what it does not

The design guarantees, once its gates pass on both platforms: no credential reachable from the sandbox through the known stores, the environment, IPC, other processes, or another session's brokers. No write to a persistence surface without the human. Nothing leaves the machine without first contact judged and budgets enforced. No default-branch write, deletion, administration change, or unapproved CI change through the brokers. No private-to-public write through a broker without the human once the session has read private data. The same, at least, for every subagent.

It does not protect against everything, and the residual risks are stated plainly in [docs/design.md](docs/design.md) under "Security model". The main ones follow.

pi itself, other extensions, and in-process MCP clients run on the host outside the sandbox. ikeda refuses tools from other extensions unless the policy declares them, but a declared tool runs unsandboxed.

The judge can be wrong in both directions. The deterministic floors bound the damage, git can recover local edits, and judged zones such as dotfiles and editor configs rely on it.

Small amounts of data can leave the machine within the read budgets, to hosts the judge allowed. Secrets in files outside the known credential stores are readable, and only the budgets bound what could leak.

On linux, a secret file that appears in the home directory outside the writable roots stays readable until ikeda's index of such files is rebuilt (at the next message the human types, or within 5 minutes). macos kernel patterns cover it at once.

A foreground command can plant a protected file or a bad `.git/config` key that a host tool acts on before the command ends and the scan reverts it. A pushed branch can trigger existing CI that runs with repository secrets.

In TUI mode raw bracketed pastes are captured before pi's editor strips them, so pasted text counts as the human's own words only in RPC mode or when an edited paste is missed by the detection heuristics.

The threat model covers a well-meaning agent that cuts corners and prompt injection through anything the agent reads. It does not cover a hostile local user, a malicious extension the user installed, or kernel exploits.

## Status

In development, linux first. P0, the spikes that check pi and srt behave as the design assumes, is complete on linux: every gate passed or took its named fallback, with evidence under [docs/evidence/](docs/evidence/). For example, the file worker inside srt served a 10 KB read in a median of 0.95 ms, and srt's own home-wide secret-file search took 17 s per command, so ikeda builds its own index instead (about 1.4 s for 1.97 million entries at session start). P1, the skeleton and test tooling, is complete.

P2a passed on linux: every `bash` call and `!` command now runs inside srt, verified in a real pi session started through the launcher. P2b passed on linux: the file tools (read, write, edit, grep, find, ls) run in a worker inside srt, and every one of 66,800 scripted symlink swaps was refused. P2c (tool ownership, modes, the broker channel, and the session-tree service) is built, reviewed, and committed, with its linux gate G-2c.1 unverified: on linux. P3a (git directory detection, the `.git/config` key allowlist, symlink-safe host file operations, the post-command scan, quarantine, and `/ikeda restore <id>`) is built, reviewed, and committed. P3a's post-command scan catches and reverts new protected working-tree files and absent policy `denyWrite` paths created by bash, and unlocks allowlisted `.git/config` edits for foreground narrow-profile commands while keeping `background` and `widened` profiles read-only. Clones containing tracked protected working-tree files are quarantined until P6's git broker can vouch for host-verified fetched commit OIDs. P3b is code-complete, reviewed, and committed across Unit 1 (macos Seatbelt profile edit with the two-rule `process-info-pidinfo` refinement and structural SBPL validation, persistent `python3` `sandbox_check` reaper, per-wrap `JAVA_TOOL_OPTIONS` credential deny on both platforms, platform denial reporting, and non-vacuous macos and linux canary probes) and Unit 2 (`src/approval/lane.ts`, `src/paths/stubs.ts`, and `sandbox_escalate` `kind: "protected"`, with sanitized confirmation dialogs, scan-locked atomic file commits, regular-file-only external protected bash grants, and serialized cross-session stub sweeps). P4 (the judge) is code-complete and committed across G-4.0 (human sign-off: work Mac starts with `cloudflare-ai-gateway/claude-sonnet-5-5` via cloudflare ai gateway with no personal keys, linux default remains `deepseek-v4-flash` through openrouter), Unit 1 (pure judge prompt, typed-text bracketed-paste and heuristic splitting, cache, and circuit breaker, approved with two open P2 notes by an independent reviewer), and Unit 2 (root `input` handling for interactive and RPC modes, script-backed widening with 8,192-byte cap and pinned mode-0400 copies, process-wide `ExclusivityLock` shared by `!` widened reruns alongside the 50,000-entry directory bound, external file-tool widening with `exactWritePath`, bounded native macos `readdirAt`, tree-service authority extensions, post-admission `readOnly` over-budget charging, and bounded approval dialogs, approved with zero issues by an independent reviewer). P5 (network plane and foreign-tool egress) is code-complete and committed across Unit 1 (approved with zero issues by an independent reviewer: pure host canonicalization and zone-aware IPv6 deny matching, `DENIED_RESOLVED_ADDRESSES` plus IPv6 transition range rejection, unauthenticated-GET-only unjudged admission with first-contact judging, `rawHeaders` preservation, BOM-preserving 8,192-byte judged body cap, `Sec-WebSocket-*` and `unshownBody` refusal, atomic multi-key `TreeService.chargeIfWithin` charging, and whole-token foreign-tool URL parsing) and Unit 2 (approved with one open P2 note by an independent reviewer: ikeda-registered `codemode` with `models: false` requiring explicit `policy.tools.codemode`, strict `builtin:mcp` alias and MCP resource tool gating, session-start `<agentDir>/mcp.json` snapshotting and descriptor-relative project MCP config refusal with remote endpoint validation across all tool classes, first-contact-only `sandbox-only` pass-through for registries and git hosts, escaped `action.bodies` in strict-mode and escalation dialogs, `BrokerChannel` routing `channel`, `git`, and `gh` under `ikeda.internal`, and deferred atomic egress charging). P6 (git broker, repository floor, and GitHub `private-to-public` visibility) is code-complete across Unit 1 (`9801e50`, committed, approved with zero issues by an independent reviewer: repository floor for git pushes and GitHub REST API routes with CI path detection, shared GitHub `private-to-public` visibility tainting, sanitized `{ file }` and `{ command }` credential resolution with `/ikeda doctor` token classification, and smart-HTTP pkt-line parsing) and Unit 2 (approved with notes by an independent reviewer: shared checked and pinned HTTPS transport across smart-HTTP git and GitHub REST, credential-free ephemeral loopback mirror relay with PAT and base64 Basic audit redaction and fixed broker-owned upstream error messages, 1 MiB `git-upload-pack` read validation and `budgets.netSession` atomic charging, 32-request and 4-push caps, 512 MiB aggregate body buffer bound, 120 s end-to-end deadline with client-disconnect cancellation, cross-process mirror locking and private staging init, explicit `atomic` push refusal, persisted `lastTip` branch continuity, final pre-send rechecks, host `pack-objects --revs` outbound pack regeneration, background credential and launch-visibility resolution failing closed with HTTP 503 on credential failure and gating writes until visibility is recorded, and judge execution even after human `ci-change` or `private-to-public` approval), passing `npm run check` (58 files, 2,066 tests) and `rpc` (8 files, 79 tests, including real `git` client end-to-end `test/rpc/git-broker.test.ts`) on macos, ahead of P7a (`gh` REST broker and shim). Four human-approved v0 scope and spike decisions also landed: `background.ts` and generic `apis[]` brokers are deferred to after v0 (with GitHub `private-to-public` moved into P6 and P7a), the v0 `gh` shim is trimmed to 7 typed operations plus read-only classified `gh api`, and P4, P5, P6, and P8 design details are tightened. unverified: the linux `srt` gates (`G-2c.1`, `G-3a.1`, `G-3b.1`, `G-4.1`, `G-5.1`, and `G-6.1` including its 1 GB thin-pack benchmark), G-4.1's live `model` suite, `G-6.2` (live GitHub scratch repository), the full macos checkpoint 1 `srt` run (`G-3b.2`), and the dogfood days (`G-2c.2`, `G-3a.2`, `G-4.2`, `G-5.2`, and `G-6.3`) have not run yet. The file worker now also runs on macos, through a small C addon ikeda carries pinned by its sha256, because macos lacks the linux interface the worker opens files through. Its symlink-swap tests have not yet run inside srt on macos.

Every place the build departs from the plan or the design, everything built beyond the plan, and everything deferred is recorded in [docs/ledger.md](docs/ledger.md), with its effect on security. Loosenings are listed first.

macos follows. Its gates run on a managed Mac when the human chooses, they do not block the linux build, and macos must pass them before ikeda replaces the old setup there. The first run, on 2026-12-03, passed DNS, local sockets, and the network proxy, passed the keychain gate only by editing the sandbox profile srt generates, and failed four gates: another process's environment was readable through `sysctl` (now addressed in P3b Unit 1 by `(deny process-info-pidinfo)` followed by `(allow process-info-pidinfo (target same-sandbox))` after bare deny crashed `env -i /bin/bash`), process cleanup missed its 50 ms budget (now implemented as a persistent `python3` `sandbox_check` reaper against a 150 ms budget), pip and brew failed under the proxy, and local ports cannot be opened without also exposing the Mac's own loopback services. The human decided each: ikeda edits srt's generated sandbox profile on macos with structural SBPL validation at every command, process cleanup gets a 150 ms budget there, pip and brew are unsupported inside the sandbox on macos (uv covers python packages), and with local binding off and `background.ts` deferred to after v0, macos sandboxed commands cannot bind local ports in v0 while `ownPortRules` stays ready for when `background.ts` returns. Two gates still need a rerun on the Mac.

The current gate-by-gate picture, and what waits on the human, is in [docs/status.md](docs/status.md).

## Built on

pi 1.8.0, pinned exactly (1.7.0 before 2026-12-03), and planned to be installed at a fixed path the sandbox cannot write. srt (sandbox-runtime) 0.0.83, pinned exactly. typebox 1.3.27. node 22.19 or later, with no build step. On linux, bubblewrap (`bwrap`) and srt's seccomp helper, whose absence is designed to stop startup. grep and find need ripgrep (`rg`) and fd (`fd` or `fdfind`) on the host `PATH`. On macos, Seatbelt through srt, and setup there must need no admin rights beyond what Homebrew needs.

Only the human bumps pins. A pi upgrade is meant to be one pin bump and one conformance run per platform.

## For contributors

Start with [AGENTS.md](AGENTS.md), which holds the read order, conventions, test layers, and prose rules. `npm run setup` installs dependencies and the git hooks, and `npm run check` is the offline gate (biome, tsc, boundary, pin, and prose checks, plus the `unit` and `plugin` tests). There is no CI: every check runs on a developer machine.

The docs form a chain, and each link traces to the one before it: the problem statement sets the requirements, the design says how they are met, the plan splits the work into phases with gates, and a gate passes only when its evidence is committed under `docs/evidence/`.

## Docs map

- [docs/problem.md](docs/problem.md): the problem, requirements R-1 to R-12, constraints, and threat model.
- [docs/design.md](docs/design.md): the approach, the two planes, the security model with its residual risks, decisions, and open questions.
- [docs/plan.md](docs/plan.md): phases P0 to P10, their gates, and fallbacks.
- [docs/status.md](docs/status.md): where the plan stands, in one page.
- [docs/ledger.md](docs/ledger.md): every deviation from the plan or design, every extra, and everything deferred, with its security effect and status.
- [docs/evidence/](docs/evidence/): one file per gate or finding, with the commands and measurements behind it.
- [docs/reference/pi-and-srt-notes.md](docs/reference/pi-and-srt-notes.md): pi and srt facts, each marked verified, refuted, or unverified.
- [docs/future/swarms.md](docs/future/swarms.md): ideas for later, not planned.
