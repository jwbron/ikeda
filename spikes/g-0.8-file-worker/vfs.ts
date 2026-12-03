// G-0.8 spike: verified file access for the ikeda-fs worker (runs inside srt).
//
// Every open follows the check in docs/plan.md G-0.8:
//   resolve the path to a canonical path, following only symlinks whose
//   final target stays inside an allowed root;
//   walk 1: lstat every component of the canonical path (none may be a symlink);
//   open the parent directory with O_DIRECTORY | O_NOFOLLOW and fstat it;
//   open the final component relative to that parent descriptor
//   (/proc/self/fd/<parent>/<name>, the node equivalent of openat) with
//   O_NOFOLLOW, and fstat it;
//   walk 2: lstat every component again;
//   refuse unless every device and inode matches across walk 1, the fstats,
//   and walk 2.
// A new file or directory is created only after walk 2, relative to the
// verified parent descriptor, with O_CREAT | O_EXCL | O_NOFOLLOW.
//
// Test-only pause points: "w1:<i>" between the lstats of components i-1 and i
// in walk 1, "open" between walk 1 and the opens, "post" between the opens and
// walk 2, "w2:<i>" in walk 2. The pause hook is only installed in test mode.

import fs from "node:fs";
import path from "node:path";

const { O_RDONLY, O_WRONLY, O_DIRECTORY, O_NOFOLLOW, O_CREAT, O_EXCL } = fs.constants;

export class Refused extends Error {
	code = "EIKEDAREFUSED";
	constructor(message: string) {
		super(`ikeda-fs refused: ${message}`);
	}
}

export type PauseHook = (point: string) => Promise<void>;

export type VfsConfig = {
	readRoots: string[];
	writeRoots: string[];
};

type Id = { dev: bigint; ino: bigint };

function split(abs: string): string[] {
	return abs.split("/").filter((c) => c.length > 0);
}

function join(comps: string[], n: number): string {
	return `/${comps.slice(0, n).join("/")}`;
}

function inside(p: string, roots: string[]): boolean {
	return roots.some((r) => p === r || p.startsWith(r.endsWith("/") ? r : `${r}/`));
}

function sameId(a: Id | undefined, b: Id | undefined): boolean {
	return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;
}

// Rewrite an lstat error so it reads as the syscall pi's own operation would
// have made on the original path (pi's errors carry the syscall and path).
function mirror(err: unknown, syscall: string, original: string): unknown {
	if (err && typeof err === "object" && "code" in err && err instanceof Error) {
		const e = err as NodeJS.ErrnoException;
		const m = /^([A-Z]+: [^,]+), /.exec(e.message);
		if (m) {
			const out = new Error(`${m[1]}, ${syscall} '${original}'`) as NodeJS.ErrnoException;
			out.code = e.code;
			out.errno = e.errno;
			out.syscall = syscall;
			out.path = original;
			return out;
		}
	}
	return err;
}

export type Resolved = { canon: string; exists: boolean; isDir: boolean };

export class Vfs {
	readonly cfg: VfsConfig;
	pause: PauseHook | undefined;
	// Test-only comparison mode, see open().
	literal = false;

	constructor(cfg: VfsConfig) {
		this.cfg = {
			readRoots: cfg.readRoots.map((r) => fs.realpathSync(r)),
			writeRoots: cfg.writeRoots.map((r) => fs.realpathSync(r)),
		};
	}

	// Canonical path, following symlinks by hand. A missing final component is
	// allowed (exists: false), a missing intermediate one throws ENOENT.
	resolve(abs: string): Resolved {
		let queue = split(path.resolve(abs));
		let done: string[] = [];
		let hops = 0;
		while (queue.length > 0) {
			const name = queue.shift() as string;
			if (name === ".") continue;
			if (name === "..") {
				done.pop();
				continue;
			}
			const p = join([...done, name], done.length + 1);
			let st: fs.Stats;
			try {
				st = fs.lstatSync(p);
			} catch (e) {
				if ((e as NodeJS.ErrnoException).code === "ENOENT" && queue.length === 0) {
					return { canon: p, exists: false, isDir: false };
				}
				throw e;
			}
			if (st.isSymbolicLink()) {
				if (++hops > 40) throw new Refused(`too many symlinks: ${abs}`);
				const target = fs.readlinkSync(p);
				const next = path.resolve(join(done, done.length), target);
				queue = [...split(next), ...queue];
				done = [];
				continue;
			}
			if (queue.length > 0 && !st.isDirectory()) {
				const e = new Error(`ENOTDIR: not a directory, lstat '${p}'`) as NodeJS.ErrnoException;
				e.code = "ENOTDIR";
				throw e;
			}
			done.push(name);
			if (queue.length === 0) return { canon: p, exists: true, isDir: st.isDirectory() };
		}
		return { canon: "/", exists: true, isDir: true };
	}

