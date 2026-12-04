---
title: "orchestration state"
status: working file for the orchestrating agent, updated at every step. docs/status.md is the human-facing summary
---

# orchestration state

## Standing instructions from the human

The orchestrator drives the plan forward and makes sure it is done correctly. Builder agents write code, separate agents review it, the cycle repeats until the review is clean, another agent verifies the result against the plan, and agents test the real pi setup. Continue until the human's input is needed.

A documentation agent keeps the docs up to date, human digestible, and in sync with the implementation.

Do not block on macos. The macos kit (`spikes/macos-p0a`) runs when the human chooses, and macos results do not gate the linux phases.

The machine may be unattended: avoid actions that need a permission prompt or trip the auto-mode classifier. Commit to main locally, do not push, no force operations, no sudo, no global installs, no changes to the human's system or running pi.

Questions the human parks for after the build go under "For the human after the build" in `docs/status.md`.

Keep the repository presentable: the README and the GitHub About (description and topics, set with `gh repo edit`) stay accurate as the build progresses. The docs keeper updates the README at each phase end.

Agents can stall on a permission prompt while the human is away. Check a running agent's transcript modification time when it has been quiet for 30 minutes, stop a stalled one, and relaunch it once with instructions to avoid prompts. If it stalls again, do the step directly and record that it was not independently reviewed.

Keep `docs/ledger.md` current: every deviation from the plan or design and everything built that the plan does not cover gets an entry when it happens (id, phase, kind, security effect, source, decider, status), and loosenings are called out plainly. Builders, reviewers, and plan verifiers report deviations and extras, the orchestrator records them, and the docs keeper folds them into the docs and marks them folded.

Keep this file current, including these instructions.

## Process per unit of work

A builder writes the code and tests (no commits). An independent reviewer reruns and attacks it. Findings go back to the builder, and the loop repeats until the review is clean. The orchestrator appends the review and any decision to the evidence file, then commits with explicit paths (the pre-commit hook runs `npm run check` over the whole working tree, so commits wait until in-progress work in the tree passes). At each phase end: a plan verifier checks the gate's criteria against the evidence, the docs keeper folds results into the docs, and for runtime phases an agent tests the real pi setup.

## Current state (2026-12-04)

Committed through `505914f` (P0 linux, P1, P2a, P2b, the real pi fixes, P2c and the macos file worker in `3336de0`, the pi 1.8.0 pin bump in `cf1288f`, the macos P0a, P2c, pi 1.8.0, and macos vfs docs fold in `bf6f745`, P3a Unit 1 in `86a69a5`, its docs fold in `982fd02`, P3a Unit 2 in `26ec5ae`, its docs fold in `16d3a43`, P3b Unit 1 in `c60d272`, and the P3b Unit 1 plus P4 to P8 spike docs fold in `505914f`). Not pushed.

In the working tree, uncommitted: P3b Unit 2 (`src/approval/lane.ts`, `src/paths/stubs.ts`, updates in `src/paths/gitdirs.ts`, `src/pi/sandbox.ts`, `src/sandbox/bash.ts`, `src/sandbox/profiles.ts`, `src/sandbox/session.ts`, `src/scan/hostfs.ts`, `src/scan/scan.ts`, `src/state/files.ts`, and tests `test/plugin/approval.test.ts`, `test/unit/approval.test.ts`, `test/unit/stubs.test.ts`, plus updates to `test/plugin/fake-sandbox.ts`, `test/plugin/harness.ts`, `test/unit/hostfs.test.ts`, `test/unit/runner.test.ts`, and `test/unit/scan.test.ts`) plus this docs pass (`docs/ledger.md` L-135 to L-137, `docs/design.md` revision 21, `docs/plan.md` revision 15, `docs/status.md`, `README.md`, and this file).

