---
title: "ikeda: deviations and extras ledger"
status: living record, started 2026-12-03 after P2b on linux. Every phase adds to it
---

# ikeda: deviations and extras ledger

This ledger lists every place the build departs from [plan.md](plan.md) or [design.md](design.md), everything built that the plan does not call for, and everything the plan calls for that was deferred or not done. The human asked for it on 2026-12-03, so that nothing excess or different goes unnoticed.

Every phase adds to it. Builders, reviewers, and plan verifiers report deviations and extras, the orchestrator records each one here when it happens, and the docs keeper folds it into the design or plan and updates its status. Entries are never deleted. An entry that is reversed gets a new entry that names the old one.

Kinds: "deviation from plan" (built differently from plan.md), "deviation from design" (differs from what design.md said), "extra" (built, but not in the plan), and "deferred" (in the plan or a review condition, but deferred or not done).

Security effect, measured against what the plan or design said before the entry: "tightens", "loosens", or "neutral". A loosening is spelled out in the description and in the design's "Security model" or the section it affects.

Statuses: "folded" (the design and plan say it as design and plan text, or no doc change is needed), "pending a doc change" (decided, but the docs do not say it yet), "waiting on the human" (needs the human's decision or action), and "open" (work or a test not yet done). A status moves to "folded" only in the commit that changes the docs, and "waiting on the human" moves only on the human's word.

## Loosenings at a glance

L-061, since P2b: a policy `denyWrite` entry (or a home write-list entry under a writable root) on a path that does not exist yet is not enforced by the kernel for bash. Until P3a's scan, a bash command can create that path, and only the file tools refuse it.

L-018, since P2a: absent protected names in the working tree (`.envrc`, `.pi`, `AGENTS.md`, and the rest) get no kernel deny, so a command can create one until P3a's scan reverts it. This is why the first dogfood day waits for P3a.

L-016, since P2a: on linux a new secret file in the home directory outside the writable roots is readable until the next index rebuild (the next user turn, or within 5 minutes). The asymmetry with macos waits on the human's acceptance.

L-021, since P0: a paste the heuristics miss counts as the human's typed authority. Waiting on the human.

L-051, since P2a: a `!` command's widened rerun runs without the design's exclusivity lock and size limit until P4.

L-030, since P1: six `npm audit` advisories in the pinned pi and srt dependencies are accepted as exceptions, approved by the human.

## P0: spikes

| ID | Phase | Kind | Description | Security | Source | Decider | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| L-001 | P0 | deviation from plan | The bash wrap lives in the per-call bash tool's `operations.exec`, not in pi's spawn hook, which is synchronous while srt's wrap is async. | neutral | [G-0.6](evidence/G-0.6.md) "Plan impact", [F-0.1](evidence/F-0.1.md) "Impact on the plan" | orchestrator | folded |
| L-002 | P0 | extra | Every wrap passes the full read and write lists, because srt's `customConfig` replaces settings field by field. | tightens | [G-0.6](evidence/G-0.6.md) "Independent review" | orchestrator | folded |
| L-003 | P0 | extra | srt's cleanup is called exactly once per counted wrap, also for a wrap whose command never ran, never for a wrap that threw, and never an extra time. | tightens | [G-0.6](evidence/G-0.6.md) review, [G-0.9](evidence/G-0.9.md) "Plan impact" | orchestrator | folded |
| L-004 | P0 | extra | srt's default writable extras (`/tmp/claude`, `~/.npm/_logs`, `~/.claude/debug`, `/tmp/claude-http-*.sock`) are denied or removed. | tightens | [G-0.6](evidence/G-0.6.md) "Plan impact", [F-0.1](evidence/F-0.1.md) | orchestrator | folded |
| L-005 | P0 | deviation from design | ikeda overrides all eight built-in tools, `powershell` included, because pi cannot unregister a built-in, and a same-named tool from another extension closes the session. | tightens | [F-0.1](evidence/F-0.1.md) "Impact on the plan" | orchestrator | folded |
| L-006 | P0 | extra | `network.allowedDomains` is always set, so linux always gets a private network namespace, and a missing `apply-seccomp` stops startup. | tightens | [F-0.1](evidence/F-0.1.md) review, [G-0.10](evidence/G-0.10.md) | orchestrator | folded |
| L-007 | P0 | deviation from design | The ask callback refuses every IP literal and every `localhost` name, since srt's resolved-address check skips both. | tightens | [G-0.7](evidence/G-0.7.md) "Independent review" | orchestrator | folded |
| L-008 | P0 | deviation from plan | Broker hostnames reach the host through srt's `network.resolve` seam (absent from srt's published types) instead of `parentProxy` or an IP-literal entry, and brokers serve TLS. | neutral | [G-0.7](evidence/G-0.7.md) "Plan impact" and review | orchestrator | folded |
| L-009 | P0 | extra | The launcher strips the `HTTP_PROXY` family from pi's environment, and the sandbox gets `NODE_USE_ENV_PROXY=1` on both platforms. | tightens | [G-0.7](evidence/G-0.7.md) "Plan impact", [F-0.1](evidence/F-0.1.md), macos kit (92daf8a) | orchestrator | folded |
| L-010 | P0 | deviation from plan | The file worker opens the final component relative to a verified parent and creates or truncates only after the second walk, because the plan's literal order let a new file land outside the root. | tightens | [G-0.8](evidence/G-0.8.md) "Surprises" | orchestrator | folded |
| L-011 | P0 | extra | Three conditions carried into P2b: nonblocking regular-file-only opens, denied names refused in grep and find, and a soak harness that cannot crash itself. | tightens | [G-0.8](evidence/G-0.8.md) "Independent review" | orchestrator | folded |
| L-012 | P0 | extra | Startup asserts the wrapped command still carries `--unshare-pid`, `--die-with-parent`, `--unshare-net`, `apply-seccomp`, and a fresh `/proc`. | tightens | [G-0.9](evidence/G-0.9.md) "Plan impact" | orchestrator | folded |
| L-013 | P0 | extra | The canary probes name resolution through a host-only name and runs `printenv` in the wrapped command itself, and ikeda always passes srt the allowlisted environment. | tightens | [G-0.10](evidence/G-0.10.md) "Plan impact" and review | orchestrator | folded |
| L-014 | P0 | deviation from plan | Python code that passes `certifi.where()` directly as `cafile` is unsupported under TLS termination, which narrows G-0.11's must-pass "python with certifi". | neutral | [G-0.11](evidence/G-0.11.md) "Verdicts" | orchestrator | folded |
| L-015 | P0 | deviation from plan | `pnpm_config_store_dir` replaces `PNPM_STORE_DIR`, `XDG_RUNTIME_DIR` is per session, and `XDG_DATA_HOME` points under the tool state. Two sessions share the pnpm store without a common lock, which tests found harmless. | tightens | [G-0.12](evidence/G-0.12.md) "Plan impact", [G-0.11](evidence/G-0.11.md) review, [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-016 | P0 | deviation from plan | G-0.13's fallback: ikeda's own index of secret files replaces srt's home-wide patterns, so on linux a new secret file in the home directory outside the writable roots is readable until the next rebuild (session start, each user turn, every 5 minutes). | loosens | [G-0.13](evidence/G-0.13.md) "Verdicts" and review | orchestrator | waiting on the human |
| L-017 | P0 | extra | The launcher refuses a `HOME` whose realpath differs from the password-database home, since srt protects only `HOME`. | tightens | [G-0.13](evidence/G-0.13.md) review | orchestrator | folded |
| L-018 | P0 | deviation from plan | No absent-path denies for working-tree names, since srt's placeholders would sit in the human's working tree. A new protected file there has no kernel deny until P3a's scan, and the first dogfood gate moves after P3a. | loosens | [G-0.13](evidence/G-0.13.md) review | orchestrator | folded |
| L-019 | P0 | deviation from plan | G-0.14's fallback: an incremental scan with a full walk every 20 commands, run in a worker between commands. | neutral | [G-0.14](evidence/G-0.14.md) "Plan impact" and review | orchestrator | folded |
| L-020 | P0 | deviation from plan | G-0.15's fallback on linux: the background tool runs a server and its client in one wrap, and the human's browser cannot reach a dev server the agent started. | neutral | [G-0.15](evidence/G-0.15.md) "Plan impact" | orchestrator | waiting on the human |
| L-021 | P0 | deviation from design | F-0.16: typed text comes from pi's `input` event, pastes are found by heuristics, and an undetected paste counts as the human's typed authority. | loosens | [F-0.1](evidence/F-0.1.md) "Impact on the plan" | orchestrator | waiting on the human |
| L-022 | P0 | deviation from plan | Children run with `--no-approve` and `--no-context-files`, the `child-spawn` prompt fallback is dropped, and the handshake uses `appendEntry` matched by value. | tightens | [F-0.17](evidence/F-0.17.md) "Plan impact" and review | orchestrator | folded |
| L-023 | P0 | extra | srt's TLS CA private key: pi gets a private `TMPDIR` that every profile read-denies, and keys left by killed runs are removed at startup. | tightens | macos kit (92daf8a), [G-0.11](evidence/G-0.11.md) review | orchestrator | folded |
| L-024 | P0 | deviation from plan | macos does not block linux: the macos gates run when the human runs `spikes/macos-p0a`, and macos must pass by P9. | neutral | design "Decisions" | human | folded |
| L-025 | P0 | deviation from plan | The repository targets node 22.19 or later instead of node 24, because the human's machine has node 22.23 and pi 1.7.0 needs 22.19. | neutral | design "Decisions" | orchestrator | folded |
| L-026 | P0 | deferred | go's proxy observation (G-0.7) and the go and cargo network fetches (G-0.11) were not run, and wait for P5's network tests. | neutral | [G-0.7](evidence/G-0.7.md) "Not covered", [G-0.11](evidence/G-0.11.md) "Verdicts" | orchestrator | open |
| L-027 | P0 | deferred | srt's ask callback is not told which command opened a connection, so first contact cannot be pinned to one tool call when commands run in parallel. P5 must choose an answer. | neutral | [F-0.1](evidence/F-0.1.md) "Impact on the plan" | not decided | open |
| L-028 | P0 | deferred | G-0.1, macos keychain, cannot pass as written: srt 0.0.83 cannot add Seatbelt denies and its profile allows the keychain services. | neutral | [F-0.1](evidence/F-0.1.md) "Impact on the plan" | human | waiting on the human |
| L-029 | P0 | deferred | macos loopback parity: `allowLocalBinding` also opens every host loopback port there, so binding stays off on macos until the human decides. | neutral | [F-0.1](evidence/F-0.1.md) "Impact on the plan" | human | waiting on the human |

## P1: skeleton and tooling

| ID | Phase | Kind | Description | Security | Source | Decider | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| L-030 | P1 | extra | `check:all` runs `npm audit` against `audit-exceptions.json`, which accepts six advisories in the pinned pi and srt dependencies, each with a reason and expiring with its pins. A new, expired, or stale entry fails. | loosens | 90ecb88 | human | folded |
| L-031 | P1 | extra | The boundary check refuses the workarounds an independent review found in its first version. | tightens | 60e172b | reviewer | folded |
| L-032 | P1 | extra | A missing gitleaks fails `check:all` instead of skipping the scan. | tightens | [notes](reference/pi-and-srt-notes.md) "Tooling" | orchestrator | folded |
| L-033 | P1 | extra | `.gitignore` covers `.claude/settings.local.json` and `.mcp.json`, which local agent tools write into the working tree. | neutral | 345d93b | orchestrator | folded |
| L-034 | P1 | extra | `AGENTS.md` gained a handoff section and `docs/orchestration.md` tracks the build, and the README and GitHub About present the project. | neutral | 90ecb88, 2fa28b0 | human | folded |
| L-035 | P1 | extra | `spikes/macos-p0a` runs every macos gate with one command and writes a results file to paste back. | neutral | 92daf8a | orchestrator | folded |

## P2a: bash in the sandbox

| ID | Phase | Kind | Description | Security | Source | Decider | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| L-036 | P2a | deviation from plan | `GOPATH` and `GOENV` (write-denied) point under the caches, `GOTELEMETRY=off`, and `~/.config/go` joins the read list. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-037 | P2a | deviation from plan | `RUSTUP_HOME` is not passed and `~/.rustup` is on the no-lane write list, so rustup toolchain switching does not work inside the sandbox. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-038 | P2a | deviation from plan | pi runs from a per-session empty anchor directory instead of the project, replacing `prewrap.ts`'s stub handling. Files pi writes there move to the launch directory at shutdown. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations", [P2a-real-pi](evidence/P2a-real-pi.md) | orchestrator | folded |
| L-039 | P2a | deviation from design | Any relative `PATH` entry stops startup and names the entry. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-040 | P2a | deviation from plan | pi's whole agent directory is read-denied, not only `auth.json` and the sessions, since `models.json` can hold provider keys. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-041 | P2a | extra | Other sessions' directories under `~/.ikeda-sandbox/sessions` are read-denied. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-042 | P2a | deviation from plan | The toolchain caches stay shared, their behavior-changing config files are created empty and write-denied, and cargo's `.toml` links are restored at every start. A planted cache entry other than those files is a recorded residual risk. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-043 | P2a | deviation from design | `.git/config` is read-only to every profile until P3a, which breaks `push -u`, `checkout --track`, `remote` changes, and submodule setup inside the sandbox until then. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-044 | P2a | deviation from plan | P3a's git-directory denies (hooks, redirect files, per-worktree and module config) arrive in P2a. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-045 | P2a | extra | srt's own mandatory names join the at-any-depth working-tree names, since srt found them only at its anchor. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-046 | P2a | extra | Widening refuses any path that is, holds, or lies in a write-list entry or ikeda's own directories, ahead of P4. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-047 | P2a | deviation from design | Until P5 the sandbox reaches only the policy's registries and git hosts, read-only, instead of the design's open network. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-048 | P2a | extra | The read list gains pnpm, uv, and go config and more shell and REPL histories than the plan named. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations", [G-0.11](evidence/G-0.11.md) review | orchestrator | folded |
| L-049 | P2a | extra | A secret-pattern name in `envAllow` never enters the sandbox, whatever the policy says. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-050 | P2a | extra | A kill failure holds the wrap's cleanup count for good and closes the session, so srt's placeholders stay until pi exits. | tightens | [G-2a.1](evidence/G-2a.1.md) "Deviations" | orchestrator | folded |
| L-051 | P2a | deferred | The `!` widened rerun runs without the design's exclusivity lock and without a size check of the widened directory until P4's `sandbox/escalate.ts`. | loosens | [G-2a.1](evidence/G-2a.1.md) "Open items" | orchestrator | open |
| L-052 | P2a | deviation from plan | The toolchain tests assert that the host paths go and cargo would write stay untouched, instead of an strace trace of every write, which is weaker. | neutral | [G-2a.1](evidence/G-2a.1.md) "Open items" | builder | open |
| L-053 | P2a | deferred | Two tests in `test/srt/sandbox-review.test.ts` are duplicated and should be removed. | neutral | [G-2a.1](evidence/G-2a.1.md) "Open items" | reviewer | open |
| L-054 | P2a | deferred | The macos parts of P2a are not built or not run: `killCommandTree` (P3b), stale-anchor and stale-run detection (read from `/proc`), and the macos read-list entries, which are tested as data only. | neutral | [G-2a.1](evidence/G-2a.1.md) "Open items" | orchestrator | open |
| L-055 | P2a | extra | pi's `TMPDIR` lives under `/var/tmp/ikeda-<uid>` (mode 0700, refused if a symlink, another user's, or another mode), and startup refuses an srt socket path over 107 bytes on linux or 103 on macos. A `HOME` over 38 characters used to close every session. | tightens | [P2a-real-pi](evidence/P2a-real-pi.md) "Follow-up fixes", 45cb47a | orchestrator | folded |
| L-056 | P2a | extra | Residue cleanup: a clean quit removes its session directory and `TMPDIR`, and startup removes those of dead runs (with any srt CA key in them), removing nothing when liveness cannot be read. This replaces the separate stale CA sweep. | neutral | [P2a-real-pi](evidence/P2a-real-pi.md) "Findings" and "Follow-up fixes", 45cb47a | orchestrator | folded |
| L-057 | P2a | extra | A bash result with no wrap record closes the session whether or not it is an error, closing G-2a.1's open item about error results. | tightens | [P2a-real-pi](evidence/P2a-real-pi.md) "Follow-up fixes", 45cb47a | orchestrator | folded |
| L-058 | P2a | deferred | No independent agent review of 45cb47a: two reviewer agents stalled, and the orchestrator reviewed the change directly. An agent review is owed. | neutral | [P2a-real-pi](evidence/P2a-real-pi.md) "Follow-up fixes", [orchestration](orchestration.md) | orchestrator | waiting on the human |

