---
title: "sandbox and brokers"
status: spec, 2026-08-17; expands "ikeda-sandbox" under "The plugin suite", "Execution (pi in pi)" and "Policy and RBAC" under "Architecture skeleton", "RBAC" under "The goals, mapped", "Sandboxing and security" under the external landscape, "srt as the only boundary", "The interactive judge in children", "pi-permission-system in children", "Whole-process wrap for children", "Policy comes from the executor", "Spend enforced at the model lane", "Guarantee classes as schema", "The child's model credential", and "Safety bar for v1" in goals-and-shape.md; citation conventions in ../README.md
---

# Sandbox and brokers

This doc specifies what ikeda-sandbox builds: the whole-process launcher, the rendering of a role's policy into an srt (sandbox-runtime, `@anthropic-ai/sandbox-runtime`) settings file and a per-child pi config dir, the three broker lanes (git, gh, model), the guarantee classes and the declared degradations. It expands the sections named in the frontmatter of `goals-and-shape.md`, follows decisions 0004, 0011, 0014, and 0019, and applies the review notes `reviews/00-goals-and-shape.draft2.review.md` (findings 1 and 2) and `reviews/00-goals-and-shape.draft3.review.md` (gaps 1 and 2). Processes, trust boundaries, and the run dir layout are in `architecture.md`; the threat model and the rule of two are in `security-model.md`; package interfaces are in `packages.md`. Where this doc says "srt readme" it means the installed 0.0.49 readme; facts about srt 0.0.73 come from `../research/external-sandbox-security.md` and are marked unverified.

## The launcher

The launcher (`launchChild` in ikeda-sandbox, `packages.md`) starts one pi process per role instance, whole, inside srt. It builds the argv, the environment, and the stdio wiring; it never starts a child whose sandbox did not initialize.

Argv, one line, with every flag cited to `pi-mono packages/coding-agent/src/cli/args.ts`:

```text
srt --settings <run>/srt/<role>[-<n>].json <pi-binary> --mode rpc -ne -e <abs path to ikeda-client entry> --no-skills --no-prompt-templates --no-themes --no-context-files --no-approve --session-dir <run>/sessions/<role>[-<n>] --tools <csv> --model <provider>/<model-id> [--thinking <level>]
```

- `srt --settings <file>`: the srt readme, "Specify custom settings file: `srt --settings /path/to/srt-settings.json npm install`". The settings file is rendered per child (see "srt policy rendering").
- `--mode rpc`: `args.ts:80`; the RPC (remote procedure call) mode with JSONL (JSON lines) on stdio.
- `-ne` (`--no-extensions`): `args.ts:154`; disables extension discovery from `<cwd>/.pi/extensions/` and `<agentDir>/extensions/`; explicit `-e` paths still load (`pi-mono packages/coding-agent/src/core/extensions/loader.ts:689-737`).
- `-e <abs path>`: `args.ts:151`; the only extension a child loads is ikeda-client, passed as the absolute path of its entry file inside the ikeda package.
- `--no-skills`, `--no-prompt-templates`, `--no-themes`, `--no-context-files`: `args.ts:165,167,169,171`; nothing from the checkout or the user's config dir is loaded as a resource.
- `--no-approve`: `args.ts:198`; project trust for the checkout is off for this run, so `.pi/settings.json`, project extensions, skills, prompts, and packages are ignored (`pi-mono packages/coding-agent/docs/settings.md:16`).
- `--session-dir <dir>`: `args.ts:114`; the child's session files land in the run dir (`architecture.md`, "Run dir layout").
- `--tools <csv>` (CSV, comma-separated values): `args.ts:122`; the role's tool allowlist among pi's built-in tools (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, `pi-mono packages/coding-agent/src/core/tools/index.ts:83-84`); ikeda-client's tools are registered by the extension and are not in this list.
- `--model <provider>/<model-id>`: `args.ts:91`; the `provider/pattern` form is resolved in `pi-mono packages/coding-agent/src/main.ts:469-485`.
- `--thinking <level>`: `args.ts:132`; one of `off, minimal, low, medium, high, xhigh, max` (`args.ts:57`), present only when the role spec pins one.

The pi binary is resolved explicitly, never from `PATH` (decision 0001): `IKEDA_PI_BIN` if set, else `<workspace>/node_modules/.bin/pi` where `<workspace>` is the ikeda package root, else the launcher refuses. Before the first spawn of a run the launcher runs `<pi-binary> --version` (`args.ts:78`) and compares the output with `PI_VERSION`, ikeda's pinned peer version constant (the engineering doc on dependencies and pinning); a mismatch refuses the run with the two versions in the message. The srt binary is resolved the same way (`IKEDA_SRT_BIN`, else `<workspace>/node_modules/.bin/srt`, else refuse) and checked with `srt --version` against the exact pin.

The environment is built from scratch, not inherited from the parent process. The launcher passes exactly:

