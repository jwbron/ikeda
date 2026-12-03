---
title: "G-2a.1 evidence: bash in the sandbox"
status: evidence, 2026-12-03, linux (aarch64, fedora asahi), node 22.23.1, bwrap 0.13.1, pi 1.7.0, srt 0.0.83, go 1.27.4, cargo 1.100.0, pnpm 12.16.1. macos not run
---

# G-2a.1 evidence

Verdict: PASS WITH DEVIATIONS on linux. Every P2a test the plan names exists and passes against a real srt, `npm run check` passes, and every binding condition from the P0 reviews that targets P2a is met or deferred to a named later phase. The implementation departs from `docs/plan.md` and `docs/design.md` in the places listed under "Deviations", most of them tightenings found by the independent reviews. Each needs a doc change, which the docs keeper folds in.

Criterion from `docs/plan.md` (P2a, G-2a.1): the P2a conformance tests pass on linux, and `npm run check` passes.

This file was written by the plan verifier from the plan, the design, and the code in the working tree, not from the builder's report. The P2a work is uncommitted at the time of writing: `src/paths/` (`denies.ts`, `index.ts`, `index-worker.ts`, `lists.ts`), `src/sandbox/`, `src/pi/sandbox.ts`, changes to `src/pi/deps.ts`, `src/pi/extension.ts`, `src/pi/startup.ts`, and the tests below.

## What was tested

The offline gate, the srt and rpc layers, and the conformance subset across every layer, each run once from the repository root on the host. go, cargo, and pnpm are installed on this host, so no toolchain test was skipped. The srt tests run pi in memory with the faux provider, ikeda loaded, a real srt, and a fake home outside `/tmp` (`test/srt/sandbox-harness.ts`). No test reaches the network: the npm, pnpm, go, and cargo fixtures run offline against local packages.

## Reproduce

From `/home/jwies/repos/ikeda`: `npm run check`, then `npx vitest run --project srt --project rpc`, then `npm run check:pi` (the conformance subset over unit, plugin, rpc, and srt). For the per-test list and the latency line: `npx vitest run --project srt test/srt/sandbox.test.ts test/srt/sandbox-review.test.ts --reporter=verbose`.

## Output tails

`npm run check`:

```
check-boundaries: ok
check-pins: ok
check-prose: ok

 RUN  v5.1.2 /home/jwies/repos/ikeda

 Test Files  16 passed (16)
      Tests  412 passed (412)
   Start at  01:23:31
   Duration  3.08s (tests 64%, import 31%, transform 4%, worker 1%)
EXIT 0
```

`npx vitest run --project srt --project rpc`:

```
 Test Files  9 passed (9)
      Tests  65 passed (65)
   Start at  01:23:34
   Duration  38.24s (tests 98%, import 2%)
EXIT 0
```

`npm run check:pi` (conformance subset):

```
> vitest run --project unit --project plugin --project rpc --project srt --tags-filter conformance

 Test Files  6 passed | 19 skipped (25)
      Tests  97 passed | 380 skipped (477)
   Start at  01:24:13
   Duration  38.13s (tests 95%, import 5%)
EXIT 0
```

The 380 skipped are the tests without the `conformance` tag, filtered out by `--tags-filter`. The verbose run of the two P2a srt files passed 39 of 39 with no skip, including the go, cargo, and pnpm tests, and printed the wrap latency under 5 parallel calls:

```
wrap ms under 5 parallel calls: 26.6, 38.7, 48.2, 67.7, 75.1
 Test Files  2 passed (2)
      Tests  39 passed (39)
```

That matches G-0.6 (87.3 ms maximum for 5), so the srt wrap queue costs no more under ikeda's full lists than in the spike.

## Criteria: G-2a.1 tests

