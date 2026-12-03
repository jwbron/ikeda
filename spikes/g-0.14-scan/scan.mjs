// G-0.14 spike: cost of the post-command scan's before-and-after index.
//   node scan.mjs <root> [runs]
// Read only: lstat, readdir, and a read of each .git/config under the root.
// Nothing under <root> is written. Prints counts and timings, no file paths.
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

const root = path.resolve(process.argv[2] ?? ".");
const RUNS = Number(process.argv[3] ?? 30);
const PRUNE = new Set(["node_modules"]);

const stats = (xs) => {
	const s = [...xs].sort((a, b) => a - b);
	const q = (p) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
	return `n=${s.length} p50=${q(0.5).toFixed(1)} ms p95=${q(0.95).toFixed(1)} ms max=${s[s.length - 1].toFixed(1)} ms`;
};

// Full index: path -> [ino, size, ctimeMs], symlinks not followed, node_modules pruned.
// dirs: dir path -> { mtimeMs, ctimeMs, children: names } for the incremental fallback.
function fullIndex(base) {
	const files = new Map();
	const dirs = new Map();
	walkInto(base, files, dirs);
	return { files, dirs };
}
function listDir(dir, files, dirs) {
	let ents;
	try {
		ents = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const sub = [];
	const names = [];
	for (const d of ents) {
		if (d.isDirectory() && PRUNE.has(d.name)) continue;
		const p = `${dir}/${d.name}`;
		names.push(d.name);
		let st;
		try {
			st = fs.lstatSync(p);
		} catch {
			continue;
		}
		files.set(p, [st.ino, st.size, st.ctimeMs]);
		if (st.isDirectory()) sub.push(p);
	}
	return { names, sub };
}
function walkInto(start, files, dirs) {
	const st = fs.lstatSync(start);
	const stack = [[start, st]];
	while (stack.length) {
		const [dir, dst] = stack.pop();
		const r = listDir(dir, files, dirs);
		if (!r.names) continue;
		dirs.set(dir, { mtimeMs: dst.mtimeMs, ctimeMs: dst.ctimeMs, children: r.names });
		for (const s of r.sub) {
			let sst;
			try {
				sst = fs.lstatSync(s);
			} catch {
				continue;
			}
			stack.push([s, sst]);
		}
	}
}

// The fallback: lstat every known directory, relist only those whose mtime or
// ctime changed, walk new subdirectories whole, drop vanished ones.
function incremental(idx) {
	let relisted = 0;
	for (const [dir, rec] of [...idx.dirs]) {
		if (!idx.dirs.has(dir)) continue;
		let st;
		try {
			st = fs.lstatSync(dir);
		} catch {
			dropDir(idx, dir);
			continue;
		}
		if (!st.isDirectory()) {
			dropDir(idx, dir);
			continue;
		}
		if (st.mtimeMs === rec.mtimeMs && st.ctimeMs === rec.ctimeMs) continue;
		relisted++;
		const before = new Set(rec.children);
		for (const n of rec.children) idx.files.delete(`${dir}/${n}`);
		const r = listDir(dir, idx.files, idx.dirs);
		idx.dirs.set(dir, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, children: r.names ?? [] });
		for (const n of before) if (!(r.names ?? []).includes(n)) dropDir(idx, `${dir}/${n}`);
		for (const s of r.sub ?? []) if (!idx.dirs.has(s)) walkInto(s, idx.files, idx.dirs);
	}
	return relisted;
}
function dropDir(idx, dir) {
	const prefix = `${dir}/`;
	for (const k of idx.dirs.keys()) if (k === dir || k.startsWith(prefix)) idx.dirs.delete(k);
	for (const k of idx.files.keys()) if (k === dir || k.startsWith(prefix)) idx.files.delete(k);
}