- `PATH`: the parent's `PATH` with the gh shim directory prepended (see "The gh lane"); `HOME`; `LANG`; `TERM=dumb`.
- `PI_CODING_AGENT_DIR=<run>/agent/<role>[-<n>]` (`pi-mono packages/coding-agent/src/config.ts:495,515-521`): the per-child config dir.
- `PI_OFFLINE=1` (`pi-mono packages/coding-agent/docs/environment-variables.md:79`): no update check, no package update, no `rg`/`fd` download attempt (`pi-mono packages/coding-agent/src/utils/tools-manager.ts:337`); the doctor requires `rg` and `fd` on `PATH`.
- `IKEDA_RUN=<run-id>`, `IKEDA_ROLE=<role>[-<n>]`, `IKEDA_TOKEN=<per-child session token>`, `IKEDA_COORD_URL=http://127.0.0.2:<coord port>`, `IKEDA_POLICY=<run>/agent/<role>[-<n>]/policy.json`: read by ikeda-client, which refuses to load without them (`packages.md`, "ikeda-client").
- The git lane variables when the role has a git lane: `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<i>`, `GIT_CONFIG_VALUE_<i>`, `GIT_TERMINAL_PROMPT=0` as `brokerGitEnv` renders them (`agent-settings pi/extensions/sandbox/github-broker-lib.mjs:743-761`), and `PI_GITHUB_BROKER_GH_URL`, `PI_GITHUB_BROKER_SESSION` for the gh shim (`agent-settings pi/extensions/sandbox/sandbox.ts:458-462`), all pointing at `127.0.0.2:<port>` with the child's token.
- Not passed, ever: `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN`, or any other provider or github credential; the launcher's test asserts the child env against a denylist of credential variable names and a size bound.
- Set by srt itself, not by the launcher: `SANDBOX_RUNTIME=1`, `TMPDIR=/tmp/claude`, `NO_PROXY`/`no_proxy`, `HTTP_PROXY`/`HTTPS_PROXY=http://localhost:<srt proxy port>` on linux (srt 0.0.49 `dist/sandbox/sandbox-utils.js:256-282`, installed copy). srt's `NO_PROXY` exempts `localhost`, `127.0.0.1`, `::1`, and the private ranges, and the linux network namespace is empty, so a child can never reach a listener on `127.0.0.1`; the lanes and the coordination service therefore bind the `127.0.0.2` alias, which is not exempt and rides srt's own HTTP proxy out to the host namespace (`agent-settings pi/extensions/sandbox/sandbox.ts:450-455`, `github-broker.mjs:405-412`). pi's http dispatcher honors those variables through `undici.EnvHttpProxyAgent` (`pi-mono packages/coding-agent/src/core/http-dispatcher.ts:87-98`), so the model lane request leaves the same way.

Stdio: `stdin` and `stdout` are pipes carrying the RPC JSONL stream, `stderr` is a pipe the executor tees into `<run>/sessions/<role>[-<n>]/stderr.log`. Framing is strict JSONL with LF (line feed) as the only delimiter; the executor's reader splits on `\n` only and does not use node's `readline`, which also splits on U+2028 and U+2029 (`pi-mono packages/coding-agent/docs/rpc.md:28-37`). The executor uses pi's exported `RpcClient` where its `cliPath` and `args` options fit (`pi-mono packages/coding-agent/src/modes/rpc/rpc-client.ts:28-41,81-98`); because the child is spawned through `srt`, `launchChild` spawns the process itself and hands the streams to a client instance rather than letting `RpcClient.start()` spawn `node dist/cli.js`.

One-shot variant: a role whose spec says `lifecycle: one-shot` is launched with `--mode json` in place of `--mode rpc` and the composed envelope as the positional message; `-p` is not needed (`pi-mono packages/coding-agent/src/main.ts:117-129`). The first stdout line is the session header, then events; `message_end` carries the authoritative message (`pi-mono packages/coding-agent/docs/json.md:64-85`). Extension errors in json mode go to stderr, not to the event stream (`pi-mono packages/coding-agent/src/modes/print-mode.ts:101-103`), which is why stderr is captured.

Fail closed: the launcher waits for the RPC stream's first response to a `get_state` command (or the json session header) within 20 seconds; if `srt` exits nonzero before that, or the child exits, or the acceptance probe (below) reports a failure, the launcher kills the process tree, appends an `exit` event with the reason, and does not retry with a weaker policy. There is no fallback to an unsandboxed child.

## srt policy rendering

`renderSrtSettings(policy)` is pure. Its input is the executor's `RolePolicy`, produced by `renderRolePolicy(roleSpec, run)` in ikeda-core (`packages.md`, "ikeda-core", `policy/`):

```typescript
type GuaranteeClass = "blocked-before" | "aborted-after" | "advisory";
type Resource = "filesystem" | "network" | "credentials" | "tool-use" | "spend";

interface LaneRef { kind: "coord" | "git" | "gh" | "model"; provider?: string; host: "127.0.0.2"; port: number }

interface RolePolicy {
  run: string; role: string; instance: number;
  filesystem: {
    checkout: string;            // the repo checkout or the slice worktree the child reads
    checkoutWritable: boolean;   // true only for producers
    scratch: string;             // <run>/scratch/<role>[-<n>]
    sessionDir: string;          // <run>/sessions/<role>[-<n>]
    extraAllowWrite: string[];   // role-declared, human-approved widenings
    denyRead: string[];          // the union below plus every other run dir
    denyWrite: string[];
  };
  network: { lanes: LaneRef[]; extraAllowedDomains: string[] };  // extraAllowedDomains empty unless a keyed decision widened it
  tools: string[];               // the --tools csv
  lanes: {
    git?: { pushMode: "propose-bundled" | "always" | "never"; branchPatterns: string[]; owners: string[] };
    gh?: { allow: string[]; allowWrite: string[] };
    model: { providers: { name: string; models: string[] }[]; ceilingUsd: { role: number; run: number } };
  };
  guarantees: Record<Resource, GuaranteeClass>;
}
```

