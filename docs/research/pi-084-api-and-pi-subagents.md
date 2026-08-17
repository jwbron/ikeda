# pi 0.84.1 as a Multi-Agent Orchestration Substrate

Repo `/home/jwies/khan/pi-mono` is at **version 0.84.1**, exactly matching the installed CLI (`/home/jwies/khan/pi-mono/packages/coding-agent/package.json:3`). Docs and source are therefore authoritative for your install.

**Key finding up front:** a mature third-party multi-agent framework already exists and is installed on this machine: **`pi-subagents` v0.47.1** at `/home/jwies/.pi/agent/npm/node_modules/pi-subagents`. It created `/home/jwies/.pi/agent/missions/`. It already implements sandboxed role subagents, review agents, acceptance/contract gates, agent-to-agent comms, session resume, capability ceilings, and per-role models. Read section 8 before designing anything from scratch.

---

## 1. Extension API

Docs: `/home/jwies/khan/pi-mono/packages/coding-agent/docs/extensions.md` (3006 lines)
Source of truth: `/home/jwies/khan/pi-mono/packages/coding-agent/src/core/extensions/types.ts` (1742 lines)
Examples: `/home/jwies/khan/pi-mono/packages/coding-agent/examples/extensions/` (README at `.../examples/extensions/README.md`)

An extension is a `.ts` module with a default factory `(pi: ExtensionAPI) => void | Promise<void>`, loaded via jiti (no compile step). Async factories are awaited before `session_start`.

### 1.1 Complete event list

