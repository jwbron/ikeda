---
title: "ikeda: status"
status: updated 2026-12-04, after P0 on linux, P1, P2a and P2b on linux, the first macos run on the work Mac, the pi 1.8.0 bump, committed P2c through P8, and P9 Units 1 and 2 (`bea8849`, `0b23e6a`)
---

# ikeda: status

This page is the one-page summary of where the plan stands, in plain words. The requirements live in [problem.md](problem.md), the architecture and security model in [design.md](design.md), the phased plan and gates in [plan.md](plan.md), and the committed test runs in [evidence/](evidence/F-0.1.md). Every deviation from the plan or design, every extra, and every deferral is recorded in [ledger.md](ledger.md) with its security effect and decider.

A gate is a test with a pass condition, and it passes only when its evidence file is committed. A finding (F-) records a fact and cannot fail. A fallback is the named plan B a gate takes when it fails.

## Where the plan is

P0 (linux spikes), P1 (skeleton and tooling), P2a (sandboxed bash), and P2b (sandboxed file worker plus real-pi fixes) all passed on linux with committed evidence. P2c (tool ownership, modes, broker channel, and session-tree service) and the pinned macos file-worker C addon (`src/fs/addon/openat.c`) are committed and reviewed, and pi moved from 1.7.0 to 1.8.0 at the human's request (2 of 6 accepted `npm audit` exceptions remain, [ledger](ledger.md) L-090).

Core runtime phases P3a through P8 are code-complete, independently reviewed by `gpt-6.2-sol`, and committed on `main`:

- P3a (`86a69a5`, `26ec5ae`): git directory detection, `.git/config` key allowlist (lifting L-043 for foreground narrow commands), symlink-safe host file ops, incremental post-command scan, quarantine, and `/ikeda restore <id>` (closing L-018 and L-061, [ledger](ledger.md) L-106 to L-120, three P2 notes open: L-114, L-115, L-120).
- P3b (`c60d272`, `7918021`): macos Seatbelt profile edit with G-0.2 two-rule `process-info-pidinfo` refinement and structural SBPL validation, persistent `python3` `sandbox_check` reaper, per-wrap `JAVA_TOOL_OPTIONS` deny, denial reporting, non-vacuous canary probes, human approval lane (`sandbox_escalate` `kind: "protected"`), and cross-session serialized stub sweeps ([ledger](ledger.md) L-121 to L-127 and L-135 to L-137, two P2 notes open: L-126, L-127).
- P4 (`d949164`, `d15beb9`, sign-off [G-4.0](evidence/G-4.0.md)): owned LLM judge (`streamSimple`), TUI bracketed-paste capture plus RPC heuristics, cache and circuit breaker, script-backed widening with 8,192-byte cap and mode-0400 pinned copies, process-wide `ExclusivityLock` (closing L-051), external file-tool widening with `exactWritePath`, macos native `readdirAt`, and bounded dialogs ([ledger](ledger.md) L-138 to L-146, two P2 notes open: L-139).
- P5 (`663fe6f`, `fb5211c`): open-network plane lifting L-047 (host canonicalization, IPv6 transition range blocks, first-contact judging, unauthenticated-GET-only unjudged admission, atomic multi-key tree charging), ikeda-owned `codemode` with `models: false`, strict `builtin:mcp` alias and resource-tool gating, and session-start MCP endpoint validation refusing project overrides ([ledger](ledger.md) L-147 to L-155, one P2 note open: L-155).
- P6 (`9801e50`, `a04e8c6`): smart-HTTP git broker (`git.ikeda.internal`) over shared checked and pinned HTTPS transport, credential-free loopback mirror relay, host `pack-objects --revs` outbound pack regeneration, repository floor, GitHub `private-to-public` visibility tainting, background credential and visibility resolution failing closed with HTTP 503, and `/ikeda doctor` token classification ([ledger](ledger.md) L-156 to L-163, one P2 note open: L-163).
- P7a (`b1e7dff`, `a0fbea3`): fail-closed `gh` CLI parser and `gh.ikeda.internal` REST broker covering the 7 v0 typed operations plus read-only classified `gh api` with anonymous public reads, executable sandbox `src/broker/shim/gh` with unconditional write-deny and no-lane protection (`GH_SHIM_PATHS`), pre-send write freshness checks, and `/ikeda doctor` deferred `apis[]` reporting ([ledger](ledger.md) L-164 to L-168).
- P8 (`273fb85`, `1eeeabb`): isolated subagent runtime with `--mode rpc` pre-task handshake gating (delivering the task on stdin only after verifying the `entry_appended` handshake nonce for strictly zero provider requests on a missing handshake), `RemoteTree` routing child budgets, first-contact, private-data, reverts, escalations, and root authority over `TreeClient` to root `TreeService` with monotonic `refreshSeq`, `privateData`, and `modeRefreshSeq`, blanket child `subagents.offMachineWrites: "deny"` across `git.ts`, `gh.ts`, `decider.ts` (all non-GET methods including `HEAD`), and `extension.ts` (`judged` foreign tools), no nested spawns in v0, `ikeda-judge-usage` spend tracking, hook- and filter-free host worktree creation and staged+working salvage onto `refs/ikeda/salvage/<childId>`, graceful vs immediate child kill, salvage/shutdown sequencing releasing foreign shared holds before `killAll()`, `LAUNCHER_PATHS`/`CHILD_EXTENSION_PATHS` guards, `writableRoots()` and writer-child `commonGitDir` scoping, and single-resolve `sessionReadAllows` with explicit `policy.denyRead` beating `readAllow` ([ledger](ledger.md) L-169 to L-176, Unit 2 approved with zero issues by `gpt-6.2-sol`).
- P9 Units 1 and 2 (`bea8849`, `0b23e6a`, both approved with notes by `gpt-6.2-sol`): macos `setsid` fallback in `launcher/ikeda-pi.sh` (`/usr/bin/env`-sanitized `/usr/bin/perl -MPOSIX` `POSIX::setsid()` stripping `PERL5OPT`/`PERL5LIB`/`PERLLIB`/`PERL5DB`, pinned `/usr/bin/uname`, and PID fallback in `ikeda_watchdog`), macos `srt` test portability across `test/srt/` and `test/fixtures/fake-home.ts`, macos 27.2.1 `execve` `SIGSTOP` drop fix in `src/sandbox/macos-reaper.ts` (re-stopping when `pbi_status != SSTOP`, confirming exits via zombie-aware `proc_pidinfo(PROC_PIDTBSDINFO, 1)` and `ESRCH`, and carrying unresolved `[pid, start_sec, start_usec]` tuples across `killCommandTree` retries), `test/rpc/gh-broker.test.ts` load flake fix, literal 3-attempt assertion in `test/srt/sandbox.test.ts:525` (closing L-179), and the work-Mac setup section in `README.md` ([ledger](ledger.md) L-177 to L-181, one P2 note open: L-181).

