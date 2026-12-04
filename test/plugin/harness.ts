// The plugin-layer harness: pi in memory with ikeda loaded and pi-ai's faux provider scripting the model. Every host
// effect ikeda uses comes from a temp home and state directory, and the environment is the test's own object, so no
// test reads the developer's policy, state, or variables.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	type ExtensionUIContext,
	type ExtensionUIDialogOptions,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { IkedaDeps, SandboxRequest } from "../../src/pi/deps.ts";
import {
	exists,
	findOnPath,
	isExecutable,
	nodeAuditFs,
	nodeReadyFs,
	readProjectMcpConfig,
	readText,
	userMcpConfigText,
} from "../../src/pi/deps.ts";
import { installIkeda, type Runtime } from "../../src/pi/extension.ts";
import type { SandboxSession } from "../../src/sandbox/session.ts";
import type { TreeClient } from "../../src/state/tree.ts";
import { repoRoot } from "../unit/cli.ts";

/** The handshake value a harness child records, unless the test gives another. */
export const CHILD_HANDSHAKE = "harness-child-handshake-0123456789abcdef";
/** The tree token a harness child gets. */
export const CHILD_TREE_TOKEN = "harness-child-tree-token-0123456789abcdef";

export const PINNED = JSON.parse(readFileSync(join(repoRoot, "pins.json"), "utf8"))[
	"@earendil-works/pi-coding-agent"
] as string;

/** What ikeda showed through pi's UI context. */
export interface UiRecord {
	statuses: Map<string, string | undefined>;
	notices: string[];
	prompts: string[];
	/** The options each `confirm` and `select` was opened with, in order. */
	dialogOptions: Array<ExtensionUIDialogOptions | undefined>;
}

/** UI methods pi's runner may call. Each does nothing, except the recorders set in recordingUi. */
const UI_METHODS = [
	"select",
	"confirm",
	"input",
	"notify",
	"onTerminalInput",
	"setStatus",
	"setWorkingMessage",
	"setWorkingVisible",
	"setWorkingIndicator",
	"setHiddenThinkingLabel",
	"setWidget",
	"setFooter",
	"setHeader",
	"setTitle",
	"custom",
	"pasteToEditor",
	"setEditorText",
	"getEditorText",
	"editor",
	"addAutocompleteProvider",
	"setEditorComponent",
	"getEditorComponent",
	"getAllThemes",
	"getTheme",
	"setTheme",
	"getToolsExpanded",
	"setToolsExpanded",
];

/**
 * A UI context that records statuses and notices and does nothing else. It is a plain object because pi's runner
 * copies the context with object spread.
 */
function recordingUi(record: UiRecord, inputs: string[], confirms: Confirm[], selects: string[]): ExtensionUIContext {
	const ui: Record<string, unknown> = Object.fromEntries(UI_METHODS.map((name) => [name, () => undefined]));
	ui.setStatus = (key: string, text: string | undefined) => record.statuses.set(key, text);
	ui.notify = (message: string) => record.notices.push(message);
	ui.input = async (title: string) => {
		record.prompts.push(title);
		return inputs.shift();
	};
	ui.confirm = async (title: string, message: string, opts?: ExtensionUIDialogOptions) => {
		record.prompts.push(`${title}\n${message}`);
		record.dialogOptions.push(opts);
		const answer = confirms.shift() ?? false;
		return typeof answer === "function" ? answer() : answer;
	};
	ui.select = async (title: string, options: string[], opts?: ExtensionUIDialogOptions) => {
		record.prompts.push(`${title}\n${options.join("\n")}`);
		record.dialogOptions.push(opts);
		return selects.shift();
	};
	ui.getEditorText = () => "";
	return ui as unknown as ExtensionUIContext;
}

