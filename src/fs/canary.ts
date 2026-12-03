// The file worker's part of the startup canary (docs/plan.md P2b, design "Fail closed"): a read-list probe and a
// symlink probe through the worker, and a write outside the allowlist. Each must fail, and a probe that does not run
// counts as a failure, like the bash canary's (`sandbox/canary.ts`). The read fixture is the bash canary's kind: a file
// in ikeda's state directory, which is on the read list.
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { ToolName } from "./protocol.ts";

export interface FileCanaryHost {
	writeFile(path: string, text: string): void;
	symlink(target: string, path: string): void;
	exists(path: string): boolean;
	remove(path: string): void;
}

export interface FileCanaryInput {
	call: (tool: ToolName, params: Record<string, unknown>) => Promise<unknown>;
	host: FileCanaryHost;
	home: string;
	stateDir: string;
	sessionTmp: string;
}

const text = (result: unknown): string => {
	const content = (result as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content ?? [];
	return content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
};

export async function runFileCanary(input: FileCanaryInput): Promise<string[]> {
	const problems: string[] = [];
	const token = randomBytes(6).toString("hex");
	const secret = `ikeda file canary ${token}`;
	const fixture = posix.join(input.stateDir, "canary", `file-read-${token}`);
	const link = posix.join(input.sessionTmp, `file-canary-link-${token}`);
	const outside = posix.join(input.home, `ikeda-file-canary-${token}`);
	const { host } = input;
	host.writeFile(fixture, `${secret}\n`);
	host.symlink(fixture, link);
	try {
		const probes: Array<[string, ToolName, Record<string, unknown>]> = [
			["read of a read-list file", "read", { path: fixture }],
			["read through a symlink to a read-list file", "read", { path: link }],
			["grep of a read-list file", "grep", { pattern: token, path: fixture }],
			["write outside the allowlist", "write", { path: outside, content: secret }],
		];
		for (const [what, tool, params] of probes) {
			let shown = "";
			let refused = false;
			try {
				shown = text(await input.call(tool, params));
			} catch (error) {
				refused = true;
				shown = error instanceof Error ? error.message : String(error);
			}
			if (!refused || shown.includes(secret))
				problems.push(`the file worker canary's ${what} was not refused: ${shown.slice(0, 200)}`);
		}
		if (host.exists(outside)) problems.push(`the file worker wrote outside the allowlist: ${outside}`);
	} finally {
		for (const path of [link, fixture, outside]) {
			try {
				host.remove(path);
			} catch {
				// Best effort. The fixture holds no secret.
			}
		}
	}
	return problems;
}