Verbatim from `types.ts:1218-1259` (this is the exhaustive set; the doc's lifecycle diagram at `extensions.md:277-348` shows ordering).

| Event | Return type / power |
|---|---|
| `project_trust` | `{trusted: "yes"\|"no"\|"undecided", remember?}` — **owns trust decision**; only user/global + CLI `-e` extensions participate |
| `resources_discover` | `{skillPaths, promptPaths, themePaths}` — **inject** resource dirs; `reason: "startup"\|"reload"` |
| `session_start` | none. `reason: "startup"\|"reload"\|"new"\|"resume"\|"fork"`, `previousSessionFile?` |
| `session_info_changed` | none. `event.name` |
| `session_before_switch` | `{cancel?}` — **block** `/new`, `/resume`. `reason`, `targetSessionFile` |
| `session_before_fork` | `{cancel?, skipConversationRestore?}` — **block** `/fork`, `/clone`. `entryId`, `position: "before"\|"at"` |
| `session_before_compact` | `{cancel?, compaction?}` — **block or replace** the summary. `reason: "manual"\|"threshold"\|"overflow"`, `willRetry`, `preparation`, `branchEntries`, `signal` |
| `session_compact` | none. `compactionEntry`, `fromExtension`, `reason`, `willRetry` |
| `session_shutdown` | none. `reason: "quit"\|"reload"\|"new"\|"resume"\|"fork"`, `targetSessionFile` |
| `session_before_tree` | `{cancel?, summary?, customInstructions?, replaceInstructions?, label?}` — **block or replace** branch summary |
| `session_tree` | none. `newLeafId, oldLeafId, summaryEntry, fromExtension` |
| `context` | `{messages?}` — **rewrite the entire message array** sent to the LLM (deep copy, safe to mutate) |
| `before_provider_request` | returns replacement payload — **rewrite the raw provider payload**, chained across extensions |
| `before_provider_headers` | mutate `event.headers` in place; `null` deletes a header |
| `after_provider_response` | none. `status`, `headers` (pre-stream-consume) |
| `before_agent_start` | `{message?, systemPrompt?}` — **inject a persistent message and/or replace the system prompt**, chained. Gets `systemPromptOptions` |
| `agent_start` / `agent_end` / `agent_settled` | none. `agent_end.messages`; `agent_settled` = no retry/compaction/follow-up left |
| `turn_start` / `turn_end` | none. `turnIndex`, `message`, `toolResults` |
| `message_start` | `{display?: false}` — **withhold streaming display** of an assistant message |
| (note, added on review 2026-08-17) | the `display?: false` result on `message_start` and the `displayContent` result on `message_end` come from the local display-filter patch (`~/khan/pi-display-filter-v0.84.1.patch`), not from upstream 0.84.1; nothing in the design depends on them |
| `message_update` | none. `assistantMessageEvent` token deltas |
| `message_end` | `{message?, displayContent?}` — **replace the finalized message** (same role) or its display text |
| `tool_execution_start` / `_update` / `_end` | none (observability) |
| `model_select` | none. `model`, `previousModel`, `source: "set"\|"cycle"\|"restore"` |
| `thinking_level_select` | none (notification only) |
| `tool_call` | `{block?, reason?, terminate?}` — **block execution**; `event.input` is **mutable in place** |
| `tool_result` | `{content?, details?, isError?, usage?}` — **middleware-chained partial patch** of the result |
| `user_bash` | `{operations?, result?}` — **intercept/replace `!` and `!!` shell backend** |
| `input` | `{action: "continue"\|"transform"\|"handled", text?, images?}` — **intercept/rewrite/swallow user input** before skill/template expansion. `source: "interactive"\|"rpc"\|"extension"`, `streamingBehavior: "steer"\|"followUp"\|undefined` |

Blocking contract (`types.ts:1071-1080`):

```ts
export interface ToolCallEventResult {
  block?: boolean;
  reason?: string;
  // Early stop only when EVERY finalized result in the batch is terminating
  terminate?: boolean;
}
```

Important ordering caveat for a review/gate agent: in default **parallel** tool mode, sibling tool calls from one assistant message are preflighted sequentially then executed concurrently, so `tool_call` is **not guaranteed** to see sibling tool results in `ctx.sessionManager` (`extensions.md:773-785`). Use `executionMode: "sequential"` on a tool to force serialization (`types.ts:477`).

### 1.2 ExtensionAPI methods (exact names, `types.ts:1213-1451`)

```
pi.on(event, handler)
pi.registerTool(definition)
pi.registerCommand(name, {description?, getArgumentCompletions?, handler})
pi.registerShortcut(keyId, {description?, handler})
pi.registerFlag(name, {description?, type: "boolean"|"string", default?})
pi.getFlag(name)
pi.registerMessageRenderer(customType, renderer)
pi.registerMarkdownTransformer(transformer)
pi.registerEntryRenderer(customType, renderer)
pi.sendMessage(message, {triggerTurn?, deliverAs?: "steer"|"followUp"|"nextTurn"})
pi.sendUserMessage(content, {deliverAs?: "steer"|"followUp"})
pi.appendEntry(customType, data?)
pi.setSessionName(name) / pi.getSessionName()
pi.setLabel(entryId, label|undefined)
pi.exec(command, args, options?)          // -> {stdout, stderr, code, killed}
pi.getActiveTools() / pi.getAllTools() / pi.setActiveTools(names)
pi.getCommands()
pi.setModel(model)                        // Promise<boolean>, false if no API key
pi.getThinkingLevel() / pi.setThinkingLevel(level)
pi.registerProvider(provider | name, config) / pi.unregisterProvider(name)
pi.events                                 // EventBus
```

`pi.events` is deliberately minimal (`/home/jwies/khan/pi-mono/packages/coding-agent/src/core/event-bus.ts`):

```ts
export interface EventBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;  // returns unsubscribe
}
```

It is **in-process only** (single pi process). Handler errors are caught and logged, never thrown to the emitter.

### 1.3 ExtensionContext vs ExtensionCommandContext

`ExtensionContext` (`types.ts:307-347`), passed to every event handler and to `tool.execute`:
`ui`, `mode` (`"tui"|"rpc"|"json"|"print"`), `hasUI`, `cwd`, `sessionManager` (readonly), `modelRegistry`, `model`, `scopedModels`, `thinkingLevel`, `isIdle()`, `isProjectTrusted()`, `signal`, `abort()`, `hasPendingMessages()`, `shutdown()`, `getContextUsage()`, `compact(options?)`, `getSystemPrompt()`.

`ExtensionCommandContext` (`types.ts:353-387`) — **only available in command handlers** (would deadlock in event handlers). This is where all session-tree control lives:

```ts
getSystemPromptOptions()
waitForIdle()
newSession({parentSession?, setup?, withSession?})   -> {cancelled}
fork(entryId, {position?: "before"|"at", withSession?}) -> {cancelled}
navigateTree(targetId, {summarize?, customInstructions?, replaceInstructions?, label?})
switchSession(sessionPath, {withSession?})           -> {cancelled}
reload()
```

`withSession` receives a fresh `ReplacedSessionContext` (`types.ts:394-404`) with **async** `sendMessage()` / `sendUserMessage()` bound to the new session. Captured pre-switch `pi` / `ctx` / `sessionManager` objects become stale and **throw** if reused (`extensions.md:1251-1292`). Critical footgun for orchestrators.

Tools receive only `ExtensionContext`, so a tool cannot call `ctx.reload()`, `ctx.fork()`, etc. The documented workaround is a tool that queues a command via `pi.sendUserMessage("/mycmd", { deliverAs: "followUp" })` (`extensions.md:1318-1348`).

### 1.4 ctx.ui surface (`types.ts:131-282`)

Dialogs: `select`, `confirm`, `input`, `editor` (all accept `{timeout?, signal?}`). Fire-and-forget: `notify`, `setStatus(key, text)`, `setWorkingMessage`, `setWorkingVisible`, `setWorkingIndicator`, `setHiddenThinkingLabel`, `setWidget(key, content, {placement: "aboveEditor"|"belowEditor"})`, `setFooter`, `setHeader`, `setTitle`, `pasteToEditor`, `setEditorText`/`getEditorText`, `addAutocompleteProvider`, `setEditorComponent`/`getEditorComponent`, `custom<T>(factory, {overlay?, overlayOptions?, onHandle?})`, `theme`, `getAllThemes`, `getTheme`, `setTheme`, `getToolsExpanded`/`setToolsExpanded`.

---

## 2. Session Management

Docs: `.../docs/sessions.md`, `.../docs/session-format.md`. Source: `packages/coding-agent/src/core/session-manager.ts`.

### 2.1 Storage and format

Path: `~/.pi/agent/sessions/--<cwd-with-slashes-as-dashes>--/<timestamp>_<uuid>.jsonl`. Overridable via `--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, or `sessionDir` in settings (in that precedence order).

JSONL. Line 1 is a `SessionHeader` (`{type:"session", version:3, id, timestamp, cwd, parentSession?}`), not part of the tree. Every other line extends:

```ts
interface SessionEntryBase { type: string; id: string; parentId: string|null; timestamp: string }
```

`id` is an 8-char hex. Entry types: `message`, `model_change`, `thinking_level_change`, `compaction`, `branch_summary`, `custom`, `custom_message`, `label`, `session_info`. Version 3 is current (v1 linear and v2 auto-migrate on load).

The `parentSession` header field is set by `/fork`, `/clone`, and `newSession({parentSession})` — this is the only native parent/child session linkage, and it is a single string, not a graph.

`custom` entries (via `pi.appendEntry`) persist extension state and are **excluded from LLM context**. `custom_message` entries (via `pi.sendMessage`) **are included**. That split is exactly what you want for orchestration bookkeeping vs. injected agent context.

### 2.2 Branching

Entries form a tree via `parentId`; the current position is the "leaf". `/tree` moves the leaf in place (same file, optional LLM branch summary of the abandoned path). `/fork` and `/clone` write a **new session file**. Comparison table at `sessions.md:118-127`.

### 2.3 SessionManager API (`session-format.md:386-439`)

Static: `create(cwd, sessionDir?)`, `open(path, sessionDir?)`, `continueRecent(cwd, sessionDir?)`, `inMemory(cwd?)`, `forkFrom(sourcePath, targetCwd, sessionDir?)`, `list(cwd, sessionDir?, onProgress?)`, `listAll(onProgress?)`.

`list`/`listAll` return `SessionInfo[]` (`session-manager.ts:174`): `{path, id, cwd, name?, parentSessionPath?, created, modified, messageCount, firstMessage, allMessagesText}`.

Instance: `newSession`, `setSessionFile`, `createBranchedSession(leafId)`; appenders `appendMessage`, `appendThinkingLevelChange`, `appendModelChange`, `appendCompaction`, `appendCustomEntry`, `appendSessionInfo`, `appendCustomMessageEntry`, `appendLabelChange`; navigation `getLeafId`, `getLeafEntry`, `getEntry`, `getBranch`, `getTree`, `getChildren`, `getLabel`, `branch`, `resetLeaf`, `branchWithSummary`; context `buildContextEntries`, `buildSessionContext`, `getEntries`, `getHeader`, `getSessionName`, `getCwd`, `getSessionDir`, `getSessionId`, `getSessionFile`, `isPersisted`.

Extensions get `ReadonlySessionManager`, a `Pick<>` of 14 read methods (`session-manager.ts:190`): `getCwd, getSessionDir, getSessionId, getSessionFile, getLeafId, getLeafEntry, getEntry, getLabel, getBranch, buildContextEntries, getHeader, getEntries, getTree, getSessionName`. No mutation from event handlers.

### 2.4 Programmatic resume

```bash
pi -c / --continue          # most recent for this cwd
pi -r / --resume            # interactive picker
pi --session <path|id>      # exact file OR partial session UUID
pi --fork <path|id>         # fork into a new file
pi --no-session             # ephemeral
pi --name/-n <name>         # display name at startup
```

`--session <partial-uuid>` is the cleanest handle for an orchestrator that stores IDs rather than paths.

### 2.5 Compaction

Docs: `.../docs/compaction.md`. Triggers when `contextTokens > contextWindow - reserveTokens` (default 16384), or `/compact [instructions]`. Keeps `keepRecentTokens` (default 20000). Settings under `compaction.{enabled,reserveTokens,keepRecentTokens}`.

Newer compaction entries embed `retainedTail: AgentMessage[]` making them **self-contained checkpoints** (`session-format.md:237-245`) — you can rebuild context from a compaction entry without walking earlier entries. Very useful for handing a compacted state to a child.

Full custom compaction via `session_before_compact` returning `{compaction: {summary, firstKeptEntryId, tokensBefore, usage?, details?}}`. Helpers exported: `serializeConversation`, `convertToLlm`, `generateSummary`, `generateSummaryWithUsage`.

---

## 3. Headless / Programmatic Use

### 3.1 Modes

| Flag | `ctx.mode` | `ctx.hasUI` | Notes |
|---|---|---|---|
| (default) | `"tui"` | true | full TUI |
| `-p`, `--print` | `"print"` | **false** | single shot, reads piped stdin, exits |
| `--mode json` | `"json"` | **false** | JSONL event stream, UI methods are no-ops |
| `--mode rpc` | `"rpc"` | **true** | dialogs work over a JSON sub-protocol |

`--mode json` (`docs/json.md`): first line is the session header, then `agent_start`, `turn_start`, `message_start`, `message_update` (delta-only, no cumulative snapshot), `message_end`, `turn_end`, `agent_end`, plus `tool_execution_*`. `message_end` carries the authoritative message. This is what the bundled subagent example parses.

### 3.2 RPC protocol (`docs/rpc.md`, 1578 lines)

Strict JSONL over stdin/stdout, LF only. Node `readline` is explicitly **non-compliant** (it splits on U+2028/U+2029). Optional `id` on every command for correlation.

Commands: `prompt` (with `images`, `streamingBehavior`), `steer`, `follow_up`, `abort`, `new_session`, `get_state`, `get_messages`, `set_model`, `cycle_model`, `get_available_models`, `set_thinking_level`, `cycle_thinking_level`, `get_available_thinking_levels`, `set_steering_mode`, `set_follow_up_mode`, `compact`, `set_auto_compaction`, `set_auto_retry`, `abort_retry`, `bash`, `abort_bash`, `get_session_stats`, `export_html`, `switch_session`, `fork`, `clone`, `get_fork_messages`, `get_entries`, `get_tree`, `get_last_assistant_text`, `set_session_name`, `get_commands`.

Two orchestration-grade primitives:

- **`get_entries` with `since: "<entryId>"`** is a durable cursor across client restarts (entry ids are stable, append-only). Response also returns `leafId` so one round trip tells you if the branch moved. Includes pre-compaction history and abandoned branches, unlike `get_messages`.
- **`get_tree`** returns `{entry, children, label?, labelTimestamp?}` nodes plus `leafId`.

Events streamed: `agent_start`, `agent_end`, `agent_settled`, `turn_start/end`, `message_start/update/end`, `bash_execution_update`, `tool_execution_start/update/end`, `queue_update`, `compaction_start/end`, `auto_retry_start/end`, `summarization_retry_scheduled/attempt_start/finished`, `extension_error`.

**Extension UI is proxied over RPC**: `extension_ui_request` on stdout, `extension_ui_response` on stdin. Dialog methods (`select`, `confirm`, `input`, `editor`) block; fire-and-forget (`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`) do not. `custom()` returns `undefined`; `setFooter`/`setHeader`/`setEditorComponent`/`setWorkingMessage`/`setToolsExpanded` are no-ops. **This is how a parent orchestrator can render a child agent's approval prompts.**

### 3.3 SDK (`docs/sdk.md`)

```ts
const modelRuntime = await ModelRuntime.create();
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(), modelRuntime,
});
session.subscribe((event) => { /* AgentSessionEvent */ });
await session.prompt("...");
```

`AgentSession`: `prompt(text, PromptOptions)`, `steer`, `followUp`, `subscribe`, `sessionFile`, `sessionId`, `setModel`, `setThinkingLevel`, `cycleModel`, `cycleThinkingLevel`, `agent`, `model`, `thinkingLevel`, `messages`, `isStreaming`, `navigateTree`, `compact`, `abortCompaction`, `abort`, `dispose`.

`PromptOptions`: `{expandPromptTemplates?, images?, streamingBehavior?, source?, preflightResult?}`. `preflightResult(true|false)` fires **before** `prompt()` resolves and tells you accepted-vs-rejected; `prompt()` itself resolves only after the full run including retries.

Session **replacement** (new/switch/fork/clone/import) lives on `AgentSessionRuntime`, not `AgentSession`:

```ts
const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir, sessionManager });
await runtime.newSession(); await runtime.switchSession(path);
await runtime.fork(entryId); await runtime.fork(entryId, { position: "at" });
await runtime.importFromJsonl(...);
```

`runtime.session` changes after each; **re-subscribe and re-call `runtime.session.bindExtensions(...)`**.

Other exports: `createAgentSessionServices`, `createAgentSessionFromServices`, `SettingsManager` (`.create(cwd?, agentDir?)`, `.inMemory(settings?)`, `.applyOverrides()`, `.flush()`, `.drainErrors()`), `DefaultResourceLoader` (options: `additionalExtensionPaths`, `extensionFactories` (accepts `InlineExtension {name, factory}`), `eventBus`, `systemPromptOverride`, `skillsOverride`, `promptsOverride`, `agentsFilesOverride`), `createEventBus`, `defineTool`, `getAgentDir`, `resolveCliModel`, `resolveModelScopeWithDiagnostics`, `InMemoryCredentialStore`, mode runners `InteractiveMode`, `runPrintMode`, `runRpcMode`, and tool factories `createCodingTools`, `createReadOnlyTools`, `createReadTool`/`createBashTool`/`createEditTool`/`createWriteTool`/`createGrepTool`/`createFindTool`/`createLsTool`.

### 3.4 Spawning a child pi from an extension

The canonical example is `/home/jwies/khan/pi-mono/packages/coding-agent/examples/extensions/subagent/` (README + `index.ts` 35KB + `agents.ts`). The exact child invocation (`index.ts:294-330`):

```ts
const args = ["--mode", "json", "-p", "--no-session"];
if (agent.model) args.push("--model", agent.model);
if (agent.tools?.length) args.push("--tools", agent.tools.join(","));
// system prompt written to a 0600 temp file, then:
args.push("--append-system-prompt", tmpPromptPath);
args.push(`Task: ${task}`);
const proc = spawn(invocation.command, invocation.args, { cwd, shell: false, stdio: ["ignore","pipe","pipe"] });
```

Self-locating helper (`index.ts:249-263`) resolves `process.argv[1]` under `process.execPath`, falls back to a non-generic `execPath`, then bare `"pi"` on PATH. `pi-subagents` has a more robust version at `src/runs/shared/pi-spawn.ts` that walks up from `import.meta.resolve("@earendil-works/pi-coding-agent")` and honors `PI_SUBAGENT_PI_BINARY`.

Agent definitions are `.md` with YAML frontmatter (`name`, `description`, `tools`, `model`), discovered from `~/.pi/agent/agents/*.md` (user) and `.pi/agents/*.md` (project, opt-in via `agentScope: "project"|"both"` with an interactive confirm). Sample roles: `scout`, `planner`, `reviewer`, `worker`. Workflow presets are prompt templates: `/implement` (scout→planner→worker), `/scout-and-plan`, `/implement-and-review`. Limits: 8 parallel tasks, 4 concurrent, 50 KB model-visible output per task.

**Note:** `~/.pi/agent/subagents` does **not** exist on this machine. The subagent-related dirs that do exist are `~/.pi/agent/extensions/`, `~/.pi/agent/npm/node_modules/pi-subagents/`, and `~/.pi/agent/missions/`.

---

## 4. Packages, Skills, Prompts, Themes

Docs: `.../docs/packages.md`, `.../docs/skills.md`, `.../docs/settings.md`.

### 4.1 Package declaration

`settings.json` `"packages"` accepts strings or filter objects:

```json
{"packages": [
  "npm:@foo/bar@1.0.0",
  "git:github.com/user/repo@v1",
  {"source": "npm:my-package",
   "extensions": ["extensions/*.ts", "!extensions/legacy.ts"],
   "skills": [], "prompts": ["prompts/review.md"], "themes": ["+themes/legacy.json"]}
]}
```

Sources: `npm:` (user → `~/.pi/agent/npm/`, project → `.pi/npm/`), `git:` / `https://` / `ssh://` (user → `~/.pi/agent/git/<host>/<path>`, project → `.pi/git/...`, refs are pinned and not auto-advanced), and absolute/relative local paths (referenced in place, not copied).

Filter semantics: omit a key = load all; `[]` = none; `!pattern` excludes; `+path` force-includes; `-path` force-excludes. Filters narrow the manifest, they cannot widen it.

Manifest in `package.json`:

```json
{"name": "my-package", "keywords": ["pi-package"],
 "pi": {"extensions": ["./extensions"], "skills": ["./skills"],
        "prompts": ["./prompts"], "themes": ["./themes"]}}
```

Without a `pi` manifest, conventional dirs auto-discover: `extensions/` (`.ts`/`.js`), `skills/` (recursive `SKILL.md` + top-level `.md`), `prompts/` (`.md`), `themes/` (`.json`).

Dependencies: `@earendil-works/pi-ai`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox` go in `peerDependencies: "*"` (pi bundles them). Other pi packages must go in both `dependencies` and `bundledDependencies` and be referenced through `node_modules/` paths, because pi loads packages with **separate module roots**.

Install writes to `~/.pi/agent/settings.json` by default; `-l` writes to `.pi/settings.json`. Project packages auto-install on startup **after trust**. `pi -e <source>` installs to a temp dir for one run.

### 4.2 Load order and scope

Settings merge: global `~/.pi/agent/settings.json`, then project `.pi/settings.json` overrides it; nested objects merge key-by-key. Setters modify global by default.

Package dedup (`packages.md:222-229`): if a package appears in both scopes the **project entry wins**, unless the project entry has `autoload: false`, in which case it applies as a delta over the global entry. Identity = npm package name / git URL without ref / resolved absolute path.

Extension discovery: `~/.pi/agent/extensions/*.ts` and `*/index.ts` (global), `.pi/extensions/*.ts` and `*/index.ts` (project, **only after trust**), plus `settings.extensions[]` paths and CLI `-e`.

Resource path resolution: paths in `~/.pi/agent/settings.json` resolve relative to `~/.pi/agent`; paths in `.pi/settings.json` resolve relative to `.pi`.

`pi config` toggles individual resources on/off; `pi config -l` starts in project scope with inherited global resources dimmed.

**On `.pi/extensions/<name>/config.json`:** this is **not** a pi core convention. Nothing in pi-mono reads it. It is a *third-party* convention, and each package picks its own path. Observed on this machine:
- `pi-subagents` reads `~/.pi/agent/extensions/subagent/config.json` (per its `docs/configuration.md:3`), plus settings-level keys under `subagents.*`.
- `pi-permission-system` uses `/home/jwies/.pi/agent/extensions/pi-permission-system/config.json`.
- `pi-permission-auto-review` uses `/home/jwies/.pi/agent/extensions/pi-permission-auto-review/config.json`.
- `pi-web-access` uses `/home/jwies/.pi/agent/extensions/pi-web-access/config.json`.
- The Khan sandbox extension uses `/home/jwies/.pi/agent/sandbox.json` + `<cwd>/.pi/sandbox.json`.

The pi-provided helper is `CONFIG_DIR_NAME` (exported constant) so you build `join(ctx.cwd, CONFIG_DIR_NAME, "my-extension.json")` instead of hardcoding `.pi` (rebranded distributions differ). Gate project-local config reads behind `ctx.isProjectTrusted()`.

### 4.3 Skills

Locations: `~/.pi/agent/skills/`, `~/.agents/skills/`, `.pi/skills/`, `.agents/skills/` (cwd + ancestors up to git root), package `skills/` or `pi.skills`, `settings.skills[]`, CLI `--skill`. Frontmatter: `name` (required), `description` (required — missing description is the one hard failure), `license`, `compatibility`, `metadata`, `allowed-tools` (experimental), `disable-model-invocation`. Registered as `/skill:name` when `enableSkillCommands` is true. Progressive disclosure: only descriptions are always in context; the model `read`s the SKILL.md on demand.

Your `~/.pi/agent/settings.json` already imports Claude Code skills: `"skills": ["~/.claude/plugins/cache/kore-marketplace/self-review/1.0.0/skills"]`.

---

## 5. Tools

### 5.1 Built-ins

`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`. **Defaults enabled: `read`, `bash`, `edit`, `write` only** (`sdk.md:513-517`) — `grep`/`find`/`ls` must be opted into. CLI: `--tools/-t <list>`, `--exclude-tools/-xt <list>`, `--no-builtin-tools/-nbt` (keeps extension tools), `--no-tools/-nt`.

Sources: `src/core/tools/{read,bash,edit,write,grep,find,ls}.ts`. Details types: `ReadToolDetails`, `BashToolDetails`, `GrepToolDetails`, `FindToolDetails`, `LsToolDetails`. `edit` returns both `details.diff` (TUI) and `details.patch` (standard unified patch, for SDK consumers).

### 5.2 Overriding built-ins

Register a tool with the same name (`extensions.md:2065-2096`). Interactive mode warns. Rendering inheritance is **per slot**: omitting `renderCall` or `renderResult` falls back to the built-in renderer, so you can wrap for logging/ACL without reimplementing UI. `promptSnippet`/`promptGuidelines` are **not** inherited. Your override **must match the exact result shape including `details`**.

Alternative to full override: pluggable operations. `createReadTool(cwd, {operations})`, `createBashTool(cwd, {spawnHook, commandPrefix, shellPath, exposeSessionEnvironment})`, etc. Interfaces: `ReadOperations`, `WriteOperations`, `EditOperations`, `BashOperations`, `LsOperations`, `GrepOperations`, `FindOperations`. Plus `createLocalBashOperations()` to reuse pi's local shell backend inside a `user_bash` wrapper.

`createBashTool` injects `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL` into LLM-run bash **before** `spawnHook` (`docs/environment-variables.md`). Not injected into user `!`/`!!`. `PI_CODING_AGENT=true` marks any child process. These give a spawned child a cheap way to know its parent's session identity.

### 5.3 registerTool signature

```ts
pi.registerTool({
  name, label, description,
  promptSnippet?, promptGuidelines?,        // system-prompt injection, active-only
  parameters,                                // TypeBox TSchema
  constrainedSampling?, renderShell?,        // "default" | "self"
  executionMode?,                            // "sequential" | "parallel"
  prepareArguments?(args),                   // runs BEFORE schema validation
  async execute(toolCallId, params, signal, onUpdate, ctx): Promise<AgentToolResult>,
  renderCall?(args, theme, context), renderResult?(result, options, theme, context),
});
```

Returns `{content: (TextContent|ImageContent)[], details?, usage?, terminate?}`. **Errors must be thrown** — returning a value never sets `isError` no matter what you put in it. `usage` lets a tool report nested LLM cost, which pi folds into footer / `/session` / RPC totals (essential for orchestrator cost accounting). `terminate: true` ends the agent loop only if every result in the batch terminates.

Use `StringEnum` from `@earendil-works/pi-ai` for string enums (`Type.Union`/`Type.Literal` breaks Google's API). Use `withFileMutationQueue(absolutePath, fn)` for any file-mutating tool, because tools run in parallel by default and can otherwise lose writes. Truncate output with `truncateHead`/`truncateTail`/`truncateLine`, `DEFAULT_MAX_BYTES` (50KB), `DEFAULT_MAX_LINES` (2000).

`registerTool` works **after startup** too — inside `session_start`, commands, or other handlers — and refreshes immediately without `/reload`.

### 5.4 Per-role tool scoping

Yes, via `pi.setActiveTools(names)` on a live session, and via `--tools` on a spawned child.

`pi.getAllTools()` returns `ToolInfo[]` with `{name, description, parameters, promptGuidelines, sourceInfo}`. `SourceInfo` (`src/core/source-info.ts:6`) is `{path, source, scope: "user"|"project"|"temporary", origin: "package"|"top-level", baseDir?}`. `source` is `"builtin"` for built-ins, `"sdk"` for `customTools`, extension metadata otherwise. **This is your provenance primitive for RBAC** — do not infer ownership from tool names.

Reference implementation of role-scoped tools: `examples/extensions/plan-mode/index.ts:22-25,108-112`:

```ts
const PLAN_MODE_TOOLS = ["read","bash","grep","find","ls","questionnaire"];
const NORMAL_MODE_TOOLS = ["read","bash","edit","write"];
pi.setActiveTools(getPlanModeTools(toolsBeforePlanMode));   // enter
pi.setActiveTools(toolsBeforePlanMode ?? getNormalModeTools(pi.getActiveTools()));  // exit
```

**Dynamic (lazy) tool loading** (`extensions.md:2349-2484`): register everything, keep a small active set, and have a loader tool call `setActiveTools([...current, ...matched])`. Additive changes get native deferred loading on Anthropic Sonnet/Opus/Fable 4.5+ (`defer_loading` + `tool_reference`) and OpenAI gpt-5.4+ (`tool_search_call`/`tool_search_output`), preserving the cached prompt prefix. Non-additive changes (removals, swaps) still work but fall back to resending the full list, invalidating the cache. **Design implication: for role switching, prefer add-only; a role "revoke" costs you the prompt cache.**

---

## 6. Missions

`/home/jwies/.pi/agent/missions/` was created by **`pi-subagents`**. Nothing in pi-mono mentions "missions" — it is entirely a `pi-subagents` concept (`docs/missions.md`).

The single record on this machine, `/home/jwies/.pi/agent/missions/index/9d81fdf2...json`:

```json
{"schemaVersion": 1, "missionId": "f355e24e-2ef7-461c-9213-dbf4902c2dc2",
 "projectRoot": "/home/jwies/khan/actions",
 "recordPath": "/home/jwies/khan/actions/.pi/subagents/missions/f355e24e-....json",
 "title": "You are implementing one PR for the Khan/actions repo. Work ONLY inside the git worktree at /tmp/...",
 "status": "completed", "updatedAt": "2026-08-12T20:37:03.204Z",
 "lastRunId": "d1a1940d-c2eb-42b9-91bd-8ac394b9fdec"}
