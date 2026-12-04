// A pi extension for `test/rpc/typed-text.test.ts`: ikeda's own wiring (`installIkeda` with the host's deps and, in
// place of the sandbox, only a session tree, whose start reports a problem, so the session closes and every tool call
// is blocked) plus two observers that append
// JSON lines to the file named by `IKEDA_TEST_TYPED_LOG`. After ikeda's `input` handler: the typed text ikeda holds.
// Before ikeda's `tool_call` handler: the judge's prompt for that call as ikeda would build it, so the test reads the
// trusted and untrusted sections exactly as the judge would. The tree is real: ikeda counts the human's typed text only
// once the tree committed it.
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, VERSION } from "@earendil-works/pi-coding-agent";
import { buildJudgePrompt } from "../../src/judge/prompt.ts";
import { hostDeps } from "../../src/pi/deps.ts";
import { installIkeda, type Runtime } from "../../src/pi/extension.ts";
import { nodeStateFs } from "../../src/state/files.ts";
import { LocalTree } from "../../src/state/remote-tree.ts";
import { TreeService } from "../../src/state/tree.ts";

export default function typedTextProbe(pi: ExtensionAPI): void {
	const log = process.env.IKEDA_TEST_TYPED_LOG;
	const write = (entry: Record<string, unknown>) => {
		if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`);
	};
	let runtime: Runtime | undefined;
	pi.on("tool_call", async (event) => {
		const input = runtime?.judgeInput({ tool: event.toolName });
		write({
			event: "tool_call",
			tool: event.toolName,
			typed: input?.authority.typed ?? null,
			prompt: input ? buildJudgePrompt(input).userMessage : null,
		});
		return undefined;
	});
	const { sandbox: _sandbox, signals: _signals, ...deps } = hostDeps(VERSION);
	const stateDir = join(deps.home, ".ikeda-probe-state");
	const tree = new TreeService({
		stateDir,
		socketParent: stateDir,
		sessionId: "probe",
		fs: nodeStateFs,
		alive: () => true,
		platform: process.platform,
	});
	nodeStateFs.mkdir(join(stateDir, "sessions"), 0o700);
	const idle = async () => undefined;
	// Only what ikeda's wiring touches on a session whose sandbox start reported a problem.
	const sandbox = () =>
		({
			tree,
			sharedTree: new LocalTree(tree),
			treeReadPrivate: () => tree.snapshot().privateData,
			start: async () => ["the typed-text probe builds only the session tree"],
			runner: { close: () => undefined, drain: idle },
			files: { close: idle },
			index: { stop: () => undefined, rebuildForTurn: () => undefined },
			scan: { cancelPendingWalks: () => undefined, stop: idle },
			stopProcesses: idle,
			closeChannels: idle,
			stop: async () => ({ moved: [], left: [] }),
		}) as never;
	runtime = installIkeda(pi, { ...deps, sandbox, extensionPath: fileURLToPath(import.meta.url) });
	pi.on("input", async (event) => {
		write({
			event: "input",
			source: event.source,
			text: event.text,
			typed: runtime?.judgeInput({ tool: "probe" }).authority.typed ?? null,
		});
		return undefined;
	});
}
