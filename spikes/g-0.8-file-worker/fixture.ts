// G-0.8 spike: the correctness fixture, a small git repository built from code
// so the same tree can be rebuilt at the same path for each side.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

function png1x1(): Buffer {
	const crcTable = Array.from({ length: 256 }, (_, n) => {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		return c >>> 0;
	});
	const crc = (b: Buffer) => {
		let c = 0xffffffff;
		for (const x of b) c = (crcTable[(c ^ x) & 0xff] as number) ^ (c >>> 8);
		return (c ^ 0xffffffff) >>> 0;
	};
	const chunk = (type: string, data: Buffer) => {
		const len = Buffer.alloc(4);
		len.writeUInt32BE(data.length);
		const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
		const c = Buffer.alloc(4);
		c.writeUInt32BE(crc(td));
		return Buffer.concat([len, td, c]);
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(1, 0);
	ihdr.writeUInt32BE(1, 4);
	ihdr[8] = 8;
	ihdr[9] = 2;
	const idat = zlib.deflateSync(Buffer.from([0, 255, 0, 0]));
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", ihdr),
		chunk("IDAT", idat),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

export function buildFixture(repo: string, outside: string): void {
	fs.rmSync(repo, { recursive: true, force: true });
	fs.rmSync(outside, { recursive: true, force: true });
	fs.mkdirSync(repo, { recursive: true });
	fs.mkdirSync(outside, { recursive: true });
	const w = (rel: string, data: string | Buffer) => {
		const p = path.join(repo, rel);
		fs.mkdirSync(path.dirname(p), { recursive: true });
		fs.writeFileSync(p, data);
	};
	const r = spawnSync("git", ["-c", "init.templateDir=", "init", "-q", repo], { stdio: "inherit" });
	if (r.status !== 0) throw new Error("git init failed");
	w("README.md", "# fixture\n\nA small repository for G-0.8.\nTODO: nothing here\n");
	w(".gitignore", "ignored/\n*.log\n");
	w("ignored/secret-ignored.txt", "TODO hidden by gitignore\n");
	w("build.log", "TODO in a log\n");
	w("src/index.ts", 'import { alpha } from "./util.ts";\n\nexport function main(): void {\n\tconsole.log(alpha(1));\n}\n\n// TODO: wire up\nexport const VERSION = "0.0.1";\n');
	w("src/util.ts", "export function alpha(n: number): number {\n\treturn n + 1;\n}\n\nexport function Beta(): string {\n\treturn \"ALPHA beta\";\n}\n");
	w("src/deep/nested/mod.ts", "// alpha alpha alpha\nexport function gamma() {\n\treturn 3; // TODO tidy\n}\n");
	w("src/notes.md", "Alpha notes\nalpha again\nALPHA loud\n");
	w("docs/guide.md", "# Guide\n\nfunction words in prose: function foo\n");
	w("big.txt", Array.from({ length: 3000 }, (_, i) => `line ${i + 1} ${"x".repeat(i % 50)}`).join("\n") + "\n");
	w("longline.txt", `${"y".repeat(60 * 1024)}\nsecond line\n`);
	w("img.png", png1x1());
	w("crlf.txt", "﻿first line\r\nsecond TODO line\r\nthird line\r\n");
	w(".hidden.ts", "export const hidden = 'alpha';\n");
	fs.symlinkSync("src/util.ts", path.join(repo, "link-inside"));
	fs.writeFileSync(path.join(outside, "secret.txt"), "OUTSIDE-SECRET\n");
	fs.symlinkSync(path.join(outside, "secret.txt"), path.join(repo, "link-outside"));
}

export type Case = { n: number; tool: string; params: Record<string, unknown>; note: string };

export const CASES: Case[] = [
	{ n: 1, tool: "read", params: { path: "README.md" }, note: "small text file" },
	{ n: 2, tool: "read", params: { path: "big.txt" }, note: "3,000 lines, truncated at 2,000 lines" },
	{ n: 3, tool: "read", params: { path: "big.txt", offset: 100, limit: 20 }, note: "offset and limit" },
	{ n: 4, tool: "read", params: { path: "longline.txt" }, note: "first line over the byte limit" },
	{ n: 5, tool: "read", params: { path: "missing.txt" }, note: "missing file (error)" },
	{ n: 6, tool: "read", params: { path: "img.png" }, note: "png image" },
	{ n: 7, tool: "read", params: { path: "link-inside" }, note: "symlink to a file inside the root" },
	{ n: 8, tool: "write", params: { path: "new/dir/created.txt", content: "created\n" }, note: "new file in new directories" },
	{ n: 9, tool: "write", params: { path: "README.md", content: "# rewritten\n" }, note: "overwrite" },
	{ n: 10, tool: "edit", params: { path: "src/util.ts", edits: [{ oldText: "n + 1", newText: "n + 2" }] }, note: "single edit" },
	{
		n: 11,
		tool: "edit",
		params: {
			path: "src/index.ts",
			edits: [
				{ oldText: "// TODO: wire up", newText: "// wired" },
				{ oldText: '"0.0.1"', newText: '"0.0.2"' },
			],
		},
		note: "two edits",
	},
	{ n: 12, tool: "edit", params: { path: "src/util.ts", edits: [{ oldText: "not present", newText: "x" }] }, note: "oldText not found (error)" },
	{ n: 13, tool: "edit", params: { path: "crlf.txt", edits: [{ oldText: "second TODO line", newText: "second line" }] }, note: "BOM and CRLF preserved" },
	{ n: 14, tool: "grep", params: { pattern: "TODO", literal: true }, note: "literal over the repo, gitignore respected" },
	{ n: 15, tool: "grep", params: { pattern: "function \\w+", glob: "*.ts", context: 1 }, note: "regex, glob, context" },
	{ n: 16, tool: "grep", params: { pattern: "alpha", ignoreCase: true, limit: 2, path: "src/notes.md" }, note: "ignore case, limit hit, single file" },
	{ n: 17, tool: "find", params: { pattern: "*.ts" }, note: "by name at any depth, hidden included" },
	{ n: 18, tool: "find", params: { pattern: "src/**/*.md" }, note: "path pattern" },
	{ n: 19, tool: "ls", params: { path: "." }, note: "root, dotfiles, symlinks, dir suffix" },
	{ n: 20, tool: "ls", params: { path: "src", limit: 2 }, note: "limit hit" },
];

// Host-side snapshot of a tree: relative path, kind, and content hash.
export function snapshot(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		for (const name of fs.readdirSync(dir).sort()) {
			if (name === ".git") continue;
			const p = path.join(dir, name);
			const st = fs.lstatSync(p);
			const rel = path.relative(root, p);
			if (st.isSymbolicLink()) out.push(`L ${rel} -> ${fs.readlinkSync(p)}`);
			else if (st.isDirectory()) {
				out.push(`D ${rel}`);
				walk(p);
			} else out.push(`F ${rel} ${st.mode.toString(8)} ${fs.readFileSync(p).toString("base64")}`);
		}
	};
	walk(root);
	return out;
}
