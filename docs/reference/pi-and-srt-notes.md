---
title: "pi and srt notes"
status: reference, 2026-12-02. Facts carried over from the previous setup and earlier research, each to be rechecked against the pins before a phase relies on it
---

# pi and srt notes

These are facts the implementation needs that the design and plan do not spell out. Most were observed live in the previous setup or read from older pi and srt sources (pi 0.84, srt 0.0.49 to 0.0.73). The pins are pi 1.7.0 and srt 0.0.83, so every entry is unverified until the phase named beside it checks it, and F-0.1 (the API inventory) rechecks all of them first. When an entry is confirmed or refuted, update it here with the version and the evidence path.

## srt

unverified: srt always adds `/tmp/claude` to the sandbox's writable paths, and that directory is shared by every srt user on the host, which makes it a channel between sessions. srt sets the sandbox's `TMPDIR` from `CLAUDE_CODE_TMPDIR` (then `CLAUDE_TMPDIR`, then `/tmp/claude`). ikeda sets both variables to `${sessionTmp}` and checks whether `/tmp/claude` can be removed from the writable set or must be denied. Checked in F-0.1 and P2a.

unverified: srt's `NO_PROXY` sends `localhost`, `127.0.0.1`, `::1`, `169.254.0.0/16`, `10.0.0.0/8`, `172.16.0.0/12`, and `192.168.0.0/16` around its proxy, but not the rest of `127.0.0.0/8`. Traffic that bypasses the proxy also bypasses the request decider, so the network gates must confirm what still reaches those ranges. Checked in G-0.7 and P5.

unverified: on linux, srt's proxy URL in `HTTP_PROXY` carries a proxy token as userinfo (`http://srt:<token>@localhost:<port>`), and the proxy answers 407 to a client that does not turn it into a `Proxy-Authorization` header. Any shim ikeda writes (the gh shim) must do that conversion. Checked in G-0.7 and P7a.

unverified: srt's own dangerous-files list write-denies the launch directory's `.mcp.json` even when no policy entry names it. On linux, a write deny for a missing file is a read-only `/dev/null` bind that leaves a 0-byte, mode 0444 file behind, and an unparseable `.mcp.json` breaks the pi MCP adapter at every later start. The fix that worked: before each wrap, on the host, create an absent `.mcp.json` as `{}` followed by a newline, or repair the exact artifact (0 bytes, mode 0444), and touch nothing else. P3b's stub sweep only removes stubs ikeda recorded, so it must include this case. Checked in P2a and P3b.

unverified: bwrap cannot create a mount point inside a directory that is itself write-denied, so `.claude/agents` and `.claude/commands` (on srt's mandatory list) must exist before a wrap in a fresh checkout. The fix that worked: create them on the host before the wrap, idempotently. Checked in P2a.

unverified: srt's mandatory denies only find files that exist at wrap time, down to `mandatoryDenySearchDepth` (default 3). Checked in G-0.13.

unverified: srt's proxy decides on the hostname the client gives it, so domain fronting can pass a check meant for another host. With TLS termination on, the request decider compares the Host header with the SNI name and treats a mismatch as a first contact for the Host header's name. Checked in P5.

unverified: `allowRead` overrides `denyRead` (on linux, a tmpfs mask with the allowed paths bound back on top), which is how `appDataAllow` is expressed. Checked in P2a.

unverified: on macos srt does not fence system DNS, which is why G-0.5 is a no-fallback gate.

unverified: unix-socket blocking on linux uses seccomp and exists on x86-64 and arm64 only.

unverified: on linux srt needs `rg` and `socat` on `PATH`, and `srt --version` printed 1.0.0 whatever the installed version, so the doctor reads the version from srt's `package.json`. Checked in P1.

## pi

unverified: any extension can change a `tool_call` event's `input` after ikeda's handler has run, so ikeda makes its final decision inside its own tool's `execute`, on the arguments it actually runs. Checked in F-0.1 and P2c.

unverified: pi fires an `input` event, with its source (interactive, rpc, or extension), before prompt templates and skills expand. If it still exists, it may be a documented source of typed text that replaces reading the session file. Checked in F-0.16.

unverified: any extension can call `setActiveTools` and turn tools back on, so the ownership gate checks on every `tool_call`, not once at startup. Checked in P2c.

unverified: pi adds `PI_SESSION_FILE` and similar variables to the bash environment before the spawn hook runs, so the environment allowlist strips everything not named. Checked in P2a.

unverified: `pi.exec` in another extension runs outside the bash tool and outside srt. Checked in P2c, and listed among the residual risks.

unverified: when the same package is configured at project scope and user scope, the project entry wins, and package identity is case-sensitive (a case variant loads as a second package). A repository's `.pi/settings.json` could therefore turn ikeda off or load a second copy. The launcher's ready-file nonce catches a missing ikeda, and a conformance test must prove it. Checked in P1 and P2c.

unverified: only user-scope extensions take part in the `project_trust` event. Checked in F-0.17.

## Brokers

Lessons observed live in the previous setup's git and gh brokers. P6 and P7a must reproduce each one and test it.

Git saved the broker's session token to disk through its credential store unless `credential.helper` was set to empty. Set `GIT_TERMINAL_PROMPT=0` as well.

A plain 403 in the middle of a push showed up in git as "Everything up-to-date" with exit 0. Refusals must be report-status `ng` lines.

The git lane refused any push outside `refs/heads/`, which covers tags and `refs/pull/*`, and refused ref deletions (an all-zero new id).

gh flags must be parsed the way gh's flag library parses them, including bundled short flags (`-dR evil/repo`), and writes refused `-R`, `--repo`, `--hostname`, `--host`, URL arguments naming another repository, and `-F` or `--body-file` (a host file read). `gh auth`, `gh alias`, and extensions were refused outright, and `gh search` was left out because it is cross-repository by design.

The broker resolved the real gh binary by walking `PATH` and skipping its own shim directory, and started gh from an environment with the broker's variables removed, so the broker never called itself.

About 2,000 hung shim processes once used 31 GiB of memory. The fix: at most 32 requests in flight per broker, a 120 s request timeout, a 45 s timeout on the gh call, capped output, and a 60 s watchdog in the shim.

## Judge

When the human answers an `ask_user_question` prompt, the answer counts as the human's authority, the same as typed text, once it is matched to the tool call that asked. Without this the judge denied what the human had just chosen (observed twice). Text in any other tool's result never counts, even if it quotes an answer.

Every deny reason tells the agent to report the denial word for word and not to work around it.

## Subagents and processes

Split a child's JSONL output on `\n` only. node's `readline` also splits on U+2028 and U+2029, which can appear inside JSON strings.

## Tooling

unverified (P1): vitest projects with no tests fail unless `passWithNoTests` is set. `PI_OFFLINE=1` keeps pi from reaching the network in tests. The plugin harness is built from `createAgentSession`, the in-memory session and settings managers, `DefaultResourceLoader`, and the faux provider. A policy-layer probe can exit in `before_agent_start` with a fake `--api-key`, so no model is ever called.

unverified (P1): with no build step, `tsconfig.json` needs `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, and `noEmit`, plus `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess` for strictness, and the extension entry avoids top-level await.

unverified (P1): npm 11 installs a root package's own peer dependencies, so `.npmrc` sets `omit=peer`, and pi packages are declared as exact peers. pi runs `npm install` in a git package's clone without `--ignore-scripts`, which is one more reason the package has no lifecycle scripts.

A missing gitleaks fails `check:all` instead of skipping the scan.
