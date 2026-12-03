// G-0.8 spike: host side. Starts the worker inside srt and talks JSON lines.

import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";

const here = path.dirname(new URL(import.meta.url).pathname);

export type Result = { id: number; ok: boolean; content?: unknown; details?: unknown; error?: string; refused?: boolean };

export type WorkerSpec = {
	readRoots: string[];
	writeRoots: string[];
	// srt profile
	allowWrite: string[];
	denyRead: string[];
	test?: boolean;
	// test only: the plan's literal open order, for comparison
	literal?: boolean;
	agentDir: string;
};

// The credential read list from the design, as absolute paths under the real
// home. These are denied, never read. Plus any extra paths (a fake secret dir).
export function credentialDenyList(extra: string[] = []): string[] {
	const h = os.homedir();
	return [
		".ssh", ".gnupg", ".aws", ".config/gh", ".netrc", ".git-credentials", ".docker", ".kube",
		".local/share/keyrings", ".password-store", ".pi/agent/auth.json", ".config/gcloud", ".azure",
		".bash_history", ".zsh_history", ".local/state/ikeda",
	].map((p) => path.join(h, p)).concat(extra);
}

let initialized = false;
export async function initSrt(): Promise<void> {
	if (initialized) return;
	const base: SandboxRuntimeConfig = {
		network: { allowedDomains: [], deniedDomains: [] },
		filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
	} as SandboxRuntimeConfig;
	await SandboxManager.initialize(base);
	initialized = true;
}

export class Worker {
	child!: ChildProcessWithoutNullStreams;
	wrapped = "";
	private buf = "";
	private nextId = 1;
	private waiting = new Map<number, (r: Result) => void>();
	onPause: ((id: number, point: string) => void) | undefined;
	pid = 0;
	private ready!: Promise<void>;
	stderr = "";

	static async start(spec: WorkerSpec): Promise<Worker> {
		await initSrt();
		const w = new Worker();
		const cfg = Buffer.from(
			JSON.stringify({ readRoots: spec.readRoots, writeRoots: spec.writeRoots, test: spec.test ?? false, literal: spec.literal ?? false }),
		).toString("base64");
		const cmd = `exec ${JSON.stringify(process.execPath)} --no-warnings ${JSON.stringify(path.join(here, "worker.ts"))} ${cfg}`;
		const custom: Partial<SandboxRuntimeConfig> = {
			filesystem: { denyRead: spec.denyRead, allowWrite: spec.allowWrite, denyWrite: [] },
			network: { allowedDomains: [], deniedDomains: [] },
		};
		w.wrapped = await SandboxManager.wrapWithSandbox(cmd, undefined, custom);
		w.child = spawn("/bin/bash", ["-c", w.wrapped], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: spec.agentDir },
		});
		w.child.stderr.setEncoding("utf-8");
		w.child.stderr.on("data", (d: string) => {
			w.stderr += d;
		});
		let readyRes!: () => void;
		let readyRej!: (e: Error) => void;
		w.ready = new Promise((res, rej) => {
			readyRes = res;
			readyRej = rej;
		});
		w.child.on("exit", (code) => readyRej(new Error(`worker exited ${code}: ${w.stderr}`)));
		w.child.stdout.setEncoding("utf-8");
		w.child.stdout.on("data", (chunk: string) => {
			w.buf += chunk;
			let nl = w.buf.indexOf("\n");
			while (nl >= 0) {
				const line = w.buf.slice(0, nl);
				w.buf = w.buf.slice(nl + 1);
				nl = w.buf.indexOf("\n");
				if (!line) continue;
				const msg = JSON.parse(line) as Result & { ready?: boolean; pid?: number; pause?: number; point?: string };
				if (msg.ready) {
					w.pid = msg.pid ?? 0;
					readyRes();
				} else if (typeof msg.pause === "number") {
					w.onPause?.(msg.pause, msg.point ?? "");
				} else {
					const cb = w.waiting.get(msg.id);
					w.waiting.delete(msg.id);
					cb?.(msg);
				}
			}
		});
		await w.ready;
		return w;
	}

	// Sends the request synchronously (pipe write) and returns the response promise.
	call(tool: string, params: Record<string, unknown>, cwd: string, pauseAt?: string): Promise<Result> {
		const id = this.nextId++;
		const p = new Promise<Result>((res) => this.waiting.set(id, res));
		this.child.stdin.write(`${JSON.stringify({ id, tool, params, cwd, pauseAt })}\n`);
		return p;
	}

	resume(id: number): void {
		this.child.stdin.write(`${JSON.stringify({ resume: id })}\n`);
	}

	async stop(): Promise<void> {
		this.child.stdin.end();
		await new Promise((r) => this.child.once("exit", r));
	}
}