	private async walk(comps: string[], tag: string): Promise<Id[]> {
		const ids: Id[] = [];
		for (let i = 1; i <= comps.length; i++) {
			if (i > 1 && this.pause) await this.pause(`${tag}:${i - 1}`);
			const st = fs.lstatSync(join(comps, i), { bigint: true });
			if (st.isSymbolicLink()) throw new Refused(`component became a symlink: ${join(comps, i)}`);
			ids.push({ dev: st.dev, ino: st.ino });
		}
		return ids;
	}

	// Open a verified descriptor. mode: read (file or dir, O_RDONLY), write
	// (existing file, O_WRONLY, never O_TRUNC), dir (O_DIRECTORY), create (new
	// file, O_CREAT | O_EXCL after walk 2), mkdir (new directory after walk 2,
	// returns -1).
	async open(abs: string, mode: "read" | "write" | "dir" | "create" | "mkdir", syscall: string): Promise<number> {
		let r: Resolved;
		try {
			r = this.resolve(abs);
		} catch (e) {
			throw mirror(e, syscall, abs);
		}
		const creating = mode === "create" || mode === "mkdir";
		if (!r.exists && !creating) {
			const e = new Error(`ENOENT: no such file or directory, ${syscall} '${abs}'`) as NodeJS.ErrnoException;
			e.code = "ENOENT";
			e.syscall = syscall;
			e.path = abs;
			throw e;
		}
		if (r.exists && creating) throw new Refused(`exists: ${abs}`);
		const roots = mode === "read" || mode === "dir" ? this.cfg.readRoots : this.cfg.writeRoots;
		if (!inside(r.canon, roots)) throw new Refused(`outside the allowed roots: ${abs} -> ${r.canon}`);
		const comps = split(r.canon);
		if (comps.length < 2) throw new Refused(`no parent: ${abs}`);
		const name = comps[comps.length - 1] as string;
		const parentComps = comps.slice(0, -1);
		const walked = r.exists ? comps : parentComps;

		const ids1 = await this.walk(walked, "w1");
		if (this.pause) await this.pause("open");
		let pfd = -1;
		if (!this.literal) try {
			pfd = fs.openSync(join(parentComps, parentComps.length), O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
		} catch (e) {
			const code = (e as NodeJS.ErrnoException).code;
			// a symlink opened with O_DIRECTORY | O_NOFOLLOW fails ELOOP or ENOTDIR
			if (code === "ELOOP" || code === "ENOTDIR" || code === "ENOENT") throw new Refused(`parent changed between walk and open: ${abs}`);
			throw e;
		}
		let fd = -1;
		try {
			if (!this.literal) {
				const pst = fs.fstatSync(pfd, { bigint: true });
				if (!sameId({ dev: pst.dev, ino: pst.ino }, ids1[parentComps.length - 1])) {
					throw new Refused(`parent changed between walk and open: ${abs}`);
				}
			}
			// literal: the plan's wording taken as is, a full-path open with
			// O_NOFOLLOW and, for a new file, O_CREAT before walk 2
			const rel = this.literal ? r.canon : `/proc/self/fd/${pfd}/${name}`;
			if (this.literal && mode === "create") {
				try {
					fd = fs.openSync(rel, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o666);
				} catch (e) {
					if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Refused(`create raced: ${abs}`);
					throw mirror(e, syscall, abs);
				}
			}
			if (r.exists) {
				const flags = mode === "write" ? O_WRONLY : mode === "dir" ? O_RDONLY | O_DIRECTORY : O_RDONLY;
				try {
					fd = fs.openSync(rel, flags | O_NOFOLLOW);
				} catch (e) {
					const code = (e as NodeJS.ErrnoException).code;
					if (code === "ELOOP" || (mode === "dir" && code === "ENOTDIR")) throw new Refused(`final component became a symlink: ${abs}`);
					if (code === "ENOENT") throw new Refused(`final component vanished between walk and open: ${abs}`);
					throw mirror(e, syscall, abs);
				}
				const st = fs.fstatSync(fd, { bigint: true });
				if (!sameId({ dev: st.dev, ino: st.ino }, ids1[comps.length - 1])) {
					throw new Refused(`file changed between walk and open: ${abs}`);
				}
			}
			if (this.pause) await this.pause("post");
			const ids2 = await this.walk(walked, "w2");
			for (let i = 0; i < ids1.length; i++) {
				if (!sameId(ids1[i], ids2[i])) throw new Refused(`component changed during open: ${join(walked, i + 1)}`);
			}
			if (mode === "create" && !this.literal) {
				try {
					fd = fs.openSync(rel, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o666);
				} catch (e) {
					if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Refused(`create raced: ${abs}`);
					throw mirror(e, syscall, abs);
				}
			} else if (mode === "mkdir") {
				try {
					fs.mkdirSync(rel);
				} catch (e) {
					if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Refused(`mkdir raced: ${abs}`);
					throw mirror(e, syscall, abs);
				}
			}
			const out = fd;
			fd = -1;
			return out;
		} finally {
			if (fd >= 0) fs.closeSync(fd);
			if (pfd >= 0) fs.closeSync(pfd);
		}
	}

	async readFile(abs: string): Promise<Buffer> {
		const fd = await this.open(abs, "read", "open");
		try {
			return fs.readFileSync(fd);
		} finally {
			fs.closeSync(fd);
		}
	}

	async access(abs: string, write: boolean): Promise<void> {
		const fd = await this.open(abs, write ? "write" : "read", "access");
		fs.closeSync(fd);
	}

	async writeFile(abs: string, content: string): Promise<void> {
		let r: Resolved | undefined;
		try {
			r = this.resolve(abs);
		} catch {
			r = undefined;
		}
		const fd = await this.open(abs, r?.exists ? "write" : "create", "open");
		try {
			fs.ftruncateSync(fd, 0);
			const buf = Buffer.from(content, "utf-8");
			let off = 0;
			while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off, off);
		} finally {
			fs.closeSync(fd);
		}
	}