On the work Mac at `0b23e6a` (2026-12-04), `npm run check` passes with 68 files and 2,423 tests (`unit` and `plugin`), `rpc` passes 12 files and 164 tests (with the `test/rpc/gh-broker.test.ts:922` parallel-load timeout flake resolved), and all 13 `test/srt/` files pass solo on macos (`broker`, `fake-home`, `fs-race`, `fs-worker`, `harness`, `launcher`, `macos-reaper`, `network`, `sandbox`, `sandbox-review`, `scan`, `signal`, `turn-index`). For G-0.3 (`test/srt/macos-reaper.test.ts`), the `execve` `SIGSTOP` fix achieves 100 of 100 clean kills with 0 survivors under full 25-file parallel load and 14 of 14 passing solo including the 150 ms budget, with only the 150 ms wall-clock budget exceeding 150 ms under full 25-file CPU saturation ([ledger](ledger.md) L-180).

unverified: a live `launcher/ikeda-pi.sh` pi 1.8.0 integration smoke test on the work Mac, G-4.1's live `model` suite (`cloudflare-ai-gateway/claude-sonnet-5-5` on macos), live GitHub checks (`G-6.2`, `G-7a.2`), the linux `srt` gates (`G-2c.1`, `G-3a.1`, `G-3b.1`, `G-4.1`, `G-5.1`, `G-6.1` including its 1 GB thin-pack benchmark, `G-7a.1`, and `G-8.1`), linux `hostfs.ts` `/proc/self/fd` paths, `npm run check:pi` on linux with pi 1.8.0, and the dogfood days (`G-2c.2`, `G-3a.2`, `G-4.2`, `G-5.2`, `G-6.3`, `G-8.2`, `G-9.2`) have not passed yet.

## Passed gates and findings

