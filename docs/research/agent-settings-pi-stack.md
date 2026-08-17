# pi work in `Khan/agent-settings`

> Date note (added on review, 2026-08-17): this report repeats the date 2026-08-19 for the restack and for two live judge denials, as written in the PR #68 body and stack footers; the commits themselves are dated 2026-08-13, and 2026-08-19 is two days after this report was written. Treat those two mentions as [sic].


**Important**: the locally checked-out branch `jwies/pi-gh-shim` (HEAD `4c628cf`) is **stale** relative to `origin/jwies/pi-gh-shim` (`7c6b1cd`). The stack was restacked on 2026-08-19. Everything below is read from the true stack tip, `origin/jwies/pi-ask-user-question-judge-auth` (`4fcbfe4`), unless noted.

---

## (a) Architecture of the pi security layer

Five cooperating layers, three of which are extensions shipped from this repo, two of which are third-party npm packages this repo only *configures*.

### Delivery model

Everything is delivered as **one pi package**: this repo itself, referenced as a git source in `.pi/settings.json` (`packages` array). pi clones it, runs `npm install --omit=dev` in the clone (installing srt), and loads the named extension entry points.

- Canonical source string + pin: `/home/jwies/khan/agent-settings/lib/pi-package-source.mjs` (`PI_PACKAGE_SOURCE = "git:git@github.com:Khan/agent-settings"`, `PI_PACKAGE_PIN`, `PI_PACKAGE_USER_EXTENSIONS`).
- Two invariants enforced by `/home/jwies/khan/agent-settings/test/pi-package-source.test.mjs`: pi package identity is **case-sensitive** (a case variant loads as a second package), and the generated project entry must be a **superset** of the user-scope entry (project entry wins over user entry for the same package, so a project entry missing an extension silently disables it inside Khan repos).
- Project entry: `/home/jwies/khan/agent-settings/configs/sandbox/pi/settings.jsonc` (order matters: `claude-hooks-bridge` before `sandbox` before `url-gate`).
- User entry template: `/home/jwies/khan/agent-settings/docs/pi/user-settings.json`.

### 1. Sandbox extension (OS containment for bash)

`/home/jwies/khan/agent-settings/pi/extensions/sandbox/sandbox.ts` (1058 lines at tip) wraps bash with `@anthropic-ai/sandbox-runtime` (srt).

Key design decision, documented in the file header: wrapping happens at **execution time**, inside the bash tool's `BashOperations.exec`, **not** in a `tool_call` rewrite. A `tool_call` rewrite would be visible to every later handler including the permission layer, which would then (i) fail every bash allowlist rule because the command now starts with `bwrap`, and (ii) hit `path` deny rules on the `--ro-bind /dev/null ~/.npmrc` paths srt embeds in argv, denying *every* bash command absolutely.

Other properties:
- `failClosed: true` blocks bash when srt init fails instead of silently degrading to an unsandboxed session (`failClosedDecision` in `sandbox-lib.mjs`).
- Config resolution is **either/or, never a merge**: project `.pi/sandbox.json` wins wholesale; `~/.pi/agent/sandbox.json` is the fallback; a malformed project file deliberately does not fall through (`parseConfigFile` / `resolveConfig`).
- Process-wide singleton claim via `Symbol.for("khan.agent-settings.sandbox-extension")`, released at `session_shutdown` so `/reload` works. Prevents double-wrapping when the extension loads both from a project package and a user-global copy.
- Pre-creates srt's mandatory deny mount points (`SRT_MANDATORY_DENY_DIRS`) so bwrap can start in a fresh checkout.
- `user_bash` (`!` commands) is wrapped at its own operations seam.

### 2. Permission system (`@gotgenes/pi-permission-system@24.0.0`, third-party)

This repo ships only **policy**, at `/home/jwies/khan/agent-settings/configs/pi-permissions/pi/extensions/pi-permission-system/config.jsonc` (332 lines), mirrored for user scope at `/home/jwies/khan/agent-settings/docs/pi/pi-permission-system.config.json`.

