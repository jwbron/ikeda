// The file-tool conformance fixture (docs/plan.md P2b, modeled on G-0.8's 20-case fixture): a small tree and the
// calls that must give the same result through ikeda's file worker as through pi's own tools. grep and find are
// compared as line sets, because rg and fd walk in parallel and pi's own order varies (G-0.8). Paths in results are
// compared with the tree's root replaced, since the two sides run on two copies of the tree.
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

/** A grayscale png of the given size, built by hand so no image library is needed. */
export function makePng(width: number, height: number): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0);
		body.copy(out, 4);
		out.writeUInt32BE(crc32(body), body.length + 4);
		return out;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8; // bit depth
	header[9] = 0; // grayscale
	const raw = Buffer.alloc((width + 1) * height);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) raw[y * (width + 1) + 1 + x] = (x * 7 + y * 13) & 0xff;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/** A 1x1 png. */
const PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);

/** Writes the fixture tree under `root`. Nothing in it matches a read pattern. */
export function writeFixtureTree(root: string): void {
	const files: Record<string, string | Buffer> = {
		"small.txt": "alpha\nbeta\ngamma\n",
		"long.txt": Array.from({ length: 3000 }, (_, i) => `line ${i + 1} of the long file`).join("\n"),
		"wide.txt": `${"x".repeat(60 * 1024)}\nsecond line\n`,
		"image.png": PNG,
		"crlf.txt": "﻿first line\r\nsecond line\r\nthird line\r\n",
		"edit-me.txt": "one\ntwo\nthree\nfour\n",
		"src/main.ts": "export const needle = 1;\n// Needle in a comment\nconsole.log(needle);\n",
		"src/util/helpers.ts": "export function needle() {\n\treturn 'NEEDLE';\n}\n",
		"src/util/README.md": "# helpers\nneedle docs\n",
		"docs/guide.md": "a guide\nwith a needle\n",
		".hidden/notes.md": "hidden needle\n",
		".gitignore": "ignored/\n",
		"ignored/skip.txt": "needle that is ignored\n",
		"many.txt": Array.from({ length: 40 }, (_, i) => `needle ${i}`).join("\n"),
		"longline.txt": `short needle\nneedle ${"y".repeat(700)}\n`,
		"bulk.txt": Array.from({ length: 600 }, (_, i) => `bulk ${i} ${"z".repeat(200)}`).join("\n"),
		"latin1.txt": Buffer.concat([
			Buffer.from("caf"),
			Buffer.from([0xe9]),
			Buffer.from(" needle\n\xff\xfe tail\n", "latin1"),
		]),
		"wide.png": makePng(3000, 20),
	};
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	for (let i = 0; i < 30; i++)
		writeFileSync(join(root, "docs", `page-${String(i).padStart(2, "0")}.md`), `page ${i}\n`);
	symlinkSync("small.txt", join(root, "link-to-small.txt"));
	symlinkSync("src", join(root, "link-to-src"));
}

export interface Case {
	name: string;
	tool: "read" | "write" | "edit" | "grep" | "find" | "ls";
	params: Record<string, unknown>;
	/** Compare as a set of lines (grep and find). */
	lineSet?: boolean;
	/** The model the call runs under (read looks at its image input). */
	model?: { id: string; input: string[] };
}

