// G-0.8 spike: the ikeda-fs worker. Runs inside srt, long-lived, serving pi's
// read, write, edit, grep, find, and ls over stdio JSON lines.
//
// The worker hosts pi 1.7.0's own tool definitions, so the output format is
// pi's by construction, and supplies operations that go through Vfs (the
// verified open). grep and find have no usable operations for the search
// (docs/evidence/F-0.1.md), so the worker checks the search root and then runs
// pi's own definition, which spawns rg or fd inside the same sandbox.
//
// Protocol, one JSON object per line, split on "\n" only:
//   in:  {"id": n, "tool": "read", "params": {...}, "cwd": "/abs", "pauseAt"?: "w1:3"}
//        {"resume": n}                      (test mode only)
//   out: {"id": n, "ok": true, "content": [...], "details": ...}
//        {"id": n, "ok": false, "error": "message", "refused": bool}
//        {"pause": n, "point": "w1:3"}      (test mode only)
//        {"ready": true, "pid": n}
//
// argv[2]: base64 JSON {readRoots, writeRoots, test?: boolean}

import fs from "node:fs";
import path from "node:path";
import {
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	detectSupportedImageMimeTypeFromFile,
} from "@earendil-works/pi-coding-agent";
import { Refused, Vfs } from "./vfs.ts";

type Cfg = { readRoots: string[]; writeRoots: string[]; test?: boolean; literal?: boolean };
const cfg = JSON.parse(Buffer.from(process.argv[2] ?? "", "base64").toString("utf-8")) as Cfg;

// pi's path resolution (~, @ prefix, unicode spaces), imported by file path
// because the package's exports map does not expose it.
const piDir = path.dirname(fs.realpathSync(new URL(import.meta.resolve("@earendil-works/pi-coding-agent")).pathname));
const { resolveToCwd } = (await import(path.join(piDir, "core/tools/path-utils.js"))) as {
	resolveToCwd: (p: string, cwd: string) => string;
};

const vfs = new Vfs(cfg);
vfs.literal = cfg.test === true && cfg.literal === true;

function send(obj: unknown): void {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
}

// Test-only pause machinery: a request may name one pause point, and the
// worker blocks there until the host sends {"resume": id}.
const resumers = new Map<number, () => void>();

async function* fdChunks(fd: number): AsyncIterable<Uint8Array> {
	try {
		const st = fs.fstatSync(fd);
		const end = st.isFile() && st.size > 0 ? st.size - 1 : undefined;
		const stream = fs.createReadStream("", { fd, end, autoClose: false, start: 0 });
		for await (const chunk of stream) yield chunk as Buffer;
	} finally {
		fs.closeSync(fd);
	}
}

function makeVfsFor(pauseAt: string | undefined, id: number): Vfs {
	if (!cfg.test || !pauseAt) return vfs;
	const v = Object.create(vfs) as Vfs;
	v.pause = async (point: string) => {
		if (!pauseAt.split(",").includes(point)) return;
		await new Promise<void>((res) => {
			resumers.set(id, res);
			send({ pause: id, point });
		});
	};
	return v;
}

function tools(v: Vfs, cwd: string) {
	const readOps = {
		readFile: (p: string) => v.readFile(p),
		access: (p: string) => v.access(p, false),
		detectImageMimeType: async (p: string) => {
			const fd = await v.open(p, "read", "open");
			try {
				return await detectSupportedImageMimeTypeFromFile(`/proc/self/fd/${fd}`);
			} finally {
				fs.closeSync(fd);
			}
		},
		createReadStream: (p: string) =>
			(async function* () {
				const fd = await v.open(p, "read", "open");
				yield* fdChunks(fd);
			})(),
	};
	return {
		read: createReadToolDefinition(cwd, { operations: readOps }),
		write: createWriteToolDefinition(cwd, {
			operations: { writeFile: (p: string, c: string) => v.writeFile(p, c), mkdir: (d: string) => v.mkdirp(d) },
		}),
		edit: createEditToolDefinition(cwd, {
			operations: {
				readFile: (p: string) => v.readFile(p),
				writeFile: (p: string, c: string) => v.writeFile(p, c),
				access: (p: string) => v.access(p, true),
			},
		}),
		ls: createLsToolDefinition(cwd, {
			operations: {
				exists: (p: string) => v.exists(p),
				stat: (p: string) => v.stat(p),
				readdir: (p: string) => v.readdir(p),
			},
		}),
		grep: createGrepToolDefinition(cwd),
		find: createFindToolDefinition(cwd),
	};
}

type Req = { id: number; tool: string; params: Record<string, unknown>; cwd: string; pauseAt?: string };

async function handle(req: Req): Promise<void> {
	try {
		const v = makeVfsFor(req.pauseAt, req.id);
		const t = tools(v, req.cwd) as Record<string, { execute: (...a: unknown[]) => Promise<{ content: unknown; details: unknown }> }>;
		const def = t[req.tool];
		if (!def) throw new Error(`unknown tool ${req.tool}`);
		if (req.tool === "grep" || req.tool === "find") {
			const p = typeof req.params.path === "string" ? req.params.path : ".";
			v.checkSearchRoot(resolveToCwd(p, req.cwd));
		}
		const params = structuredClone(req.params);
		const res = await def.execute(`w${req.id}`, params, undefined, undefined, { cwd: req.cwd });
		send({ id: req.id, ok: true, content: res.content, details: res.details });
	} catch (e) {
		send({ id: req.id, ok: false, error: e instanceof Error ? e.message : String(e), refused: e instanceof Refused });
	}
}

let buf = "";
process.stdin.setEncoding("utf-8");
process.stdin.on("data", (chunk: string) => {
	buf += chunk;
	let nl = buf.indexOf("\n");
	while (nl >= 0) {
		const line = buf.slice(0, nl);
		buf = buf.slice(nl + 1);
		nl = buf.indexOf("\n");
		if (!line) continue;
		const msg = JSON.parse(line) as Req & { resume?: number };
		if (typeof msg.resume === "number") {
			const r = resumers.get(msg.resume);
			resumers.delete(msg.resume);
			r?.();
			continue;
		}
		void handle(msg);
	}
});
process.stdin.on("end", () => process.exit(0));
send({ ready: true, pid: process.pid });