## P2b: file worker

| ID | Phase | Kind | Description | Security | Source | Decider | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| L-059 | P2b | deviation from plan | Tool calls run in an executor thread inside the worker process, and the main thread answers the host's pings (every 2 s). 15 s of silence counts as a crash, so a long edit diff no longer kills the worker. | tightens | [G-2b.1](evidence/G-2b.1.md) "Deviations" | orchestrator | folded |
| L-060 | P2b | deviation from design | The worker holds one srt cleanup count for its life, so srt's own placeholder cleanup runs only at shutdown, and any placeholder srt makes stays for the whole session. | neutral | [G-2b.1](evidence/G-2b.1.md) "Deviations" | orchestrator | folded |
| L-061 | P2b | deviation from plan and design | Absent write denies go to srt only inside git directories, for every profile, bash included. Until P3a's scan, a bash command can create a not-yet-existing path that the policy's `denyWrite` (or a home write-list entry under a writable root) names, and only the file tools refuse it. | loosens | [G-2b.1](evidence/G-2b.1.md) "Deviations", 11e3209 | orchestrator | folded |
| L-062 | P2b | deviation from design | The worker's kernel profile is the narrow profile as of its start, with only the write denies that existed then. Later denies reach only the worker's own check. | neutral | [G-2b.1](evidence/G-2b.1.md) "Deviations" | orchestrator | folded |
| L-063 | P2b | extra | The worker's policy is pushed after every index rebuild that changes it and must be acknowledged within the hang deadline, or the session closes. This replaces "respawn deferred" for the worker's own check. | tightens | [G-2b.1](evidence/G-2b.1.md) "Deviations" and "Independent review" | orchestrator | folded |
| L-064 | P2b | deviation from plan | grep and find are ikeda's code modeled on pi's, not pi's definitions hosted in the worker. find counts its own results, and rg's "Permission denied" lines are skipped with a notice. | neutral | [G-2b.1](evidence/G-2b.1.md) "Deviations" | orchestrator | folded |
| L-065 | P2b | deferred | The worker's verified open uses `/proc/self/fd` and has no macos path, and no P2b test has run on macos. P3b's checkpoint must settle the macos open. | neutral | [G-2b.1](evidence/G-2b.1.md) "Deviations" and "Open items" | orchestrator | open |
| L-066 | P2b | extra | rg and fd (or `fdfind`) must be on the host `PATH`. The worker cannot download them, since it runs with `PI_OFFLINE=1` and a private agent directory. | neutral | [G-2b.1](evidence/G-2b.1.md) "Deviations" | orchestrator | folded |
| L-067 | P2b | deviation from plan | The work spans `src/fs/` (worker, executor, vfs, protocol, search, paths, canary, names, client) and `src/pi/` (fs-tools, fs-hosted), not the plan's three files. | neutral | [G-2b.1](evidence/G-2b.1.md) "Deviations" | builder | folded |
| L-068 | P2b | deviation from design | The edit tool's diff preview is skipped, because pi's renderer would read the file from pi's process. The result's diff still shows. | tightens | [G-2b.1](evidence/G-2b.1.md) "Deviations" | builder | folded |
| L-069 | P2b | extra | pi's `images.autoResize` setting is read on the host and passed with each call. | neutral | [G-2b.1](evidence/G-2b.1.md) "Deviations" | builder | folded |
| L-070 | P2b | extra | The file-worker canary adds a grep probe and a write probe outside the allowlist to the plan's symlink and read-list probes. | tightens | [G-2b.1](evidence/G-2b.1.md) "Criteria: P2b deliverables" | builder | folded |
| L-071 | P2b | deferred | grep and find root pinning (G-0.8's suggestion) is not done: rg starts in the canonical root, which can change before rg's `chdir`, and srt confines the walk. | neutral | [G-2b.1](evidence/G-2b.1.md) "Binding conditions" | orchestrator | open |
| L-072 | P2b | deviation from plan | No P2b race profile lets srt write the outside tree, so write-new swap results do not isolate the worker's own order, and the swap-and-swap-back test runs once per pair, a tenth of G-0.8's count. | neutral | [G-2b.1](evidence/G-2b.1.md) "Criteria: G-2b.1 tests" and "Open items" | builder | open |
| L-073 | P2b | deferred | No test makes the worker withhold a policy acknowledgement and checks that the session closes. | neutral | [G-2b.1](evidence/G-2b.1.md) "Open items" | builder | open |
| L-074 | P2b | deferred | No test starts a session with rg or fd missing from `PATH`. | neutral | [G-2b.1](evidence/G-2b.1.md) "Open items" | builder | open |
| L-075 | P2b | deferred | No independent agent security review of 11e3209: two security reviewer agents stalled, and the orchestrator reviewed security directly. An agent review is owed. | neutral | [G-2b.1](evidence/G-2b.1.md) "Independent review", [orchestration](orchestration.md) | orchestrator | waiting on the human |
| L-076 | P2b | deviation from design | Bug found by the real pi test: the first bash command of a user turn runs with the index from before that turn's rebuild, so a secret file created since the last rebuild is readable to it (3 of 3 runs). The file tools refuse it at once. Fixed: the turn's rebuild starts on `input`, `before_agent_start`, and `!` commands, and the first wrap and every file call wait for it, closing the session if it fails or passes its 60 s walk bound. About 57 ms is added to a turn's first call on a test home. | tightens | [P2b-real-pi](evidence/P2b-real-pi.md) | orchestrator | pending a doc change |
| L-077 | P2b | deviation from design | Bug found by the real pi test: in print mode with a stdin pipe that never closes, the first SIGTERM does not stop pi, because srt's own SIGTERM handler takes the signal. Interactive sessions exit normally. Fixed: srt's SIGINT and SIGTERM listener is removed after initialize (also when it throws), and ikeda keeps one listener per signal that runs its cleanup and srt's reset and exits with 128 plus the signal number whenever pi has no handler of its own. | tightens | [P2b-real-pi](evidence/P2b-real-pi.md) | orchestrator | pending a doc change |
| L-078 | P2b | extra | The file tools also wait for the turn's policy (`filePolicyCurrent`). Without it, read reached an index-only secret through a symlink created between turns. | tightens | review of the L-076 fix | builder | pending a doc change |
| L-079 | P2b | extra | The index walk has a 60 s bound on every build, and a turn rebuild asked for during a timer rebuild runs a fresh walk after it, so two walks can run back to back. | neutral | review of the L-076 fix | builder | pending a doc change |
| L-080 | P2b | extra | A once-a-second check closes the session when srt was reset by anything other than ikeda, so the footer can say active for up to 1 s with srt's bridge gone. | tightens | review of the L-077 fix | builder | pending a doc change |
| L-081 | P2b | deviation from design | In interactive mode ikeda's signal listeners do nothing, so `kill -INT` to an interactive pi is now ignored where plain pi would have died without cleanup. Ctrl-C from the terminal and SIGTERM work as before (checked in tmux). Proposed: run cleanup and exit on SIGINT in interactive mode too. | neutral | review of the L-077 fix | builder | open |
| L-082 | P2b | extra | The rpc git-server fixture handles EPIPE on a closed socket, which had made one run of the srt and rpc projects exit 1. | neutral | review of the L-077 fix | reviewer | folded |