```

The global dir holds **pointers only**; the authoritative records live at `<project>/.pi/subagents/missions/`. Model (from `docs/missions.md`): Project → Mission (why the work exists + how to recover it) → Run (one execution) → Receipt (PR/CI/deploy link). A workflow creates one enclosing mission by default; children attach to it with a stable workflow key. `mission: false` opts out. Durable workflow state via `await state.get(key)` / `state.set(key, value)` → `<cwd>/.pi/subagents/missions/<id>/state.json`, 256 KiB hard cap, file-locked merge-on-write.

"Goal missions" (`goal: true` + `budget.tokens`) drive continuation: after each idle parent turn, one needs-attention notice naming the next ready action from `state.nextReadyAction`. Reaching the budget sets `budget-exhausted` and stops notices. The extension never launches work by itself.

Actions: `mission.create/list/show/update/resolve-decision/attach-run/close`. Config: `missions.{enabled, directory, globalIndex, globalIndexDir, retainTerminal}`.

Also durable schedules at `.pi/subagents/schedules/<id>/`: `schedule.create` (`at: "+30m"` or `every: "6h"`), `.list/.show/.history/.pause/.resume/.run/.run-due/.delete`. `overlap` fixed to `skip`; `catchUp` is `latest|none`. `schedule.run-due` lets an external launcher trigger due work without making the extension a daemon.

---

## 7. Model / Provider Config

Docs: `.../docs/models.md`, `.../docs/providers.md`, `.../docs/custom-provider.md`.

`~/.pi/agent/models.json`:

```json
{"providers": {"ollama": {"baseUrl": "http://localhost:11434/v1",
  "api": "openai-completions", "apiKey": "ollama",
  "compat": {"supportsDeveloperRole": false, "supportsReasoningEffort": false},
  "models": [{"id": "llama3.1:8b"}]}}}
