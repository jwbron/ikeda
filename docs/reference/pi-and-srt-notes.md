---
title: "pi and srt notes"
status: reference, 2026-12-02. Facts carried over from the previous setup and earlier research, each to be rechecked against the pins before a phase relies on it
---

# pi and srt notes

These are facts the implementation needs that the design and plan do not spell out. Most were observed live in the previous setup or read from older pi and srt sources (pi 0.84, srt 0.0.49 to 0.0.73). The pins are pi 1.7.0 and srt 0.0.83. F-0.1 rechecked every entry against the installed packages on 2026-12-02 (docs/evidence/F-0.1.md): an entry now says verified, refuted, or still unverified with the spike that checks it. Citations use the package-relative paths defined there. When a later phase confirms or refutes an entry, update it here with the version and the evidence path.

## srt

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): srt always adds `/tmp/claude` and `/private/tmp/claude` to the sandbox's writable paths (srt dist/sandbox/sandbox-utils.js:506), and that directory is shared by every srt user on the host, which makes it a channel between sessions. srt sets the sandbox's `TMPDIR` from `CLAUDE_CODE_TMPDIR` (then `CLAUDE_TMPDIR`, then `/tmp/claude`), read from srt's own host process environment, so the variables go in pi's environment, not the command's (srt dist/sandbox/sandbox-utils.js:688-691). `/tmp/claude` cannot be removed from the writable set by configuration ("never left out", srt dist/sandbox/sandbox-utils.js:533), so ikeda must deny it with `denyWrite`. unverified: that the deny does not break srt itself, checked in P2a.

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): srt's `NO_PROXY` and `no_proxy` are exactly `localhost,127.0.0.1,::1,169.254.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`, so the rest of `127.0.0.0/8` is not listed (srt dist/sandbox/sandbox-utils.js:711-721). Traffic that bypasses the proxy also bypasses the request decider. unverified: what still reaches those ranges directly (on linux the per-wrap network namespace has no route, on macos only the proxy port is allowed out unless `allowLocalBinding` is set), checked in G-0.7 and P5.

refuted in part (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): the token is on every platform, not only linux, and the userinfo is `srt:<token>` or `srt.<encodedCommand>:<token>` (srt dist/sandbox/sandbox-utils.js:723, srt dist/sandbox/sandbox-utils.js:1033-1040, srt dist/sandbox/sandbox-manager.js:1322-1325). Any shim ikeda writes (the gh shim) must turn the userinfo into a `Proxy-Authorization` header and keep the username, which carries the command attribution. unverified: that the proxy answers 407 without it, checked in G-0.7 and P7a.

verified in part (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): `.mcp.json` is on srt's dangerous-files list (srt dist/sandbox/sandbox-utils.js:21), and an absent one is covered on linux by a read-only `/dev/null` bind (srt README.md:1222). srt now removes such an empty mount point in `cleanupAfterCommand()`, but only when no other sandbox is active (srt dist/sandbox/linux-sandbox-utils.js:919-927, srt dist/sandbox/linux-sandbox-utils.js:938), so the artifact survives a crash, a missed cleanup call, or a concurrent or background wrap, and an unparseable `.mcp.json` breaks the pi MCP adapter at every later start. The fix that worked: before each wrap, on the host, create an absent `.mcp.json` as `{}` followed by a newline, or repair the exact artifact (0 bytes, mode 0444), and touch nothing else. P3b's stub sweep only removes stubs ikeda recorded, so it must include this case. unverified: the 0444 mode and the leftover under a background wrap, checked in P2a and P3b.