	// mkdir -p: every missing component is created relative to a verified parent.
	async mkdirp(abs: string): Promise<void> {
		let r: Resolved;
		try {
			r = this.resolve(abs);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw mirror(e, "mkdir", abs);
			await this.mkdirp(path.dirname(abs));
			r = this.resolve(abs);
		}
		if (r.exists) {
			if (r.isDir) return;
			const e = new Error(`EEXIST: file already exists, mkdir '${abs}'`) as NodeJS.ErrnoException;
			e.code = "EEXIST";
			throw e;
		}
		await this.open(abs, "mkdir", "mkdir");
	}

	async readdir(abs: string): Promise<string[]> {
		const fd = await this.open(abs, "dir", "scandir");
		try {
			return fs.readdirSync(`/proc/self/fd/${fd}`);
		} finally {
			fs.closeSync(fd);
		}
	}

	// Metadata only, no open: canonical path inside the read roots, then lstat.
	// A symlink whose target is outside the roots reports itself, unfollowed.
	stat(abs: string): fs.Stats {
		let r: Resolved;
		try {
			r = this.resolve(abs);
		} catch (e) {
			throw mirror(e, "stat", abs);
		}
		if (!r.exists) throw mirror(Object.assign(new Error(`ENOENT: no such file or directory, lstat '${abs}'`), { code: "ENOENT" }), "stat", abs);
		if (!inside(r.canon, this.cfg.readRoots)) return fs.lstatSync(abs);
		return fs.lstatSync(r.canon);
	}

	exists(abs: string): boolean {
		try {
			const r = this.resolve(abs);
			if (!r.exists) return false;
			if (!inside(r.canon, this.cfg.readRoots)) throw new Refused(`outside the allowed roots: ${abs} -> ${r.canon}`);
			return true;
		} catch (e) {
			if (e instanceof Refused) throw e;
			return false;
		}
	}

	// Search roots for grep and find: canonical, inside the read roots.
	checkSearchRoot(abs: string): void {
		let r: Resolved;
		try {
			r = this.resolve(abs);
		} catch {
			return; // missing: let pi's own tool produce its error
		}
		if (r.exists && !inside(r.canon, this.cfg.readRoots)) throw new Refused(`outside the allowed roots: ${abs} -> ${r.canon}`);
	}
}