```

APIs: `openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`. Provider fields: `baseUrl`, `api`, `apiKey`, `oauth`, `headers`, `authHeader`, `models`, `modelOverrides`, `compat`. `apiKey`/`headers` support `!command` (executed at request time, no built-in TTL), `$ENV`/`${ENV}` interpolation, `$$`/`$!` escapes, and literals. File reloads on every `/model` open.

Auth precedence (`ModelRuntime`): runtime overrides (`setRuntimeApiKey`) → `auth.json` → env vars → fallback resolver.

**Can an extension force a model per subagent?** Yes, three ways:

1. **`pi.setModel(model)`** on the current session. `ctx.modelRegistry.find(provider, id)` to look it up; returns `false` if no API key. Pair with `pi.setThinkingLevel(level)`.
2. **`--model provider/id:thinking`** on a spawned child process. This is what both the bundled subagent example and `pi-subagents` do, and it is the clean per-role answer.
3. **`pi.registerProvider(name, config)`** to route a role through a proxy/gateway, including `refreshModels` for dynamic catalogs and `oauth` for `/login`. Takes effect immediately when called post-load; queued when called in the factory. `pi.unregisterProvider(name)` restores overridden built-ins.

Session-level scoping: `ctx.scopedModels` is the read-only `{model, thinkingLevel?}[]` resolved from `--models` / `enabledModels` (minimatch on `provider/modelId` or bare `modelId`, e.g. `anthropic/*:high`). Empty means unrestricted.

`pi-subagents` layers a full policy on top (`docs/models.md`): precedence per-run → agent frontmatter `model` → `agentOverrides.<name>.model` → `subagents.defaultModel` → parent session model; plus `fallbackModels` (triggers on quota/auth/timeout/overload, **not** ordinary task failures), `subagents.defaultThinking`, `subagents.disableThinking`, fuzzy model matching, and `subagents.modelScope: {enforce, strict, allow: ["anthropic/*", ...]}` for budget/compliance enforcement.

Your current settings: `defaultProvider: "anthropic"`, `defaultModel: "claude-fable-5"`, `defaultThinkingLevel: "high"`.

---

## 8. pi-subagents: the prior art you should evaluate first

`/home/jwies/.pi/agent/npm/node_modules/pi-subagents` — v0.47.1, ~200 TypeScript source files, 9 doc files. It is not a toy; it implements roughly the entire feature list in your brief.

| Your requirement | What pi-subagents already has | Where |
|---|---|---|
| Role-specific subagents | `.md` + YAML frontmatter agents; builtins `scout`, `researcher`, `worker`, `reviewer`, `oracle`, `delegate`; 4 discovery scopes with priority; `eject`/`disable`/`enable`/`reset` | `docs/agents.md` |
| Sandboxing | git worktree isolation (`worktree: true`, setup hook w/ `syntheticPaths`), `subagentOnlyExtensions`, strict `tools` allowlist, `maxSubagentDepth` recursion guard | `docs/workflows.md`, `src/runs/shared/worktree.ts` |
| Review agents | `reviewer` + `oracle` builtins; `/parallel-review`, `/review-loop`, `/parallel-cleanup` prompt templates; adversarial **watchdog** at `agent_end` with LSP diagnostics and auto-follow | `docs/watchdog.md`, `prompts/` |
| Contract validation | **acceptance gates**: levels `auto/none/attested/checked/verified`; `evidenceStatus` `claimed→attested→checked→verified→review-required→reviewed→rejected`; fenced `acceptance-report` JSON block; host-run `verify` commands memoized per workspace state; `gate: "npm test"` shorthand | `docs/tool-reference.md:251-317` |
| Agent-to-agent comms | child `contact_supervisor({reason: "need_decision"\|"interview_request"\|"progress_update"})` → parent `subagent_supervisor({action: "reply"\|"pending"})`, scoped to the exact spawning session id; optional `pi-intercom` fallback | `docs/workflows.md:91-117` |
| Session resume | `action: "resume"` revives from the stored `.jsonl` with an **exclusive cross-process session lease**; retained children (`children.list`, last 10); in-script `runs.run(key, {resume: runId, task})` | `docs/tool-reference.md:87-105,218-226` |
| RBAC-ish | **capability ceilings** (below), native child tool permissions `allow/ask/deny` with a watchdog LLM arbiter, `authorityPolicy` action map (`auto`/`confirm`/`forbid`), `modelScope`, `maxSubagentSpawnsPerSession` with explicit user grants | `docs/extension-api.md:168-200`, `docs/watchdog.md:124-177` |
| Orchestration | `workflowScript` — sandboxed JS with `runs.run(key, opts)`, `runs.all([...])`, `state.get/set`, `prompts.render("project:name", vars)` | `docs/workflows.md:36-67` |
| Observability | FleetView TUI widget, `/subagents-fleet` inspector, `status.json` + `events.jsonl` + `output-<n>.log` per run, process-terminal proof, completion batching | `docs/observability.md` |
| Budgets | `turnBudget {maxTurns, graceTurns}`, `toolBudget {soft, hard, block}`, `usageBudget {tokens, costUsd}`, `timeoutMs` | `docs/tool-reference.md:46-63` |

### Its extension seams (this is what you would build on)

**In-process RPC** over `pi.events` — `subagents:rpc:v1:ready` / `:request` / `:reply:<requestId>`; methods `ping`, `status`, `spawn`, `steer`, `interrupt`, `stop`, `resume`:

```ts
const requestId = crypto.randomUUID();
pi.events.on(`subagents:rpc:v1:reply:${requestId}`, (reply) => { /* {success, data|error} */ });
pi.events.emit("subagents:rpc:v1:request", {
  version: 1, requestId, method: "spawn",
  params: { workflowScript: `return runs.run("main", {agent:"reviewer", task:"Review the diff"})`,
            context: "fresh" }
});
```

**Capability ceilings** — session-scoped, out-of-band, not model-visible:

```ts
import { registerSubagentCapabilityCeiling } from "pi-subagents/capability-ceiling";
const restriction = registerSubagentCapabilityCeiling({
  sessionId: ctx.sessionManager.getSessionId(),
  source: "plan-mode",
  ceiling: { allowedAgents: ["plan-scout","plan-reviewer"],
             allowedTools: ["read","grep","find","ls"], denyExtensions: true },
});
// restriction.update(...) / restriction.dispose()
```

Multiple registrations **intersect** `allowedTools`/`allowedAgents` and **OR** `denyExtensions`. Empty list = nothing allowed; omitted = unrestricted. The snapshot propagates monotonically to nested and async children and is retained across recovery. Denied agents stay visible in a non-executable section rather than silently disappearing.

Other seams: `pi-subagents/preflight` (`resolveSubagentLaunchContract` — side-effect-free launch resolution with a `launchContractDigest`), `pi-subagents/delegation` (structured foreground leaf delegation keyed by `ownerRunId`+`nodeId`, with JSON-schema structured output), `pi-subagents/background-work` (`registerBackgroundWorkProvider` so your jobs show up in `subagent_wait`, shared via `Symbol.for("pi-subagents.background-work.v1")`), `pi-subagents/project-panes`, `pi-subagents/control-channel`, `pi-subagents/intercom-bridge`, `pi-subagents/external-runs`, `pi-subagents/pi-args`, `pi-subagents/shared-types`.

Cross-process events a cooperating child can emit: `subagent:acknowledge-extension` (`{id}`, opaque, ≤128 chars, charset `[A-Za-z0-9._:@+-]`).

---

## 9. Gaps and limits

Things pi core does **not** provide that a multi-agent framework must build (or inherit from `pi-subagents`).

**Agent-to-agent messaging**
- `pi.events` is a single-process `EventEmitter` with no channel namespacing, no wildcards, no typing, no ack, no persistence, no replay. `on()` returns an unsubscribe; that is the entire API.
- Explicitly stated in `pi-subagents/docs/extension-api.md:57`: *"`pi.events` is in-process only. It does not reach separate Pi processes or child subagents."*
- Since every subagent is a separate OS process, **all** cross-agent comms must go through files, sockets, or a broker you build. pi-subagents' answer is per-run artifact directories (`status.json`, `events.jsonl`) plus a native supervisor channel scoped by parent session id.

**RBAC / authorization**
- Zero native concept of roles, principals, permissions, or policy. `docs/security.md` is explicit: *"Pi does not include a built-in sandbox... Extensions are TypeScript modules that run with the same permissions."*
- Project trust (`~/.pi/agent/trust.json`, `defaultProjectTrust`) is an **input-loading guard only** — it decides whether `.pi/` resources load, and does nothing after the session starts.
- The only enforcement points you get are: `tool_call` returning `{block: true}`, `setActiveTools`, `--tools`/`--no-tools` on children, and `excludeTools`. All same-process policy, all bypassable by any other loaded extension.
- No signing, no integrity verification, and no capability attenuation for extensions. Any extension can call `pi.setActiveTools` to re-grant what yours revoked; load order is your only lever.
- Third parties fill this: `pi-permission-system` (`~/.pi/agent/extensions/pi-permission-system/config.json` — glob rules over tool + path + mcp with `allow`/`ask`/`deny`, an `authorizerChain`, and a review log), the pi-subagents native child gate, and pi-subagents capability ceilings.

**Sandboxing**
- No OS isolation. Both approaches are extension-level: route tool *operations* into a boundary, or run the whole process inside one (`docs/containerization.md`: Gondolin micro-VM, plain Docker, NVIDIA OpenShell).
- Reference implementations: `examples/extensions/sandbox/` (`@anthropic-ai/sandbox-runtime` 0.0.26 → `sandbox-exec` on macOS, bubblewrap on Linux) and `examples/extensions/gondolin/`.
- Your Khan `sandbox.ts` (42KB, `/home/jwies/.pi/agent/git/github.com/Khan/agent-settings/pi/extensions/sandbox/sandbox.ts`) already does this pattern well: `createBashToolDefinition` + `sandboxedBashOperations()`, `pi.on("user_bash")`, `pi.registerFlag("no-sandbox")`, `/mode` + `/sandbox` commands, `pi.events.emit("khan-sandbox:mode", ...)`, and coordination with the permission system via `pi.events.on("permissions:ready")`. Config at `~/.pi/agent/sandbox.json` with `failClosed: true`, domain allowlists, `filesystem.allowWrite` / `denyRead`.
- Critically: **extensions run wherever the pi process runs**. Host pi + tool-routing extension means your *other* extension tools still execute on the host.

**Session / orchestration**
- No parent-child session graph. `SessionHeader.parentSession` is a single string; there is no children index, no query-by-parent, no run registry. Reconstructing a fleet means scanning `SessionManager.listAll()` and following `parentSessionPath` yourself.
- No session locking or leasing. Two processes opening the same `.jsonl` will corrupt it. pi-subagents had to build an exclusive cross-process lease for `resume` (`docs/tool-reference.md:224`).
- Session control (`newSession`/`fork`/`switchSession`/`navigateTree`/`reload`) is **only** on `ExtensionCommandContext` — unavailable from tools and event handlers, because it deadlocks. Orchestrator tools must bounce through `pi.sendUserMessage("/cmd", {deliverAs: "followUp"})`.
- After session replacement, all captured `pi`/`ctx`/`sessionManager` references are stale and **throw**. Only plain serializable data survives into `withSession`.
- No cross-session state store. `pi.appendEntry` is per-session; `SettingsManager` is config, not runtime state.

**Tools and contracts**
- No native schema validation of tool *outputs*. `parameters` (TypeBox) validates inputs only; `content`/`details` are unvalidated. Contract validation between agents must be built (pi-subagents does it with a fenced `acceptance-report` JSON block plus a canonicalizing parser).
- No structured-output mode. The pattern is a terminal tool returning `terminate: true` (`examples/extensions/structured-output.ts`).
- Errors must be **thrown**, never returned — a silent footgun for tools that try to return `{isError: true}`.
- Tools run in parallel by default: no shared-state safety, no automatic file locking (`withFileMutationQueue` is opt-in), no ordering guarantee for `tool_call` vs sibling results.
- No per-tool rate limiting, quota, or timeout. `signal` is passed but honoring it is the tool's job.

**Observability and cost**
- No native run registry, no structured audit log, no tracing/spans. `extension_error` is emitted in RPC/JSON mode; that is the extent of it.
- Cost aggregation only works if every nested-LLM tool voluntarily returns `usage`. Nothing enforces this, so a subagent that forgets it is invisible in `/session` totals.
- No cross-session cost or token budgeting.

**MCP**
- Not built in. `docs/usage.md:303` states pi *"intentionally does not include built-in MCP, sub-agents, permission popups, plan mode, to-dos, or background bash."* You have `pi-mcp-adapter` installed; pi-subagents' `mcp:` frontmatter entries depend on it, and it caches tool metadata at startup (restart required after adding a server).

**Prompt-cache economics (easy to miss)**
- Non-additive `setActiveTools` changes and any activation of a tool carrying `promptSnippet`/`promptGuidelines` **rebuild the system prompt and invalidate the provider prefix cache** (`extensions.md:2376-2382`). A framework that swaps tool sets per role on every turn will quietly pay full input-token price. Design for add-only activation, and keep lazily-loaded tools free of active-only prompt metadata.

---

## 10. Files worth reading first

Core docs (all under `/home/jwies/khan/pi-mono/packages/coding-agent/docs/`): `extensions.md` (3006), `rpc.md` (1578), `sdk.md` (1205), `session-format.md` (438), `compaction.md` (401), `settings.md` (322), `packages.md` (228), `skills.md` (231), `sessions.md` (145), `containerization.md` (111), `security.md` (59), `json.md` (91), `environment-variables.md` (88).

Core source: `/home/jwies/khan/pi-mono/packages/coding-agent/src/core/extensions/types.ts` (the definitive API), `.../src/core/session-manager.ts`, `.../src/core/event-bus.ts`, `.../src/core/source-info.ts`, `.../src/core/agent-session.ts`, `.../src/core/tools/`.

Reference implementations: `.../examples/extensions/subagent/` (spawn + agent discovery), `.../examples/extensions/plan-mode/` (role tool scoping), `.../examples/extensions/sandbox/`, `.../examples/extensions/tool-override.ts`, `.../examples/extensions/event-bus.ts`, `.../examples/sdk/`.

Installed prior art: `/home/jwies/.pi/agent/npm/node_modules/pi-subagents/docs/{extension-api,agents,workflows,watchdog,tool-reference,missions,models,observability,configuration}.md`; `/home/jwies/.pi/agent/git/github.com/Khan/agent-settings/pi/extensions/sandbox/sandbox.ts`; `/home/jwies/.pi/agent/extensions/pi-permission-system/config.json`.