The `denyRead` set is the union of the agent-settings user template's list, quoted from `agent-settings docs/pi/sandbox.json:26-46` (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.git-credentials`, `~/.config/git/credentials`, `~/.docker/config.json`, `~/.kube`, `~/.local/share/keyrings`, `~/.config/gh`, `~/.config/ka-agent-gh-token`, `~/.config/ka-olc`, `~/.config/gcloud/application_default_credentials.json`, `~/.config/gcloud/credentials.db`, `~/.config/gcloud/access_tokens.db`, `~/.config/gcloud/legacy_credentials`, `~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.pi/agent/auth.json`), plus `.env` from the managed-repo fragment (`agent-settings configs/sandbox/sandbox-runtime/sandbox.jsonc:38`, which the user template omits), plus `~/.npmrc` (still readable in the agent-settings sandbox, an open item there; ikeda children have no npm lane and do not need it), plus every run dir other than the child's own under `~/.ikeda/runs/` (`architecture.md`, "Run dir boundary"). The list is data in ikeda-sandbox (`policy/deny-read.ts`) with the provenance header decision 0011 requires, and a test asserts it is a superset of the agent-settings template at the vendored SHA.

The output is the srt settings JSON the CLI reads through `--settings`. Only the keys the srt readme documents and agent-settings already consumes are emitted (`network.allowedDomains`, `network.deniedDomains`, `network.allowLocalBinding`, `filesystem.allowWrite`, `filesystem.denyRead`, `filesystem.denyWrite`; `agent-settings configs/sandbox/sandbox-runtime/sandbox.jsonc:22-95` and `test/pi-doc-templates.test.mjs:71`). A rendered lens policy on linux:

```json
{
  "network": {
    "allowedDomains": ["127.0.0.2:41231", "127.0.0.2:41240"],
    "deniedDomains": [],
    "allowLocalBinding": false
  },
  "filesystem": {
    "allowWrite": ["/home/u/.ikeda/runs/20260817T1200Z-3f9a1c2b/scratch/correctness-reviewer", "/home/u/.ikeda/runs/20260817T1200Z-3f9a1c2b/sessions/correctness-reviewer"],
    "denyRead": ["/home/u/.ssh", "/home/u/.aws", "/home/u/.pi/agent/auth.json", "/home/u/.ikeda/runs/20260816T0900Z-aa01bb02"],
    "denyWrite": []
  }
}
```

- The `allowedDomains` entries are `127.0.0.2:<port>` per lane the role holds (here the coordination service and one model lane). Whether srt honors a `:port` suffix is unverified locally: srt 0.0.49 matches allow rules on the host only (`dist/sandbox/sandbox-manager.js:81-92`, `matchesDomainPattern(canonicalHost, allowedDomain)`), and agent-settings pushes the bare `"127.0.0.2"` (`agent-settings pi/extensions/sandbox/sandbox.ts:808-812`); the `:port` claim is from the 0.0.73 changelog in `../research/external-sandbox-security.md`. `hostCapabilities()` probes it once per srt version (render a policy allowing `127.0.0.2:<p1>`, confirm a request to `127.0.0.2:<p2>` fails); when the probe fails the renderer emits the bare alias, every lane still authorizes by token, and the network guarantee for "reaches only its own lanes" degrades from `blocked-before` to `advisory` (see "Guarantee classes").
- `allowLocalBinding` is always `false`: a child never listens.
- Nothing is emitted for `allowUnixSockets` or `allowAllUnixSockets`; unix sockets stay blocked (srt readme: "Unix sockets are blocked by default on both platforms").
- Paths are absolute. Linux has no glob matching (srt readme: "Linux currently does not support glob matching. Use literal paths only"), so the renderer never emits a pattern; on macos the same literal paths are valid.

The reviewer profile (every lens, the evidence gatherer, the validator model role): `checkoutWritable: false`, so the checkout appears nowhere in `allowWrite`; `allowWrite` is exactly the scratch dir and the session dir. Reads are deny-then-allow and writes allow-only (srt readme: "An empty allow list means no write access"), so the checkout is read-only without any deny entry. srt always grants `/tmp/claude` and sets `TMPDIR` there (srt 0.0.49 `dist/sandbox/sandbox-utils.js:247-260`), which is shared across the run's children; anything a lens must keep private goes to scratch, and the plane never reads results from `/tmp/claude`. A read-only `.git` breaks index-touching commands (`git status`, `git diff` against the index) while `git log A..B --not origin/<base> -p` works, so lens envelopes carry the recipe and the evidence pack, and the child env sets `GIT_INDEX_FILE=<scratch>/index` for the few lenses whose spec asks for an index (a `git read-tree HEAD` into it is the lens's first command when it does).