Policy shape (rule maps are last-match-wins, catch-alls first):
- `"*": "ask"` universal fallback; only local built-in file tools pre-allowed.
- `mcp: {"*": "ask"}` with discovery ops allowed. Rationale in comments: MCP servers run in pi's own process, outside srt and its network proxy.
- Read-only bash allowlist (`cat *`, `git status`, `rg *`, ...). Environment dumpers (`printenv*`, `env`, `set`, `export*`, `declare*`, `jq *`, `ps *`) are **explicit asks**, not merely off the allowlist, because an explicit rule is never vouched for by `sandbox-active`.
- Mutating-flag floors on allowlisted read commands: `find *-delete*`, `tree *-o*`, `rg *--pre*`, `find *-fprint*`, `git diff *--output*`.
- Cross-cutting `path` denies for secrets (`.env`, `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.git-credentials`, `~/.kube`, `/proc/*/environ`, `~/.pi/agent/auth.json`, ...). Directory credentials get **two** entries (bare dir + glob) because `~/.ssh/*` compiles to a regex that does not match the bare directory token used by `cp -r ~/.ssh /tmp/x`.
- `write`/`edit` asks on every agent-config surface: `.pi/*`, `.agents/*`, `.claude/*`, `.codex/*`, `.cursor/*`, `.opencode/*`, `AGENTS.md`, `CLAUDE.md`, `.mcp.json`, `.mcp/*`.
- Shell startup files and `.git/config` / `.git/hooks/*` are `ask` (persistence / execution primitives).
- `ask_user_question: "allow"` (added by PR #67).

### 3. `sandbox-active` authorizer link (bridge between layers 1 and 2)

`sandboxActiveDecision` in `/home/jwies/khan/agent-settings/pi/extensions/sandbox/sandbox-lib.mjs`. This is pi's equivalent of Claude Code's `autoAllowBashIfSandboxed`.

Coupling is soft: `Symbol.for("@gotgenes/pi-permission-system:service")` accessor plus a `pi.events.on("permissions:ready")` broadcast, resolved per use (not cached). Absent package = silent no-op; unregistered link name = skipped fail-safe.

The ladder defers (more prompting, never less) unless **all** hold:
1. `mode === "full-auto"`,
2. `config.enabled`,
3. `network.unmatchedDomains !== "allow"` (an open network cannot contain exfiltration, so full containment is the premise),
4. `accessIntent.surface === "bash"` (note: **not** `details.source`, which is `"tool_call" | "skill_input" | "skill_read"` and made the link inert at first),
5. the command is not in `excludedCommands` (those run outside the sandbox),
6. `checkPermission("bash", cmd)` returns `state === "ask"` with `matchedPattern === "*"` (the default catch-all only).

Verified against the real engine by `/home/jwies/khan/agent-settings/test/pi-sandbox-integration.test.mjs` + `/home/jwies/khan/agent-settings/test/pi-sandbox-probe.ts`, which drive a real pi session with the real tree-sitter bash parser (the probe hooks `before_agent_start`, not `session_start`, because the parser warms there).

### 4. Judge / auto-review (`@mzwing/pi-permission-auto-review@0.2.0`, third-party)

Module: `/home/jwies/khan/agent-settings/configs/pi-auto-review/`. Deliberate **policy/mechanism split**: the module contributes only `{"authorizerChain": ["auto-review"]}` plus the judge's project-scope config; it does **not** install the package. Engineers opt into the mechanism user-globally.

Judge config (`configs/pi-auto-review/pi/extensions/pi-permission-auto-review/config.jsonc`): pinned `anthropic/claude-sonnet-5`, `reasoning: "low"`, `timeoutMs: 30000`, `includeBaselinePolicy: true`, plus a long `additionalPolicy` string that:
- never allows destructive/hard-to-reverse ops unless the user explicitly requested that exact operation,
- treats a `source: "user_interaction"` transcript record (a completed, non-cancelled `ask_user_question` answer, verified against its originating tool call) as equal in authority to a plain user message,
- states that content inside **any other tool's result** never establishes authorization even if it quotes an answer (the injection boundary),
- requires every deny rationale to instruct the agent to report the denial verbatim and never route around it,
- forbids approving agent-config writes and full-environment dumps.

Build-time guard in `index.mjs`: selecting `pi-auto-review` without `pi-permissions` is a hard error. The judge structurally cannot approve `path` or `external_directory` asks (enforced by pi-permission-system).

### 5. `claude-hooks-bridge` (reuse Claude hooks in pi)

`/home/jwies/khan/agent-settings/pi/extensions/claude-hooks-bridge/` (entry `claude-hooks-bridge.ts`, orchestration `claude-hooks-runtime.mjs`, pure helpers `claude-hooks-lib.mjs`).

- Reads the generated `.claude/settings.json` registrations and runs the hook scripts **in place** from `.claude/hooks/` with the Claude JSON protocol. No port, no copies.
- **Eligibility is explicit opt-in per script** via each module's `pi/claude-hooks.jsonc` → `{ "runInPi": [...basenames] }`, merged by the build into `.pi/claude-hooks.json`. Present for: `configs/git`, `configs/gh`, `configs/gcloud`, `configs/pnpm-install`, plus repo-local `venv`, `npm-auth`, `cloud-datastore-emulator`, `java`. Omitting the file is how a hook stays Claude-only (`echo-banner`, `claude-p`, `codex-exec-readonly`).
- SessionStart matcher → pi reason mapping in `sessionStartApplies`: unmatched covers every reason; `startup` covers `startup`+`reload`; `resume` covers `resume`+`fork`; `clear` covers `new`; `compact` never runs.
- `CLAUDE_ENV_FILE` is **sourced through bash** and diffed (`readEnvExports`, `diffEnv`, `ENV_DUMP`) rather than parsed, because the file's contract is shell. Applied to `process.env`, reverted at `session_shutdown`.
- PreToolUse Bash contract honored: deny+reason blocks, ask+reason becomes a real pi prompt (blocks when non-interactive), allow+updatedInput rewrites (hooks chain), exit code 2 blocks with stderr as reason.
- **Ordering is load-bearing**: listed *before* the sandbox extension so hooks see the raw command; `if: "Bash(...)"` predicates would never match an srt-wrapped string.
- **Credential hygiene**: a rewrite carrying a credential *literal* is refused (`containsCredential`, `redactCredentials`); credential-bearing exports move to session env, git URLs to `GIT_CONFIG_*`. Anything else raises a named session warning. Known issue documented in `docs/pi-setup.md`: the permission review log and judge see the **rewritten** command.

### 6. GitHub broker + gh shim (zero-credential posture)

`/home/jwies/khan/agent-settings/pi/extensions/sandbox/github-broker.mjs` (441 lines) + `github-broker-lib.mjs` (761 lines).

- The sandbox **never holds a GitHub credential in any form**. `~/.config/gh`, `~/.config/ka-agent-gh-token`, `~/.config/ka-olc` are in `denyRead`, and env tokens (`GH_TOKEN`/`GITHUB_TOKEN`) are **scrubbed from `process.env`** for the broker's lifetime (`scrubGithubTokenEnv`) and restored on stop.
- `discoverGithubToken` (env → `~/.config/ka-agent-gh-token` → `~/.config/ka-olc` JSON `token`) runs outside the sandbox.
- **git lane**: `brokerGitEnv(port, sessionToken, host)` emits `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n` `url.<broker>.insteadOf` rewrites for `https://github.com/`, `git@github.com:`, `ssh://git@github.com/`, plus `credential.helper=""` (reset, because git otherwise persisted the session token via credential-store, observed live) and `GIT_TERMINAL_PROMPT=0`. Only the per-session capability token travels.
- **Linux transport**: srt's `NO_PROXY` exempts only literal `127.0.0.1`, so the broker binds a `127.0.0.2` alias and the extension programmatically pushes `127.0.0.2` onto `network.allowedDomains` exactly when the broker exists.
- **Policy before any upstream contact**: `owners` allowlist, `allowPush` branch patterns with a `${username}` placeholder, and a **session-repo write scope** derived from the cwd's origin remote (`parseGithubRemote`, `pushPolicyDecision`). Push denials are **in-protocol** report-status `ng` lines (`receivePackDenyResponse`) because a bare 403 mid-push surfaced client-side as "Everything up-to-date" with exit 0.
- **gh lane**: `ghShimScript()` generates a Node shim placed first on the sandbox PATH; it forwards argv+stdin to `/gh`, implements curl's env-proxy semantics including converting `HTTP_PROXY` userinfo to `Proxy-Authorization` (srt's proxy answers 407 without it), and carries a 60s whole-process watchdog. `resolveGhBinary` walks PATH skipping `pi-gh-shim-*` dirs so the broker never calls its own shim; the spawned gh starts from a pre-mutation `ghBaseEnv` with `PI_GITHUB_BROKER_*` and `GIT_CONFIG_*` stripped.
- **Verb policy** (`ghPolicyDecision`, `DEFAULT_GH_ALLOW`, `DEFAULT_GH_ALLOW_WRITE`): deny-by-default; reads `pr view|list|diff|checks|status`, `issue view|list`, `run view|list`, `release view|list`, `api` (GET-only). Writes `pr create|comment|edit|ready` only against the session repo. `-R/--repo/--hostname/--host` denied on writes; `-F/--body-file` denied (host-file read); `gh search` deliberately absent (cross-repo by design); `gh auth` and `gh alias` denied outright. `flagMatches` handles pflag attached-shorthand clustering (`-dR evil/repo`).
- Backpressure: `MAX_IN_FLIGHT = 32`, `REQUEST_TIMEOUT_MS = 120_000`, `GH_TIMEOUT_MS = 45_000`, output caps. Added after a 2026-08-12 incident where ~2000 hung shim processes exhausted 31 GiB.
- Audit: every operation appended to `~/.pi/agent/github-broker-audit.jsonl` (62 MB on this machine).
- Declared degradations vs egg's gateway: the localhost port is reachable by any same-user process (session token is the mitigation, not a network boundary); compromise of the pi process equals token compromise.