P3b Unit 2 review: approved with zero issues by `gpt-6.2-sol` (ledger L-135 to L-137). Implemented: `src/approval/lane.ts`, `src/paths/stubs.ts`, and `sandbox_escalate` `kind: "protected"`. Outside narrow writable roots a protected bash grant accepts only an existing regular file (no external directories, symlinks, or missing paths), rejects glob characters before and after normalization, rejects multiply-linked regular files (`nlink > 1`), keeps `ctx.gitConfigs` read-only in `protectedProfile`, revalidates the exact approved canonical set under the scan barrier, and walks approved in-root directories with raw-byte UTF-8 verification and strict `openablePath` resolution refusing `ENOENT`, `ENOTDIR`, failed `lstat`, and symlinks whose target has no lane (L-135). `dialogText` escapes backslashes, control characters, ANSI escapes, tabs, and bidi controls (`U+061C` included) with per-path quoting (`quotedBlock` and `quotedList`) and diffs generated from exact UTF-8 bytes, while `applyProtectedFile` rechecks `canUseProtectedLane` and target identity and bytes inside the scan lock (`PostCommandScan.hostChange`) and uses atomic `O_CREAT | O_EXCL` for absent targets (L-136). `sweepDeadStubs` runs under an exclusive `<state>/stubs/.lock` (`withStubLock`, 50 ms retries up to 5 s, two-phase `.reclaim` on owner `ESRCH`, failing closed on a stale `.reclaim` or live lock), treats only `ESRCH` as dead, skips sweeping whenever any recorded session or another run may be live, opens stub records and locks with `O_NOFOLLOW | O_NONBLOCK`, and requires `(mode & 0o222) === 0` for scan's `isStub` exemption (L-137). Passing on macos: `npm run check` (38 files, 1,473 tests) and `rpc` (6 files, 35 tests). unverified: `G-3b.1` (linux `srt` tests) and `G-3b.2` (full macos checkpoint 1 `srt` run).

P3b Unit 1 review: approved with notes by `gpt-6.2-sol` and committed in `c60d272` (docs `505914f`, ledger L-121 to L-127). Implemented: G-0.2 two-rule refinement (`(deny process-info-pidinfo)` followed by `(allow process-info-pidinfo (target same-sandbox))` after bare deny crashed `env -i /bin/bash` with SIGTRAP exit 133 on macos 27.2.1), structural SBPL validation (`parseSbpl`) enforcing pinned `SRT_SYSCTL_NAMES`/`SRT_SYSCTL_PREFIXES`, rejecting wildcard `sysctl*` and later `mach-lookup`/`process-info*` allows, validating and copying srt's `CMD64_..._END__..._SBX` log tag onto both inserted denies, persistent `python3 -I -S -c` `sandbox_check` reaper with `(dev, ino)`-checked write-denied markers, `(pid, start_time)` birth timestamp rechecks before `os.kill`, write-denied canonical `python3` runtime tree, `child.stdin` pipe error handling, and joinable worker teardown before reaper stop, `JAVA_TOOL_OPTIONS` per-wrap credential deny in `src/sandbox/srt.ts` verified by a host-only sentinel in `canary.ts`, platform denial reporting (`src/sandbox/denials.ts`, wired into `src/pi/sandbox.ts`), and non-vacuous macos and linux canary probes (`ps` exit 126, `127.0.0.1` DNS positive control, child-written `setsid` readiness). Two P2 review notes stay open: `LOG_TAG` accepts a 404-character base64 payload where srt truncates at 100 UTF-16 code units or 400 characters (L-126), and the broken-pipe test in `test/srt/macos-reaper.test.ts` should call `stop()` in `finally` (L-127). unverified: linux canary and `srt` tests have not run on linux yet.

