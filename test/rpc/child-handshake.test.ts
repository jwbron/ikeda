// The child handshake on a real pi (docs/plan.md P8, design "Subagents", F-0.17): pi in rpc mode with the fixed child
// arguments (`subagent/handshake.ts` `buildChildArgs`), no task, and ikeda's wiring (`test/fixtures/child-extension.ts`),
// given a child environment. The parent's side (`splitJsonlLines`, `HandshakeTracker`) sees ikeda's handshake entry
// with no task sent, sends the task (`childTaskCommand`) only then, and ends the child's input once its run settled. The
// value never reaches the model, and a root (no child environment), sent its task at once as no parent would, fails
// the handshake at pi's answer to that task. The root is a real tree service listening in a private directory under the test's
// temp root, which the child requires its root's socket to be in. A child that cannot reach its root closes, still
// records its handshake, and sends the model nothing.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { nodeStateFs } from "../../src/state/files.ts";
import { TreeService } from "../../src/state/tree.ts";
import { buildChildArgs, childTaskCommand, HandshakeTracker, splitJsonlLines } from "../../src/subagent/handshake.ts";
import { createFakeHome } from "../fixtures/fake-home.ts";
import { MOCK_MODEL, MOCK_PROVIDER, type MockModel, startMockModel } from "../fixtures/mock-model.ts";

const conformance = { tags: ["conformance"], timeout: 60_000 };
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const PI_CLI = join(repoRoot, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
const PROBE = join(repoRoot, "test", "fixtures", "child-extension.ts");
const NONCE = "child-handshake-value-0123456789abcdef";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A private temp root, short enough for a unix socket path, standing in for the launcher's (`piTmpRoot`). */
function tempRoot(): string {
	const root = mkdtempSync(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "ikeda-child-"));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

const processAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/**
 * A root's tree service listening in `<root>/pi.r/ikeda-tree-root/`, as a root pi's is under the launcher's temp root,
 * holding a project policy that narrows nothing.
 */
async function startRoot(root: string): Promise<TreeService> {
	const piTmpDir = join(root, "pi.r");
	mkdirSync(piTmpDir, { mode: 0o700 });
	const service = new TreeService({
		stateDir: join(root, "state"),
		socketParent: piTmpDir,
		sessionId: "root",
		fs: nodeStateFs,
		alive: processAlive,
		platform: process.platform,
	});
	await service.start();
	cleanups.push(() => service.stop());
	service.setProjectPolicy({
		projectRoot: "/root-project",
		project: { denyRead: [], denyWrite: [], ci: { paths: [] }, allowWrite: { remove: [] } },
	});
	return service;
}

const typeOf = (event: unknown): string => String((event as { type?: unknown }).type);

/**
 * Runs a child pi to its end and returns its stdout events and the mock model. `onSpawn` gets the child's pid, as the
 * root attaches the child's tree token to it right after the spawn. The task goes on the child's input once its
 * handshake with `IKEDA_CHILD_HANDSHAKE` is in, or at once with `sendAtOnce`, and its input ends once its run settled.
 */
async function runChild(
	env: Record<string, string>,
	onSpawn?: (pid: number) => void,
	sendAtOnce = false,
): Promise<{ events: unknown[]; model: MockModel }> {
	const home = createFakeHome();
	cleanups.push(() => home.cleanup());
	const model = await startMockModel([{ text: "done" }]);
	cleanups.push(() => model.close());
	const agentDir = join(home.home, ".pi", "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "models.json"), JSON.stringify(model.piModels(), null, "\t"));
	const args = [
		PI_CLI,
		"--offline",
		"--no-extensions",
		"--extension",
		PROBE,
		"--no-skills",
		"--no-themes",
		"--no-mcp",
		"--provider",
		MOCK_PROVIDER,
		...buildChildArgs({ tools: ["read"], model: MOCK_MODEL }),
	];
	const child = spawn(process.execPath, args, {
		cwd: home.project,
		env: { ...home.env(), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", ...env },
		stdio: ["pipe", "pipe", "pipe"],
		detached: true,
	});
	child.stdin.on("error", () => undefined);
	const tracker = new HandshakeTracker(env.IKEDA_CHILD_HANDSHAKE ?? NONCE);
	let sent = false;
	const sendTask = () => {
		if (sent) return;
		sent = true;
		child.stdin.write(childTaskCommand("say done"));
	};
	if (sendAtOnce) sendTask();
	cleanups.push(() => {
		try {
			if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
		} catch {
			// Gone already.
		}
	});
	if (child.pid !== undefined) onSpawn?.(child.pid);
	let buffer = "";
	let stderr = "";
	const events: unknown[] = [];
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		const { lines, remainder } = splitJsonlLines(buffer + chunk);
		buffer = remainder;
		for (const line of lines) {
			const event = JSON.parse(line);
			events.push(event);
			if (tracker.observe(event).status === "ok") sendTask();
			if (sent && typeOf(event) === "agent_settled") child.stdin.end();
		}
	});
	const code = await new Promise<number | null>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`the child did not end; stderr: ${stderr.slice(-2000)}`)), 45_000);
		child.on("close", (exit) => {
			clearTimeout(timer);
			resolve(exit);
		});
	});
	expect(code, stderr).toBe(0);
	return { events, model };
}