- F-0.1: API inventory against pi and srt source. [Evidence](evidence/F-0.1.md).
- G-0.6 to G-0.12 and F-0.17: linux P0 spikes (per-call bash wrap, network proxy, file worker, process cleanup, IPC/DNS isolation, TLS clients, cache redirection, subagent startup). [G-0.6](evidence/G-0.6.md), [G-0.7](evidence/G-0.7.md), [G-0.8](evidence/G-0.8.md), [G-0.9](evidence/G-0.9.md), [G-0.10](evidence/G-0.10.md), [G-0.11](evidence/G-0.11.md), [G-0.12](evidence/G-0.12.md), [F-0.17](evidence/F-0.17.md).
- P1: skeleton, policy loader, audit log, check scripts, git hooks, and test layers committed.
- G-2a.1 and G-2b.1: bash and the six file tools inside srt on linux, plus real pi runs through the launcher (66,800 scripted symlink swaps and 10,000 random soak runs refused, two real-pi bugs fixed in `ebd3f1e`). [G-2a.1](evidence/G-2a.1.md), [P2a-real-pi](evidence/P2a-real-pi.md), [G-2b.1](evidence/G-2b.1.md), [P2b-real-pi](evidence/P2b-real-pi.md).
- G-4.0: human judge model sign-off on 2026-12-03/04 (`cloudflare-ai-gateway/claude-sonnet-5-5` on the work Mac with no personal keys, `deepseek-v4-flash` through openrouter as the linux default). [Evidence](evidence/G-4.0.md).

## macos, first run on the work Mac (2026-12-03)

The linux build goes first and macos does not block linux (human call, 2026-12-02), with macos required to pass all conformance gates by P9. Full output lives in `spikes/macos-p0a/results-workmac-2026-12-03.md`.

