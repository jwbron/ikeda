// A pi extension for `test/rpc/child-handshake.test.ts`: ikeda's own wiring (`installIkeda` with the host's deps) in
// place of the sandbox only a session tree and a start that reports no problem, so a child that reaches its root starts
// active and sends its task to the model, and one that does not closes. The launcher's temp root, under which a child
// requires its root's tree socket, is `IKEDA_TEST_PI_TMP_ROOT` when set, so the test's root can listen in a temp
// directory of its own. `IKEDA_TEST_SHORT_HEARTBEAT=1` makes the child close 0.5 s after its root stops answering.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, VERSION } from "@earendil-works/pi-coding-agent";
import { hostDeps, type SandboxRequest } from "../../src/pi/deps.ts";
import { installIkeda } from "../../src/pi/extension.ts";
import { nodeStateFs } from "../../src/state/files.ts";
import { LocalTree } from "../../src/state/remote-tree.ts";
import { TreeService } from "../../src/state/tree.ts";

export default function childProbe(pi: ExtensionAPI): void {
	const { sandbox: _sandbox, signals: _signals, canaryDigest: _canaryDigest, ...deps } = hostDeps(VERSION);
	const piTmpRoot = process.env.IKEDA_TEST_PI_TMP_ROOT ?? deps.piTmpRoot;
	const stateDir = join(deps.home, ".ikeda-probe-state");
	const tree = new TreeService({
		stateDir,
		socketParent: stateDir,
		sessionId: "child-probe",
		fs: nodeStateFs,
		alive: () => true,
		platform: process.platform,
	});
	nodeStateFs.mkdir(join(stateDir, "sessions"), 0o700);
	const idle = async () => undefined;
	// Only what ikeda's wiring touches on a session with no tool call. A child's session tree is its root's
	// (`SandboxRequest.rootTree`), as the real session's is.
	const sandbox = (request: SandboxRequest) =>
		({
			tree,
			sharedTree: request.rootTree?.tree ?? new LocalTree(tree),
			treeReadPrivate: () => (request.rootTree?.tree ?? new LocalTree(tree)).privateData(),
			secrets: () => [],
			start: async () => [],
			runner: { close: () => undefined, drain: idle },
			files: { close: idle },
			index: { stop: () => undefined, rebuildForTurn: () => undefined },
			scan: { cancelPendingWalks: () => undefined, stop: idle },
			exclusivity: { nest: () => undefined, unnest: () => undefined, unnestAll: () => undefined },
			stopProcesses: idle,
			closeChannels: idle,
			stop: async () => ({ moved: [], left: [] }),
		}) as never;
	// A short heartbeat when the test asks for one, so a lost root closes the child within a second.
	const childHeartbeat =
		process.env.IKEDA_TEST_SHORT_HEARTBEAT === "1" ? { intervalMs: 100, lostAfterMs: 500 } : undefined;
	installIkeda(pi, {
		...deps,
		piTmpRoot,
		sandbox,
		extensionPath: fileURLToPath(import.meta.url),
		...(childHeartbeat ? { childHeartbeat } : {}),
	});
}
