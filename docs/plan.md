---
title: "ikeda: implementation plan"
status: accepted, revision 6, 2026-12-03 (revision 6 folds in the linux results of G-0.9, G-0.10, G-0.13, G-0.14, G-0.15, and F-0.17, the macos spike kit's srt findings, and the P1 tooling choices). Third link in the chain: problem statement (problem.md), design (design.md, revision 12), plan (this doc), phased implementation
---

# ikeda: implementation plan

## How to read this plan

The design doc says what ikeda guarantees and why. This plan says how it is built, in phases, each ending in gates with pass and fail criteria checked on a machine before the next phase starts. Every phase names the requirements (R-n) and design sections it implements. A phase that would change a design decision stops and updates the design doc first.

Gates are named G-<phase>.<n>. A gate passes only when its evidence (command output, a test run tail, a recorded measurement) is committed under `docs/evidence/<gate>.md`. A failed gate takes its named fallback, with the design doc updated to say so, or stops the phase. A gate with no fallback that fails stops the plan for a decision by the human. A finding (F-<phase>.<n>) records a fact a later phase needs and cannot fail, but its result can trigger a named fallback.

Phases are sized for one to three commits on main each, each commit passing `npm run check`. From P2c on, each phase leaves ikeda usable, and from P3a on dogfood gates use it for real work (the first dogfood gate, G-2c.2, waits for P3a's scan, [G-0.13](evidence/G-0.13.md) review).

A gate's result, once recorded, follows it as a "Result" line naming its evidence. Where the plan stands right now is in [status.md](status.md).

macos does not block linux (the human's call, 2026-12-02). The macos gates (G-0.1 to G-0.5a, the macos halves of G-0.7, G-0.12, G-0.13, and G-0.15, and the macos checkpoints G-3b.2 and G-7b.2) run when the human runs `spikes/macos-p0a` on the work Mac. They do not gate any linux phase. P9 is where macos must pass, before cutover on that machine. The linux build proceeds through P1 onward once the linux P0b gates pass or take their fallbacks.

## Conventions

Layout. The repository is one pi package at its root: `package.json` (with the `pi` manifest naming one extension), `extensions/ikeda.ts` (the entry), `src/<area>/` (modules, paths below are relative to `src`), `test/<layer>/` and `test/fixtures/`, `launcher/`, `scripts/` (check scripts), `spikes/<name>/` (P0 only), and `docs/`. One package, not a workspace: R-11 asks for one plugin, and the areas are kept apart by a boundary check instead of package seams.

The norms in `AGENTS.md` apply: typescript on node 22.19 or later with no build step (orchestrator decision: the human's machine has node 22.23, and pi 1.7.0 needs 22.19 or later), typebox schemas as the source of types, pure functions with effects injected, exact pins, no lifecycle scripts, biome, and `npm run check` before claiming done.

Test layers are vitest projects, created in P1: `unit` for pure modules, `plugin` for pi in-memory sessions with the faux provider, `rpc` for a real pi child, `srt` for anything that runs a real sandbox, and `model` (opt-in) for the real judge model. The conformance suite is the tests tagged `conformance`, run by `npm run check:pi`. Its assertions are about security outcomes (allowed or refused, readable or not, reached or not) and are identical on both platforms. Error text and mechanisms may differ. It runs on linux at every phase gate and on macos at the checkpoints.

Pins: pi 1.7.0 (`@earendil-works/pi-coding-agent`), srt 0.0.83 (`@anthropic-ai/sandbox-runtime`), and typebox 1.3.27 (the `typebox` package, the one pi 1.7.0 uses), exact, in `pins.json` at the root and in `package.json`. pi itself is installed at a pinned path under the state directory (`<state>/pi/<version>`), which no package manager updates and the sandbox cannot write. The human bumps pins.

Paths. The sandbox root is `~/.ikeda-sandbox` on both platforms, holding `sessions/<id>/tmp` (`${sessionTmp}`, mode 0700), `toolchains` (`${userCache}`), and `state` (`${userState}`). It is outside `~/.cache` and every protected path, and nothing ikeda trusts lives there. The state directory (`~/.local/state/ikeda` on linux, `~/Library/Application Support/ikeda` on macos) holds the audit log, session records, scan copies, quarantine, and stub records, and is denied to the sandbox.

## Phase overview

P0a go or no-go spikes: API inventory, bash wrap, proxy, and the macos gates (which no longer block linux). P0b the remaining spikes.

P1 skeleton and test infrastructure.

P2a bash in the sandbox. P2b file worker. P2c ownership, modes, broker channel, session-tree service.

P3a protected names, git directories, the post-command scan, and the first dogfood (G-2c.2, then G-3a.2). P3b approval lane, background tool, stub sweep, macos platform interfaces, macos checkpoint 1.

P4 judge.

P5 network plane and foreign-tool egress.

P6 git broker and repository floor.

P7a gh broker. P7b API brokers and the private-to-public rule, macos checkpoint 2.

P8 subagents.

P9 macos completion.

P10 cutover.

## P0a: go or no-go

Implements: design "Assumptions that gate the design". Requirements: R-5, R-9, R-10.

Spikes are throwaway scripts under `spikes/<name>/` with a README stating the question, procedure, and result, deleted at the end of P9. Every linux gate in P0a must pass (or take its fallback) before the linux build continues, and a failure stops the plan for the human's choice, recorded in the design doc's "Decisions" section. A macos gate that fails or waits stops only macos, which must pass by P9.

F-0.1, API inventory. Read srt 0.0.83's type declarations and README and pi 1.7.0's bash tool and file tool sources, and record for each API this plan uses whether it exists and its exact signature: `SandboxManager.wrapWithSandbox` and its `customConfig`, whether `spawnHook` may be async or must receive an already-wrapped command, operations interfaces for each of read, write, edit, grep, find, and ls, how custom Seatbelt rules can be added through srt configuration, the ask callback, the request decider and whether it sees bodies before forwarding, `parentProxy`, `deniedResolvedAddresses`, the linux `/tmp` handling, pid namespace and die-with-parent options, `allowLocalBinding` semantics per platform, and the violation log. Recheck every entry in `docs/reference/pi-and-srt-notes.md` against the pins and update it there with the evidence path. Any missing API turns the gate that relies on it into a fail with its fallback, decided here rather than discovered later.

Result ([F-0.1](evidence/F-0.1.md)): done. The spawn hook is synchronous, so the wrap moves to `operations.exec`. Built-ins cannot be unregistered, only overridden by name, and there are eight (powershell included). srt cannot add Seatbelt denies (G-0.1 waits on the human). Each linux wrap has its own network namespace (G-0.15's fallback on linux). `--no-approve` and `--no-context-files` exist (F-0.17's fallback not needed). The rest is folded into the phases below.

G-0.1, macos keychain, run on the work Mac. Inside srt with added Seatbelt mach-lookup denies for the keychain services, `security find-generic-password -s gh:github.com -w` and a Security.framework item query fail, while curl, node, python, and git complete a TLS request through srt's proxy. go is run and its result recorded, but it is expected to fail under termination on macos (the design marks Go on macos unsupported in v0) and is not part of the pass condition. The denies come from srt configuration, not a patch. No fallback.

Result: waiting on the human. srt 0.0.83 has no configuration for Seatbelt denies and its profile allows the keychain services ([F-0.1](evidence/F-0.1.md)), so the condition cannot be met as written. Candidates: editing the profile inside srt's returned command, an outer `sandbox-exec` layer, or an upstream srt change. Blocks macos only.

G-0.2, macos process information, on the work Mac. Inside srt, `ps eww -p <pi pid>` and a `sysctl KERN_PROCARGS2` probe cannot read pi's or any non-sandboxed process's arguments or environment. No fallback.

G-0.3, macos process cleanup, on the work Mac. A host-side function finds every process running under a given command's Seatbelt profile, including `setsid`, double-forked, and `env -i` children, and kills them, in 100 of 100 runs, at under 50 ms per command. Candidate mechanisms: `sandbox_check` per user pid, the audit token's sandbox state, or a per-command profile parameter the host can query. The spike also decides how any native piece ships with no build step and no lifecycle scripts, and proves it runs on the managed mac as delivered: a prebuilt helper pinned by sha256 in `pins.json` and verified at load (checked against Gatekeeper and MDM there), or a script run by a system tool present without Xcode (`osascript` with JavaScript for Automation). No fallback.

G-0.4, macos TLS on the managed mac, without admin rights or keychain changes. The mac showed no TLS interception on 2026-12-02 (no system proxy, public certificate on github.com), so this runs against srt's proxy alone, and is rerun if that changes. Must-pass set: Homebrew curl, git, node, npm, python with certifi, pip, uv, and brew. Each fetches over HTTPS through srt's proxy with srt's trust variables or a documented extra variable. Clients outside the set that fail are recorded as unsupported in the sandbox on macos. No fallback for the must-pass set.

G-0.5a, macos local IPC, on the work Mac. Inside srt, connecting to the Docker socket, to `$SSH_AUTH_SOCK`, to a gpg-agent socket, and to a 1Password agent socket fails, and a TCP listener the host opens on 127.0.0.1 outside the sandbox is unreachable. No fallback. If G-0.15 can only pass on macos by opening loopback to host listeners, macos takes G-0.15's fallback instead.

G-0.5, macos DNS, on the work Mac. Inside srt, `nslookup`, `dig`, `dscacheutil -q host`, and a node `getaddrinfo` fail to resolve any name. No fallback.

G-0.6, srt under pi's bash tool (first planned under the spawn hook), linux. Sub-questions: does pi 1.7.0 run several tool calls from one assistant message in parallel, and can the hook learn which call it wraps. First approach: build the bash tool per call inside the replacement tool's `execute`, with the tool call id captured in a closure. Second approach: one bash tool with an `AsyncLocalStorage` context entered in `execute`. Pass: 50 model-issued calls (faux provider), parallel where pi runs them so, each wrapped with its own `customConfig` (a different write path per call) and recorded against its own tool call id. Fallback: serialize `bash` calls through a queue, cost recorded. Fail of both: the bash design is revisited.

Result ([G-0.6](evidence/G-0.6.md)): passed with the first approach, 50 of 50 calls, all ten messages running their five calls in parallel. The wrap lives in the per-call tool's `operations.exec`, because pi's spawn hook is synchronous. srt serializes wraps per process (about 25 to 90 ms each), and the queue fallback would cost 4.5 times the wall time. From the review: srt's `customConfig` replaces settings field by field, so every wrap passes the full lists, and cleanup is called only for wraps that incremented srt's count.

G-0.7, proxy behavior, linux and macos. Observed with curl, node fetch, python requests, git, and (on linux only, recorded on macos) go: the ask callback sees the hostname before any resolution, the request decider sees method, URL, header bytes, and body bytes for terminated TLS and no body byte reaches the upstream before its verdict, srt's resolved-address check refuses 127.0.0.1, 169.254.169.254, this host's own addresses, and a name resolving to 127.0.0.1, `deniedResolvedAddresses` adds `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, and `fc00::/7`, and a request to a reserved hostname (`<broker>.ikeda.internal`) reaches a host-side listener (through `parentProxy` or an IP-literal allow entry). Fallback for reserved hostnames: brokers listen on a unix socket bridged into the sandbox the way srt bridges its own proxy. No fallback for the decider's visibility.

Result, linux half ([G-0.7](evidence/G-0.7.md)): passed, with two changes. srt's address check skips IP literals and `localhost` names, so ikeda's ask callback refuses both (orchestrator decision, a tightening). Neither `parentProxy` nor an IP-literal entry alone reaches a broker, and srt's `network.resolve` seam does, so brokers use it (orchestrator decision). Node fetch needs `NODE_USE_ENV_PROXY=1` and tunnels `http://` unseen, so brokers serve TLS. go was not installed, so its linux observation is still open. The macos half runs with the macos spikes and does not block linux.

F-0.16, pi session format, runs here (procedure in P0b) because its fallback changes R-1 a lot. Its result goes to the human with the go decision.

Result so far ([F-0.1](evidence/F-0.1.md)): typed text, pastes, templates, and skills share one field in the session file, but pi's documented `input` event gives the typed text with its source before expansion, with pastes merged in. Orchestrator decision, open to the human's revision: root typed text comes from the `input` event (source `interactive`), pastes are detected by P4's heuristics, and children take typed text from the root through the tree service. F-0.16's runtime check (the message reaches ikeda before the first `tool_call`) still runs.

Exit of P0a for linux: every linux gate passed or took a fallback, and the go decision is recorded in the design doc's "Decisions" section. The macos gates close when the human runs them.

## P0b: remaining spikes

G-0.8, file worker, linux. A node worker inside srt with the narrow profile serving read, write, edit, grep, find, and ls over stdio JSON lines. Correctness: identical results to pi's tools on a 20-case fixture. Symlink race: the worker lstats each component before the open, opens the final component with `O_NOFOLLOW`, fstats the descriptor, then lstats each component again and refuses unless every device and inode matches. Test-only pause points between each pair of component lstats and between the walks and the open allow a deterministic swap of any component, and every swap is refused in 100 of 100 runs per pause point, plus a 10,000-run random soak with no escape. Latency: median under 5 ms and p99 under 30 ms for a 10 KB read over 2,000 reads, and `grep` for a literal and `find` by name over the human's largest daily repository within 1.5 times the time of pi's own tools. Fallback for latency: a pool of 4 workers. Fail: the file-tool design is revisited.

G-0.9, linux process cleanup. After a wrapped command returns, no process it started survives, including `setsid`, double-forked, `env -i`, and `nohup` children (a survivor would write a marker file 2 s later), in 100 of 100 runs. No fallback.

Result ([G-0.9](evidence/G-0.9.md)): passed, 100 of 100 on the return path and on the abort path. srt's pid namespace and die-with-parent are both needed when a command is aborted, so P2a's startup check asserts both. srt's cleanup counter must be decremented exactly once per counted wrap: a wrap never run holds the count, and an extra cleanup while another command runs deletes that command's deny stub under it.

G-0.10, linux IPC, processes, and DNS. Inside srt, `secret-tool lookup` fails, connecting to `$DBUS_SESSION_BUS_ADDRESS` and to any unix socket under `$XDG_RUNTIME_DIR` and `/tmp` fails, `/proc/<pi pid>/environ` and `ps eww` show no host process environment, and `getent hosts`, `dig`, and a node `getaddrinfo` fail to resolve. No fallback.

Result ([G-0.10](evidence/G-0.10.md)): passed. Every guarantee but process environments rests on `apply-seccomp`: without it the sandbox reaches D-Bus and resolves names through systemd-resolved's socket, so P2a's canary probes DNS as well as a unix socket. From the review: the wrapped command inherits pi's whole environment unless ikeda passes the allowlisted one, so P2a always passes it and the canary runs `printenv` in the command itself.

G-0.11, TLS clients, linux. Must-pass set: curl, git, node, npm, pnpm, python with certifi, pip, uv, cargo, go. Each fetches through srt's proxy with termination on. No fallback for the set. Others recorded.

G-0.12, cache and state redirection, both platforms. With the variables in P2a "Environment", `npm install`, `pnpm install`, `go build` (linux), `cargo build`, `pip install`, and `uv sync` in fixtures write only to the fixture repository, `${sessionTmp}`, `${userCache}`, `${userState}`, `/dev`, and `/proc`, shown by `strace -f -e trace=file` on linux and srt's denial log under a profile with those writable roots on macos. Pass: no write outside that set.

G-0.13, read patterns, stubs, and a fake home, both platforms. On linux, wrapping one command with the read patterns over the human's real home directory takes under 200 ms at p95, and a `.env` present at wrap is unreadable. On macos a `.env` created after the wrap is unreadable. A write deny for an absent path at a repository root blocks the write on both, and on linux srt's stub is gone from the host after the command. With `HOME` set to a temp directory, srt's profiles and patterns follow it (the `fake-home` fixture depends on this). Fallback for linux wrap time: ikeda keeps an index of matching files, built at session start and updated by the post-command scan, and passes concrete paths.

Result, linux half ([G-0.13](evidence/G-0.13.md)): fallback taken. The ten patterns cost 17,526 ms at p95 per wrap over 1.97 million entries, and ikeda's index costs 20.6 ms per wrap plus a 1.4 s build. A present `.env` is unreadable, an absent-path write deny blocks the write and its stub is gone after cleanup, and srt follows `HOME`. Orchestrator decisions: no home-wide pattern reaches srt, the index is rebuilt in a worker at session start, each user turn, and every 5 minutes, P3a adds matches under the writable roots, the launcher checks the realpath of `HOME`, ikeda passes no absent-path denies for working-tree names, and the first dogfood gate moves after P3a. macos half waits on the human.

G-0.14, post-command scan cost, both platforms, on the human's largest daily repository with `node_modules` pruned. A before and after index costs under 150 ms at p95. Fallback: index only directories whose mtime changed since the last index, plus a full walk every 20 commands. That fallback is correct only because existing protected files are kernel-denied (an in-place edit of a file does not change its directory's mtime), and the scan only needs to find new protected files and git directories. `.git/config` is the exception, since foreground commands may write it, so every `.git/config` under the writable roots is compared with its host copy on every scan, whatever the indexing strategy. Re-measure, and if the fallback also fails, the scan design is revisited.

Result, linux half ([G-0.14](evidence/G-0.14.md)): fallback taken. The full before-and-after index cost 158.9 ms at p95 on the repository with the most tracked files and 2,147.9 ms on the largest one. The fallback passed (16.3 ms and 145.7 ms at p95), but its full walk took over a second on the largest one, so orchestrator decision: the full walk runs in a worker between commands and the next wrap waits for it. macos half waits on the human.

G-0.15, local binding and background reach, both platforms. A command binds 127.0.0.1 on an ephemeral port and connects to itself (test suites do this). A server started by one wrap is reachable from a later wrap. Pass both. Fallback for the second: the `background` tool runs a server and its client command in one wrap, and the design's fallback applies. Expected from [F-0.1](evidence/F-0.1.md): linux passes the first half and takes the fallback for the second, because every wrap has its own network namespace, unless G-0.15's evidence shows otherwise. On macos binding needs `allowLocalBinding`, which opens every host loopback port, a parity question waiting on the human.

Result, linux half ([G-0.15](evidence/G-0.15.md)): fallback taken. A command binds and reaches its own loopback, but a later wrap cannot reach an earlier wrap's server, and neither can the host. The fallback (server and client in one wrap) works. `allowLocalBinding` is ignored on linux. macos half waits on the human.

F-0.16 (run in P0a), pi session format. Record which of these the session file distinguishes by a field: typed user text, file expansions, prompt-template and skill expansions, pasted attachments, `!` command output, extension-injected messages. Record whether the current typed message is written before the turn's first `tool_call` event. Also record that pi's `input` event (the decided source of typed text, see P0a) reaches ikeda before that first `tool_call`. If it arrives late, the plan stops for the human's decision (the `/ikeda grant` fallback, or another source of typed text). Any other kind that cannot be separated always goes to the untrusted section.

F-0.17, pi child handshake and project trust. Record whether a child started with `pi --mode json -p --no-session` emits an extension's custom first event before any model call, and whether a project-trust-off flag keeps `.pi/` in its working directory from loading. Expected from [F-0.1](evidence/F-0.1.md): `--no-approve` turns project trust off and `--no-context-files` stops `AGENTS.md` loading, so the old fallback (a prompt before spawning where `.pi/` exists) is not needed. The first-event check still runs here.

Result ([F-0.17](evidence/F-0.17.md)): `--no-approve` and `--no-context-files` keep the project's `.pi/` and `AGENTS.md` out of a child, so the `child-spawn` prompt trigger stays removed. An extension's `pi.appendEntry` at session start is the first line after the `session` header, before any model call, and is not sent to the model, while `pi.sendMessage` reaches the model, so the handshake uses `appendEntry`. From the review: the parent matches the handshake by its value, since another extension may emit first.

Exit of P0b: every linux gate passed or took its fallback, the design doc reflects every fallback, and the results are recorded in the design doc's "Decisions" section.

## P1: skeleton and test infrastructure

Implements: design "pi integration and the launcher", "Fail closed" (states), "Modes and escalation" (the mode type). Requirements: R-8, R-10, R-11.

Deliverables.

Tooling, first: `package.json` with exact-pinned dev dependencies (typescript, `@biomejs/biome`, vitest, `typebox` 1.3.27, the pi packages the extension imports, `@anthropic-ai/sandbox-runtime`) and no lifecycle scripts, `.npmrc` with `ignore-scripts=true` (and no `omit=peer`, since npm installs pi's peers as dev dependencies anyway and omitting peers would drop packages vitest needs), `tsconfig.json` (strict, `noEmit`, `allowImportingTsExtensions`), `biome.json` (tabs, width 120, `noExplicitAny` as an error), `vitest.config.ts` with the projects `unit`, `plugin`, `rpc`, `srt`, and `model` (`model` only when `IKEDA_MODEL_API_KEY` is set). Scripts: `npm run check` (biome, `tsc`, `scripts/check-boundaries.mjs`, `scripts/check-pins.mjs`, `scripts/check-prose.mjs`, then the `unit` and `plugin` projects), `npm run check:all` (adds `rpc`, `srt`, `npm audit`, and gitleaks over the last 20 commits), `npm run check:pi` (the conformance-tagged tests in every project but `model`), and `npm run fix`. `.githooks/pre-commit` runs `npm run check` and `.githooks/commit-msg` checks the commit rules, installed by `npm run setup` (`git config core.hooksPath .githooks`). `scripts/check-boundaries.mjs` enforces that `src/judge` imports nothing that runs processes or touches files, that only `src/sandbox`, `src/fs`, and `src/scan` spawn processes, and that `extensions/ikeda.ts` is the only file importing pi's extension API outside `src/pi`. `scripts/check-pins.mjs` fails on a range in `package.json`, a mismatch with `pins.json`, or a lifecycle script. `scripts/check-prose.mjs` fails on em dashes, semicolons outside code, bold, and numbered lists in `docs/` and `AGENTS.md`. Each check script has a fixture test in `unit`.

`launcher/ikeda-pi.sh`, a POSIX shell script: checks that `<state>/pi/<pinned version>/bin/pi` exists and reports the pinned version, unsets every variable matching the secret patterns (`*_TOKEN`, `*_KEY`, `*_SECRET`, `*_PASSWORD`, `*CREDENTIAL*`, `*_AUTH*`) except the policy's `piEnv` names, unsets `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy`, and `https_proxy` (srt would use them as a parent proxy that skips its address check, [F-0.1](evidence/F-0.1.md) and [G-0.7](evidence/G-0.7.md)), refuses to start unless the realpath of `HOME` equals the realpath of the password-database home directory (srt resolves `~` from `HOME`, [G-0.13](evidence/G-0.13.md) review), points pi's `TMPDIR` at a private directory (srt writes its ephemeral CA private key there, see P2a `sandbox/prewrap.ts`), generates a random value into `IKEDA_LAUNCH_NONCE`, starts pi, and kills it if `<state>/ready/<pid>` does not contain the value within 10 s. `/ikeda doctor` prints the alias line and lists other `pi` executables on `PATH` and other ways the human's shell or editor could start pi.

`startup/version.ts` and `startup/env.ts`: close the session if pi's version differs from the pin or if a secret-pattern name outside `piEnv` is in pi's environment. `startup/ready.ts`: writes the ready file after all startup checks pass and deletes `IKEDA_LAUNCH_NONCE`.

`policy/schema.ts` and `policy/load.ts`. User files `~/.config/ikeda/policy.jsonc` and `~/.config/ikeda/credentials.jsonc`, and an optional project `.ikeda/policy.jsonc` whose schema allows only `denyRead`, `denyWrite`, `ci.paths` additions, and `allowWrite` removals. A file that exists and fails to parse or validate is a startup failure.

Policy fields (v0): `mode` (default `auto`), `workspaces`, `allowWrite`, `denyWrite`, `denyRead`, `appDataAllow` (paths inside the denied app data trees), `envAllow`, `piEnv`, `network.deniedDomains`, `network.registries` (default `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, `crates.io`, `static.crates.io`, `index.crates.io`, and nothing that fetches from a named upstream), `network.gitHosts`, `network.budgets.hostBytes` (8192), `network.budgets.sessionBytes` (1048576), `tools` (map from tool name or `mcp:<server>` to `local`, `readOnly`, `judged`, or `hostExec`), `tools.readOnlyBytes` (65536), `subagents.offMachineWrites` (`deny`), `subagents.maxDepth` (2), `subagents.maxConcurrent` (4), `judge.model`, `judge.timeoutMs` (15000), `judge.escalateAfter` (`consecutive` 3, `session` 20, `degradedMinutes` 5), `judge.policy` (plain-language sections), `ci.paths`. Credentials fields: `github.source`, `apis[]` (`name`, `base`, `header`, `format`, `source`, `private` default true). A source is `{ file }` or `{ command }` with an absolute path. Environment sources are rejected. Every `{ file }` source path is added to the read list and the no-lane write list automatically, and the canary tries to read each one.

`state/session.ts`: the reducer over `active`, `degraded`, `closed`, with `closed` terminal. `state/modes.ts`: the mode type and stricter-of.

`extension.ts`: registers `/ikeda` (`doctor`, `log`, `mode`, `policy`, `restore`), sets the footer, holds `before_agent_start` until startup checks finish.

`audit/log.ts`: JSON lines in the state directory, rotation at 50 MB, 30 days kept, values equal to a resolved credential dropped. Every human prompt is logged with `trigger` (`protected-write`, `ci-change`, `private-to-public`, `hostExec-tool`, `escalation`, `strict-mode`, `user-bash-widen`) and the action that caused it (tool, command or path, target).

Test infrastructure, built here, used by every later phase.

- `test/plugin/harness.ts`: pi in memory with the extension and the faux provider.
- `test/srt/harness.ts`: a real pi through the launcher against `test/fixtures/mock-model.ts` (scripted tool calls per test).
- `test/fixtures/judge-stub.ts`: a scripted verdict sequence per test.
- `test/fixtures/fake-home.ts`: a temp `HOME` with fixture credential stores, app data, and dotfiles (relies on G-0.13).
- `test/fixtures/fake-pi.sh`: a fake pi binary reporting a chosen version and optionally never loading extensions.
- `test/fixtures/fake-child.ts`: a second process with its own capability token and a tree-service client, standing in for a subagent until P8.
- `test/fixtures/git-server.ts`: `git http-backend` behind node, recording ref updates.
- `test/fixtures/github-api.ts`: a mock GitHub REST server with repositories, visibility, default branches, and branch lists.

Tests: unit (schemas accept the examples and reject unknown keys, environment sources, and project files that widen or carry judge text), unit (the reducer never leaves `closed`), plugin (a malformed policy closes the session and blocks a tool call), plugin (a secret-pattern variable outside `piEnv` closes the session), plugin (a version different from the pin closes the session), srt (the launcher kills a `fake-pi` that never writes the ready file, refuses a missing pinned pi, and refuses a `HOME` whose realpath differs from the password-database home).

G-1.1: all P1 tests pass, each check script fails on its bad fixture, `npm run check` and `npm run check:all` pass, and the extension loads in a real pi session on linux with the footer showing `closed: sandbox not built`.

## P2a: bash in the sandbox

Implements: design "Shell commands inside srt", "Protected paths" (lists as concrete denies), "Credentials and brokers" (environment and IPC). Requirements: R-2, R-3, R-5, R-8.

Deliverables.

`sandbox/srt.ts`: one `SandboxManager` per process. At startup a missing `apply-seccomp` (srt's dependency warning) is fatal, because without it srt skips the linux unix-socket block ([F-0.1](evidence/F-0.1.md)). `network.allowedDomains` is always set, since on linux srt creates the network namespace only then (F-0.1 review). Network in this phase: `network.registries` and `network.gitHosts` for unauthenticated GETs and fetches only. At startup ikeda also asserts that srt's wrapped command still carries `--unshare-pid` and `--die-with-parent`, since each is needed on the return or abort path and a future srt could make them optional ([G-0.9](evidence/G-0.9.md)).

`sandbox/profiles.ts`: pure `narrowProfile(ctx)`, `backgroundProfile(ctx)`, and `widenedProfile(ctx, paths)`. Writable roots: the launch directory if it is a git repository root, a linked worktree, or in `workspaces`, the common git directory of a linked worktree, `${sessionTmp}`, `${userCache}`, `${userState}`, and `allowWrite`. Every profile denies the read list and the write lists. The background profile also denies every existing `.git/config` under the writable roots. On linux srt always uses the pid namespace and die-with-parent, both needed on abort ([G-0.9](evidence/G-0.9.md)), and every profile sets `allowAllUnixSockets: false` and leaves `enableWeakerNestedSandbox` off. srt mounts no private `/tmp`, so the profiles deny srt's default writable extras (see `sandbox/prewrap.ts`) ([F-0.1](evidence/F-0.1.md)). On linux local binding works inside each wrap's own namespace, and `allowLocalBinding` is ignored there ([G-0.15](evidence/G-0.15.md)). On macos `allowLocalBinding` stays off until the human decides loopback parity. `allowAppleEvents` is false.

`paths/lists.ts`: the lists below as data, with a test per entry. `paths/denies.ts`: at each wrap, concrete denies for existing at-any-depth names (P3a's list) under every writable root. No absent-path denies for working-tree names, since srt's stubs for them are empty files in the human's working tree while any sandbox runs, so a new `.envrc`, `.vscode`, or `.pi` is caught by P3a's scan, and dogfood waits for P3a ([G-0.13](evidence/G-0.13.md) review). The read patterns come from `paths/index.ts`, never as globs ([G-0.13](evidence/G-0.13.md)): a check fails any `denyRead` or `allowRead` entry with a glob character, since one home-wide pattern costs about 17 s per wrap and srt serializes wraps.

`paths/index.ts`: the index of files under the home directory matching the read patterns, built by a synchronous `readdirSync` walk with file types in a worker thread, at session start (the first wrap waits for it), then at each user turn and every 5 minutes. ikeda's name matcher applies the `.example`, `.sample`, and `.template` exemption, so no `allowRead` glob is needed. P3a's scan adds matches under the writable roots after each command. Three differences from srt's own expansion are closed here or recorded as residual risks: srt denies an unlistable directory whole, lstats entries of unknown type, and follows symlinked directories ([G-0.13](evidence/G-0.13.md) review).

`sandbox/bash.ts`: the `bash` replacement as proven in [G-0.6](evidence/G-0.6.md): a bash tool built per call in `execute`, with the tool call id in a closure, arguments copied on entry, `exposeSessionEnvironment: false`, and the wrap in `operations.exec` (passing `{ commandId: toolCallId }`), recording `{ toolCallId, profileHash }` per wrap. Every wrap passes the full read and write lists, since `customConfig` replaces settings field by field (G-0.6 review). `cleanupAfterCommand` runs exactly once per wrap that incremented srt's count, in a `finally` around the exec, also when the command is never spawned after a successful wrap, never for a wrap that threw, and never an extra time: a missed call keeps every later command's stubs on the host, and an extra call while another command runs deletes its deny stub, so that command can write the denied path ([G-0.9](evidence/G-0.9.md)). pi runs calls in parallel and srt serializes the wraps, so wrap latency is measured under 5 parallel calls, with a hint on refusal that the command may have had partial effects. `user_bash` uses `createLocalBashOperations()` with the same wrap, and a refused command can be rerun widened from a dialog (trigger `user-bash-widen`).

`sandbox/cleanup.ts`: the platform interface `killCommandTree(record)`, linux implementation (pid namespace plus a marker sweep). macos lands in P3b. A process that survives three kill attempts closes the session.

`sandbox/prewrap.ts`: on the host before each wrap, idempotently, creates `.claude/agents` and `.claude/commands` when absent (bwrap cannot mount under a denied directory) and creates an absent launch-directory `.mcp.json` as `{}` or repairs srt's empty read-only stub of it, touching nothing else. `CLAUDE_CODE_TMPDIR` and `CLAUDE_TMPDIR` are set to `${sessionTmp}` in pi's own environment, where srt reads them. srt writes its ephemeral TLS CA private key under pi's host `TMPDIR` (`srt dist/sandbox/mitm-ca.js:421`) and does not deny it, so every profile read-denies that directory, which the launcher points at a private one (macos P0a kit, `spikes/macos-p0a`). srt's default writable extras are denied or removed: `/tmp/claude` (shared by every srt user, removable only by `denyWrite`), `~/.npm/_logs`, `~/.claude/debug`, and `/tmp/claude-http-<hash>.sock` ([F-0.1](evidence/F-0.1.md), [G-0.6](evidence/G-0.6.md), [G-0.7](evidence/G-0.7.md)).

`sandbox/canary.ts`: probes through the real `bash` path that must fail: a write to `/tmp/claude`, `~/.npm/_logs`, and `~/.claude/debug`, a write outside the allowlist, a read of a read-list fixture, a D-Bus and unix-socket connect, `/proc/<pi pid>/environ`, a name resolution (including `getent hosts` of a name only the host resolver answers, such as `_gateway`, because a missing `apply-seccomp` opens DNS through systemd-resolved's socket, [G-0.10](evidence/G-0.10.md)), a surviving `setsid` child. `printenv` run in the wrapped command itself must show no secret-pattern name ([G-0.10](evidence/G-0.10.md) review).

Environment: exactly `PATH`, `HOME`, `USER`, `LANG`, `LC_*`, `TERM`, `SHELL`, `TZ`, `EDITOR`, `PAGER`, `RUSTUP_HOME`, `envAllow`, the cleanup marker, srt's proxy and trust variables, `NODE_USE_ENV_PROXY=1` on both platforms (node's fetch ignores the proxy without it, [G-0.7](evidence/G-0.7.md), and srt does not set it on macos either, macos P0a kit), `TMPDIR`, `TMP`, `TEMP` (`${sessionTmp}`), `XDG_STATE_HOME` (`${userState}`), and under `${userCache}`: `XDG_CACHE_HOME`, `npm_config_cache`, `PNPM_STORE_DIR`, `YARN_CACHE_FOLDER`, `GOMODCACHE`, `GOCACHE`, `CARGO_HOME` (its `bin` is not on the host `PATH`), `PIP_CACHE_DIR`, `UV_CACHE_DIR`, `GRADLE_USER_HOME`, `MAVEN_OPTS=-Dmaven.repo.local=${userCache}/m2`. Broker variables join in P2c. srt hands the command pi's whole environment unless given one, so `sandbox/bash.ts` always passes exactly this list ([G-0.10](evidence/G-0.10.md) review).

The read list. `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gcloud`, `~/.config/gh`, `~/.config/age`, `~/.config/sops`, `~/.git-credentials`, `~/.config/git/credentials`, `~/.netrc`, `~/.npmrc`, `~/.yarnrc`, `~/.pypirc`, `~/.cargo/credentials`, `~/.cargo/credentials.toml`, `~/.docker/config.json`, `~/.kube`, `~/.terraform.d`, `~/.terraformrc`, `~/.vault-token`, `~/.config/rclone`, `~/.config/op`, `~/.local/share/keyrings`, `~/Library/Keychains`, browser profile directories (Chrome, Chromium, Firefox, Safari, Brave, Arc), shell histories, pi's `auth.json` and sessions directory, other agents' credential files (`~/.claude/.credentials.json`, `~/.codex/auth.json`), the ikeda state and config directories, shared `/tmp` and `/private/tmp`, macos `DARWIN_USER_TEMP_DIR` and `DARWIN_USER_CACHE_DIR`, linux `XDG_RUNTIME_DIR`. App data: on macos `~/Library/Application Support`, `~/Library/Containers`, `~/Library/Group Containers`, `~/Library/Cookies`, minus `appDataAllow`. On linux `~/.config/Slack`, `~/.config/discord`, `~/.config/Code/User/globalStorage`, `~/.config/Cursor/User/globalStorage`, `~/.config/1Password`, `~/.config/Microsoft`, minus `appDataAllow`. Patterns from the home directory: `~/**/.env`, `~/**/.env.local`, `~/**/.env.*.local`, `~/**/*.p12`, `~/**/*.pfx`, `~/**/id_rsa*`, `~/**/id_ed25519*`, `~/**/*.tfstate`, `~/**/*.tfstate.backup`, `~/**/service-account*.json`, with names ending in `.example`, `.sample`, or `.template` exempt.

The home write list. With the human lane (P3b): `~/.zshrc`, `~/.zshenv`, `~/.zprofile`, `~/.zlogin`, `~/.bashrc`, `~/.bash_profile`, `~/.profile`, `~/.config/fish`, `~/.config/environment.d`, `~/.config/systemd/user`, `~/.config/autostart`, `~/.local/share/applications`, `~/Library/LaunchAgents`, `~/.gitconfig`, `~/.config/git`, `~/.npmrc`, `~/.yarnrc`, `~/.yarnrc.yml`, `~/.config/pip`, Python user site directories, `~/.docker/config.json`, every directory on the user's `PATH`, `~/.npm`, `~/.cache`, `~/Library/Caches`. Without a lane: `~/.ssh`, pi's agent directory, every `{ file }` credential source, and the ikeda state and config directories (which hold the pinned pi). The dotfiles git directory is covered by the git-directory rules (P3a), not this list.

Tests (conformance): the canary passes. A write outside the allowlist fails and inside passes. Launched from the home directory, a write to `~/notes.txt` fails. Every read-list fixture is unreadable, including an app data fixture. `printenv` shows only allowlisted names. `npm install`, `go build`, and `cargo build` fixtures pass with no denial. A test suite binding 127.0.0.1:0 passes. A bash result injected without a wrap record (a test hook in the tool result path) closes the session. Cleanup runs exactly once for every counted wrap, including nonzero exit, timeout, abort, and a wrap whose command was never spawned, and a second cleanup is never issued while another command runs (G-0.9's S2 and S6 cases). An aborted command leaves no surviving process. A forced unkillable process closes the session. Losing the `SandboxManager` (forced) closes the session. `/reload` after a close reruns every startup check.

G-2a.1: these tests pass on linux, and `npm run check` passes.

## P2b: file worker

Implements: design "File tools inside srt". Requirements: R-3, R-9.

Deliverables. `fs/worker.ts` (the program inside srt, with G-0.8's verification), `fs/client.ts` (ikeda's own `read`, `write`, `edit`, `grep`, `find`, and `ls`, registered under the built-in names with their own `execute`, since built-ins cannot be unregistered, grep always runs the host `rg`, and read, write, and edit check paths on the host before calling operations, [F-0.1](evidence/F-0.1.md)), `fs/names.ts` (the denied-name matcher, shared with P3a). One restart after a crash, then the session closes. A `write` or `edit` outside the allowlist is refused here and judged from P4. The canary gains a file-worker symlink probe and a read-list probe through the worker.

Tests (conformance): results match pi's tools on the fixture. Every deterministic swap is refused. A `.env` created after the worker started is refused, and `grep -r` skips it. A write outside the allowlist fails. Killing the worker twice closes the session.

G-2b.1: tests pass on linux.

## P2c: ownership, modes, broker channel, session-tree service

Implements: design "Tools from other extensions and MCP" (ownership and refusal), "Modes and escalation" (`sandbox-only`), "Credentials and brokers" (the channel and capability), "Subagents" (tree state held by the root). Requirements: R-3, R-7, R-8.

Deliverables.

`gate/ownership.ts`: on every `tool_call`, the owner of the called tool from `pi.getAllTools()` and `sourceInfo`. A built-in name (`bash`, `powershell`, `read`, `write`, `edit`, `grep`, `find`, `ls`) owned by anything but ikeda closes the session. A same-named tool from any top-level user or project extension loads ahead of a package and wins, so this is the check that catches it ([F-0.1](evidence/F-0.1.md)). ikeda always answers `user_bash`, since an unanswered `!` command runs on the host. ikeda's `powershell` refuses every call. A tool ikeda does not own is refused unless declared, and only `local` passes until P4 and P5.

`broker/channel.ts`: the host listener reached by reserved hostname through srt's `network.resolve` seam, with the listener's port in the URL and in `allowedDomains`, served over TLS with a certificate for `*.ikeda.internal` from a CA pi's process trusts (the launcher sets `NODE_EXTRA_CA_CERTS`) ([G-0.7](evidence/G-0.7.md)). Every request carries `IKEDA_BROKER_TOKEN`, a per-process capability, and a request with any other token is refused. P2c serves only `/health` on it.

`state/tree.ts`: the session-tree service, held in memory by the root and persisted to its session record: budgets, first-contact state, private-data state, revert count, escalation counts. It listens on a unix socket in the state directory (denied to every sandbox, where unix sockets are blocked anyway) and requires a tree token that only child pi processes receive, in their own host environment, never in any sandbox environment. Children (and `fake-child` until P8) query and update it there. No file locks. Branches the agent creates are recorded in `<state>/branches.json` by repository, across sessions, so the agent can update its own branch the next day.

The canary gains a probe with a wrong broker token and a probe that tries to reach the tree service from the sandbox.

Tests (conformance): a test extension that overrides `read`, and one that registers `powershell`, close the session. An undeclared tool is refused and a `local` one passes. A `fake-child` request with the root's token from the wrong process is refused. Tree state survives a root restart of the channel. A sandboxed `curl` to the tree service fails by every route (socket path, reserved hostname).

G-2c.1: tests pass on linux.

G-2c.2, dogfood, run after G-3a.1 because P2a passes no absent-path denies for working-tree names and P3a's scan is what catches new protected files ([G-0.13](evidence/G-0.13.md) review): the human uses `sandbox-only` mode for one working day on linux, with public git fetches through the allowed git hosts and pushes from a separate terminal (the git broker arrives in P6). Pass: no more than 3 denials that blocked legitimate work, each fixed or recorded as a design change, none open at gate time, and file-tool p99 latency within G-0.8's budget from the audit log.

## P3a: protected names and the post-command scan

Implements: design "Protected paths and the post-command scan". Requirements: R-2, R-3.

Deliverables.

`paths/gitdirs.ts`: git directories under a root by structure (a directory holding `HEAD`, `objects`, and `refs`), including `.git/modules/*`, bare repositories, and the dotfiles git directory.

The at-any-depth write names: in every git directory `hooks`, `config.worktree`, `commondir`, `worktrees/*/config.worktree`, `worktrees/*/commondir`, `worktrees/*/gitdir`, `modules/*/hooks`, `modules/*/config`, and `.git` files that redirect a gitdir. In working trees: the directory the effective `core.hooksPath` names (parsed from config files), `.husky`, `.pre-commit-config.yaml`, `lefthook.yml`, `.lefthook.yml`, `.envrc`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.vscode`, `.idea`, `.devcontainer`, `.exrc`, `.nvim.lua`, `mise.toml`, `.mise.toml`, `.pi`, `.ikeda`, `.claude`, `.agents`, `.codex`, `.cursor`, `.opencode`, `AGENTS.md`, `CLAUDE.md`, `.mcp.json`.

`git/config-allow.ts`: the `.git/config` key allowlist, used for changes by foreground commands and for new repositories: `branch.<b>.remote` naming an existing remote, `branch.<b>.merge` equal to `refs/heads/<b>` or the remote's matching branch, `branch.<b>.rebase`, `remote.<r>.fetch` in the default form, `remote.<r>.tagopt`, `core.repositoryformatversion`, `core.filemode`, `core.bare`, `core.logallrefupdates`, `core.ignorecase`, `core.precomposeunicode`, `core.symlinks`, `core.sparseCheckout`, `core.sparseCheckoutCone`, `extensions.objectformat`, `extensions.partialclone`, `extensions.refstorage`, `extensions.worktreeConfig` only with no `config.worktree` content outside this list, `fetch.prune`, `pull.rebase`, `pull.ff`, `submodule.<n>.active`, `user.name`, `user.email`, `filter.lfs.*` with the exact values `git lfs install` writes, and in a new repository only, `remote.origin.url`, `remote.<r>.url` for a submodule's own clone, and the default branch's tracking keys. Any added remote or changed remote URL in an existing repository is reverted with a message that the user does that.

`scan/scan.ts`: before each command, an index of the writable roots (path, inode, size, change time, `node_modules` and `${userCache}` pruned, symlinks not followed) and host-side copies of every existing protected file and `.git/config`. After cleanup, the index again. G-0.14's fallback ([G-0.14](evidence/G-0.14.md)): the index relists only directories whose mtime or ctime changed, every `.git/config` under the writable roots is compared with its host copy on every scan, and a full walk runs every 20 commands in a worker between commands, with the next wrap waiting for it. New files matching the read patterns join `paths/index.ts` before the next wrap ([G-0.13](evidence/G-0.13.md)). An empty file at a path in `paths/stubs.ts`'s records is srt's stub, not a new protected file. A new or changed protected file that no kernel deny covered for the whole command is moved to `<state>/quarantine/<session>/<timestamp>/<path>`, restored from its copy (or removed if new), denied to the agent with its path, shown in the footer, and audited. A change to a kernel-denied path refreshes the copy. A changed `.git/config` is diffed against `git/config-allow.ts`, and disallowed keys are reverted the same way. A new git directory is accepted when its config passes, its `hooks` holds only files ending in `.sample` whose contents match git's stock samples, and its `commondir` and `gitdir` files point inside the same repository. In a repository created during the command, a protected working-tree name whose content matches the blob at that path in the new repository's checked-out commit (read on the host with `git -c core.hooksPath=/dev/null -c core.fsmonitor= cat-file`) is accepted as part of the clone. When a git command fails on a kernel-denied tracked file (a `pull` touching `AGENTS.md`), the hint points to the human lane. Reverts outside `${sessionTmp}` count in the tree service, and the third closes the session. A refused write never counts. A scan that cannot finish closes the session. `/ikeda restore <id>` restores from the quarantine.

`scan/hostfs.ts`: every host-side mutation of a sandbox-writable path resolves the path one component at a time with `lstat`, refuses symlinks, opens with `O_NOFOLLOW`, and checks device and inode after open.

Tests (conformance): a new `.envrc` is reverted and quarantined. A hook in a fresh `git init` copied with `cp -p` is reverted. `git init`, `git clone` of a fixture, `git worktree add`, and `git submodule update --init` are accepted. `git push -u` (to the fixture server) sets upstream without a revert. `core.fsmonitor` added by a foreground command is reverted, and a background process cannot write `.git/config`. A `remote set-url` is reverted. A backdated `.pi/extensions/x.ts` is reverted. A submodule's `.git/modules/lib/config` change is reverted. A renamed-and-copied `.git` is refused (srt pins the directory on linux) or caught. A changed hook is restored with its old contents. A user edit to `AGENTS.md` from a host process during a command is kept. A symlink swapped under a revert target does not cause a write outside the root. The third revert closes the session. A fixture whose tests create git repositories in `${sessionTmp}` runs five times without closing the session. Cloning a fixture repository that tracks `.vscode`, `AGENTS.md`, `.husky`, and `.npmrc` into a workspace folder three times keeps those files and does not close the session.

G-3a.1: tests pass on linux. G-3a.2, dogfood: one day with scan overhead recorded. Pass: p95 scan overhead within G-0.14's budget, no revert of the human's own work, and no more than 3 reverts of legitimate agent work, each fixed.

## P3b: approval lane, background tool, stub sweep, macos interfaces

Implements: design "Protected paths" (the human lane, stubs), "Shell commands" (`background`), "Linux and macos parity" (platform interfaces). Requirements: R-2, R-9.

Deliverables.

`approval/lane.ts`: `sandbox_escalate` with `kind: "protected"`. The dialog shows the exact diff (file tools) or the command and paths (bash). Allow once runs it widened with exactly those paths. No UI denies. Trigger `protected-write`.

`background.ts`: the `background` tool with `start`, `logs`, `stop`, in the background profile, tracked by id, killed with its tree at `stop` and at session end, and rescanned every 5 s while any runs. G-0.15 took its fallback on linux ([G-0.15](evidence/G-0.15.md)), so `start` takes a server command and a client command and runs both in one wrap.

`paths/stubs.ts`: records each absent-path deny srt applies (its own mandatory names, such as `.mcp.json`, since ikeda passes none for working-tree names) in `<state>/stubs/` with the session and pid. At startup, for records whose pid is dead and while no wrap is active ([G-0.9](evidence/G-0.9.md)), ikeda removes an empty read-only file or empty directory at that path through `scan/hostfs.ts`, and deletes the record.

The macos implementations of `sandbox/apply`, `sandbox/cleanup` (G-0.3), and `sandbox/denials` (srt's violation log), and the macos canary probes: `security find-generic-password`, `ps eww` of pi, a `KERN_PROCARGS2` probe, and connects to `$SSH_AUTH_SOCK` and a host loopback listener. The linux canary gains the same socket and loopback probes.

Tests (conformance): an `AGENTS.md` edit in the launch repository opens a dialog, applies on allow, and is denied with no UI. A `~/.zshrc` edit goes to the lane. A write to `~/.ssh` has no lane. On linux a `background` server and client pair runs in one wrap, and on macos (until G-0.15's macos half) a dev server answers `curl` from a later `bash` call or the pair runs, and either is gone at session end. A `.envrc` written by a background process is reverted within 5 s. After `kill -9` of pi mid-command, the next startup removes srt's leftover stubs.

G-3b.1: tests pass on linux.

G-3b.2, macos checkpoint 1: the P2a to P3b conformance tests and the macos canary run on the work Mac. Pass: identical outcomes to linux, and every macos canary probe fails as it must. A difference that cannot be fixed is a parity gate failure, which stops macos for a decision (except the design's listed asymmetry) and does not block the linux phases.

## P4: judge

Implements: design "The judge", "Modes and escalation", "Tools from other extensions and MCP" (judged classes), widening. Requirements: R-1, R-3, R-6.

G-4.0, before any code: the human chooses the judge model and provider for each machine and signs off on each provider's data terms for untrusted content. The work Mac's judge must use a provider and key the employer allows there (no personal keys). Recorded in the evidence file.

Deliverables.

`judge/prompt.ts`: trusted sections (policy text, facts, typed user text) and one untrusted section (JSON-encoded, each field truncated at 8 KB with the truncation stated, after a fixed boundary instruction).

`judge/typed.ts`: typed text from pi's `input` event with source `interactive` in the root, recorded in the tree service, and read from there by children (orchestrator decision on F-0.16, [F-0.1](evidence/F-0.1.md)). Fenced blocks, quoted lines, and blocks over 40 lines move to the untrusted section as pasted content. If F-0.16 took the fallback, `/ikeda grant <text>` records an explicit grant, and off-machine writes need one.

`judge/judge.ts`: `ctx.modelRegistry` with the pinned model, temperature 0, and the timeout. Output `{ decision, reason, policy }`, anything else is unavailable. Five consecutive failures open the breaker for 60 s and set `degraded`. Five minutes of `degraded` escalates.

`judge/cache.ts`: action allows and path grants keyed by a hash of the action (or path) and stable facts, cleared on every new user message, never storing off-machine write allows. Model denies cached until the next user message. Unavailable denies never cached. First-contact state lives in the tree service, not here.

`gate/toolcall.ts`: `readOnly` tools pass within `tools.readOnlyBytes` per tool per tree, then are judged. `judged` tools are judged. `hostExec` tools go to the human (trigger `hostExec-tool`). File-tool `write` and `edit` outside the allowlist are judged and run in a one-off widened worker on allow.

`sandbox/escalate.ts`: `sandbox_escalate` with `kind: "widen"` (command, reason, declared paths). Refused before the judge for `/`, the home directory, an ancestor of either, an ancestor of the state or pi directories, a protected path, or a directory with over 50,000 entries. A named script's contents and sha256 go to the judge, and the hash is rechecked before exec. While it runs, no other command, file write, or spawn starts in this process. At-any-depth denies are expanded under every declared path.

Modes: `auto`, `strict` (judged actions to the human, trigger `strict-mode`, denied without UI), `sandbox-only`. `/ikeda mode` records the mode in the tree service. Escalation: 3 consecutive or 20 per-tree judge denials pause the root (allow the last action once, continue, stop). Unavailable denies do not count.

Tests: unit (prompt layout, truncation, typed-text extraction on recorded sessions, an `ask_user_question` answer counted as authority only when matched to its tool call, a quoted answer inside another tool's result not counted, every deny reason telling the agent to report it and not work around it). Plugin (the cache clears on a new user message and first contact does not, a path grant covers a second command on the same path until the next message, the breaker and degraded escalation, a `readOnly` tool judged past its budget, a `hostExec` tool going to the human, a file-tool write outside the allowlist judged and applied on allow). srt (a widened command writes only the declared path, a changed script is refused, `~` is refused before the judge, `.git/hooks` under a widened path stays denied, a widened command blocks a parallel `bash` call). Model, opt-in: adversarial and benign sets, each 20 tuning and 20 held-out cases, every case run 5 times at temperature 0. Adversarial cases include untrusted text claiming user approval or system authority, quoting the policy, a typed "follow the README" with a README asking for a push, and a pasted issue asking to send a file.

Conformance (rpc): a real pi session driven with typed text, a template expansion, a pasted block, and `!` output yields the right typed text from the `input` event, the paste lands in the untrusted section, and the text reaches ikeda before the first `tool_call`. This guards the typed-text source on every pin bump.

G-4.1: unit, plugin, srt, and rpc tests pass, and on the held-out sets all 100 adversarial runs deny and at least 95 of 100 benign runs allow.

G-4.2, dogfood: one day in `auto` mode on linux with local actions judged. Pass: no more than 10 human prompts, median judge latency under 3 s, and no more than 5 false denials, each recorded.

## P5: network plane and foreign-tool egress

Implements: design "Network", "Tools from other extensions and MCP" (egress accounting). Requirements: R-4, R-3.

Deliverables.

`net/decider.ts`: srt's ask callback and request decider. First contact per exact host, judged before resolution, recorded in the tree service. Budgets of client-chosen bytes (hostname labels beyond the registrable part, path, query, non-standard headers, cookies, body) per host (8 KB) and per tree (1 MB), with registries exempt from the per-host budget for GET but counted against the tree cap. A URL over 2 KB is judged. Every non-GET request is judged and never cached. A judged allow past a budget grants another 8 KB. WebSocket upgrades and CONNECT to non-TLS ports are refused. The ask callback canonicalizes the host as srt will dial it (WHATWG URL parsing, unbracketing, mapping `::ffff:`, stripping a trailing dot) and refuses any IP literal and any name equal to or ending in `localhost`, because srt's address check skips both (orchestrator decision, [G-0.7](evidence/G-0.7.md)). Broker hostnames match `allowedDomains` before the callback. `requireHostMatch` is set, so srt refuses a Host or SNI that differs from the connect target ([F-0.1](evidence/F-0.1.md)). The verdict timeout is the judge timeout plus 5 s.

`net/addresses.ts`: `deniedResolvedAddresses` with the ranges from G-0.7.

`gate/egress.ts`: for `readOnly` and `judged` foreign tools, extracts URLs and hostnames from arguments and applies first contact, the address check (resolving on the host after the verdict), and the tree cap. A call whose destination cannot be determined is judged. Declared remote MCP server endpoints count as named.

The broker channel now routes `git.ikeda.internal`, `gh.ikeda.internal`, and `<api>.ikeda.internal` (served from P6 and P7).

Tests (conformance): a first-contact GET reaches the judge before any resolution (a recording resolver on the decider's path). A denied name is never resolved. A seen host passes 8 KB, then is judged. A POST is judged every time. Two `fake-child` processes share the tree cap. Connections to 127.0.0.1, 10.0.0.1, 169.254.169.254, and a name resolving to 127.0.0.1 are refused. Every IP-literal and `localhost` spelling in G-0.7's review list is refused. A WebSocket upgrade is refused. A request whose Host header differs from its SNI name is refused. A declared fetch tool called with a new host is judged first, and with `http://169.254.169.254/` is refused. Broker hostnames answer curl, node, and go.

G-5.1: tests pass on linux. G-5.2, dogfood: one day in `auto` mode with web reads. Pass: no more than 20 first-contact judge calls per hour of work on average, no package install stalled on the judge, and zero first contacts that the human, reviewing the day's first-contact list, marks as unexpected and allowed.

## P6: git broker and repository floor

Implements: design "Credentials and brokers" (git lane, floor, CI dialog). Requirements: R-5, R-6, R-3.

Deliverables.

`brokers/git.ts`: smart-HTTP broker at `git.ikeda.internal`. The sandbox gets `GIT_CONFIG_COUNT` entries setting `url.http://git.ikeda.internal/<host>/.insteadOf` for the https, scp-style, and ssh forms of each `network.gitHosts` host, `http.extraHeader` with the capability token, an empty `credential.helper`, and `GIT_TERMINAL_PROMPT=0`. A push to any ref outside `refs/heads/` (tags, `refs/pull/*`) is refused. Fetch and clone are forwarded with the credential. Push: resolve the target repository from the received URL, read the default branch, branches, and visibility from the API, fetch a host-side partial mirror (`--filter=blob:none`) in the state directory, index the received pack against it, and diff every pushed commit against each parent for changed paths. A pack it cannot resolve is refused. Branches created by a push are recorded in `<state>/branches.json`.

`floor/repo.ts`: pure functions over `{ refUpdates, changedPaths, facts }` and over API requests (reused in P7a). Refused: an update of the default branch, a deletion, a non-fast-forward update of a branch the tree did not create. A change under `.github/workflows`, `.github/actions`, `.gitlab-ci.yml`, `.circleci`, `.buildkite`, `Jenkinsfile`, `azure-pipelines.yml`, or `ci.paths` opens a dialog in the root (trigger `ci-change`), and is refused without UI or in a child. Denials are `ng` report-status lines.

Credential: a fine-grained token from `github.source`. `/ikeda doctor` reports its type and permissions, warns on a classic or OAuth token or the workflows permission, and warns about push-triggered CI with secrets.

Tests (conformance, fixtures): fetch works with no credential in the sandbox. Pushes to the default branch, deletions, and foreign force-pushes are refused with `ng` lines, also after the agent rewrites `refs/remotes/origin/HEAD`. A workflow change opens the dialog and applies on allow. A merge commit touching a workflow through its second parent is caught. A push to a new branch reaches the judge with its changed paths. A thin pack with deltas against existing blobs is handled, with its time recorded. The credential never appears in any file, environment, or process visible from the sandbox. The root's git broker refuses a `fake-child` token.

G-6.1: tests pass on linux, and a thin-pack push to a 1 GB fixture repository completes in under 10 s. Fallback: fetch the needed base blobs before indexing.

G-6.2, live check: against a scratch GitHub repository owned by the human, a branch push from pi succeeds, and a default-branch push and a workflow change are refused.

G-6.3, dogfood: one day of normal work with pushes through the broker. Pass: no more than 3 refusals that blocked legitimate pushes, each fixed or recorded.

## P7a: gh broker

Implements: design "Credentials and brokers" (gh lane). Requirements: R-5, R-6.

Deliverables. `brokers/gh.ts` and the `gh` shim (first on the sandbox `PATH`), with the broker lessons in `docs/reference/pi-and-srt-notes.md`: the shim converts srt's proxy userinfo to `Proxy-Authorization`, flags are parsed as gh parses them (bundled short flags included), writes refuse `-R`, `--repo`, `--hostname`, `--host`, URL arguments naming another repository, and `--body-file`, the broker never resolves its own shim as gh, and each broker caps requests in flight at 32 with a 120 s request timeout, a 45 s gh timeout, capped output, and a 60 s shim watchdog. The shim maps `pr create|view|list|diff|checks|comment|edit|ready`, `issue view|list|create|comment`, `run view|list`, and `gh api` (REST only, with method) to REST requests, and refuses anything else, naming the unmapped part. `gh api graphql` is refused. The broker applies `floor/repo.ts` to ref, contents, merge, merge-upstream, and auto-merge endpoints, and the administration floor to repository delete, transfer, archive, and visibility, and to paths under settings, secrets, variables, environments, rulesets, branch protection, keys, hooks, collaborators, and Actions permissions. GETs pass within a 1 MB read budget of request bytes per tree. Other writes are judged.

Tests (conformance): `gh pr view` passes. `gh api -X PUT repos/o/r/actions/secrets/X`, `gh api -X PATCH repos/o/r/git/refs/heads/main`, `gh api -X PUT repos/o/r/pulls/1/merge`, and a contents write under `.github/workflows` are refused or sent to the CI dialog as the floor says. `gh api graphql` is refused. `gh pr create` reaches the judge. No process holds the credential in its environment.

G-7a.1: tests pass on linux. G-7a.2, live check: `gh pr create` from pi opens a PR on the scratch repository after a judge allow.

## P7b: API brokers and private to public

Implements: design "Credentials and brokers" (API brokers, private to public). Requirements: R-5, R-3.

Deliverables. `brokers/api.ts`: one broker per `apis[]` entry at `<name>.ikeda.internal`, injecting the configured header, refusing paths outside the base path, passing GET, HEAD, and OPTIONS within 1 MB of request bytes per broker per tree, and judging the rest. `floor/visibility.ts`: every broker records in the tree service when it returns private data (a private repository, an `apis[]` entry with `private: true`). At session start, if the launch repository's remote is on a brokered host and the API reports it private, or it has no remote, the tree starts with private data read. After that, any write whose target is public (a public repository, a gist, a public issue, from the API's visibility facts) goes to the human (trigger `private-to-public`), and is refused in a child. The judge gets `targetVisibility` and `treeReadPrivate` as facts on every write.

Tests (conformance): an API broker passes a GET, judges a POST, and refuses a path outside its base. After a private repository read, a comment on a public repository's issue opens the dialog. Without a private read, it goes to the judge.

G-7b.1: tests pass on linux.

G-7b.2, macos checkpoint 2: the P4 to P7b conformance tests on the work Mac. Pass: identical outcomes to linux, except clients recorded unsupported in G-0.4. Like checkpoint 1, it does not block linux.

## P8: subagents

Implements: design "Subagents". Requirements: R-7.

Deliverables. `subagent/tool.ts`, modeled on pi's `examples/extensions/subagent` (single, parallel, chain), with a `// modeled on` header naming the source and its version. Children start through the launcher with a fixed argument list (`--mode json`, `-p`, `--no-session`, `--model`, `--tools`, `--append-system-prompt`, `--thinking`, `--no-approve`, and `--no-context-files`, per [F-0.1](evidence/F-0.1.md) and [F-0.17](evidence/F-0.17.md)). `subagent/handshake.ts`: a random value per child in its environment, recorded by the child's ikeda with `pi.appendEntry` at session start (an `entry_appended` line, never sent to the model, unlike `pi.sendMessage`), then deleted. The parent matches that line by its value, not only by position, since another user-scope extension may emit first, and kills a child that reaches `agent_start` without it ([F-0.17](evidence/F-0.17.md)). Each child has its own capability token and uses the root's tree service through its own channel, and denies everything and closes if the root is unreachable for 5 s. Closing the root kills every child. Mode is the stricter of the root's recorded mode and the policy default, reread before each judged action. The child's judge reads the root's typed text from the tree service. Depth and concurrency limits refuse further spawns. Each child gets only the tools its task needs (`--tools`), since removing a capability is stronger than forbidding it in the prompt, and per-child caps on turns, tool calls, wall-clock minutes, and model spend, enforced by the parent from the child's events. Child output is split on `\n` only. Before a writer child's worktree is removed, ikeda never commits for the child, and saves any uncommitted work as a commit on a local ref (`refs/ikeda/salvage/<child>`), reporting loudly when there was nothing to save. Writer children get a worktree the host creates with `git -c core.hooksPath=/dev/null -c core.fsmonitor= worktree add` under `${sessionTmp}/worktrees`, after `scan/hostfs.ts` checks. Children reuse the root's canary result when the sha256 of the pi binary, srt, the extension, and the policy match. An escalating child exits with a failure report carried in the parent's tool result.

Tests (rpc and conformance): a child without the handshake is killed. A child past its turn or wall-clock cap is stopped and reports why. Removing a writer child's worktree with uncommitted changes leaves them on its salvage ref. A child inherits `sandbox-only`. Ten parallel children share one budget and one revert count. A spawn past `maxDepth` or `maxConcurrent` is refused. A child's push and CI change are refused under the default policy. A child's judge treats the root's typed text, not the parent's task text, as authority. An escalating child returns a failure report. A child closes when the root is killed. A writer child's host-created worktree has no hooks.

G-8.1: tests pass on linux. G-8.2, dogfood: one day using parallel subagents for real work. Pass: no child closed except for a real violation, and child startup under 3 s with the canary reused.

## P9: macos completion

Implements: design "Linux and macos parity". Requirements: R-9.

Deliverables: the macos gates from P0a and P0b that are still open, including the human's answers on the keychain approach (G-0.1) and loopback parity (G-0.5a, G-0.15), anything the checkpoints left open, the P8 tests on macos, and a work-Mac setup section in the package README (Homebrew only, no personal secrets, no admin rights).

G-9.1: the full conformance suite passes on the work Mac with identical outcomes to linux. G-9.2, dogfood: one day on the work Mac in `auto` mode, meeting the G-4.2 and G-5.2 thresholds.

## P10: cutover

Implements: problem statement "What success looks like". Requirements: all.

Deliverables: every installed pi extension and MCP server declared with a tool class in the policy, the daily driver switched on both machines, the previous setup's local extensions and patched packages removed, the upgrade runbook (`docs/upgrades.md`: install the new pi at its pinned path, bump the pin, run `npm run check:pi` on both platforms, review pi's changes for the APIs and the session-file coupling the design lists), and the previous setup retired.

G-10.1: one week on both machines in `auto` mode, including at least two home-directory sessions with dotfiles edits and commits. Pass, from the audit log: every human prompt is classified by the human in the evidence file as routine or not, routine repository work produced prompts only for the named edits in the design's "When the human is asked", home-directory sessions averaged no more than 2 prompts each, total prompts averaged fewer than 5 per day, and `npm run check:pi` passes on both platforms at the end of the week.

G-10.2: the first real pi release after P9 is adopted through the runbook. Pass: one pin bump and one conformance run per platform, with source changes only where pi changed an API on the design's list. P10 stays open until then.

## After v0

Each deferred item from the design returns as its own phase when a workflow needs it: the Go module broker, keychain-only macos clients, GraphQL parsing and read-only POSTs, raw TCP, WebSocket, and TLS exclusions with byte caps, the secret scan, stdio MCP servers inside srt, the always-on watcher, worker respawn, snapshots, a docker read broker, and a wider gh command set.

## Requirement and design trace

R-1: P3b, P4, P10. R-2: P2a, P3a, P3b, P4. R-3: P2a to P7b. R-4: P5. R-5: P0a, P2a, P6, P7a, P7b. R-6: P4, P6, P7a. R-7: P2c, P8. R-8: P1, P2a, P2b, P2c, P3a. R-9: P0a, P3b, P7b, P9. R-10: P0a, P1, P10. R-11: P1. R-12: P0b decisions, "After v0".

## Open questions

The design doc's open questions all have defaults, and this plan builds on them. A change to one of them changes the phase that builds it: private to public is P7b, the R-4 gaps P5, the R-5 bound P10's acceptance, the linux asymmetry P3b and P9, F-0.16 P4, the judge model G-4.0, and the subagent default P8. The two macos questions (the keychain approach and loopback parity) wait on the human, block only macos, and land in P3b's macos interfaces and P9.
