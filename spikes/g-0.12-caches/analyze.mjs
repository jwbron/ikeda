// Reads one `strace -f -y -qq -e trace=%file,chdir,fchdir,clone,clone3,fork,vfork` output file and returns every
// write or create it records: the syscall, the absolute path, and whether it succeeded.
// Relative paths are resolved against the calling process's cwd, tracked through chdir, fchdir, and clone.
import path from "node:path";

const WRITE_FLAGS = /O_WRONLY|O_RDWR|O_CREAT|O_TRUNC|O_APPEND|O_TMPFILE/;
// syscall -> indexes of the path arguments it writes (dirfd-relative pairs handled below)
const PATH_WRITES = {
	creat: [0],
	mkdir: [0],
	rmdir: [0],
	unlink: [0],
	truncate: [0],
	chmod: [0],
	chown: [0],
	lchown: [0],
	mknod: [0],
	setxattr: [0],
	lsetxattr: [0],
	removexattr: [0],
	lremovexattr: [0],
	utime: [0],
	utimes: [0],
	rename: [0, 1],
	link: [1],
	symlink: [1],
};
const AT_WRITES = {
	// syscall -> list of [dirfdIndex, pathIndex]
	mkdirat: [[0, 1]],
	unlinkat: [[0, 1]],
	fchmodat: [[0, 1]],
	fchmodat2: [[0, 1]],
	fchownat: [[0, 1]],
	mknodat: [[0, 1]],
	utimensat: [[0, 1]],
	futimesat: [[0, 1]],
	renameat: [
		[0, 1],
		[2, 3],
	],
	renameat2: [
		[0, 1],
		[2, 3],
	],
	linkat: [[2, 3]],
	symlinkat: [[1, 2]],
};

// Split a strace argument list at top-level commas (strings and brackets kept whole).
function splitArgs(s) {
	const out = [];
	let cur = "";
	let depth = 0;
	let inStr = false;
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		if (inStr) {
			cur += c;
			if (c === "\\") {
				cur += s[++i];
			} else if (c === '"') inStr = false;
			continue;
		}
		if (c === '"') inStr = true;
		else if ("[{(".includes(c)) depth++;
		else if ("]})".includes(c)) depth--;
		if (c === "," && depth === 0) {
			out.push(cur.trim());
			cur = "";
		} else cur += c;
	}
	if (cur.trim()) out.push(cur.trim());
	return out;
}
const unq = (a) => {
	const m = /^"((?:[^"\\]|\\.)*)"(\.\.\.)?$/.exec(a);
	return m ? m[1].replace(/\\(.)/g, "$1") : null;
};
// "3</some/dir>" or "AT_FDCWD" or "AT_FDCWD</cwd>"
function fdPath(a) {
	const m = /<(.*)>$/.exec(a);
	return m ? m[1] : null;
}

export function parseTrace(text, cwd0) {
	const cwd = new Map();
	const pending = new Map();
	const writes = [];
	let firstPid = null;
	const lines = text.split("\n");
	for (let raw of lines) {
		let m = /^(\d+)\s+(.*)$/.exec(raw);
		if (!m) continue;
		const pid = Number(m[1]);
		let rest = m[2];
		if (firstPid === null) {
			firstPid = pid;
			cwd.set(pid, cwd0);
		}
		if (rest.endsWith("<unfinished ...>")) {
			pending.set(pid, rest.replace(/\s*<unfinished \.\.\.>$/, ""));
			continue;
		}
		const res = /^<\.\.\. (\w+) resumed>(.*)$/.exec(rest);
		if (res) {
			const head = pending.get(pid) ?? `${res[1]}(`;
			pending.delete(pid);
			rest = head + res[2];
		}
		const call = /^(\w+)\((.*)\)\s+=\s+(-?\w+|\?)(?:<[^>]*>)?(.*)$/.exec(rest);
		if (!call) continue;
		const [, sc, argStr, ret, tail] = call;
		const ok = ret !== "?" && !ret.startsWith("-1");
		const err = ok ? null : (/(E[A-Z]+)/.exec(tail)?.[1] ?? ret);
		const here = cwd.get(pid) ?? cwd0;
		const args = splitArgs(argStr);
		if (["clone", "clone3", "fork", "vfork"].includes(sc) && ok) {
			cwd.set(Number(ret), here);
			continue;
		}
		if (sc === "chdir" && ok) {
			cwd.set(pid, path.resolve(here, unq(args[0]) ?? here));
			continue;
		}
		if (sc === "fchdir" && ok) {
			const p = fdPath(args[0]);
			if (p) cwd.set(pid, p);
			continue;
		}
		const rec = (p, base) => {
			if (p === null) return;
			writes.push({ pid, sc, path: path.resolve(base ?? here, p), ok, err });
		};
		if (sc === "open" || sc === "openat" || sc === "openat2") {
			const at = sc !== "open";
			const flags = args[at ? 2 : 1] ?? "";
			if (!WRITE_FLAGS.test(flags)) continue;
			const p = unq(args[at ? 1 : 0]);
			rec(p, at ? (fdPath(args[0]) ?? here) : here);
			continue;
		}
		if (PATH_WRITES[sc]) {
			for (const i of PATH_WRITES[sc]) rec(unq(args[i] ?? ""));
			continue;
		}
		if (AT_WRITES[sc]) {
			for (const [fi, pi] of AT_WRITES[sc]) {
				const p = unq(args[pi] ?? "");
				if (p === "" || p === null) {
					// utimensat(fd, NULL, ...) touches the fd's own file
					const fp = fdPath(args[fi]);
					if (fp) writes.push({ pid, sc, path: fp, ok, err });
					continue;
				}
				rec(p, fdPath(args[fi]) ?? here);
			}
		}
	}
	return writes;
}

export function classify(writes, roots) {
	const inside = (p) => roots.some((r) => p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`));
	const outside = writes.filter((w) => !inside(w.path));
	const group = (ws) => {
		const m = new Map();
		for (const w of ws) {
			const k = `${w.path}\t${w.ok ? "ok" : w.err}`;
			const e = m.get(k) ?? { path: w.path, result: w.ok ? "ok" : w.err, calls: new Set(), n: 0 };
			e.calls.add(w.sc);
			e.n++;
			m.set(k, e);
		}
		return [...m.values()].map((e) => ({ ...e, calls: [...e.calls].join(",") }));
	};
	return { total: writes.length, outsideOk: group(outside.filter((w) => w.ok)), outsideFailed: group(outside.filter((w) => !w.ok)) };
}