- Passed: G-0.5 DNS (8 of 8, [evidence](evidence/G-0.5.md)), G-0.5a local sockets with binding off (6 of 6, [evidence](evidence/G-0.5a.md)), and G-0.7 macos proxy half (14 of 14, needing `NODE_USE_ENV_PROXY=1`, [evidence](evidence/G-0.7.md)).
- Passed with profile edit: G-0.1 keychain ([evidence](evidence/G-0.1.md)). srt 0.0.83 cannot add Seatbelt denies and macos refuses nested sandboxes, so the human approved editing srt's generated profile with structural SBPL validation at every wrap (built in P3b Unit 1, L-092, L-122).
- Needs rerun after P3b/P9 fixes: G-0.2 process info (`sysctl KERN_PROCARGS2` read pi's env, addressed in P3b Unit 1 with the two-rule `process-info-pidinfo` form after bare deny crashed bash on macos 27.2.1, [evidence](evidence/G-0.2.md), L-093, L-121), G-0.3 cleanup (human relaxed budget from 50 ms to 150 ms, persistent `python3` reaper built in P3b Unit 1 and fixed in P9 Unit 2 `0b23e6a` for the macos 27.2.1 `execve` `SIGSTOP` drop, now achieving 100 of 100 clean kills with 0 survivors under full 25-file parallel load and 14 of 14 passing solo including the 150 ms budget, with only the 150 ms wall-clock budget exceeded under full 25-file CPU saturation, [evidence](evidence/G-0.3.md), L-094, L-123, L-180), and G-0.4 TLS (pip and brew dropped from the macos must-pass set as unsupported inside the sandbox, python with certifi needs a rerun, [evidence](evidence/G-0.4.md), L-095).
- Deferred parity gap: G-0.15 local ports ([evidence](evidence/G-0.15.md)). Keeping `allowLocalBinding: false` and deferring `background.ts` to after v0 means macos sandboxed commands cannot bind local ports in v0, while `ownPortRules` stays ready in `src/sandbox/macos-profile.ts` (L-096, L-128).

## Fallbacks taken

- G-0.15 on linux: each wrap gets its own network namespace, and `background.ts` is deferred to after v0 ([G-0.15](evidence/G-0.15.md), L-128).
- G-0.13 on linux: ikeda builds its own secret-file index (at session start, each user turn, and every 5 minutes, bounded at 60 s) instead of passing home-wide globs to srt, which cost 17 s per command ([G-0.13](evidence/G-0.13.md), [P2b-real-pi](evidence/P2b-real-pi.md)).
- G-0.14 on linux: incremental directory-mtime scan with a full walk every 20 commands between commands ([G-0.14](evidence/G-0.14.md)).

## Heads-up for the human

- Relative `PATH` entries (`.` or empty `::`) stop startup so a project file cannot execute on the host.
- pi runs from an empty per-session anchor under `~/.ikeda-sandbox/anchor` (moving `/export` files to the launch directory on exit), and its private `TMPDIR` lives under `/var/tmp/ikeda-<uid>` to keep srt socket paths within OS limits.
- `rg` and `fd` (or `fdfind`) must be on pi's `PATH` for `grep` and `find`, and `edit` skips the pre-execution diff preview so pi never reads files outside the sandbox.
- Foreground narrow-profile git commands can update allowlisted `.git/config` keys (adding or changing remotes still runs in your terminal), while widened commands keep `.git/config` read-only. Clones tracking protected working-tree files quarantine those files until host-verified broker commit provenance is wired (L-116).
- Protected-path writes use `sandbox_escalate` `kind: "protected"` with sanitized confirmation dialogs, and external protected bash grants accept only existing regular files (no external directories, symlinks, or missing paths).
- Scope decisions for v0: `background.ts` and generic `apis[]` brokers are deferred to after v0 (with `credentialFileDenies` still active and `/ikeda doctor` reporting configured deferred `apis[]` entries), and the v0 `gh` shim covers 7 typed operations plus read-only classified `gh api`.
- Known limitations to remember: another extension loading before ikeda and answering `user_bash` would run `!` commands outside srt (L-089), and `kill -INT` to an interactive pi is currently ignored while Ctrl-C and SIGTERM work normally (L-081).

## Waiting on the human

- macos reruns on the work Mac (not blocking linux): kit rerun with the two-rule `process-info-pidinfo` form for G-0.2, `requests` and `certifi` installed for G-0.4, persistent `python3` reaper measurement for G-0.3, and the macos halves of G-0.12, G-0.13, and G-0.14.
- Checks on linux and live services (unverified: none has run yet): `npm run check:all` and `npm run check:pi` on linux for G-2c.1 through G-8.1 (including G-6.1's 1 GB thin-pack benchmark), G-4.1's live `model` suite, G-6.2 and G-7a.2 against a live GitHub scratch repository, macos checkpoints `G-3b.2` and `G-7b.2`, and the dogfood days (`G-2c.2`, `G-3a.2`, `G-4.2`, `G-5.2`, `G-6.3`, `G-8.2`).
- Owed independent agent security reviews for two earlier commits whose reviewers stalled on permission prompts: P2a follow-up `45cb47a` (L-058) and P2b `11e3209` (L-075).
- About 240 orphaned srt `socat` processes from killed spike runs on 2026-12-02 (`/tmp/claude-http-*.sock`, reparented to systemd user manager), left for the human to clean up.

## Decisions so far

Human decisions: initial requirements and design defaults on 2026-12-02 (one package on `main`, agent config always prompts, no human lane for default-branch pushes, Go on macos unsupported in v0, macos does not block linux), `npm audit` exceptions in `audit-exceptions.json` (2 remaining on pi 1.8.0), pi 1.8.0 pin bump, macos profile edit, 150 ms reaper budget, dropping pip and brew on macos, `allowLocalBinding: false`, pinned macos C `openat` addon, `github.com`-only branch coalescing (2026-12-03, L-065, L-090, L-092 to L-096, L-105), G-4.0 judge model sign-off ([G-4.0](evidence/G-4.0.md)), and the 2026-12-03/04 v0 scope and spike decisions (deferring `background.ts` and generic `apis[]` brokers, TUI raw bracketed-paste capture and `streamSimple`, `codemode` with `models: false` and strict MCP gating, host-regenerated git push packs, 7-op `gh` shim plus read-only `gh api`, and keeping `src/subagent/tool.ts`, L-128 to L-134).

Orchestrator and review-driven implementation decisions across P0 through P9 Unit 2 are folded into [design.md](design.md) "Decisions", [plan.md](plan.md), and [ledger.md](ledger.md) (L-001 through L-181).

## Open questions for the human

All macos P0a questions and pre-P4 to P8 spike questions have been decided. The remaining policy preference is F-0.16 (pasted text): TUI mode now captures raw bracketed pastes via `ctx.ui.onTerminalInput`, leaving heuristics only for RPC mode and edited pastes, with `/ikeda grant` remaining as an explicit alternative (L-129).

## For the human after the build

These wait until the build is done, as the human asked on 2026-12-03.

Dev servers in the browser and the `background` tool: `background.ts` is deferred to after v0 (L-128), and on linux each command has its own network namespace, so the human cannot open a server the agent started. Proposed: revisit `background.ts` (with `ownPortRules` already in `src/sandbox/macos-profile.ts`) and an optional host-side port forward after cutover.

Typed text and pastes (F-0.16): TUI mode now captures raw bracketed pastes via `ctx.ui.onTerminalInput`, while RPC mode and edited pastes still rely on heuristics (fenced blocks, quoted lines, blocks over 40 lines move to the untrusted section, L-129). The human may still prefer `/ikeda grant` for those cases after cutover.
