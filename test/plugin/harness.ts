// The plugin-layer harness: pi in memory with ikeda loaded and pi-ai's faux provider scripting the model. Every host
// effect ikeda uses comes from a temp home and state directory, and the environment is the test's own object, so no
// test reads the developer's policy, state, or variables.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionUIContext,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { IkedaDeps } from "../../src/pi/deps.ts";
import { exists, findOnPath, isExecutable, nodeAuditFs, nodeReadyFs, readText } from "../../src/pi/deps.ts";
import { installIkeda, type Runtime } from "../../src/pi/extension.ts";
import { repoRoot } from "../unit/cli.ts";

export const PINNED = JSON.parse(readFileSync(join(repoRoot, "pins.json"), "utf8"))[
	"@earendil-works/pi-coding-agent"
] as string;

/** What ikeda showed through pi's UI context. */
export interface UiRecord {
	statuses: Map<string, string | undefined>;
	notices: string[];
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
function recordingUi(record: UiRecord): ExtensionUIContext {
	const ui: Record<string, unknown> = Object.fromEntries(UI_METHODS.map((name) => [name, () => undefined]));
	ui.setStatus = (key: string, text: string | undefined) => record.statuses.set(key, text);
	ui.notify = (message: string) => record.notices.push(message);
	ui.getEditorText = () => "";
	return ui as unknown as ExtensionUIContext;
}

export interface HarnessOptions {
	/** The running pi's version as ikeda sees it. Default: the pin. */
	piVersion?: string;
	/** pi's environment as ikeda sees it. Default: a plain PATH and HOME. */
	env?: Record<string, string | undefined>;
	/** Files written under the temp home, by path relative to it (for example `.config/ikeda/policy.jsonc`). */
	homeFiles?: Record<string, string>;
	/** Symlinks created under the temp home, by path relative to it, pointing at the given target. */
	homeLinks?: Record<string, string>;
	/** Files written under the temp project directory, a git repository root (it holds `.git`). */
	projectFiles?: Record<string, string>;
	/** The launch directory, relative to the project directory. Default: the project directory. */
	launchDir?: string;
	/** The model's scripted replies. */
	responses?: FauxResponseStep[];
}

export interface Harness {
	session: AgentSession;
	runtime: Runtime;
	deps: IkedaDeps;
	ui: UiRecord;
	home: string;
	cwd: string;
	stateDir: string;
	dispose(): void;
}

function writeTree(root: string, files: Record<string, string>): void {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), text);
	}
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
	const root = mkdtempSync(join(tmpdir(), "ikeda-plugin-"));
	const home = join(root, "home");
	const project = join(root, "project");
	const cwd = join(project, options.launchDir ?? "");
	const agentDir = join(root, "agent");
	const stateDir = join(home, ".local/state/ikeda");
	for (const dir of [home, join(project, ".git"), cwd, agentDir]) mkdirSync(dir, { recursive: true });
	writeTree(home, options.homeFiles ?? {});
	for (const [path, target] of Object.entries(options.homeLinks ?? {})) {
		mkdirSync(join(home, path, ".."), { recursive: true });
		symlinkSync(target, join(home, path));
	}
	writeTree(project, options.projectFiles ?? {});

	const deps: IkedaDeps = {
		piVersion: options.piVersion ?? PINNED,
		pinsJson: () => readFileSync(join(repoRoot, "pins.json"), "utf8"),
		env: options.env ?? { PATH: "/usr/bin:/bin", HOME: home },
		home,
		cwd,
		pid: process.pid,
		platform: process.platform,
		stateDir,
		readText,
		exists,
		readyFs: nodeReadyFs,
		auditFs: nodeAuditFs,
		now: Date.now,
		launcherPath: join(repoRoot, "launcher/ikeda-pi.sh"),
		findOnPath: (name) => findOnPath(name, "/usr/bin:/bin"),
		isExecutable,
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
		tools: ["bash"],
	});
	const ui: UiRecord = { statuses: new Map(), notices: [] };
	await session.bindExtensions({ uiContext: recordingUi(ui) });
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
		dispose() {
			session.dispose();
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