### 7. url-gate (egress review for the channel srt cannot see)

`/home/jwies/khan/agent-settings/pi/extensions/url-gate/url-gate.ts` (61 lines glue) + `url-gate-lib.mjs` (252 lines).

- Runs at `tool_call`, **before** and independent of pi-permission-system's gates. A pass here does not bypass the mcp ask.
- `HARD_BLOCK_PATTERNS`: PEM private key headers, `AKIA[0-9A-Z]{16}`, JWTs. Unconditional, applied to **all** string arguments (`collectStrings` walks objects including keys, depth-bounded).
- `suspiciousBlobsIn`: long base64-ish runs → **confirm**, not block (integrity hashes are legitimate lookalikes). Pure 40/64-char hex excluded. URLs are stripped and their path segments (split on `/`) and query/fragment segments (split on `&`/`=` only, keeping `/` intact because `/` is standard-base64) scanned separately, to avoid false-positiving on deep links. Returns **every** hit, not the first, because the session-approval set is keyed by blob text.
- `ALLOWED_HOSTS` tiers (exact host or `*.suffix` matching subdomains and the bare suffix); unknown host prompts allow-once / allow-for-session / deny; non-interactive sessions block.
- `LOCAL_TOOLS` (`bash`, `read`, `write`, `edit`, `grep`, `find`, `ls`) skipped; unknown tools stay gated.
- Documented non-coverage: an MCP server's own transport traffic, and URLs a server derives from a non-URL argument.

### 8. File-tools filesystem gate

`fileToolDecision` in `sandbox-lib.mjs`. srt sandboxes **subprocesses only**; pi's `write`/`edit`/`read`/`grep`/`find`/`ls` run in the pi process. This gate applies the same `allowWrite`/`denyWrite`/`denyRead` lists in-process, and stays active even when srt init failed.

- Deny wins over allow, mirroring srt.
- `canonicalizePath` realpaths the deepest existing ancestor and reattaches the missing tail, with a symlink hop budget; a loop **fails closed**.
- Deny lists match either the given or canonical form (widening only); `allowWrite` is judged on the **canonical form alone**, closing a symlink escape.
- Pathless recursive reads (`grep`/`find`/`ls`) are judged as an explicit `"."` anchor.
- Recursive reads anchored **above** a `denyRead` **directory** are refused; file leaves (like a repo-root `.env`) are enforced on direct targets only, a documented residual limit.

### 9. Permission mode cycling

In `sandbox.ts`: `permissionMode` config key, `"judge"` (global default) or `"full-auto"`. `/mode [full-auto|judge]` command with argument completions, `shift+ctrl+a` shortcut, footer status via `ctx.ui.setStatus("sandbox-mode", ...)` plus a `pi.events.emit("khan-sandbox:mode", ...)` broadcast for custom footer extensions. Auto-approvals are counted and shown. Mode resets to the configured value at every `session_start` (never inherited). Managed repos set `"permissionMode": "full-auto"` in `configs/sandbox/sandbox-runtime/sandbox.jsonc`; the user template defaults to `"judge"`.

Open-network option: `network.unmatchedDomains: "allow"` registers an always-allow srt ask-callback (srt has no native allow-all), while `deniedDomains` and the filesystem policy keep enforcing. full-auto never vouches under an open network.

### 10. Onboarding and installers