| Plan test | Code | Test | Result |
| --- | --- | --- | --- |
| The canary passes | `src/sandbox/canary.ts:66`, run from `src/sandbox/session.ts:409` | `test/srt/sandbox.test.ts:71`, `test/unit/runner.test.ts:273` (a probe that does not report fails) | met |
| A write outside the allowlist fails and inside passes | `src/sandbox/profiles.ts:65`, `:84` | `test/srt/sandbox.test.ts:99`, `:119` (a `!` command) | met |
| Launched from home, a write to `~/notes.txt` fails | `src/sandbox/profiles.ts:58` (`tooBroad`), `:65` | `test/srt/sandbox.test.ts:112` | met |
| Every read-list fixture is unreadable, app data included | `src/paths/lists.ts:308`, `:326`, `src/paths/denies.ts:85` | `test/srt/sandbox.test.ts:135`, `test/srt/sandbox-review.test.ts:90`, `:101`, `test/unit/lists.test.ts:39` to `:85` | met (linux app data fixtures, the macos `~/Library` trees are skipped on linux) |
| `printenv` shows only allowlisted names | `src/sandbox/bash.ts:71` | `test/srt/sandbox.test.ts:170`, `test/unit/sandbox-pure.test.ts:326` | met |
| `npm install`, `go build`, `cargo build` fixtures pass with no denial | `src/sandbox/bash.ts:28` (cache variables), `src/sandbox/session.ts:371` (cache config) | `test/srt/sandbox.test.ts:194`, `:218`, `:232`, `test/srt/sandbox-review.test.ts:230`, `:246` | met, offline with local fixtures |
| A test suite binding 127.0.0.1:0 passes | srt default on linux (G-0.15) | `test/srt/sandbox.test.ts:247` | met |
| A bash result without a wrap record closes the session | `src/pi/sandbox.ts:111` | `test/plugin/sandbox.test.ts:105` | met with a deviation (an error result for a call ikeda never executed is let through, see "Open items") |
| Cleanup once per counted wrap: nonzero exit, timeout, abort, never spawned | `src/sandbox/bash.ts:183` to `:272`, `src/sandbox/cleanup.ts:29` | `test/srt/sandbox.test.ts:287`, `test/unit/runner.test.ts:82`, `:96`, `:104`, `:125` | met |
| No second cleanup while another command runs (G-0.9 S2, S6) | `src/sandbox/cleanup.ts:29` | `test/srt/sandbox.test.ts:311`, `test/unit/runner.test.ts:139`, `test/unit/sandbox-pure.test.ts:407` | met |
| An aborted command leaves no surviving process | `src/sandbox/cleanup.ts:78`, `src/sandbox/proc.ts:38` | `test/srt/sandbox.test.ts:325` | met |
| A forced unkillable process closes the session | `src/sandbox/bash.ts:247` | `test/srt/sandbox.test.ts:342` (met at startup by the canary's commands), `test/unit/runner.test.ts:238`, `:249` | met |
| Losing the `SandboxManager` closes the session | `src/sandbox/srt.ts:130`, `src/sandbox/bash.ts:211` | `test/srt/sandbox.test.ts:354`, `test/plugin/sandbox.test.ts:121`, `test/unit/runner.test.ts:264` | met |
| `/reload` after a close reruns every startup check | `src/pi/extension.ts` (new runtime per load), `src/sandbox/srt.ts:87` | `test/srt/sandbox.test.ts:83` | met |
| `npm run check` passes | | tail above | met, 412 tests |

## Criteria: P2a deliverables

| Deliverable | Code | Test | Result |
| --- | --- | --- | --- |
| `sandbox/srt.ts`: one manager per process, missing `apply-seccomp` fatal, `allowedDomains` always set, `--unshare-pid` and `--die-with-parent` asserted | `src/sandbox/srt.ts:46`, `:57`, `:84`, `src/sandbox/session.ts:434` | `test/srt/sandbox.test.ts:76`, `test/unit/sandbox-pure.test.ts:288` to `:301` | met, and the probe also asserts `--unshare-net`, `apply-seccomp`, and a fresh `/proc` |
| Network: registries and git hosts, unauthenticated reads only | `src/sandbox/network.ts:40`, `:59`, `src/sandbox/srt.ts:94` | `test/unit/sandbox-pure.test.ts:224` to `:283`, `test/srt/sandbox.test.ts:259` | met offline (the decider is unit tested, no test reaches a registry) |
| `sandbox/profiles.ts`: narrow, background, widened, writable roots, full lists | `src/sandbox/profiles.ts:65`, `:84`, `:87`, `:108` | `test/unit/sandbox-pure.test.ts:147` to `:221` | met with deviations (`.git/config`, widening guard) |
| `paths/lists.ts`, a test per entry | `src/paths/lists.ts` | `test/unit/lists.test.ts` | met with deviations (additions, see below) |
| `paths/denies.ts`: concrete denies, no absent working-tree names, no globs | `src/paths/denies.ts:72`, `:85` | `test/unit/sandbox-pure.test.ts:59` to `:140` | met |
| `paths/index.ts`: worker walk, first wrap waits, rebuild at each user turn and every 5 minutes, exemptions, srt's three differences closed | `src/paths/index.ts:192`, `:240`, `:246`, `src/pi/extension.ts` (`input` handler) | `test/unit/index.test.ts:67` to `:214`, `test/plugin/sandbox.test.ts:80`, `:93`, `test/srt/sandbox-review.test.ts:391` | met (symlinked directories are followed only when they lead out of home) |
| `sandbox/bash.ts`: per-call tool, id in closure, arguments copied, `exposeSessionEnvironment: false`, `commandId`, record, partial-effects hint, `user_bash` with widen dialog | `src/pi/sandbox.ts:63` to `:187`, `src/sandbox/bash.ts:183`, `:284` | `test/plugin/sandbox.test.ts:50`, `:63`, `:206`, `:221`, `:236` | met |
| `sandbox/cleanup.ts`: `killCommandTree` on linux, three attempts | `src/sandbox/cleanup.ts:78`, `src/sandbox/proc.ts:38` | `test/unit/sandbox-pure.test.ts:428`, `:439` | met |
| `sandbox/prewrap.ts`: `.claude/agents`, `.claude/commands`, `.mcp.json` repair, `CLAUDE_CODE_TMPDIR`, CA key dir read-denied, srt's writable extras | `src/sandbox/prewrap.ts`, `src/paths/denies.ts:35`, `:36`, `src/paths/lists.ts:321` | `test/srt/sandbox-review.test.ts:125` to `:198`, `test/srt/sandbox.test.ts:156` | met with a deviation (the anchor replaces the stub repairs) |
| `sandbox/canary.ts`: every probe the plan names | `src/sandbox/canary.ts:72` to `:179` | `test/srt/sandbox.test.ts:71` | met (the D-Bus probe runs only when pi's environment names a bus) |
| Environment: exactly the plan's list | `src/sandbox/bash.ts:25` to `:96` | `test/unit/sandbox-pure.test.ts:326`, `:362`, `:373` | met with deviations (names changed and added) |
| The read list and the home write lists | `src/paths/lists.ts:45` to `:183`, `:308`, `:358`, `:363` | `test/unit/lists.test.ts:39` to `:124` | met with deviations (tightened) |

## Binding conditions from the P0 reviews

G-0.6. The wrap in `operations.exec` of a per-call tool, the id in a closure, `exposeSessionEnvironment: false` (`src/pi/sandbox.ts:82`), and the full read and write lists on every wrap (`src/sandbox/srt.ts:113`, `src/sandbox/profiles.ts` `base`). Met. No unconditional cleanup: every ikeda wrap sets `allowedDomains`, so every wrap is counted, and the ledger releases only counted wraps. Met.

G-0.9. Cleanup exactly once per counted wrap in a `finally`, also for a never-spawned command, never for a wrap that threw, never twice (`src/sandbox/bash.ts:226`, `:236`, `src/sandbox/cleanup.ts:41`). Met, with S2 and S6 repeated as conformance tests. The startup probe asserts `--unshare-pid`, `--die-with-parent`, and the absence of `enableWeakerNestedSandbox` through the `--proc /proc` check (`src/sandbox/srt.ts:46`). Met. The design text naming die-with-parent alongside the pid namespace is already in `docs/design.md` "Shell commands inside srt".

G-0.10. `allowAllUnixSockets: false` in every wrap (`src/sandbox/srt.ts:98`), the seccomp warning fatal, the canary probing a unix socket, D-Bus, `getent hosts _gateway`, and a node lookup, and `printenv` run in the wrapped command itself. Met. srt's proxy sockets live under pi's private `TMPDIR` from the launcher (`launcher/ikeda-pi.sh:113`), not the shared `/tmp`, which closes the cross-session socket reach G-0.10 named.

G-0.11. `NODE_USE_ENV_PROXY=1` and a per-session `XDG_RUNTIME_DIR` set (`src/sandbox/bash.ts:84`, `:91`). Met. pnpm's and uv's configuration on the read list (`src/paths/lists.ts:69` to `:72`). Met. Stale `srt-ca-*` directories removed at startup from dead runs' temp directories under ikeda's state (`src/sandbox/stale-ca.ts:40`, `test/srt/sandbox-review.test.ts:366`). Met. go telemetry, `GOPATH`, and `RUSTUP_HOME` checked with go and cargo installed (`test/srt/sandbox-review.test.ts:230`, `:246`). Met. Two concurrent pnpm installs: five rounds of two parallel offline installs into the shared store with separate runtime directories passed (`test/srt/sandbox-review.test.ts:327`), so the shared store stays and no per-session store fallback is taken. Deferred: the conformance test for G-0.11's client set that asserts a decider-seen request needs the network, which no test may reach, so it belongs with P5's network plane. pi's bash tool keeps stdin ignored, so no shell runs with a socket on stdin here, and P6 keeps the `--norc` condition.

G-0.12. `pnpm_config_store_dir` replaces `PNPM_STORE_DIR` and `XDG_RUNTIME_DIR` is added (`src/sandbox/bash.ts:31`, `:91`). Met. `XDG_DATA_HOME` is added, under `${userState}/data` rather than the `${userCache}/data` the evidence suggested (orchestrator decision). `npm_config_store_dir`, which the evidence said costs nothing to keep for older pnpm, is not set. unverified: whether any pnpm release ikeda meets reads it.

G-0.13. No home-wide glob reaches srt, and a check fails any glob in `denyRead`, `allowRead`, or `denyWrite` (`src/paths/denies.ts:72`, `test/unit/sandbox-pure.test.ts:140`). Met. The index, its schedule, and srt's three differences (unlistable directories denied whole, unknown types lstat'd, symlinked directories followed out of home with a cycle guard) are implemented and unit tested. Met. No absent-path denies for working-tree names (`src/paths/denies.ts:122`). Met. The launcher's `HOME` check is P1's and present (`launcher/ikeda-pi.sh:37` to `:43`).

## Deviations from the plan and the design

Each item says whether `docs/plan.md` or `docs/design.md` must change. None widens a policy default.

`XDG_RUNTIME_DIR` is per session, `${sessionTmp}/runtime`, mode 0700 (`src/sandbox/bash.ts:46`). The plan's environment list does not name it at all. Plan must change (P2a "Environment"). Design should say that concurrent sessions share the pnpm store without a common lock, which the concurrency test found harmless for offline installs.

`pnpm_config_store_dir` replaces `PNPM_STORE_DIR` (pnpm 12 ignores the latter, G-0.12). Plan must change.

`XDG_DATA_HOME=${userState}/data` is added, keeping uv's managed pythons and pnpm's global packages out of `~/.local/share`. Plan must change.

`GOPATH=${userCache}/go/path`, `GOENV=${userCache}/go/env` (write-denied), and `GOTELEMETRY=off` are added, and `~/.config/go` joins the read list, so go writes nothing to the host home (`test/srt/sandbox-review.test.ts:230`). Plan must change.

`RUSTUP_HOME` is not passed, and `~/.rustup` joins the no-lane write list, so a `rust-toolchain.toml` cannot install toolchains on the host. The plan lists `RUSTUP_HOME` among the passed names. Plan must change. Design should note that rustup-managed toolchain switching does not work inside the sandbox.

Each session has its own empty anchor directory under `~/.ikeda-sandbox/anchor/<id>`, and pi's process changes into it at startup (`src/sandbox/session.ts:354`), because srt finds its mandatory denies at `process.cwd()` and stubs each absent one under a writable root. That replaces the plan's `prewrap.ts` stub handling (creating `.claude/agents` and `.claude/commands`, writing or repairing `.mcp.json`), which no longer runs. The project's git hooks and config, which srt denied at its old anchor, are passed explicitly instead. Files pi writes to its working directory (`/export`, `/import` copies, the bug-report zip) move to the launch directory at shutdown without overwriting, and empty anchors of dead sessions are removed at the next start. Plan must change (`sandbox/prewrap.ts`). Design must change ("Shell commands inside srt" and "pi integration and the launcher": pi's process working directory is not the launch directory, and the residual below).