unverified: bwrap cannot create a mount point inside a directory that is itself write-denied, so `.claude/agents` and `.claude/commands` (on srt's mandatory list, srt dist/sandbox/sandbox-utils.js:33-39) must exist before a wrap in a fresh checkout. The fix that worked: create them on the host before the wrap, idempotently. srt 0.0.83 says it now mounts an empty read-only directory at the first missing component of an absent denied path (srt README.md:1222), which may make the fix unnecessary, but that is runtime behavior, checked in P2a.

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): on linux srt's mandatory denies only find files that exist at wrap time, found with `rg` below the host process's `process.cwd()` (not the command's cwd), down to `mandatoryDenySearchDepth` (default 3, range 1 to 10) (srt dist/sandbox/linux-sandbox-utils.js:16, srt dist/sandbox/linux-sandbox-utils.js:401-415, srt dist/sandbox/sandbox-config.js:1038-1047). macos uses patterns that also cover new files. The cost is measured in G-0.13.

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): srt's proxy decides on the hostname the client gives at CONNECT, so domain fronting can pass a check meant for another host. Two srt features now cover the in-tunnel side: the request decider's URL is built from the CONNECT target, not the Host header (srt dist/sandbox/tls-terminate-proxy.js:810-826), and `requireHostMatch` answers 421 when Host, SNI, or authority disagree with the target (srt dist/sandbox/sandbox-config.js:695-701). ikeda can set `requireHostMatch` instead of comparing Host with SNI itself. unverified: behavior with real clients, checked in P5.

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): `allowRead` "takes precedence over denyRead" (srt dist/sandbox/sandbox-config.js:823), on linux a tmpfs over the denied directory with the allowed paths bound back on top (srt dist/sandbox/linux-sandbox-utils.js:1595-1602), which is how `appDataAllow` is expressed. Runtime behavior checked in P2a.

unverified: on macos srt does not fence system DNS, which is why G-0.5 is a no-fallback gate. From source the profile is deny-default and its mach-lookup allowlist does not name mDNSResponder, but it does allow `com.apple.system.opendirectoryd.libinfo` (srt dist/sandbox/macos-sandbox-utils.js:756, srt dist/sandbox/macos-sandbox-utils.js:772-787), so whether resolution works is runtime behavior, checked in G-0.5.

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): unix-socket blocking on linux uses seccomp through srt's `apply-seccomp` binary and exists on x86-64 and arm64 only (srt README.md:523). When the binary is missing, srt skips the block with only a debug warning and still wraps (srt dist/sandbox/linux-sandbox-utils.js:2897-2904), so ikeda's startup check must treat that warning as fatal.

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): srt's macos profile is generated from fixed text and has no configuration for added Seatbelt rules. The only mach-related options add allows (`allowMachLookup`, `allowAppleEvents`, `enableWeakerNetworkIsolation`), and the base profile itself allows the keychain services `com.apple.securityd.xpc` and `com.apple.SecurityServer` (srt dist/sandbox/macos-sandbox-utils.js:785, srt dist/sandbox/macos-sandbox-utils.js:907). On macos `allowLocalBinding` also allows connecting to every host loopback port (srt dist/sandbox/macos-sandbox-utils.js:951-955), while on linux each wrap has its own network namespace (srt dist/sandbox/linux-sandbox-utils.js:2964). These decide G-0.1, G-0.5a, and G-0.15.

refuted in part (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): on linux srt does need `rg`, `socat`, and `bwrap` (srt dist/sandbox/sandbox-manager.js:1425, srt dist/sandbox/linux-sandbox-utils.js:1014-1040, `socatPath` and `bwrapPath` can name them), but `srt --version` now reports the version from srt's own package manifest (srt dist/cli.js:29). The doctor may still read `package.json`, which is the same value.