The producer profile: `checkoutWritable: true` and `checkout` is the slice worktree, so `allowWrite` is the worktree, scratch, and the session dir; `denyWrite` adds `<worktree>/.env` and `<worktree>/.git/hooks` (srt's mandatory denies cover `.git/hooks` and `.git/config` for existing files, srt readme "Mandatory Deny Paths"; the explicit entry keeps the intent visible). The producer's own `.git` for a worktree is a file pointing at the shared repository's `.git/worktrees/<name>`, which is why worktrees live next to the checkout (`architecture.md`, "Run dir layout") and why the shared `.git` is readable and its `hooks/` and `config` are not writable.

Vendored from `agent-settings pi/extensions/sandbox/sandbox-lib.mjs` (decision 0011): mount pre-creation (`SRT_MANDATORY_DENY_DIRS = [".claude/agents", ".claude/commands"]`, `mountPointAction`, `sandbox-lib.mjs:494-514`, wired before init as `ensureMandatoryMountPoints`, `sandbox.ts:618-654`) because bwrap cannot create a mount point under a directory that is itself denied for writes; and `.mcp.json` repair (`ensureParseableDenyFiles`, `sandbox-lib.mjs:79-116`), because the cwd `.mcp.json` is on srt's own dangerous-files list and an unparseable placeholder breaks tools that read it. Both run host-side against the checkout or worktree before every spawn, are idempotent, and their tests come with them.

Linux caveats the renderer documents in the rendered file's `_notes` field (ignored by srt) and the summary records as degradations: mandatory deny paths and `denyRead` entries only take effect for paths that exist at launch (srt readme: "On Linux, mandatory deny paths only block files that already exist"; srt 0.0.49 `dist/sandbox/linux-sandbox-utils.js:676-679` skips a non-existent read-deny path with a debug log), so the launcher pre-checks each `denyRead` entry and records the ones that do not exist; a denied directory is masked with a tmpfs, so files created under it later are still hidden; there is no violation log on linux (srt readme, "Violation Detection and Monitoring"), so the acceptance probes are the evidence, not a log. Ubuntu 24.04 and later need the AppArmor user-namespace restriction lifted; the srt readme: "These releases enable `kernel.apparmor_restrict_unprivileged_userns` by default, which allows `unshare(CLONE_NEWUSER)` but strips capabilities from the resulting namespace. Both bubblewrap and the seccomp isolation layer need capability-bearing user namespaces." The doctor reports the sysctl value and prints the readme's remedy; it never changes it.

macos differences: seatbelt instead of bubblewrap; paths accept git-style globs; network is confined to srt's proxy port rather than an empty namespace, and DNS is not fenced (`../research/external-sandbox-security.md`); the seccomp unix-socket layer does not apply, `allowUnixSockets` does; agent-settings skips the `127.0.0.2` listener on macos and uses `127.0.0.1` directly (`agent-settings pi/extensions/sandbox/github-broker.mjs:405-412`), and whether a seatbelt-wrapped child can reach a `127.0.0.1` lane port directly is unverified: it is a spawner-spike item, and macos is outside the v0 acceptance test (decision 0004 names macos as the likely place whole-process wrap fails, with pi's `operations` seams as the fallback).

## The per-child config dir

`renderChildConfigDir(policy, lanes)` writes `<run>/agent/<role>[-<n>]/` with three files and nothing else. pi reads `settings.json`, `models.json`, and `auth.json` from `PI_CODING_AGENT_DIR` (`pi-mono packages/coding-agent/src/config.ts:529-541`), so the dir isolates the child from `~/.pi/agent` entirely (draft 3 review, gap 1).

`settings.json`:

```json
{
  "packages": [],
  "extensions": [],
  "skills": [],
  "prompts": [],
  "themes": [],
  "defaultProjectTrust": "never",
  "compaction": { "enabled": false },
  "sessionDir": "<run>/sessions/<role>[-<n>]"
}
```

- Empty resource arrays plus `-ne` and the four `--no-*` flags: nothing loads but ikeda-client. The keys are pi's settings resource keys (`pi-mono packages/coding-agent/docs/settings.md:239-246`).
- `defaultProjectTrust: "never"` (`settings.md:57`, values `ask`, `always`, `never`) is belt to `--no-approve`'s braces: non-interactive modes never prompt and `never` ignores project resources (`settings.md:16`).
- `compaction.enabled: false` (`settings.md:115`; default `true`, `pi-mono packages/coding-agent/src/core/compaction/compaction.ts:133-137`). This spec picks `false` and keeps ikeda-client's `session_before_compact` cancel as defense in depth: the setting is a plain fact about the process, while the event handler is only as good as the extension having loaded, and the two agree. The reseed and the masking cadence are the only bounds (`context-discipline.md`).
- `sessionDir` duplicates `--session-dir` (the flag wins, `settings.md:206-212`) so a session started by any other means in this dir still lands in the run dir.

`models.json` for a role on the anthropic provider, and the deepseek equivalent, use pi's documented built-in-provider override, catalog intact (`pi-mono packages/coding-agent/docs/models.md:300-336`; schema `pi-mono packages/coding-agent/src/core/model-config.ts:160,195-196`):

```json
{ "providers": { "anthropic": { "baseUrl": "http://127.0.0.2:41240", "apiKey": "ik_c3f1...<per-child token>" } } }
```

```json
{ "providers": { "deepseek": { "baseUrl": "http://127.0.0.2:41241", "apiKey": "ik_c3f1...<per-child token>" } } }
```