Any relative `PATH` entry, the empty entry and `.` included, closes the session at startup and names the entry (`src/paths/lists.ts:348`). The plan has every `PATH` directory on the home write list, which cannot cover a relative entry. Plan and design must change ("Fail closed" startup checks, "Protected paths").

pi's whole agent directory is read-denied, not only `auth.json` and the sessions directory, because `models.json` can hold provider keys (`src/paths/lists.ts:315`). Plan must change (read list). Design's "pi's credentials and sessions" should say the agent directory.

Other sessions' directories under `~/.ikeda-sandbox/sessions` are read-denied, with this session's own temp directory bound back writable (`src/paths/denies.ts:102`). Not in the plan. Plan and design should name it.

The toolchain caches stay shared across sessions, and their behavior-changing configuration files are write-denied (`CACHE_CONFIG`, `src/paths/lists.ts:167`): cargo's config and credentials, go's env file, npm's and pnpm's rc files, pip's config, and gradle's properties and init scripts. Each is created empty at start so srt's deny binds a file and not a whole directory. For cargo, the legacy names `config` and `credentials` are the real files and the `.toml` names are symlinks to them, restored at every start (`src/sandbox/session.ts:371` to `:398`), because srt binds a deny on a link at its target, so the link itself can be replaced from inside the sandbox, and cargo prefers the legacy names when they exist. Plan must change. Design must record the residual risk: a cache entry other than these files (a planted package in the shared npm cache or go module cache, say) is visible to every later session and to nothing on the host.