export interface HarnessOptions {
	/** The running pi's version as ikeda sees it. Default: the pin. */
	piVersion?: string;
	/**
	 * pi's environment as ikeda sees it. Default: a plain PATH (with Homebrew's bin directories on macos), HOME, and
	 * TMPDIR (the temp root).
	 */
	env?: Record<string, string | undefined>;
	/**
	 * Makes ikeda a child of a session tree (P8): pi's environment gets the child names (`startup/child.ts`), and the
	 * root's tree service is `treeClient`. The tree socket the environment names is a real socket in a mode 0700
	 * directory under the temp root, which is the harness's `piTmpRoot`, as a root's is under the launcher's temp root.
	 * `handshake` defaults to `CHILD_HANDSHAKE` and the depth to 1. `env` lays other child names over those (`undefined`
	 * removes one).
	 */
	child?: {
		treeClient: TreeClient;
		handshake?: string;
		env?: Record<string, string | undefined>;
	};
	/** This process's canary digest for a policy (`IkedaDeps.canaryDigest`). Default: none. */
	canaryDigest?: IkedaDeps["canaryDigest"];
	/** A child's heartbeat timing (`IkedaDeps.childHeartbeat`). */
	childHeartbeat?: IkedaDeps["childHeartbeat"];
	/** Files written under the temp home, by path relative to it (for example `.config/ikeda/policy.jsonc`). */
	homeFiles?: Record<string, string>;
	/** Symlinks created under the temp home, by path relative to it, pointing at the given target. */
	homeLinks?: Record<string, string>;
	/** Files written under the temp project directory, a git repository root (it holds `.git`, made when absent). */
	projectFiles?: Record<string, string>;
	/** The launch directory, relative to the project directory. Default: the project directory. */
	launchDir?: string;
	/** The model's scripted replies. */
	responses?: FauxResponseStep[];
	/** An existing home directory to use instead of a fresh one (a fake home). Not removed by dispose. */
	home?: string;
	/** An existing project directory to use instead of a fresh one. Not removed by dispose. */
	project?: string;
	/**
	 * Where the temp root is made. Default: the temp directory, or `/private/tmp` on macos, whose per-user temp directory
	 * is long enough to push srt's sockets and the tree socket under the root past the 103-byte unix socket limit.
	 */
	base?: string;
	/** Builds the sandbox. Without one the session closes with "sandbox not built". */
	sandbox?: (request: SandboxRequest, where: SandboxWhere) => SandboxSession;
	/** Active tools. Default: bash. */
	tools?: string[];
	/** Answers for `ctx.ui.input`, in order. */
	inputs?: string[];
	/**
	 * Answers for `ctx.ui.confirm`, in order. A function runs while the dialog is open and gives the answer. A confirm
	 * past the last answer is refused.
	 */
	confirms?: Confirm[];
	/** Answers for `ctx.ui.select`, in order. A select past the last answer is dismissed (undefined). */
	selects?: string[];
	/** The judge's model call (`IkedaDeps.judgeModel`), so no live model is called. */
	judgeModel?: IkedaDeps["judgeModel"];
	/** ikeda's clock. Default: `Date.now`. */
	now?: () => number;
	/** Binds no UI context, so `ctx.hasUI` is false, as in print and rpc mode without a UI. */
	noUi?: boolean;
	/** Other extensions, loaded ahead of ikeda as top-level extensions load ahead of a package. */
	extensions?: ExtensionFactory[];
	/**
	 * Built-in extensions by name, whose tools pi records as from `builtin:<name>`, standing in for pi's own (an MCP
	 * extension's `builtin:mcp`, say).
	 */
	builtins?: Record<string, ExtensionFactory>;
	/** The egress gate's host resolver (`IkedaDeps.lookupHost`). Default: every name fails with ENOTFOUND, offline. */
	lookupHost?: IkedaDeps["lookupHost"];
	/** This host's own addresses as the egress gate sees them (`IkedaDeps.hostIps`). Default: none. */
	hostIps?: IkedaDeps["hostIps"];
	/** The user's pi MCP config text (`IkedaDeps.userMcpConfig`). Default: `mcp.json` in the harness's agent dir. */
	userMcpConfig?: IkedaDeps["userMcpConfig"];
	/** What the `subagent` tool spawns children with (`IkedaDeps.subagentSpawn`). Default: none, the real launcher. */
	subagentSpawn?: IkedaDeps["subagentSpawn"];
	/** The `subagent` tool's shorter timings (`IkedaDeps.subagentTimings`). */
	subagentTimings?: IkedaDeps["subagentTimings"];
}

/** A resolver that answers no name, so no test reaches the host's resolver. */
const offlineLookup: IkedaDeps["lookupHost"] = async (host) => {
	throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
};

/** One answer to `ctx.ui.confirm`: the answer, or a function run while the dialog is open that gives it. */
export type Confirm = boolean | (() => boolean | Promise<boolean>);

/** Where the harness put things, for a sandbox factory. */
export interface SandboxWhere {
	home: string;
	cwd: string;
	stateDir: string;
	agentDir: string;
	env: Record<string, string | undefined>;
}

export interface Harness {
	session: AgentSession;
	runtime: Runtime;
	deps: IkedaDeps;
	ui: UiRecord;
	home: string;
	cwd: string;
	stateDir: string;
	/** Replaces the model's scripted replies. */
	setResponses(responses: FauxResponseStep[]): void;
	/** How many requests reached the model so far. */
	modelCalls(): number;
	/** The runtime of the extension's latest load (it changes on /reload). */
	currentRuntime(): Runtime;
	dispose(): Promise<void>;
}