## pi

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): any extension can change a `tool_call` event's `input` after ikeda's handler has run: the input is mutable, later handlers see earlier mutations, and the same object is passed to `execute` (pi-coding-agent dist/core/extensions/types.d.ts:1009-1010, pi-agent-core dist/agent-loop.js:574). A handler that keeps the reference can even change it during execution, so ikeda copies the arguments on entry to its own tool's `execute` and decides on the copy. Tested in P2c.

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): pi fires an `input` event, with its source (`interactive`, `rpc`, or `extension`), before prompt templates and skills expand (pi-coding-agent dist/core/extensions/types.d.ts:936-948, pi-coding-agent dist/core/agent-session.js:1744). It is a documented source of typed text that can replace reading the session file, with two limits: pasted content is already merged into the text (pi-tui dist/components/editor.js:1123), and earlier-loaded extensions can transform the text before ikeda's handler sees it. Extension slash commands produce no `input` event. Observed in F-0.16.

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): any extension can call `setActiveTools` and turn tools back on (pi-coding-agent dist/core/extensions/types.d.ts:1340-1344), and tools with `codemode` or `deferred` exposure stay callable from codemode scripts whatever the active set, so the ownership gate checks on every `tool_call`, not once at startup. Tested in P2c.

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): pi's bash tool starts from all of `process.env` and adds `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, and `PI_REASONING_LEVEL` before the spawn hook runs (pi-coding-agent dist/core/tools/bash.js:161-181), unless `exposeSessionEnvironment: false`, so the environment allowlist strips everything not named. Tested in P2a.

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): `pi.exec` in another extension spawns directly on the host, outside the bash tool and outside srt (pi-coding-agent dist/core/extensions/loader.js:337, pi-coding-agent dist/core/exec.js:20). Listed among the residual risks.

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): when the same package is configured at project scope and user scope, the project entry wins (pi-coding-agent dist/core/package-manager.js:1553-1573), and package identity is not case-folded (`npm:<name>` or `git:<host>/<path>`, pi-coding-agent dist/core/package-manager.js:1533-1545), so a case variant loads as a second package. Project resources also load first, and the first extension to register a tool name owns it (pi-coding-agent dist/core/extensions/runner.js:421). A trusted repository's `.pi/settings.json` could therefore turn ikeda off, load a second copy, or take over `bash`. The launcher's ready-file nonce catches a missing ikeda, and a conformance test must prove it in P1 and P2c.

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): only extensions loaded with project trust forced off take part in the `project_trust` event, which are user-scope and temporary CLI (`-e`) extensions, and the first handler answering yes or no wins (pi-coding-agent dist/core/resource-loader.js:365-370, pi-coding-agent dist/core/extensions/runner.js:108-132). A run-level override, `--no-approve` or `--approve`, skips the event (pi-coding-agent dist/core/project-trust.js:19).

verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): pi registers a `powershell` built-in on every platform (inactive by default), grep's operations cannot redirect its search (it always spawns the host `rg`), and there is no API to unregister a built-in, only same-name override or the launch flags `--no-builtin-tools` and `--exclude-tools` (pi-coding-agent dist/core/tools/index.js:93, pi-coding-agent dist/core/tools/grep.d.ts:26, pi-coding-agent docs/extensions.md:2360). A `!` command with no `user_bash` handler result runs on the host, and the first handler that answers wins (pi-coding-agent dist/core/extensions/runner.js:987-998).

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

verified in part (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): the plugin harness pieces exist: `createAgentSession`, `SessionManager.inMemory`, `SettingsManager.inMemory`, `DefaultResourceLoader`, and pi-ai's `fauxProvider` registered with `ModelRuntime.registerNativeProvider` (pi-coding-agent dist/core/sdk.d.ts:116, pi-coding-agent dist/core/session-manager.d.ts:393, pi-coding-agent dist/core/settings-manager.d.ts:70, pi-ai dist/providers/faux.d.ts:102, pi-coding-agent dist/core/model-runtime.d.ts:115). `PI_OFFLINE=1` (or `--offline`) disables pi's startup network operations, package installs, and rg and fd downloads (pi-coding-agent dist/cli/args.js:379, pi-coding-agent dist/utils/tools-manager.js:298). unverified (P1): vitest projects with no tests fail unless `passWithNoTests` is set (vitest is not among the pins), and a policy-layer probe can exit in `before_agent_start` with a fake `--api-key`, so no model is ever called (runtime).

unverified (P1): with no build step, `tsconfig.json` needs `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, and `noEmit`, plus `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess` for strictness, and the extension entry avoids top-level await. These are typescript and node facts outside the pins, so F-0.1 could not check them from pi or srt source.

unverified (P1): npm 11 installs a root package's own peer dependencies, so `.npmrc` sets `omit=peer`, and pi packages are declared as exact peers (npm behavior, not in the pins). verified (pi 1.7.0 / srt 0.0.83, docs/evidence/F-0.1.md): pi runs `npm install --omit=dev --legacy-peer-deps --no-audit --no-fund` in a git package's clone, without `--ignore-scripts` (pi-coding-agent dist/core/package-manager.js:1637), which is one more reason the package has no lifecycle scripts.

A missing gitleaks fails `check:all` instead of skipping the scan.