`.git/config` is write-denied to every profile, not only the background profile, until P3a's scan can revert a change (`src/paths/denies.ts:123`). srt denied it at its anchor before the anchor moved, and ikeda keeps that deny. This is a tightening that breaks the design's routine git list (`push -u`, `checkout --track`, `remote` changes, submodules) until P3a. Plan must say so in P2a and P3a must lift it. Design's "`.git/config` is writable by foreground commands" needs a "from P3a" note.

The hooks of every git directory under the writable roots are write-denied whether they exist or not, and `config.worktree`, `commondir`, `gitdir`, and module `hooks` and `config` when they exist (`src/paths/lists.ts:236` to `:239`, `src/paths/denies.ts:119`). This is P3a's git-directory list arriving early. Plan should move the note from P3a to P2a.

srt's own mandatory names (`.gitconfig`, `.gitmodules`, `.bashrc`, `.bash_profile`, `.zshrc`, `.zprofile`, `.profile`, `.ripgreprc`) join the at-any-depth working-tree names (`src/paths/lists.ts:224` to `:232`), since srt found them only at its anchor. Plan should list them with P3a's names.

Widening refuses any path that is, holds, or lies in a write-list entry or ikeda's own directories (`src/sandbox/session.ts:293` to `:299`, `src/sandbox/profiles.ts:108`), and computes the at-any-depth denies under the widened paths. The plan's widened profile only forbids `/` and home. This anticipates P4's refusal list. Plan should say widening already refuses persistence surfaces in P2a.