function writeTree(root: string, files: Record<string, string>): void {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), text);
	}
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
	const root = mkdtempSync(
		join(options.base ?? (process.platform === "darwin" ? "/private/tmp" : tmpdir()), "ikeda-plugin-"),
	);
	const home = options.home ?? join(root, "home");
	const project = options.project ?? join(root, "project");
	const cwd = join(project, options.launchDir ?? "");
	const agentDir = join(root, "agent");
	const stateDir = join(home, ".local/state/ikeda");
	// A linked worktree's `.git` is a file, which stays.
	for (const dir of [home, join(project, ".git"), cwd, agentDir])
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeTree(home, options.homeFiles ?? {});
	for (const [path, target] of Object.entries(options.homeLinks ?? {})) {
		mkdirSync(join(home, path, ".."), { recursive: true });
		symlinkSync(target, join(home, path));
	}
	writeTree(project, options.projectFiles ?? {});

	// Homebrew puts rg and fd under /opt/homebrew/bin (arm64) or /usr/local/bin (intel), outside a plain PATH.
	const plainPath = process.platform === "darwin" ? "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin" : "/usr/bin:/bin";
	const env = options.env ?? { PATH: plainPath, HOME: home, TMPDIR: root };
	const child = options.child;
	let treeSocketServer: Server | undefined;
	if (child) {
		const socketDir = join(root, "pi.c", "ikeda-tree-c");
		mkdirSync(socketDir, { recursive: true, mode: 0o700 });
		const socketPath = join(socketDir, "tree.sock");
		const server = createServer((socket) => socket.destroy());
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, () => resolve());
		});
		treeSocketServer = server;
		Object.assign(env, {
			IKEDA_CHILD_HANDSHAKE: child.handshake ?? CHILD_HANDSHAKE,
			IKEDA_TREE_SOCKET: socketPath,
			IKEDA_TREE_TOKEN: CHILD_TREE_TOKEN,
			IKEDA_CHILD_DEPTH: "1",
		});
		for (const [name, value] of Object.entries(child.env ?? {}))
			if (value === undefined) delete env[name];
			else env[name] = value;
	}
	const sandbox = options.sandbox;
	const deps: IkedaDeps = {
		piVersion: options.piVersion ?? PINNED,
		pinsJson: () => readFileSync(join(repoRoot, "pins.json"), "utf8"),
		env,
		home,
		cwd,
		pid: process.pid,
		platform: process.platform,
		piTmpRoot: root,
		stateDir,
		readText,
		exists,
		readyFs: nodeReadyFs,
		auditFs: nodeAuditFs,
		now: options.now ?? Date.now,
		launcherPath: join(repoRoot, "launcher/ikeda-pi.sh"),
		// pi names an unnamed inline extension by its place in the list, from 1.
		extensionPath: `<inline:${(options.extensions?.length ?? 0) + 1}>`,
		findOnPath: (name) => findOnPath(name, "/usr/bin:/bin"),
		isExecutable,
		lookupHost: options.lookupHost ?? offlineLookup,
		hostIps: options.hostIps ?? (() => []),
		userMcpConfig: options.userMcpConfig ?? (() => userMcpConfigText(agentDir)),
		projectMcpConfig: readProjectMcpConfig,
		...(options.judgeModel ? { judgeModel: options.judgeModel } : {}),
		...(child ? { treeClient: () => child.treeClient } : {}),
		...(options.canaryDigest ? { canaryDigest: options.canaryDigest } : {}),
		...(options.childHeartbeat ? { childHeartbeat: options.childHeartbeat } : {}),
		...(options.subagentSpawn ? { subagentSpawn: options.subagentSpawn } : {}),
		...(options.subagentTimings ? { subagentTimings: options.subagentTimings } : {}),
		...(sandbox
			? { sandbox: (request: SandboxRequest) => sandbox(request, { home, cwd, stateDir, agentDir, env }) }
			: {}),
	};

	const faux = fauxProvider();
	faux.setResponses(options.responses ?? []);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);

	let runtime: Runtime | undefined;
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [
			...Object.entries(options.builtins ?? {}).map(([name, factory]) => ({ name, factory, builtin: true })),
			...(options.extensions ?? []),
			(pi) => {
				runtime = installIkeda(pi, deps);
			},
		],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();

	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model: faux.getModel(),
		thinkingLevel: "off",
		modelRuntime,
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(cwd),
		tools: options.tools ?? ["bash"],
	});
	const ui: UiRecord = { statuses: new Map(), notices: [], prompts: [], dialogOptions: [] };
	await session.bindExtensions(
		options.noUi
			? {}
			: {
					uiContext: recordingUi(
						ui,
						[...(options.inputs ?? [])],
						[...(options.confirms ?? [])],
						[...(options.selects ?? [])],
					),
				},
	);
	if (!runtime) throw new Error("ikeda did not load");
	await runtime.ready;

	return {
		session,
		runtime,
		deps,
		ui,
		home,
		cwd,
		stateDir,
		setResponses: (responses) => faux.setResponses(responses),
		modelCalls: () => faux.state.callCount,
		currentRuntime: () => runtime as Runtime,
		async dispose() {
			await runtime?.shutdown();
			session.dispose();
			await new Promise<void>((resolve) => (treeSocketServer ? treeSocketServer.close(() => resolve()) : resolve()));
			rmSync(root, { recursive: true, force: true });
		},
	};
}

/** The text of every tool result in the session, in order. */
export function toolResults(session: AgentSession): { isError: boolean; text: string }[] {
	return session.messages.flatMap((message) =>
		message.role === "toolResult"
			? [
					{
						isError: message.isError,
						text: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
					},
				]
			: [],
	);
}