export const CASES: Case[] = [
	{ name: "read a small file", tool: "read", params: { path: "small.txt" } },
	{ name: "read a 3,000-line file (line truncation)", tool: "read", params: { path: "long.txt" } },
	{ name: "read with offset and limit", tool: "read", params: { path: "long.txt", offset: 100, limit: 5 } },
	{ name: "read a 60 KB first line (byte limit)", tool: "read", params: { path: "wide.txt" } },
	{ name: "read a missing file", tool: "read", params: { path: "missing.txt" } },
	{ name: "read a png", tool: "read", params: { path: "image.png" } },
	{ name: "read through a symlink inside the tree", tool: "read", params: { path: "link-to-small.txt" } },
	{ name: "read an offset past the end", tool: "read", params: { path: "small.txt", offset: 50 } },
	{ name: "read a directory", tool: "read", params: { path: "src" } },
	{ name: "write a new file in new directories", tool: "write", params: { path: "new/dir/file.txt", content: "hi\n" } },
	{ name: "write over a file", tool: "write", params: { path: "small.txt", content: "replaced\n" } },
	{ name: "edit one block", tool: "edit", params: { path: "edit-me.txt", edits: [{ oldText: "two", newText: "2" }] } },
	{
		name: "edit two blocks",
		tool: "edit",
		params: {
			path: "edit-me.txt",
			edits: [
				{ oldText: "three", newText: "3" },
				{ oldText: "four", newText: "4" },
			],
		},
	},
	{
		name: "edit a missing oldText",
		tool: "edit",
		params: { path: "edit-me.txt", edits: [{ oldText: "zzz", newText: "y" }] },
	},
	{
		name: "edit a BOM and CRLF file",
		tool: "edit",
		params: { path: "crlf.txt", edits: [{ oldText: "second line", newText: "2nd" }] },
	},
	{ name: "edit a missing file", tool: "edit", params: { path: "nope.txt", edits: [{ oldText: "a", newText: "b" }] } },
	{ name: "grep a literal over the tree", tool: "grep", params: { pattern: "needle", literal: true }, lineSet: true },
	{
		name: "grep a regex with glob and context",
		tool: "grep",
		params: { pattern: "need.e", glob: "*.ts", context: 1 },
		lineSet: true,
	},
	{
		name: "grep ignore case with the limit hit",
		tool: "grep",
		params: { pattern: "NEEDLE", ignoreCase: true, path: "many.txt", limit: 5 },
	},
	{ name: "grep a missing path", tool: "grep", params: { pattern: "x", path: "missing" } },
	{ name: "grep with no match", tool: "grep", params: { pattern: "no-such-text-anywhere" } },
	{
		name: "grep through a symlinked directory",
		tool: "grep",
		params: { pattern: "needle", path: "link-to-src" },
		lineSet: true,
	},
	{ name: "find by name at any depth", tool: "find", params: { pattern: "*.md" }, lineSet: true },
	{ name: "find by path pattern", tool: "find", params: { pattern: "src/**/*.ts" }, lineSet: true },
	{ name: "find in a missing directory", tool: "find", params: { pattern: "*", path: "missing" } },
	{ name: "grep a line over 500 characters", tool: "grep", params: { pattern: "needle", path: "longline.txt" } },
	{ name: "grep past the 50 KB cap", tool: "grep", params: { pattern: "bulk", path: "bulk.txt", limit: 1000 } },
	{ name: "grep a file that is not UTF-8", tool: "grep", params: { pattern: "needle|tail", path: "latin1.txt" } },
	{ name: "read a file that is not UTF-8", tool: "read", params: { path: "latin1.txt" } },
	{ name: "write over a directory", tool: "write", params: { path: "docs", content: "x" } },
	{ name: "edit a directory", tool: "edit", params: { path: "docs", edits: [{ oldText: "a", newText: "b" }] } },
	{ name: "read a png that needs resizing", tool: "read", params: { path: "wide.png" } },
	{
		name: "read a png under a model without image input",
		tool: "read",
		params: { path: "image.png" },
		model: { id: "text-only", input: ["text"] },
	},
	{ name: "ls the root", tool: "ls", params: {} },
	{ name: "ls with the limit hit", tool: "ls", params: { path: "docs", limit: 4 } },
	{ name: "ls a missing path", tool: "ls", params: { path: "missing" } },
	{ name: "ls a file", tool: "ls", params: { path: "small.txt" } },
];

/** The cases whose pi result is an error. */
export const EXPECTED_ERRORS = [
	"read a missing file",
	"read an offset past the end",
	"read a directory",
	"edit a missing oldText",
	"edit a missing file",
	"grep a missing path",
	"find in a missing directory",
	"write over a directory",
	"edit a directory",
	"ls a missing path",
	"ls a file",
];

/** What a call gave, comparable across the two trees. */
export interface Outcome {
	error?: string;
	text?: string;
	lines?: string[];
	other?: unknown;
}

const textOf = (result: unknown): string =>
	((result as { content?: Array<{ type: string; text?: string }> }).content ?? [])
		.map((part) => (part.type === "text" ? (part.text ?? "") : `[${part.type}]`))
		.join("\n");

/** Runs a call and turns its result or error into an outcome, with the tree root replaced by `<root>`. */
export async function outcome(run: () => Promise<unknown>, root: string, lineSet: boolean): Promise<Outcome> {
	const strip = (text: string) => text.replaceAll(root, "<root>");
	try {
		const result = await run();
		const text = strip(textOf(result));
		const { content, details, ...rest } = result as { content: unknown; details?: unknown };
		if (lineSet)
			return { lines: grouped(text), other: JSON.parse(strip(JSON.stringify({ details: details ?? null }))) };
		const other = JSON.parse(strip(JSON.stringify({ content, details: details ?? null, ...rest })));
		return { text, other };
	} catch (error) {
		return { error: strip(error instanceof Error ? error.message : String(error)) };
	}
}

/**
 * grep or find output in a form that does not depend on the walk's order: each file's lines in their own order, files
 * sorted, and the notice after them as is. rg and fd walk in parallel, so only the order of files varies.
 */
function grouped(text: string): string[] {
	const [body = "", ...notice] = text.split("\n\n[");
	const files = new Map<string, string[]>();
	for (const line of body.split("\n")) {
		const file = /^(.*?)[:-]\d+[:-] /.exec(line)?.[1] ?? line;
		files.set(file, [...(files.get(file) ?? []), line]);
	}
	const groups = [...files.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, lines]) => lines.join("\n"));
	return [...groups, ...notice.map((part) => `[${part}`)];
}

/** Every entry under a tree: path, kind, and content, sorted, for comparing two trees after writes and edits. */
export function snapshot(root: string, dir = ""): string[] {
	const out: string[] = [];
	for (const name of readdirSync(join(root, dir)).sort()) {
		const rel = dir ? `${dir}/${name}` : name;
		const full = join(root, rel);
		const stat = lstatSync(full);
		if (stat.isSymbolicLink()) out.push(`${rel} -> ${readlinkSync(full)}`);
		else if (stat.isDirectory()) out.push(`${rel}/`, ...snapshot(root, rel));
		else out.push(`${rel} ${(stat.mode & 0o777).toString(8)} ${readFileSync(full).toString("base64")}`);
	}
	return out;
}