Network in P2a: registries and git hosts only, GET and HEAD and git's upload-pack, never receive-pack, and every other host, every IP literal, and every `localhost` name refused (`src/sandbox/network.ts`). This matches the plan's "unauthenticated GETs and fetches only". It is a deviation from the design's open network, which arrives with P5. The plan already says it. Design needs no change, but the README and `docs/status.md` should say the sandbox reaches only those hosts until P5.

The plan's read list gains `~/.config/pnpm`, `~/Library/Preferences/pnpm`, `~/.config/uv`, `~/.config/go`, and more shell and REPL histories than the plan names (`.python_history`, `.node_repl_history`, `.psql_history`, and others). Plan should list them.

A secret-pattern name in `envAllow` never enters the sandbox, whatever the policy says (`src/sandbox/bash.ts:67`). A tightening. Plan should say so.

A kill failure holds the wrap's cleanup count for good and closes the session (`src/sandbox/bash.ts:263`), so srt's stubs stay on the host until pi exits. The plan does not say what happens to the count then. Plan should say it.

## Open items

macos, unverified throughout: none of these tests has run on macos. In particular `killCommandTree` has no macos implementation (P3b), the anchor's stale-session detection reads `/proc` and on macos keeps every old anchor, the stale CA sweep removes nothing on macos, the macos read-list entries (`~/Library` trees, `DARWIN_USER_TEMP_DIR` and `DARWIN_USER_CACHE_DIR`, `~/Library/Preferences/pnpm`) are unit tested as data only, and the read test skips the `~/Library/Application Support` fixtures on linux.