// Every .git/config under the root (found by name in the index), compared
// byte for byte with a host copy held in memory. Contents are never printed.
function gitConfigs(idx) {
	const out = [];
	for (const p of idx.files.keys()) if (p.endsWith("/.git/config")) out.push(p);
	return out;
}
function compareConfigs(paths, copies) {
	let changed = 0;
	for (const p of paths) {
		let buf;
		try {
			buf = fs.readFileSync(p);
		} catch {
			buf = null;
		}
		const c = copies.get(p);
		if (!c || !buf || !c.equals(buf)) changed++;
	}
	return changed;
}
function diff(a, b) {
	let changes = 0;
	for (const [p, v] of b.files) {
		const o = a.files.get(p);
		if (!o || o[0] !== v[0] || o[1] !== v[1] || o[2] !== v[2]) changes++;
	}
	for (const p of a.files.keys()) if (!b.files.has(p)) changes++;
	return changes;
}

// Variant: the same index with async readdir and lstat on libuv's pool.
async function fullIndexAsync(base) {
	const files = new Map();
	const fsp = fs.promises;
	async function walk(dir) {
		let ents;
		try {
			ents = await fsp.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		await Promise.all(
			ents.map(async (d) => {
				if (d.isDirectory() && PRUNE.has(d.name)) return;
				const p = `${dir}/${d.name}`;
				let st;
				try {
					st = await fsp.lstat(p);
				} catch {
					return;
				}
				files.set(p, [st.ino, st.size, st.ctimeMs]);
				if (st.isDirectory()) await walk(p);
			}),
		);
	}
	await walk(base);
	return { files };
}

// Warm the cache once, then measure.
let warm = fullIndex(root);
const configPaths = gitConfigs(warm);
const copies = new Map(configPaths.map((p) => [p, fs.readFileSync(p)]));
console.log(
	`root=${root} entries indexed=${warm.files.size} directories=${warm.dirs.size} .git/config files=${configPaths.length} (node_modules pruned, symlinks not followed)`,
);

const single = [];
const pair = [];
let lastDiff = 0;
for (let i = 0; i < RUNS; i++) {
	const t0 = performance.now();
	const before = fullIndex(root);
	const t1 = performance.now();
	const after = fullIndex(root);
	lastDiff = diff(before, after);
	const t2 = performance.now();
	single.push(t1 - t0);
	pair.push(t2 - t0);
}
console.log(`full index (one walk): ${stats(single)}`);
console.log(`full before-and-after (two walks + diff): ${stats(pair)} (last diff ${lastDiff} changes)`);

const apair = [];
for (let i = 0; i < RUNS; i++) {
	const t0 = performance.now();
	const before = await fullIndexAsync(root);
	const after = await fullIndexAsync(root);
	lastDiff = diff(before, after);
	apair.push(performance.now() - t0);
}
console.log(`async before-and-after (UV_THREADPOOL_SIZE=${process.env.UV_THREADPOOL_SIZE ?? 4}): ${stats(apair)} (last diff ${lastDiff} changes)`);

const cfg = [];
for (let i = 0; i < RUNS; i++) {
	const t0 = performance.now();
	compareConfigs(configPaths, copies);
	cfg.push(performance.now() - t0);
}
console.log(`.git/config compare (${configPaths.length} files): ${stats(cfg)}`);

// Fallback: per command, an incremental scan before and after plus the
// .git/config compare after, with a full walk every 20th command.
const incr = [];
const perCommand = [];
const idx = fullIndex(root);
for (let i = 1; i <= Math.max(RUNS, 40); i++) {
	const t0 = performance.now();
	if (i % 20 === 0) {
		const fresh = fullIndex(root);
		idx.files = fresh.files;
		idx.dirs = fresh.dirs;
	} else {
		incremental(idx);
	}
	const t1 = performance.now();
	incremental(idx);
	compareConfigs(configPaths, copies);
	const t2 = performance.now();
	if (i % 20 !== 0) incr.push(t1 - t0);
	perCommand.push(t2 - t0);
}
console.log(`incremental scan (lstat every directory): ${stats(incr)}`);
console.log(`fallback per command (before + after + .git/config compare, full walk every 20th): ${stats(perCommand)}`);
warm = null;