describe("the child handshake on a real pi", () => {
	it("reaches the parent before agent_start and never reaches the model", conformance, async () => {
		const root = tempRoot();
		const service = await startRoot(root);
		const token = service.issue("child-1");
		const { events, model } = await runChild(
			{
				IKEDA_CHILD_HANDSHAKE: NONCE,
				IKEDA_TREE_SOCKET: service.socketPath,
				IKEDA_TREE_TOKEN: token,
				IKEDA_CHILD_DEPTH: "1",
				IKEDA_TEST_PI_TMP_ROOT: root,
			},
			(pid) => service.attach(token, pid),
		);
		const tracker = new HandshakeTracker(NONCE);
		const states = events.map((event) => ({ type: typeOf(event), status: tracker.observe(event).status }));
		const handshakeAt = states.findIndex((state) => state.status === "ok");
		const agentStartAt = states.findIndex((state) => state.type === "agent_start");
		expect(handshakeAt).toBeGreaterThanOrEqual(0);
		expect(agentStartAt).toBeGreaterThan(handshakeAt);
		expect(tracker.state).toEqual({ status: "ok" });
		// The child reached its root, so its session is active and its task reached the model.
		expect(model.requests.length).toBeGreaterThan(0);
		expect(JSON.stringify(model.requests.map((request) => request.body))).not.toContain(NONCE);
	});

	it(
		"still records its handshake when it cannot reach its root, and sends the model nothing",
		conformance,
		async () => {
			const root = tempRoot();
			const socketDir = join(root, "pi.r", "ikeda-tree-root");
			mkdirSync(socketDir, { recursive: true, mode: 0o700 });
			const { events, model } = await runChild({
				IKEDA_CHILD_HANDSHAKE: NONCE,
				IKEDA_TREE_SOCKET: join(socketDir, "tree.sock"),
				IKEDA_TREE_TOKEN: "child-tree-token-0123456789abcdef",
				IKEDA_CHILD_DEPTH: "1",
				IKEDA_TEST_PI_TMP_ROOT: root,
			});
			const tracker = new HandshakeTracker(NONCE);
			for (const event of events) tracker.observe(event);
			expect(tracker.state).toEqual({ status: "ok" });
			expect(events.map(typeOf)).toContain("agent_start");
			expect(model.requests).toHaveLength(0);
		},
	);

	it("fails a root, which records no handshake, at pi's first answer to its task", conformance, async () => {
		const { events } = await runChild({}, undefined, true);
		const tracker = new HandshakeTracker(NONCE);
		for (const event of events) tracker.observe(event);
		expect(tracker.state).toEqual({ status: "failed", reason: "missing handshake before response" });
		expect(events.map(typeOf)).toContain("agent_start");
	});
});