The tool-result check lets through an error result for a bash call whose `execute` never ran (`src/pi/sandbox.ts:118`), because pi produces exactly that for a call another handler blocked. A non-error result with no record closes the session as planned. unverified: whether any path can deliver a host-run bash output as an error result for a call ikeda never executed. P2c's tool-ownership check is the backstop.

The `!` command widened rerun runs without the exclusivity lock the design requires ("no other command, file write, or spawn starts"), and with no check on the size of the widened directory. Both arrive with P4's `sandbox/escalate.ts`.

The plan's G-0.12 note suggested asserting "no write outside the set" with strace for the toolchain fixtures. The tests instead assert the specific host paths go and cargo would write (`~/go`, `~/.config/go`, `~/.cargo`, `~/.rustup`) stay untouched. Enough for the gate, weaker than a full write trace.

Two tests in `test/srt/sandbox-review.test.ts` are duplicated: "go build and go env -w write nothing outside the allowed set" and "cargo build writes nothing to ~/.cargo or ~/.rustup" appear under both "toolchain configuration" (lines 230 and 246) and "cargo's .toml links" (lines 288 and 304). Harmless, worth removing.

`~/.npm/_logs` and `~/.claude/debug` are read-denied only when they exist, which is when srt would bind them. The canary's write probe covers both on every start.

## Independent review

Two independent reviews of the P2a work, one for security and one for correctness, found 16 problems: widening dropped the home write denies, other sessions' temp directories were readable, pi's `models.json` was readable, relative `PATH` entries let a planted file run on the host, the shared cache configuration was writable, the cleanup count was released when a kill failed, srt left stubs in the launch directory and a leftover `.mcp.json`, commands queued at a close still ran, aborting a queued call closed the session, the index kept running after a close, a throwing `killTree` skipped the close, the fake backend could not queue, pnpm's and uv's configuration were readable, concurrent pnpm installs were untested, go and rustup wrote to the host, and stale CA key directories were left behind.

A re-review held 14 of those fixed and found four more: a shared anchor broke `/export`, relative `PATH` entries were denied only at the tops of the writable roots, cargo warned on every run about both config names, and a close did not stop the index.

A second re-review found two more: the cargo `.toml` links could be replaced from inside the sandbox, and a race could remove a session's anchor as stale while it started. All 22 are fixed in the working tree, and the reviewer showed four srt tests fail against the reverted fixes, so those tests guard the fixes.

Residual: stale-anchor removal lists the anchors before reading the live working directories, so a session made in between is never taken for stale, but a session that has made its anchor and not yet changed into it can still have it removed, and then fails closed, at start when the change of directory fails or at its first wrap when the working-directory check does (`src/sandbox/session.ts:289`). The window is narrow and the failure is closed, not open.