Four human-approved spike decisions of 2026-12-03/04 are folded into all docs (ledger L-128 to L-134, and L-027 marked folded): defer `background.ts` to after v0 (closing L-027 cleanly alongside P3a's foreground serialization, with macos sandboxed commands unable to bind local ports in v0 and `ownPortRules` kept ready in `src/sandbox/macos-profile.ts`), P4 Judge and Typed-Text (keep owned judge, TUI `ctx.ui.onTerminalInput` raw bracketed-paste capture upgrading F-0.16 and L-021, `ctx.modelRegistry.streamSimple(...).result()` with `AbortSignal.timeout(timeoutMs)`, `maxRetries: 0`, `disableContinuation: true`, and `stopReason === "stop"`, root-only `input` hook, anti-spoof `ask_user_question`), P5 Network and MCP/`codemode` (replace `builtin:codemode` with `createCodemodeExtension({ models: false })`, match `mcp:<server>` only when `sourceInfo.path === "builtin:mcp"` and `namespace.aliases` includes `<server>`, explicitly gate un-namespaced MCP resource tools, check `info?.unshownBody` in `filterRequest`), and P6/P7a/P7b/P8 (P6 regenerates outbound push packs from the approved reachable graph and verified upstream exclusions, P7a trims v0 `gh` shim to 7 typed ops plus read-only classified `gh api`, P7b defers generic `apis[]` brokers to after v0 while keeping `credentialFileDenies` active and moving GitHub `private-to-public` into P6 and P7a, P8 keeps `src/subagent/tool.ts` in ikeda).

P3a code complete, reviewed, and committed (`86a69a5`, `26ec5ae`). Three P2 review notes stay open: `findGitDirs` accepts repeated interior separators (`/w//r`) after trimming trailing slashes (L-114), `test/unit/hostfs.test.ts` lacks direct quarantine cleanup assertions on destination-close and source-revalidation failures (L-115), and directory restore in `/ikeda restore <id>` (`src/scan/quarantine.ts`) uses `lstat` plus rename, which is not atomic against a competing empty directory created after `lstat` (L-120). unverified: the linux `hostfs.ts` paths (`/proc/self/fd`), the linux `srt` gates (G-2c.1 and G-3a.1), and the G-2c.2 and G-3a.2 dogfood days on linux.

P2c review: approved with notes by `gpt-6.2-sol` after two fix rounds by `claude-opus-5-5`, and committed in `3336de0`. The review note on the `privateDir` mask is closed (L-084, L-104). unverified: the `srt` project and G-2c.1 on linux (`npm run check:all` and `npm run check:pi` with pi 1.8.0), which also re-verify every P2a network refusal against a working proxy (L-083).

macos P0a ran on the work Mac on 2026-12-03: G-0.5, G-0.5a, and G-0.7 macos passed, G-0.1 passed with the profile edit, and G-0.2, G-0.3, G-0.4, and G-0.15 macos failed (ledger L-092 to L-096). The human decided every macos point on 2026-12-03 and updated `background.ts` on 2026-12-03/04 (deferred to after v0, L-128). P3b Unit 1 built the macos profile edit (with the G-0.2 two-rule refinement and structural SBPL validation), the persistent `python3` reaper, denial reporting, and non-vacuous canary probes.

The pi 1.8.0 pin bump, approved by the human on 2026-12-03, is committed in `cf1288f` (L-090). 4 of the 6 audit exceptions dropped, 2 remain. unverified: `npm run check:all` and `npm run check:pi` on linux with 1.8.0.

## Next steps

Next: commit P3b Unit 2 and this docs pass with explicit paths, then start P4 (Judge, starting with G-4.0 model and provider choice, or building the pure P4 modules `judge/prompt.ts`, `judge/typed.ts`, `judge/judge.ts`, `judge/cache.ts`, `gate/toolcall.ts`, and `sandbox/escalate.ts` with `judge-stub` tests incorporating the P4 spike findings in L-129).

On linux (unverified): run `npm run check`, `npm run check:all`, and `npm run check:pi` with pi 1.8.0 for G-2c.1 (including the L-083 proxy re-verification), G-3a.1 (P3a's linux `hostfs.ts` and `srt` tests), and G-3b.1 (P3b's linux canary, approval lane, and stub sweep `srt` tests), followed by the plan verifiers, a real pi test on 1.8.0, and the G-2c.2 and G-3a.2 dogfood days.

macos (unverified for full checkpoint 1 `srt` run): update the kit's ikeda variant to the two-rule `process-info-pidinfo` form (`(deny process-info-pidinfo)` followed by `(allow process-info-pidinfo (target same-sandbox))`) for the human's G-0.2 rerun, have requests and certifi installed for the G-0.4 rerun, measure P3b Unit 1's persistent `python3` reaper against 150 ms (G-0.3), and run the full macos checkpoint 1 `srt` suite including macos symlink-swap tests under srt for `G-3b.2`.

## Orchestrator decisions not yet in the docs

None. All decisions through P3b Unit 2 (L-135 to L-137) and the four human-approved spike decisions of 2026-12-03/04 (L-128 to L-134) are folded into `docs/design.md`, `docs/plan.md`, `docs/status.md`, `docs/ledger.md`, and `README.md`.

## Waiting on the human

The macos kit reruns for G-0.2 (with the two-rule `process-info-pidinfo` form) and G-0.4 (python with certifi). The macos halves of G-0.12, G-0.13, and G-0.14 have not run. G-4.0 judge model and provider sign-off before P4 live model evaluation. About 240 orphaned srt socat processes from killed spike runs (started 2026-12-02 21:48, sockets /tmp/claude-http-*.sock, parent systemd --user), left for the human. gitleaks, cargo, and go are installed now. After the build: `background.ts` and dev-server port forward, and RPC/edited-paste fallback policy (in `docs/status.md`).