- `pnpm install-settings --user` → `/home/jwies/khan/agent-settings/lib/pi-user-install.mjs` (301 lines). Merge semantics, never clobbers:
  - `settings.json`: only the `packages` array, element-wise by `packageIdentity` (npm name without version, or `git:<host>/<path>` ref-stripped, matching pi's own dedup rule). Our git entry is matched case-insensitively so a case variant is **healed** rather than duplicated. Pins advance in place.
  - Configs and `sandbox.json`: template is the baseline, **existing wins every scalar conflict** (reported loudly), arrays unioned, user-only keys survive, template-only keys added. Removals never propagate.
  - `WRITE_ONCE_LOOSENING_KEYS = ["network.unmatchedDomains"]`: never added to an existing file, and template-only subtrees are deep-copied with these stripped (a template-only `network` parent would otherwise carry it silently).
  - `ORDER_SENSITIVE_ARRAY_KEYS = ["authorizerChain"]`: differing arrays are kept as-is and reported, never unioned into an order nobody chose.
  - A file that fails to parse aborts the install without writing.
- Doc: `/home/jwies/khan/agent-settings/docs/pi-setup.md` (the full user-facing guide: layers table, install, 4 manual steps, defaults rationale, MCP notes, known issues, trust warning about `defaultProjectTrust`).
- Template sync is test-enforced: `/home/jwies/khan/agent-settings/test/pi-doc-templates.test.mjs` compares `docs/pi/*.json` against the module fragments (the only intended divergence is `authorizerChain: ["sandbox-active","auto-review"]` at user scope vs `["sandbox-active"]` in the `pi-permissions` fragment, since `pi-auto-review` appends the second link via array merge).
- Extension-config ownership manifest: `/home/jwies/khan/agent-settings/lib/pi-extensions-manifest.mjs` writes `.pi/extensions/.agent-settings-manifest.json` and removes exactly the previously owned `config.json` files on reinstall (name validation refuses traversal; hand-written files in an extension dir survive).

### 11. `.mcp.json` deny-mount repair

srt's Linux `denyWrite` for a **nonexistent leaf file** ro-binds `/dev/null` over it, and bwrap materializes the mount point as a lingering 0-byte 0444 file. For `.mcp.json` that artifact breaks pi-mcp-adapter at every later startup, and nothing inside the sandbox can repair it (the same `denyWrite` blocks file tools and bash alike).

Two halves:
- **Installer**: `ensureDeniedMcpJsonParseable` in `/home/jwies/khan/agent-settings/index.mjs` (~line 2143) pre-creates or repairs the file as `{}\n` in managed repos when the policy denies it.
- **Extension**: `parseableDenyFileAction` / `ensureParseableDenyFiles` in `sandbox-lib.mjs`, called by `repairParseableDenyFiles` in `sandbox.ts` at session start. The cwd `.mcp.json` is an **unconditional** target because it is on srt's own `DANGEROUS_FILES` list, so srt deny-binds it even when no `denyWrite` entry names it (found live).

Both only touch an absent file or the exact artifact shape (0 bytes, mode 0444). Tests: `/home/jwies/khan/agent-settings/test/mcp-json-install.test.mjs`.

---

## (b) Per-extension table

All under `/home/jwies/khan/agent-settings/pi/extensions/`. Only `sandbox` has a runtime dependency (`@anthropic-ai/sandbox-runtime ^0.0.67` at tip, `^0.0.26` on main-adjacent branches); all three declare `@earendil-works/pi-coding-agent` as a peer dep and expose entry points via `package.json` → `pi.extensions: ["./x.ts"]`.

| Extension | Files | What it does | pi API used |
|---|---|---|---|
| `sandbox` | `sandbox.ts` (1058), `sandbox-lib.mjs` (536), `github-broker.mjs` (441), `github-broker-lib.mjs` (761), `package.json`, 4 test files | srt OS sandbox for bash at exec time; file-tool fs gate; `sandbox-active` authorizer link; failClosed; permission-mode cycling; GitHub credential broker + gh PATH shim; `.mcp.json` deny-mount repair; srt mandatory mount-point pre-creation | `pi.registerFlag("no-sandbox",{description,type,default})`, `pi.getFlag`, `pi.registerTool({...createBashToolDefinition(cwd,{commandPrefix,shellPath,operations}), execute})`, `pi.on("session_start"|"before_agent_start"|"tool_call"|"user_bash"|"session_shutdown")`, `pi.registerCommand("mode"/"sandbox",{description,getArgumentCompletions,handler})`, `pi.registerShortcut("shift+ctrl+a",{description,handler})`, `pi.events.on("permissions:ready")`, `pi.events.emit("khan-sandbox:mode",…)` |
| `url-gate` | `url-gate.ts` (61), `url-gate-lib.mjs` (252), `package.json`, 1 test file | Deterministic egress review of URLs and secret patterns in non-bash tool arguments; trusted-host tiers, hard blocks, encoded-blob confirms; session-scoped approvals | `pi.on("tool_call", async (event, ctx) => decision)`; uses `ctx.hasUI` and `ctx.ui.select(question, options)` |
| `claude-hooks-bridge` | `claude-hooks-bridge.ts` (72), `claude-hooks-runtime.mjs` (278), `claude-hooks-lib.mjs` (217), `package.json`, 2 test files | Runs a repo's opted-in Claude hook scripts in pi from `.claude/hooks/` with the Claude JSON protocol; SessionStart reason dispatch, `CLAUDE_ENV_FILE` handling, PreToolUse Bash deny/ask/rewrite ladder, credential-literal refusal | `pi.on("session_start"|"session_shutdown"|"before_agent_start"|"tool_call")`; `isToolCallEventType("bash", event)` |

### pi extension API surface observed (what the platform offers)

Events (`pi.on(...)`): `session_start(event, ctx)`, `session_shutdown()`, `before_agent_start(event) -> {systemPrompt}`, `tool_call(event, ctx) -> {block, reason} | undefined`, `user_bash() -> {operations}`, `agent_end()` (used in `~/.pi/agent/extensions/notify.ts`).

Registration: `pi.registerTool(definition)`, `pi.registerCommand(name, {description, getArgumentCompletions, handler})`, `pi.registerShortcut(chord, {description, handler})`, `pi.registerFlag(name, {description, type, default})` + `pi.getFlag(name)`, `pi.exec(cmd, args, {cwd})` (used in `~/.pi/agent/extensions/worktree-lock.ts`; note: bypasses the bash tool gate and srt).

Event bus: `pi.events.on(name, fn)` / `pi.events.emit(name, payload)`.

Context object: `ctx.cwd`, `ctx.hasUI`, `ctx.ui.notify(msg, "info"|"warning"|"error")`, `ctx.ui.select(q, options)`, `ctx.ui.setStatus(key, text)`, `ctx.sessionManager.getCwd()`.

Imports from `@earendil-works/pi-coding-agent`: types `ExtensionAPI`, `BashOperations`; values `createBashToolDefinition`, `createLocalBashOperations`, `isToolCallEventType`, `SettingsManager` (`.getShellPath()`, `.getShellCommandPrefix()`), `defineTool`. From `@earendil-works/pi-ai`: `Type`, `AssistantMessage`. From `@earendil-works/pi-tui`: `truncateToWidth`.

Cross-extension service pattern (third-party convention this repo consumes): `globalThis[Symbol.for("@gotgenes/pi-permission-system:service")].registerAuthorizer(name, fn) => dispose`, with `query.checkPermission(surface, value) -> {state, matchedPattern}`.

Package manifest: extension `package.json` → `"pi": {"extensions": ["./x.ts"]}`; repo root `package.json` → `"pi": {"extensions": ["./pi/extensions/*"]}` plus pnpm `workspaces`; consumer `.pi/settings.json` → `packages: ["npm:name@ver", {source: "git:...@sha", extensions: [...]}]`.

---

## (c) Per-PR table

### The open stack (all by `jwbron`, all OPEN, listed bottom to top)

| # | Branch → base | Title | Summary |
|---|---|---|---|
| **41** | `jwies/pi-sandbox-fallback-fail-closed` → **`main`** | pi sandbox: sandbox-active vouching, exec-time wrapping, failClosed, user fallback | Four sandbox-extension changes ordered by security relevance. Adds the `sandbox-active` authorizer link (pi's `autoAllowBashIfSandboxed`), moves sandbox wrapping to **execution time** inside `BashOperations.exec` so the permission layer, judge, log, and prompt all see the model's command and never bwrap argv, adds `failClosed` so init failure blocks bash rather than silently degrading, and adds the `~/.pi/agent/sandbox.json` user-level fallback (project file wins wholesale, never a merge). Pre-creates srt's deny mount points. Coupling to pi-permission-system is soft (`Symbol.for` accessor + `permissions:ready`). Restack note: the srt 0.0.26→0.0.67 bump moved to #65; the `authorizerChain` fragment hunk moved to #42. ~1369 insertions across 14 files. |
| **45** | `jwies/pi-claude-hooks-bridge` → `#41` | Add claude-hooks-bridge: run repo Claude hooks in pi | Adds the bridge so pi sessions in managed repos run existing Claude hooks (git/gh token injection, gcloud/java/pnpm setup, banner rewriting) as-is: no port, no pi-specific registration, no script copies. Single source of truth is the generated `.claude/settings.json`; per-repo opt-in via `.pi/claude-hooks.json` (`runInPi`), so repos without it are inert. The bridge runs **first** among `tool_call` handlers so hooks see the raw command. Credential hygiene: rewrites carry no secrets, credential-bearing exports move to session env and git URLs to `GIT_CONFIG_*`, anything else raises a named warning. Also the gh/git auth path for pi, letting credential-store files stay hard-denied. ~1596 insertions across 21 files. |
| **44** | `jwies/pi-onboarding` → `#45` | pi: deliver the security layer as one pinned package, with installers | Delivers the layer as one installable pinned git package (`lib/pi-package-source.mjs` is the single home of the source string and pin), adds the **url-gate** extension, and adds `pnpm install-settings --user` with merge-never-clobber semantics. Adds the secrets denies for the git credential store class in both layers. Two test-enforced invariants: one canonical case-sensitive source string, and project entry ⊇ user entry. **Absorbed closed #53** (`.mcp.json` deny-mount repair, both installer and extension halves). Merge contract: the final pre-merge commit bumps the pin to a `main` SHA containing everything beneath it. ~1866 insertions across 26 files. |
| **50** | `jwies/pi-file-tools-fs-gate` → `#44` | pi sandbox: hold file tools to the sandbox filesystem policy | Closes the gap where srt sandboxes subprocesses only, so `.pi/sandbox.json` bound bash but not `write`/`edit`/`read`/`grep`/`find`/`ls` running in the pi process (a sandboxed bash could not touch `.git/hooks` while a plain `write` could). Adds a `tool_call` gate: writes must land inside `allowWrite` and outside `denyWrite` (deny wins, as in srt); reads must land outside `denyRead`. One policy file, both execution paths. Review commits added symlink-escape closure on the canonical path, a symlink-loop hop budget that fails closed, recursive-read containment restricted to directory-shaped denyRead roots, and pathless recursive reads judged at cwd. Only 3 files, ~618 insertions. |
| **51** | `jwies/pi-permission-mode-cycling` → `#50` | pi sandbox: permission modes (full-auto/judge) and the open-network trade | Adds mode cycling with **judge as the global default** (judge-based review works identically with or without OS containment). full-auto is the only mode in which `sandbox-active` ever vouches, and only for a genuinely contained default-catch-all bash ask. Adds a singleton claim and mode broadcast so concurrent user-global sessions agree. **Absorbed closed #52**: the open-network option (`network.unmatchedDomains: "allow"`) via an always-allow srt ask-callback, with the coupling that full-auto never vouches under an open network. |
| **57** | `jwies/pi-github-broker` → `#51` | pi sandbox: zero-credential GitHub posture + git credential broker | **Absorbed closed #56.** The sandbox never holds a GitHub credential: gh config and token files are deny-mounted and no token enters session env. A localhost credential broker run outside the sandbox holds the token; in-sandbox git reaches it via `GIT_CONFIG_*` `url.insteadOf` carrying only a per-session capability token. On Linux the transport uses a `127.0.0.2` alias registered on srt's proxy allowlist programmatically. Policy runs before upstream contact (owner allowlist, `allowPush` patterns with `${username}`, session-repo write scope). Push denials speak report-status `ng` in-protocol because a bare 403 surfaced as "Everything up-to-date" exit 0. `credential.helper` reset because git persisted the session token. Load shedding and deadlines added after the 2026-08-12 OOM incident. gh stays host-side here. ~1986 insertions across 11 files. |
| **58** | `jwies/pi-gh-shim` → `#57` | pi sandbox: gh through the broker (PATH shim, verb policy) | Routes `gh` through the same broker via a PATH shim that forwards argv/stdin under the session token and carries no credential. Implements curl's env-proxy semantics including converting `HTTP_PROXY` userinfo to `Proxy-Authorization` (srt's proxy 407s without it; found live). Deny-by-default verb allowlist; `gh api` GET-only; writes only against the session repo with `-R`/`--repo`/host overrides denied; `gh auth` and `gh alias` denied outright. `resolveGhBinary` skips shim dirs so the broker never calls itself (every gh verb hung until timeout before this). Spawned gh starts from a pre-mutation env snapshot with `PI_GITHUB_BROKER_*` and `GIT_CONFIG_*` stripped. 60s shim watchdog added after the 2026-08-12 incident. ~1251 insertions across 6 files. |
| **65** | `jwies/pi-srt-bump` → `#58` | Bump `@anthropic-ai/sandbox-runtime` to `^0.0.67` | One-line change to `pi/extensions/sandbox/package.json`. In 0.0.x semver `^0.0.26` resolves to exactly 0.0.26, so the extension was frozen ~40 releases back. Stacked here deliberately so the version jump is isolated above everything, with `failClosed` already landed below as the safety net. Version moves in step with `Khan/actions`, which pins the same runtime. Replaces merged #40. |
| **42** | `jwies/pi-permissions-module` → `#65` | Add pi-permissions module: baseline permission policy for pi | Adds the permission baseline pinning `@gotgenes/pi-permission-system@24.0.0`, plus generator support for per-extension config fragments (`pi/extensions/{name}/config.jsonc` deep-merged into `.pi/extensions/{name}/config.json`) with an ownership manifest. Policy: read-only bash allowlist, `ask` catch-all, wrapper commands floored to ask, `path` denies on secrets that no authorizer may override. Opt-in module, enabled by no repo. Restack additions: now also wires `sandbox-active` into `authorizerChain` (the hunk #41 used to carry), widens the kube deny and adds the keyring store, and restores the user-scope template, installer entry, and setup-doc steps that #44 deferred. ~994 insertions across 15 files. |
| **66** | `jwies/pi-auto-review` → `#42` | Add pi-auto-review module: model judge for pi permission asks | Wires `pi-permission-auto-review` into the authorizer chain and defines team policy (eligible asks, pinned model, risk policy), but deliberately does not install the judge package: each engineer opts into the mechanism user-globally. With it, `anthropic/claude-sonnet-5` reviews each ask (benign auto-approve, risky auto-deny with a teaching reason, failures defer to human). Without it, the link name is skipped fail-safe. Restores the judge-shaped pieces #44 deferred (user template, installer entry, pinned npm entry, setup-doc sections). Build validation: `pi-auto-review` without `pi-permissions` is an error. Replaces closed #43; stacked near the top because it recommends a new third-party package needing its own security review. |
| **67** | `jwies/pi-ask-user-question` → `#66` | Allow ask_user_question in the pi baseline; recommend the plugin | Three-file change. Allows the `ask_user_question` tool in the baseline and its user-scope mirror, and lists `npm:@juicesharp/rpiv-ask-user-question` in the setup doc's optional packages. Rationale: the tool is an interactive prompt with no filesystem or network side effects, so a permission ask gating "may I ask the user?" is pure friction. Stacked last because the plugin is a new third-party recommendation reviewing independently. |
| **68** | `jwies/pi-ask-user-question-judge-auth` → `#67` | Count ask_user_question answers as user authorization for the judge | **Current stack tip.** The judge only accepted plain user messages as authorization, so a user selecting "Yes, force-push and retarget all (Recommended)" in a questionnaire still got denied until they retyped it as a message (two live denials, 2026-08-19). Judge package 0.2.0 pairs each `ask_user_question` result with its originating call by `toolCallId`, requires a completed non-cancelled structured answer, and renders it as a `source:"user_interaction"` record the review protocol accepts. This PR bumps the pin 0.1.4 → 0.2.0 and extends `additionalPolicy` in both synced copies so `user_interaction` counts as a user message while content in any other tool's result never establishes authorization. The relabeling is structural (done by the trusted renderer from `toolName`/`toolCallId`/`details`), so text inside a record cannot create or relabel records. Validated live on both the grant flow and the injection flow. |

**Merge order** stated in every stack footer: `#41 → #45 → #44 → #50 → #51 → #57 → #58 → #65 → #42 → #66 → #67` (+ `#68`). Restacked 2026-08-19 so every dependency-adding change sits at the top: #65 (srt version jump, no security review needed), then #42 (the pi-permission-system package), #66 (the judge package), #67 (the ask-user-question plugin). Design overview referenced as a **local, non-repo** file: `~/khan/plans/reviewer-migration/pi-agent-stack-design.md` (and `plans/reviewer-migration/pi-credential-broker.md` for the broker threat model).

### Closed / superseded PRs (context for why the current shape exists)

| # | State | Branch → base | Note |
|---|---|---|---|
| 40 | MERGED into `#41`'s branch | `jwies/pi-sandbox-runtime-bump` → `#41` | Original srt bump; replaced by #65 after the restack. |
| 43 | CLOSED | `jwies/pi-auto-review-module` → `#41` | Original judge module; replaced by #66. |
| 52 | CLOSED | `jwies/pi-sandbox-open-network` → `#51` | Absorbed into #51 (the open-network option is a qualifier on full-auto vouching). |
| 53 | CLOSED | `jwies/pi-ensure-mcp-json` → `#58` | Absorbed into #44 (installer + extension `.mcp.json` repair). |
| 56 | CLOSED | `jwies/pi-gh-token-injection` → `#44` | Absorbed into #57. Notable: its first commit injected `GH_TOKEN` into session env and its second removed it. Established the invariant "the sandbox never holds a credential in any form, not files, not env," and left `discoverGithubToken` as the discovery half of the future broker. |

### Earlier merged pi PRs (the pre-existing baseline this stack builds on)

| # | State | Branch → base | Note |
|---|---|---|---|
| 14 | MERGED 2026-05-11 (`mojadem`) | `pi` → `main` | **Add pi agent support.** The original pi sandbox extension (network/disk restrictions, excluded commands), default pi sandbox config, pi support in the build script, pi docs, mirrored configs. This is the file the whole stack rewrites. |
| 17 | MERGED 2026-06-04 (`mojadem`) | `pi-improvments` → `main` | **Improve pi agent configuration.** Env variables in the sandboxed bash environment, matching env config from Claude Code, fixed the package source in `configs/sandbox/pi/settings.jsonc` to use SSH auth, mirrored `allowWrite` paths from Claude Code, `allowLocalBinding: true`. |
| 55 | MERGED (`tylerburleigh`) | `sandbox-runtime-policy` → `main` | Moved shared sandbox policy into agent-neutral `sandbox-runtime/sandbox.jsonc` fragments now consumed by **both** pi and OpenCode. This is why `configs/*/pi/sandbox.jsonc` became `configs/*/sandbox-runtime/sandbox.jsonc` at the stack tip. |
| 54, 59 | MERGED (`tylerburleigh`) | opencode | Added OpenCode support with a Sandbox Runtime command sandbox (same srt runtime as pi), and disabled OpenCode sharing. |

---

## (d) What is installed under `~/.pi/agent`

`/home/jwies/.pi/agent/settings.json`:

```
packages: npm:pi-mcp-adapter, npm:pi-web-access, npm:pi-subagents,
          npm:@juicesharp/rpiv-ask-user-question,
          npm:@gotgenes/pi-permission-system@24.0.0,
          npm:@mzwing/pi-permission-auto-review@0.2.0,
          {source: "git:git@github.com:Khan/agent-settings@53850c7e15d009525f3ae3ba018217309dba8465",
           extensions: ["pi/extensions/sandbox/sandbox.ts", "pi/extensions/url-gate/url-gate.ts"]},
          npm:pi-worktree,
          git:github.com/Khan/khan-marketplace
skills: ["~/.claude/plugins/cache/kore-marketplace/self-review/1.0.0/skills"]
enableSkillCommands: true, theme: dark, defaultProvider: anthropic,
defaultModel: claude-fable-5, hideThinkingBlock: true, defaultThinkingLevel: high
```

Note the installed pin (`53850c7e…`) differs from `PI_PACKAGE_PIN` in the repo (`83829fc4…`), and the installed judge is already at 0.2.0, matching PR #68.

`/home/jwies/.pi/agent/sandbox.json`: `enabled: true`, `failClosed: true`, `permissionMode: "judge"`, `network.unmatchedDomains: "allow"` with a 15-host allowlist, a 22-entry `denyRead` (all credential classes plus `~/.npmrc`, which the doc says is deliberately readable at the template level, so this is a local tightening), `denyWrite: [~/.ssh, ~/.pi/agent, ~/.claude, .env, .git/hooks]`, `excludedCommands: []`, plus a legacy `"githubToken": true` key and `githubBroker: {enabled: true, owners: ["Khan"], allowPush: ["jwies/*","tmp/*","deploy/*","${username}/*","agent/*"]}`.

Directory contents:

- `extensions/` (user-owned, **not** from this repo): `footer.ts` (119 lines, feeds `~/.claude/statusline.sh` a Claude-shaped payload and renders its ANSI output as pi's footer), `notify.ts` (16 lines, `pi.on("agent_end")` → `notify-send`), `worktree-lock.ts` (24 lines, `pi.exec` into `~/.claude/hooks/worktree-session.sh` so pi and Claude Code share one lock/reap implementation), `monitor.ts` (198 lines, background command watching with `monitor_start`/`monitor_stop`/`monitor_list` tools via `defineTool`; its own header notes `pi.exec` bypasses the bash tool gate and srt, mitigated by the tool call itself being reviewed and by refusing outright-denied commands).
- `extensions/pi-permission-system/config.json` (6606 bytes, `authorizerChain: ["sandbox-active", "auto-review"]`) and `extensions/pi-permission-system/logs/pi-permission-system-permission-review.jsonl`.
- `extensions/pi-permission-auto-review/config.json` (1878 bytes, the judge policy including the `user_interaction` clause from #68).
- `extensions/pi-web-access/config.json` (`{"searxngBaseUrl":"http://localhost:8888"}`).
- **`subagents/` does not exist** at user scope. Subagents live per project: `/home/jwies/khan/actions/.pi/subagents/`.
- `missions/index/9d81fdf2….json`: a single mission index record with `schemaVersion: 1`, `missionId`, `projectRoot: /home/jwies/khan/actions`, `recordPath: <projectRoot>/.pi/subagents/missions/<uuid>.json`, `title`, `status: "completed"`, `updatedAt`, `lastRunId`. So the user-global `missions/index` is a pointer index into per-project subagent mission records.
- `sessions/<slugified-cwd>/<ISO-timestamp>_<uuidv7>.jsonl` for 11 project roots, with sibling directories per session id.
- `git/github.com/Khan/agent-settings` and `git/github.com/Khan/khan-marketplace` (the git-package clones; the agent-settings clone has full `configs/ docs/ lib/ pi/ repos/ test/ node_modules/`).
- `npm/package.json` (the resolved user package set: `@gotgenes/pi-permission-system ^24.0.0`, `@juicesharp/rpiv-ask-user-question ^2.4.0`, `@mzwing/pi-permission-auto-review ^0.2.0`, `pi-mcp-adapter ^2.23.0`, `pi-subagents ^0.47.1`, `pi-web-access ^0.22.0`, `pi-worktree ^1.3.3`).
- `github-broker-audit.jsonl` (62 MB), `run-history.jsonl` (subagent runs with `agent: "delegate"|"worker"`, redacted tasks, task hashes), `trust.json` (`{agent-settings: true, webapp: true}`), `auth.json`, `models-store.json`, `mcp-cache.json`, `mcp-onboarding.json`.

---

## (e) Concrete reusable building blocks

Ranked roughly by reusability. All paths absolute; read them from `origin/jwies/pi-ask-user-question-judge-auth` for the current form.

**Pure, dependency-free decision logic (easiest to vendor, all unit-tested with `node:test` alone):**

1. `/home/jwies/khan/agent-settings/pi/extensions/sandbox/sandbox-lib.mjs` - no pi imports, no fs, `node:path` only. Contains `parseConfigFile`, `resolveConfig`, `isExcludedCommand`, `parseableDenyFileAction`, `ensureParseableDenyFiles` (injected fs ops), `discoverGithubToken` (injected readFile), `sandboxActiveDecision`, `failClosedDecision`, `resolveSandboxPath`, `canonicalizePath`, `isPathWithin`, `fileToolDecision`, `mountPointAction`, `scrubGithubTokenEnv`, `SRT_MANDATORY_DENY_DIRS`, `FAIL_CLOSED_REASON`. Tests: `sandbox-lib.test.mjs`.
2. `/home/jwies/khan/agent-settings/pi/extensions/url-gate/url-gate-lib.mjs` - `ALLOWED_HOSTS`, `HARD_BLOCK_PATTERNS`, `URL_RE`, `suspiciousBlobs`, `suspiciousBlobsIn`, `hostAllowed`, `collectStrings`, `collectHosts`, `hardBlockLabel`, `LOCAL_TOOLS`, `urlGateDecision`. Harness-agnostic; the only pi coupling is the injected `select` callback.
3. `/home/jwies/khan/agent-settings/pi/extensions/sandbox/github-broker-lib.mjs` - `parseBrokerPath`, `checkSessionAuth`, `parseReceivePackCommands`, `receivePackDenyResponse`, `branchMatches`, `parseGithubRemote`, `pushPolicyDecision`, `DEFAULT_GH_ALLOW`, `DEFAULT_GH_ALLOW_WRITE`, `ghPolicyDecision`, `bypassesProxy`, `resolveGhBinary`, `ghShimScript`, `resolveBrokerConfig`, `brokerGitEnv`.
4. `/home/jwies/khan/agent-settings/pi/extensions/claude-hooks-bridge/claude-hooks-lib.mjs` - `parseAllowlist`, `hookScriptName`, `sessionStartApplies`, `parseHookConfig`, `predicateMatches`, `parseEnvDump`, `diffEnv`, `parseHookOutput`, `expandProjectDir`, `containsCredential`, `redactCredentials`. Useful to anything that wants to speak the Claude hook protocol from a non-Claude harness.

**Runtime components (need Node, not pi):**

5. `/home/jwies/khan/agent-settings/pi/extensions/sandbox/github-broker.mjs` - `createGithubBroker({token, config, sessionRepo, ghBinary, ghEnv, ghCwd, ghBaseEnv, upstreamBase, auditAppend, maxInFlight, requestTimeoutMs})`. Everything external is injectable, so it is testable and reusable outside pi. Returns `{start() -> port, stop(), altBound, sessionToken}`.
6. `/home/jwies/khan/agent-settings/pi/extensions/claude-hooks-bridge/claude-hooks-runtime.mjs` - `createBridge()`, `loadHookConfig(cwd)`, `readEnvExports(envFile)`, `runHook(hook, cwd, input, envFile)`. The pi-specific glue is only the 72-line `.ts` file next to it.

**Build / install infrastructure:**

7. `/home/jwies/khan/agent-settings/lib/pi-user-install.mjs` - `packageIdentity`, `mergePackages`, `mergeConfig`, `installUserSettings`, `WRITE_ONCE_LOOSENING_KEYS`, `ORDER_SENSITIVE_ARRAY_KEYS`. A reusable pattern for "merge a security policy template into a user file without ever clobbering or silently loosening."
8. `/home/jwies/khan/agent-settings/lib/pi-extensions-manifest.mjs` - ownership manifest for conditional generated output (`formatPiExtensionsManifest`, `parsePiExtensionsManifest`, `removeGeneratedPiExtensionConfigs`). Mirrors `/home/jwies/khan/agent-settings/lib/codex-rules-manifest.mjs`.
9. `/home/jwies/khan/agent-settings/lib/pi-package-source.mjs` - the single-source-of-truth pattern for a case-sensitive, pinned git package identity.
10. `ensureDeniedMcpJsonParseable` in `/home/jwies/khan/agent-settings/index.mjs` and `buildPiRepo` / `assertPiClaudeHooks` (exported from `index.mjs`).

**Policy artifacts (copy or fork, no code):**

11. `/home/jwies/khan/agent-settings/configs/pi-permissions/pi/extensions/pi-permission-system/config.jsonc` - 332 lines of heavily annotated allow/ask/deny policy. The comments encode the reasoning for each entry, which is the expensive part.
12. `/home/jwies/khan/agent-settings/configs/pi-auto-review/pi/extensions/pi-permission-auto-review/config.jsonc` - the judge's `additionalPolicy` string (destructive-op rule, transcript-authorization rule with the `user_interaction` clause and the injection exclusion, deny-rationale requirement, agent-config rule, env-dump rule).
13. `/home/jwies/khan/agent-settings/configs/sandbox/sandbox-runtime/sandbox.jsonc` - the agent-neutral srt policy fragment shared by pi and OpenCode (annotated deny lists with the write-is-an-execution-primitive rationale).
14. `/home/jwies/khan/agent-settings/docs/pi/user-settings.json`, `docs/pi/sandbox.json`, `docs/pi/pi-permission-system.config.json`, `docs/pi/pi-permission-auto-review.config.json` - the user-scope templates.
15. `/home/jwies/khan/agent-settings/configs/{git,gh,gcloud,pnpm-install}/pi/claude-hooks.jsonc` - the `runInPi` opt-in pattern.

**Test harnesses worth copying:**

16. `/home/jwies/khan/agent-settings/test/pi-sandbox-integration.test.mjs` + `/home/jwies/khan/agent-settings/test/pi-sandbox-probe.ts` - drive a **real** pi session with the real permission engine, no model required (pi checks that an API key is present before `before_agent_start`, and the probe exits during that hook). The probe polls for the tree-sitter warm rather than sleeping.
17. `/home/jwies/khan/agent-settings/test/pi-doc-templates.test.mjs` - enforces that user-scope templates do not drift from module fragments.
18. `/home/jwies/khan/agent-settings/test/pi-package-source.test.mjs` - enforces the canonical-source-string and project-superset invariants.
19. `/home/jwies/khan/agent-settings/test/hook-harness.mjs` (`runHook`, `stubBin`, `asHarness`) - runs hooks as real subprocesses with a clean isolated env.
20. `/home/jwies/khan/agent-settings/pi/extensions/sandbox/github-broker-git-e2e.test.mjs` - real-git end-to-end fetch, allowed push, denied push against the broker.

**Docs to read before designing anything adjacent:**

21. `/home/jwies/khan/agent-settings/docs/pi-setup.md` (101 lines at the stale local checkout, longer at the tip) - the layer table, the failClosed argument, the either/or resolution rationale, the hook-rewrite known issue, what url-gate does not cover, and the headless-trust warning.
22. `/home/jwies/khan/agent-settings/CLAUDE.md` (154 lines at tip) - the `### pi (pi/settings.jsonc + pi/sandbox.jsonc + pi/claude-hooks.jsonc)` section, especially the SessionStart-reason mapping and the "repo-local `pi/` overrides wholesale" trap.
23. `/home/jwies/khan/agent-settings/README.md` lines 82, 123-141, 462-476 - the extension delivery model, the hooks-bridge contract, the two-permission-layers explanation, and the residual-risk paragraph on the judge.

**Not in this repo** (referenced but local-only): `~/khan/plans/reviewer-migration/pi-agent-stack-design.md` and `plans/reviewer-migration/pi-credential-broker.md`.
