// modeled on spikes/g-0.8-file-worker/worker.ts (G-0.8)
//
// The file worker's executor: a thread inside the worker process (`worker.ts`) that runs every tool call. Every file
// access goes through `vfs.ts`, which checks the canonical path against the policy (`names.ts`) and verifies every
// component before and after it opens anything. read, write, edit, and ls are pi's own tools over that layer
// (`src/pi/fs-hosted.ts`), grep and find are `search.ts`.
//
// Calls run here, not on the worker's main thread, so a long synchronous call (pi's edit computes its diff in one
// piece, which takes seconds on a large file) never keeps the main thread from answering the host's pings.
//
// Test pause points exist only when the configuration says `test`, which the host sets only in tests.
import { spawn } from "node:child_process";
import { accessSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { hostedTools, piFormat } from "../pi/fs-hosted.ts";
import { Refused } from "./names.ts";
import { resolveToCwd } from "./paths.ts";
import type { Call, HostMessage, WorkerConfig, WorkerMessage } from "./protocol.ts";
import { find, grep, type SearchDeps } from "./search.ts";
import { Vfs } from "./vfs.ts";

const port = parentPort;
if (!port) throw new Error("the file worker's executor runs only as a thread");
const config = workerData as WorkerConfig;
const vfs = new Vfs(config.policy);
const running = new Map<number, AbortController>();
const resumers = new Map<number, () => void>();

const send = (message: WorkerMessage): void => port.postMessage(message);

const exists = (path: string): boolean => {
	try {
		accessSync(path);
		return true;
	} catch {
		return false;
	}
};

/** The verified layer for one call: the shared one, or in test mode a copy that stops at the call's pause points. */
function layerFor(call: Call): Vfs {
	const points = call.pauseAt;
	if (!config.test || !points) return vfs;
	const wanted = new Set(points.split(","));
	return vfs.withPause(async (point) => {
		if (!wanted.has(point)) return;
		await new Promise<void>((resume) => {
			resumers.set(call.id, resume);
			send({ type: "paused", id: call.id, point });
		});
	});
}

async function run(call: Call, signal: AbortSignal): Promise<unknown> {
	const layer = layerFor(call);
	if (call.tool === "grep" || call.tool === "find") {
		const deps: SearchDeps = {
			rg: config.rg,
			fd: config.fd,
			spawn,
			format: piFormat,
			// Read at each check, so a policy that arrives during a search filters the rest of its results.
			get policy() {
				return vfs.policy;
			},
			searchRoot: (path) => layer.searchRoot(path),
			exists,
			resolve: (path, cwd) => resolveToCwd(path, cwd, config.home),
		};
		// pi checked the parameters against its schema on the host before the call left pi.
		const params = call.params as never;
		return call.tool === "grep" ? grep(deps, params, call.cwd, signal) : find(deps, params, call.cwd, signal);
	}
	const tool = hostedTools(layer, call.cwd, { autoResizeImages: call.autoResizeImages ?? true })[call.tool];
	const ctx = { cwd: call.cwd, model: call.model } as never;
	return tool.execute(`ikeda-fs-${call.id}`, structuredClone(call.params) as never, signal, undefined, ctx);
}

async function handle(call: Call): Promise<void> {
	const controller = new AbortController();
	running.set(call.id, controller);
	try {
		send({ type: "result", id: call.id, result: await run(call, controller.signal) });
	} catch (error) {
		send({
			type: "error",
			id: call.id,
			message: error instanceof Error ? error.message : String(error),
			refused: error instanceof Refused,
		});
	} finally {
		running.delete(call.id);
		resumers.delete(call.id);
	}
}

port.on("message", (message: HostMessage) => {
	switch (message.type) {
		case "call":
			void handle(message);
			break;
		case "policy":
			vfs.setPolicy(message.policy);
			send({ type: "policy-applied", seq: message.seq });
			break;
		case "cancel":
			running.get(message.id)?.abort();
			break;
		case "resume": {
			const resume = resumers.get(message.id);
			resumers.delete(message.id);
			resume?.();
			break;
		}
		default:
			break;
	}
});
send({ type: "ready", pid: process.pid });