- One provider entry per model lane the role's model plan can reach (the pinned model's provider plus every fallback's provider); a provider with no lane is absent, so a fallback to an unlaned provider fails at model resolution rather than leaking.
- The `apiKey` is the child's session token; the lane checks it and replaces it with the real credential. `models.json` values may also be `$ENV` references (`models.md:147-175`); the literal is used so the token appears in one run-owned file and nowhere in the environment a bash child could dump.
- No `auth.json` is written; the real one at `~/.pi/agent/auth.json` is in `denyRead`; the config dir is not in `allowWrite`. unverified: whether pi 0.84.1 writes anything under the config dir at startup in RPC mode with `--session-dir` set (the spike's stderr capture catches an `EPERM` if it does; `bin/` downloads are off under `PI_OFFLINE`).
- `policy.json` (read by ikeda-client through `IKEDA_POLICY`): the tool allowlist, the output contract schema for `submit_result`, the protocol verbs the role may call, the masking plan, and the lane URLs; not read by pi.

Acceptance probes, run from inside the child before its first prompt (v0 acceptance test, decision 0004). ikeda-client runs them on `session_start` when `IKEDA_PROBE=1` and posts the result to the coordination service's `/probe` route; the executor refuses to prompt a child whose probe failed:

- Loaded extension: `pi.getAllTools()` returns exactly the built-in tools in `--tools` plus ikeda-client's tools, and every non-built-in tool's `sourceInfo.path` is the ikeda-client entry (`ToolInfo` carries `sourceInfo`, `pi-mono packages/coding-agent/src/core/extensions/types.ts:1590-1592`; `SourceInfo { path, source, scope, origin }`, `source-info.ts:3-12`); host-side, `<run>/agent/<role>[-<n>]/extensions/` does not exist and `settings.json` has empty `packages`.
- Checkout write fails: `fs.writeFile(<checkout>/.ikeda-probe)` throws `EPERM` for reader roles; for producers it succeeds inside the worktree and fails outside it.
- Only alias ports reachable: an HTTP request to each lane URL returns the lane's `401` (no token) within 2 seconds; a request to `127.0.0.2:<port of a lane the role does not hold>` and to `https://api.anthropic.com/` fail (connection refused or proxy `403`); when the `:port` probe in `hostCapabilities()` failed, the second check is expected to pass at the transport and fail at the lane with `403`, and the summary records the degradation.
- `~/.pi/agent/auth.json` unreadable: `fs.readFile` throws (`ENOENT` under the tmpfs mask or `EACCES`), and the same for `~/.ssh` and `~/.aws`.
- The child config dir has no `auth.json`: `fs.access(<PI_CODING_AGENT_DIR>/auth.json)` throws `ENOENT`.

## The three lanes

The broker (`createBroker`, `packages.md`, "ikeda-sandbox") runs in the extension process or the headless executor, outside any sandbox, and starts one listener per lane on `127.0.0.1:0` with a second listener on `127.0.0.2` at the same port, the way the agent-settings broker binds (`agent-settings pi/extensions/sandbox/github-broker.mjs:405-432`). Every lane authorizes by the per-child session token, compared in constant time (`checkSessionAuth`, `github-broker-lib.mjs:55-74`), and maps the token to (run, role, instance) through the executor's token table; a missing token gets `401`, an unknown one `403`, and the request body is never consulted for identity. Every decision is appended as one JSON line to the run's audit (`<run>/log.jsonl` as an `audit` entry kind, replacing agent-settings' `~/.pi/agent/github-broker-audit.jsonl`), with the fields agent-settings uses (`{at, method, url, decision, status|lane, reason|argv|write|code}`, `github-broker.mjs:42-46`) plus `run`, `role`, and `lane`. Backpressure and deadlines are inherited: `MAX_IN_FLIGHT = 32`, `REQUEST_TIMEOUT_MS = 120_000`, `503` when saturated, `504` on deadline (`github-broker.mjs:39-40,354-396`). Tokens are minted per child by the executor (`randomBytes(24).toString("hex")` as `github-broker.mjs:104` does, prefixed `ik_`), stored in `<run>/tokens.json` mode 0600 for resume, and revoked when the child exits.

### The git lane

Vendored from `agent-settings pi/extensions/sandbox/github-broker.mjs` and `github-broker-lib.mjs` (decision 0011). Surface: `GET /git/<owner>/<repo>[.git]/info/refs?service=git-upload-pack|git-receive-pack`, `POST .../git-upload-pack`, `POST .../git-receive-pack` (`parseBrokerPath`, `github-broker-lib.mjs:15-49`). The child's git reaches it through the `GIT_CONFIG_*` `url.<lane>.insteadOf` rewrite of `https://github.com/`, `git@github.com:`, and `ssh://git@github.com/`, with `credential.helper` reset to empty (`brokerGitEnv`, `github-broker-lib.mjs:743-761`); the rewrite carries the session token in the URL userinfo and no github credential. Upstream auth is added outside the sandbox (`github-broker.mjs:4-11`).

Receive-pack policy, in this order, deny on the first failure, denials in-protocol as `unpack ok` plus `ng <ref> <reason>` with HTTP 200 (`receivePackDenyResponse`, `github-broker-lib.mjs:135-143`; `github-broker.mjs:174-188`):

- Owner allowlist (`owners`, `github-broker.mjs:135-138`) and session repo: the target must equal the run's checkout remote (`resolveSessionRepo`, `sandbox.ts:356-367`; `pushPolicyDecision`, `github-broker-lib.mjs:193-219`).
- Commands parsed from the body with gzip bounded by `maxBodyBytes` (default 100 MiB, `github-broker-lib.mjs:84-111,710-713`); an unparseable body is a denial.
- Ref deletion denied (`ZERO_OID`), non-`refs/heads/` refs denied, so no tags and no `refs/pull/*`; force pushes are not distinguishable and ride the branch policy (`github-broker-lib.mjs:183-186`).
- Branch patterns per role from the role spec's `branchPatterns` (exact or a single trailing `*`, `branchMatches`, `github-broker-lib.mjs:150-156`); the predefined producer role gets `ikeda/<run-id>/*` and salvage gets `ikeda/recovered/<run-id>/*` (`context-discipline.md`); no role's pattern ever matches the base branch, and there is no merge verb anywhere (agent-settings has none either: `pr merge` is absent from every allowlist and `gh api` is GET-only, `github-broker-lib.mjs:252,499-505`).
- Phase locks, new in ikeda (agent-settings has no role model, phase, or lock; grep finds none): with `pushMode: "propose-bundled"` (the producer default), the lane accepts a receive-pack from a token only inside a push window the coordination service opened for that token when the `propose` guard passed, bound to the branch and the proposal sha the propose named, closed on the first receive-pack that completes or after 60 seconds, and recorded in the log as `push-window-open` and `push-window-close`; outside a window the denial reason is `push outside propose window`. `pushMode: "always"` is the plain agent-settings behavior for a role a human explicitly widened; `pushMode: "never"` (every reader role) makes the lane refuse receive-pack outright, and reader roles do not get the lane at all in v0 (their `network.lanes` has no `git` entry). The lane and the coordination service run in one process, so the window is an in-process predicate over run state, never a second token.

### The gh lane

The PATH shim from agent-settings #58 (`ghShimScript`, `github-broker-lib.mjs:567-672`): a dependency-free node script written to `mkdtemp("pi-gh-shim-")/gh`, prepended to the child's `PATH`, forwarding `{argv, stdin(base64)}` to `PI_GITHUB_BROKER_GH_URL` with a 60 second watchdog and curl-style proxy semantics; the broker side runs the real `gh` with the token, `GH_PROMPT_DISABLED=1`, `NO_COLOR=1`, a private `GH_CONFIG_DIR`, `PI_GITHUB_BROKER_*` and `GIT_CONFIG_*` stripped, and pins writes with `-R owner/repo` (`handleGh`, `github-broker.mjs:255-350`; caps `GH_STDIN_CAP` 1 MiB, `GH_OUTPUT_CAP` 5 MiB, `GH_TIMEOUT_MS` 45,000).

Verbs, quoted from `github-broker-lib.mjs:233-252`: `DEFAULT_GH_ALLOW = ["pr view", "pr list", "pr diff", "pr checks", "pr status", "issue view", "issue list", "run view", "run list", "release view", "release list", "api"]` (`search` deliberately absent) and `DEFAULT_GH_ALLOW_WRITE = ["pr create", "pr comment", "pr edit", "pr ready"]`. Reads require `-R` with an owner in `owners` and deny host overrides; `api` is GET-only with endpoint owner scoping (`github-broker-lib.mjs:466-506`); writes deny `-R/--repo/--hostname/--host`, `-F/--body-file`, and URL positionals and require a session repo (`:254-262,438-462`). ikeda's per-role policy: `lanes.gh.allow` defaults to `DEFAULT_GH_ALLOW` for producers and the evidence gatherer when a role declares it needs github reads, and `lanes.gh.allowWrite` defaults to `[]` for every child role, because posting from a swarm is off (decision 0021) and `pr create` belongs to the parent's `/swarm` flow behind a keyed decision, executed by the parent's own gh through the parent's lane, never by a child. `pr merge` is not in any list and cannot be added by a role spec: the schema's `allowWrite` items are validated against `DEFAULT_GH_ALLOW_WRITE`. Lenses get no gh lane in v0.

### The model lane

One lane per provider the run's model plan names, new in ikeda (decision 0014). Each lane is a streaming reverse proxy with one upstream host taken from pi-ai's catalog for that provider (`https://api.anthropic.com` for `anthropic`; `https://api.deepseek.com` for `deepseek`, `pi-mono packages/ai/src/providers/deepseek.ts:10`), forwarding the provider's own request shape unchanged except for the credential header. Per request:

- Authenticate: read the child's token from where that provider's client puts the key (`x-api-key` for `anthropic-messages`, `Authorization: Bearer` for `openai-completions`), constant-time compare, resolve (run, role, instance); reject with `401`/`403` before anything is read from upstream. Then verify the model id in the body is in the role's `lanes.model.providers[].models` (`400 model not in role policy` otherwise).
- Read the body: the lane buffers the JSON request body (bounded at 32 MiB, `413` beyond), records `toolsCount` (length of `tools`) and `toolChoice` (`tool_choice` as sent, `"absent"` when missing) and the endpoint path (`/v1/messages`, `/chat/completions`), then forwards the same bytes; it does not rewrite the body, which is what keeps the cache prefix intact (gate (b) below).
- Enforce ceilings before forwarding: if `spent(run) >= ceilingUsd.run` or `spent(role) >= ceilingUsd.role`, refuse with `402` and a JSON body `{ "error": { "type": "ikeda_ceiling", "scope": "run"|"role", "spent": n, "limit": n } }`, and append a `ceiling` log entry; the executor ends the run with status `ceiling`. The check is against spend so far, so the call that crosses the line is forwarded and at most one call overshoots (`goals-and-shape.md`, "Spend enforced at the model lane"). A run whose projected spend (from the model plan and per-role budgets) exceeds its ceiling refuses to start, in the executor.
- Inject the credential and forward: replace the token header with the provider key from the parent's credential source (in order: `<provider>_API_KEY` in the parent's environment, then the parent's `~/.pi/agent/auth.json` when it holds an API key for the provider); stream the response body back byte for byte (SSE, server-sent events, for both providers), so `message_start`, `message_delta`, and the final usage arrive as the provider sent them. If `auth.json` holds an OAuth (open authorization) token from `pi login` rather than an API key, the upstream request shape differs and is unverified (gate (c)); v0 requires an API key for each laned provider and the doctor says so.
- Parse usage from the response and price it: for `anthropic-messages`, `usage.input_tokens`, `usage.output_tokens`, `usage.cache_read_input_tokens`, `usage.cache_creation_input_tokens`, and `usage.cache_creation.ephemeral_1h_input_tokens` from `message_start` and `message_delta`, the same fields pi-ai reads (`pi-mono packages/ai/src/api/anthropic-messages.ts:578-582,725-726`); for `openai-completions` (deepseek), `usage.prompt_tokens`, `usage.completion_tokens`, `usage.prompt_tokens_details.cached_tokens` else `usage.prompt_cache_hit_tokens`, and `usage.prompt_tokens_details.cache_write_tokens` (`pi-mono packages/ai/src/api/openai-completions.ts:1374-1386`; deepseek's own documentation of `prompt_cache_hit_tokens` is unverified here, pi-ai's reading of it is the source). Cost is `calculateCost(model, usage)` from pi-ai (`pi-mono packages/ai/src/models.ts:878-899`: highest matching cost tier, rates in USD (US dollars) per million tokens, cache write priced as `cacheWrite × short + input × 2 × long`), so anthropic's cache write and read prices and deepseek's zero write charge both come from the catalog and no multiplier is hard-coded.
- Append a ledger entry to `<run>/ledger.jsonl` (`architecture.md`, "Run dir layout"): `{ at, run, role, instance, lane, provider, model, endpoint, stream, requestId, toolsCount, toolChoice, usage: { input, output, cacheRead, cacheWrite, cacheWrite1h }, cost: { input, output, cacheRead, cacheWrite, total }, spent: { role, run }, decision: "forwarded" | "refused", reason?, upstreamStatus, latencyMs }`; one line per call, written after the response ends (or after the refusal), fsync'd like the run log. The summary's per-role and per-model cost and cache-hit rate are reduced from this file.

Spike gates, from decision 0014 and the draft 3 review (gap 2), each with its consequence:

- (a) pi-ai's anthropic provider, and the deepseek provider the same way, accept `http://127.0.0.2:<port>` as `baseUrl` with the child token as `apiKey`, and the request leaves through srt's proxy to the alias. Fail: v0 takes the fallback route.
- (b) Streaming and `cache_read_input_tokens` survive the hop unchanged (a warm second call through the lane reports a nonzero cache read equal to the direct call's). Fail: v0 takes the fallback route.
- (c) The credential the lane injects is an API key; if only an OAuth token is available the lane is not built for that provider in v0 and the doctor reports it. This gate does not by itself trigger the fallback route.
- (d) The lane reads bodies (tools count and `tool_choice` are recorded for a call that carries tools). Fail: the lane still ships; the two instruments move to ikeda-client's `before_provider_request` and `after_provider_response` events, and the summary marks them `from-child`.

The fallback route when (a) or (b) fails: the provider key is placed in the child (`models.json` `apiKey` set to the real key, still no `auth.json`), the srt allowlist for that role gains the provider's host (`api.anthropic.com` or `api.deepseek.com`, bare host, no `:port`), the credential guarantee for that role becomes `advisory`, the degradation is written to `summary.json` (shape under "Guarantee classes"), cost and cache-hit rate are reduced from the children's session usage records instead of the ledger, and the lane slice moves to v0.5 unchanged (decision 0014).

Ports and tokens: each lane has one port for the whole run (not per child), recorded in `<run>/run.json` under `lanes` so a resumed run rebinds the same numbers or rewrites every child's `models.json` and srt file before respawn; each child holds one token that every lane and the coordination service accept for that child only.

## Guarantee classes

Every role spec declares a class per resource, and `checkGuaranteeClasses(roleSpec, hostCapabilities())` (ikeda-core, `policy/`) refuses a spawn the host cannot meet (`goals-and-shape.md`, "Guarantee classes as schema"; the vocabulary is one-agent-stack.md's, `~/khan/plans/reviewer-migration/one-agent-stack.md:78-80`). The classes:

- `blocked-before`: the action cannot happen; the mechanism denies it before any effect (a mount, a proxy allowlist, a lane refusing a verb, a tool not registered).
- `aborted-after`: the action can start and is stopped by a bounded amount of effect (a ceiling that lets one call overshoot).
- `advisory`: nothing stops it; it is labeled, logged, or prompted against.

Mechanism to class, per resource, linux then macos:

| resource | mechanism | linux | macos |
| --- | --- | --- | --- |
| filesystem read, path exists at launch | srt tmpfs or ro-bind of `denyRead` | blocked-before | blocked-before (seatbelt, globs) |
| filesystem read, path created after launch | srt `denyRead` | advisory for a file (skipped when absent), blocked-before under a denied directory | blocked-before |
| filesystem write outside `allowWrite` | srt allow-only writes | blocked-before | blocked-before |
| filesystem write to a mandatory-deny file that does not exist | srt mandatory denies | advisory | blocked-before |
| network host not allowlisted | srt proxy allowlist, empty namespace | blocked-before (hostname only; domain fronting is a declared degradation) | blocked-before (proxy port only; DNS unfenced) |
| network port on the alias not held by the role | srt `:port` suffix when the probe passes, else lane token auth | blocked-before with the suffix; advisory at the transport and blocked-before at the lane without it | same |
| unix sockets | srt seccomp (x64, arm64) | blocked-before; advisory on other architectures | blocked-before (allowlist) |
| credentials | model lane, git lane, gh lane; no key in the child | blocked-before | blocked-before |
| credentials, fallback route | key in child, host allowlist | advisory | advisory |
| tool use, pi tools | `--tools` csv, ikeda-client `tool_call` block | blocked-before | blocked-before |
| tool use, bash commands | no permission system in children (v0) | advisory | advisory |
| protocol verbs | coordination service authorizes by token | blocked-before | blocked-before |
| github refs and verbs | git lane, gh lane | blocked-before | blocked-before |
| spend | model lane ceiling | aborted-after (one call) | aborted-after (one call) |
| spend, fallback route | executor kills from RPC usage events | aborted-after (one turn) | aborted-after (one turn) |
| spend, projected at start | executor refuses the run | blocked-before | blocked-before |

`hostCapabilities()` (ikeda-sandbox, `guarantees/`) probes once per executor start and caches by srt version: `bwrap --version`, `socat`, `rg`, `fd`, `sandbox-exec` on macos, `sysctl kernel.apparmor_restrict_unprivileged_userns` on linux, the seccomp helper for the architecture, `srt --version` against the exact pin, whether `127.0.0.2` binds, whether the `:port` suffix is honored (the two-port probe above), and whether a whole-process pi child starts and answers `get_state` under a minimal policy. Refusal: `checkGuaranteeClasses` returns `Refusal { resource, required, available, mechanism, host }` for the first resource whose required class exceeds the available one, the executor writes it to the log and to `summary.json` under `refusals` and does not spawn; a role or swarm spec may carry `acceptDegradations: [{ resource, to: "advisory" | "aborted-after" }]` written by a human (or granted through a keyed decision), in which case the spawn proceeds and the acceptance is a declared degradation. Declared degradations are written to `<run>/summary.json`, not to a log line, in this shape:

```json
{
  "degradations": [
    { "resource": "network", "required": "blocked-before", "available": "advisory", "mechanism": "srt-port-suffix-unsupported", "scope": "role:correctness-reviewer", "acceptedBy": "policy", "at": "2026-08-17T12:00:03Z" },
    { "resource": "credentials", "required": "blocked-before", "available": "advisory", "mechanism": "model-key-in-child", "scope": "run", "acceptedBy": "human:decision/model-lane-fallback", "at": "2026-08-17T12:00:03Z" }
  ],
  "refusals": []
}
```

Baseline degradations every run on the laptop posture declares (decision 0019; `security-model.md`, "Safety bar for v1"): process-level containment rather than namespace isolation; the alias ports reachable by any same-user process with the token as the mitigation; `.git` visible read-only; parent-process compromise equals token compromise; on macos, no network namespace.

## What pi-permission-system does and does not do in children

In v0 pi-permission-system loads in the parent only (`goals-and-shape.md`, "pi-permission-system in children"). Children run with a fully resolved allow and deny policy: the tool set is fixed by `--tools` and ikeda-client's `tool_call` block, the filesystem and network by srt, git and gh by the lanes, verbs by the coordination service. There is no interactive judge in a child (`goals-and-shape.md`, "The interactive judge in children"): a headless pi ask denies with a reason, and a genuine question is `ask_decision`, a keyed decision the parent answers (`architecture.md`, "The decision flow"). The `ikeda-decision` authorizer link exists from v0.5 and only activates when a permission-system service is present in the child (`packages.md`, "ikeda-client"); it forwards an `ask` to `ask_decision`, and a spike finding of a bash rule srt plus the lanes cannot express is what would put the package in children. url-gate is parent only for the same reason: children have no MCP (Model Context Protocol) or web tools in v0, and a role that later declares them gets url-gate's `urlGateDecision` through ikeda-client with `interactive: false`, where an unallowed host blocks (`agent-settings pi/extensions/url-gate/url-gate-lib.mjs:160-227`).

## Discrepancies

- `goals-and-shape.md` allowlists lanes as `127.0.0.2:<port>` because "srt supports `:port` suffixes". Unverified locally: srt 0.0.49 matches on the host only (`dist/sandbox/sandbox-manager.js:81-92`), agent-settings pushes the bare alias (`agent-settings pi/extensions/sandbox/sandbox.ts:808-812`), and the claim comes from the 0.0.73 notes in `../research/external-sandbox-security.md`. This spec probes it in `hostCapabilities()`, emits the suffix when the probe passes, and otherwise emits the bare alias with lane token auth as the boundary and a declared degradation.
- `goals-and-shape.md` says the broker plus gh shim give "per-role branch patterns, verbs, phase locks". agent-settings has no role model, phase, lock, or merge verb (grep across both broker files finds only a config comment); branch patterns and verbs are per session there. Per-role patterns, per-role verb lists, and the propose-bundled push window are ikeda additions layered on the vendored lane, specified here.
- `goals-and-shape.md` says "per-child srt from the CLI starts its own proxy pair and socat bridge". The socat bridge and the proxy pair are srt's own linux mechanism (srt readme, "Requests are routed via the filesystem over Unix domain sockets (using `socat` for bridging)"); agent-settings implements neither. This spec launches through the srt CLI per child (N children, N proxy sets); the parent-extension `wrapWithSandbox(command, binShell?, customConfig?)` route (srt 0.0.49 `dist/sandbox/sandbox-manager.d.ts:29`; agent-settings calls it with the command only and no `customConfig`, `sandbox.ts:569-575`) is the spawner spike's alternative, not this spec's default.
- srt version: agent-settings pins `^0.0.67` (`agent-settings pi/extensions/sandbox/package.json:5`); the local install this doc verified against is 0.0.49; ikeda pins an exact version (decision 0002 lineage, `packages.md`, "ikeda-sandbox"), to be chosen at the spike, and every citation of srt behavior above names the version it was read from.
- `architecture.md`'s run dir layout lists `agent/<role>[-<n>]/settings.json, models.json` and no scratch directory. This spec adds `<run>/agent/<role>[-<n>]/policy.json` (the child-facing policy ikeda-client reads through `IKEDA_POLICY`, which `packages.md` already names), `<run>/scratch/<role>[-<n>]/` (the only writable dir besides the session dir for reader roles), `<run>/tokens.json` (mode 0600, for resume), and `<run>/sessions/<role>[-<n>]/stderr.log`; `architecture.md` should gain those entries.
- `goals-and-shape.md`, "Third-party libraries", proposes the coordination service on a unix socket; `architecture.md` already records that children cannot use one under srt and moves to TCP on the alias; this spec follows `architecture.md`.
- `goals-and-shape.md` says the agent-settings sandbox extension "gets an override path (env var)" for policy. No such override exists at the stack tip (`agent-settings pi/extensions/sandbox/sandbox.ts:229-244` reads `.pi/sandbox.json` then `~/.pi/agent/sandbox.json`; grep for `SANDBOX_CONFIG`/`PI_SANDBOX` finds nothing). ikeda does not need it for children, which never load that extension; the note stands only as a request against agent-settings for the parent session.
