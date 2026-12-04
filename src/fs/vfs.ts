// modeled on spikes/g-0.8-file-worker/vfs.ts (G-0.8)
//
// The verified file layer of the file worker (docs/plan.md P2b `fs/worker.ts`, design "File tools inside srt"). It runs
// inside srt, in the worker process, on linux. Every open follows G-0.8's check as built, with the review's conditions:
//
//   for a read, check the path as given against the read policy, so a denied directory the kernel hides is refused by
//   name rather than reported missing;
//   resolve the path to a canonical path by hand, following symlinks only to compute where they lead, and refuse a
//   resolution that runs into a denied path;
//   check the canonical path against the policy (`names.ts`): the read list and names, or the write rules;
//   walk 1: lstat every component (none may be a symlink), and refuse a final component that is not a regular file
//   (or a directory where one is expected), so a FIFO or a device is never opened;
//   open the parent with O_DIRECTORY | O_NOFOLLOW and compare its fstat with walk 1;
//   open the final component relative to that descriptor with O_NOFOLLOW | O_NONBLOCK, compare its fstat, and refuse
//   anything but the expected type. On linux the open goes through /proc/self/fd/<parent>/<name>, node's openat. On
//   macos, which has no /proc/self/fd, it is openat(2) itself through the addon in `macos-openat.ts`, with
//   O_NOFOLLOW_ANY in place of O_NOFOLLOW (macos refuses the two together with EINVAL, and O_NOFOLLOW_ANY also refuses
//   a symlink as the final component);
//   walk 2: lstat every component again and compare;
//   only then create, truncate, read, or write. A new file or directory is created after walk 2, relative to the
//   verified parent, with O_CREAT | O_EXCL | O_NOFOLLOW. An existing file is never opened with O_TRUNC.
//
// Test-only pause points, installed only when the worker runs in test mode: "w1:<i>" between the lstats of components
// i-1 and i in walk 1, "open" between walk 1 and the opens, "post" between the opens and walk 2, "w2:<i>" in walk 2.
import fs from "node:fs";
import path from "node:path";
import { macosOpenAt } from "./macos-openat.ts";
import { type FsPolicy, Refused, readDenial, writeDenial } from "./names.ts";

const { O_RDONLY, O_WRONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_EXCL } = fs.constants;

export type PauseHook = (point: string) => Promise<void>;

type Id = { dev: bigint; ino: bigint };

const split = (abs: string): string[] => abs.split("/").filter((c) => c.length > 0);
const join = (comps: readonly string[], n: number): string => `/${comps.slice(0, n).join("/")}`;

/** Opens `name` relative to the directory open at `pfd`, never through a symlink. */
function openIn(pfd: number, name: string, flags: number, mode?: number): number {
	if (process.platform !== "darwin")
		return fs.openSync(`/proc/self/fd/${pfd}/${name}`, flags | O_NOFOLLOW | O_NONBLOCK, mode);
	// macos refuses O_NOFOLLOW with O_NOFOLLOW_ANY (EINVAL), and O_NOFOLLOW_ANY covers the final component as well.
	const addon = macosOpenAt();
	return addon.openAt(pfd, name, flags | O_NONBLOCK | addon.O_NOFOLLOW_ANY, mode);
}

/** Creates the directory `name` relative to the directory open at `pfd`. */
function mkdirIn(pfd: number, name: string): void {
	if (process.platform !== "darwin") fs.mkdirSync(`/proc/self/fd/${pfd}/${name}`);
	else macosOpenAt().mkdirAt(pfd, name, 0o777);
}

/** The entry names of the directory open at `fd`. */
function readdirOf(fd: number): string[] {
	if (process.platform !== "darwin") return fs.readdirSync(`/proc/self/fd/${fd}`);
	return macosOpenAt().readdirAt(fd);
}

const sameId = (a: Id | undefined, b: Id | undefined): boolean =>
	a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;

/** An errno error worded as node's own fs call on the original path would word it, which pi's tools show. */
export function errnoError(code: string, text: string, syscall: string, original: string): NodeJS.ErrnoException {
	const error = new Error(`${code}: ${text}, ${syscall} '${original}'`) as NodeJS.ErrnoException;
	error.code = code;
	error.syscall = syscall;
	error.path = original;
	return error;
}

/** Rewrites an fs error from a hand-made walk so it reads as the call pi's default operation would have made. */
function mirror(error: unknown, syscall: string, original: string): unknown {
	if (!(error instanceof Error) || !("code" in error)) return error;
	const match = /^([A-Z]+): ([^,]+), /.exec(error.message);
	if (!match) return error;
	return errnoError(match[1] as string, match[2] as string, syscall, original);
}

export interface Resolved {
	canon: string;
	exists: boolean;
	isDir: boolean;
}

export type OpenMode = "read" | "write" | "dir" | "create" | "mkdir";

export class Vfs {
	/** Shared with every copy, so a new policy reaches calls already running. */
	private readonly holder: { policy: FsPolicy };
	pause: PauseHook | undefined;

	constructor(policy: FsPolicy | { policy: FsPolicy }) {
		this.holder = "policy" in policy ? policy : { policy };
	}

	/** The policy every check uses now. */
	get policy(): FsPolicy {
		return this.holder.policy;
	}

	/** Swaps the policy in one assignment: every check that starts after this uses the new one. */
	setPolicy(policy: FsPolicy): void {
		this.holder.policy = policy;
	}

	/** A copy whose opens stop at test pause points. */
	withPause(pause: PauseHook): Vfs {
		const copy = new Vfs(this.holder);
		copy.pause = pause;
		return copy;
	}

	/**
	 * The canonical path, following symlinks by hand. A missing final component is allowed (exists: false), a missing
	 * intermediate one throws ENOENT.
	 */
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
			} catch (error) {
				// The kernel hides a denied directory's entries, so a symlink into one ends here: name the refusal.
				const denial = readDenial(p, this.policy);
				if (denial !== undefined) throw new Refused(`${abs}: ${denial}`);
				if ((error as NodeJS.ErrnoException).code === "ENOENT" && queue.length === 0)
					return { canon: p, exists: false, isDir: false };
				throw error;
			}
			if (st.isSymbolicLink()) {
				if (++hops > 40) throw errnoError("ELOOP", "too many symbolic links encountered", "open", abs);
				const target = fs.readlinkSync(p);
				queue = [...split(path.resolve(join(done, done.length), target)), ...queue];
				done = [];
				continue;
			}
			if (queue.length > 0 && !st.isDirectory()) throw errnoError("ENOTDIR", "not a directory", "lstat", p);
			done.push(name);
			if (queue.length === 0) return { canon: p, exists: true, isDir: st.isDirectory() };
		}
		return { canon: "/", exists: true, isDir: true };
	}

	private async walk(comps: readonly string[], tag: string): Promise<Array<Id & { stats: fs.BigIntStats }>> {
		const ids: Array<Id & { stats: fs.BigIntStats }> = [];
		for (let i = 1; i <= comps.length; i++) {
			if (i > 1 && this.pause) await this.pause(`${tag}:${i - 1}`);
			const st = fs.lstatSync(join(comps, i), { bigint: true });
			if (st.isSymbolicLink()) throw new Refused(`a path component became a symlink: ${join(comps, i)}`);
			ids.push({ dev: st.dev, ino: st.ino, stats: st });
		}
		return ids;
	}

	/**
	 * The read check on the path as given, before any symlink is followed. A denied directory is hidden by the kernel
	 * when it existed at the worker's start, so resolving a path inside it would report it missing: this names the
	 * refusal instead. The host passes every list entry both as written and canonical, so a symlinked prefix of the
	 * home directory matches either way.
	 */
	private checkAsGiven(abs: string): void {
		const denial = readDenial(path.resolve(abs), this.policy);
		if (denial !== undefined) throw new Refused(`${abs}: ${denial}`);
	}

	/** The policy check for a canonical path and an open mode. */
	check(canon: string, mode: OpenMode, original: string): void {
		const denial = mode === "read" || mode === "dir" ? readDenial(canon, this.policy) : writeDenial(canon, this.policy);
		if (denial !== undefined) throw new Refused(`${original}: ${denial}`);
	}

	/**
	 * A verified descriptor. read: a regular file, O_RDONLY. write: an existing regular file, O_WRONLY, never O_TRUNC.
	 * dir: a directory. create: a new file, O_CREAT | O_EXCL after walk 2. mkdir: a new directory after walk 2 (returns
	 * -1). Every final open is nonblocking.
	 */
	async open(abs: string, mode: OpenMode, syscall: string): Promise<number> {
		if (mode === "read" || mode === "dir") this.checkAsGiven(abs);
		let r: Resolved;
		try {
			r = this.resolve(abs);
		} catch (error) {
			throw mirror(error, syscall, abs);
		}
		const creating = mode === "create" || mode === "mkdir";
		this.check(r.canon, mode, abs);
		if (!r.exists && !creating) throw errnoError("ENOENT", "no such file or directory", syscall, abs);
		if (r.exists && creating) throw new Refused(`${abs} appeared while it was being created`);
		const comps = split(r.canon);
		if (comps.length < 2) throw new Refused(`${abs} has no parent directory ikeda can verify`);
		const name = comps[comps.length - 1] as string;
		const parentComps = comps.slice(0, -1);
		const walked = r.exists ? comps : parentComps;

		const ids1 = await this.walk(walked, "w1");
		if (r.exists) {
			const last = ids1[ids1.length - 1]?.stats;
			const wantDir = mode === "dir";
			if (last && (wantDir ? !last.isDirectory() : !last.isFile())) {
				if (wantDir) throw errnoError("ENOTDIR", "not a directory", syscall, abs);
				// node words a write that opens a directory with the path, and a read of one without it.
				if (last.isDirectory() && mode !== "read")
					throw errnoError("EISDIR", "illegal operation on a directory", "open", abs);
				if (last.isDirectory()) {
					const error = new Error("EISDIR: illegal operation on a directory, read") as NodeJS.ErrnoException;
					error.code = "EISDIR";
					error.syscall = "read";
					throw error;
				}
				throw new Refused(`${abs} is not a regular file`);
			}
		}
		if (this.pause) await this.pause("open");
		let pfd = -1;
		try {
			pfd = fs.openSync(join(parentComps, parentComps.length), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ELOOP" || code === "ENOTDIR" || code === "ENOENT")
				throw new Refused(`the parent of ${abs} changed between the check and the open`);
			throw mirror(error, syscall, abs);
		}
		let fd = -1;
		try {
			const pst = fs.fstatSync(pfd, { bigint: true });
			if (!sameId({ dev: pst.dev, ino: pst.ino }, ids1[parentComps.length - 1]))
				throw new Refused(`the parent of ${abs} changed between the check and the open`);
			if (r.exists) {
				const flags = mode === "write" ? O_WRONLY : mode === "dir" ? O_RDONLY | O_DIRECTORY : O_RDONLY;
				try {
					fd = openIn(pfd, name, flags);
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (code === "ELOOP" || (mode === "dir" && code === "ENOTDIR"))
						throw new Refused(`${abs} became a symlink between the check and the open`);
					if (code === "ENOENT") throw new Refused(`${abs} vanished between the check and the open`);
					throw mirror(error, syscall, abs);
				}
				const st = fs.fstatSync(fd, { bigint: true });
				if (!sameId({ dev: st.dev, ino: st.ino }, ids1[comps.length - 1]))
					throw new Refused(`${abs} changed between the check and the open`);
				if (mode === "dir" ? !st.isDirectory() : !st.isFile()) throw new Refused(`${abs} is not a regular file`);
				// An approval for one file: a hard link would carry the write to another name, which nothing approved.
				if (mode === "write" && this.policy.exactWritePath !== undefined && st.nlink > 1n)
					throw new Refused(
						`${abs} has another hard link, so writing it would change a file this write was not approved for`,
					);
			}
			if (this.pause) await this.pause("post");
			const ids2 = await this.walk(walked, "w2");
			for (let i = 0; i < ids1.length; i++)
				if (!sameId(ids1[i], ids2[i])) throw new Refused(`a component of ${abs} changed during the open`);
			if (mode === "create") {
				try {
					fd = openIn(pfd, name, O_WRONLY | O_CREAT | O_EXCL, 0o666);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EEXIST")
						throw new Refused(`${abs} appeared while it was being created`);
					throw mirror(error, syscall, abs);
				}
			} else if (mode === "mkdir") {
				try {
					mkdirIn(pfd, name);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EEXIST")
						throw new Refused(`${abs} appeared while it was being created`);
					throw mirror(error, syscall, abs);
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

	/**
	 * pi's `access`: a readable (and, for an edit, writable) path. A directory passes, as `access(2)` lets it, and the
	 * read that follows fails with node's own EISDIR text.
	 */
	async access(abs: string, write: boolean): Promise<void> {
		let isDir = false;
		try {
			isDir = this.resolve(abs).isDir;
		} catch {
			// open() reports the error in pi's words.
		}
		fs.closeSync(await this.open(abs, isDir ? "dir" : write ? "write" : "read", "access"));
	}

	async writeFile(abs: string, content: string): Promise<void> {
		let exists = false;
		try {
			exists = this.resolve(abs).exists;
		} catch {
			// open() reports the error in pi's words.
		}
		const fd = await this.open(abs, exists ? "write" : "create", "open");
		try {
			fs.ftruncateSync(fd, 0);
			const buffer = Buffer.from(content, "utf-8");
			let offset = 0;
			while (offset < buffer.length) offset += fs.writeSync(fd, buffer, offset, buffer.length - offset, offset);
		} finally {
			fs.closeSync(fd);
		}
	}

	/** mkdir -p: every missing component is created relative to a verified parent. */
	async mkdirp(abs: string): Promise<void> {
		let r: Resolved;
		try {
			r = this.resolve(abs);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw mirror(error, "mkdir", abs);
			await this.mkdirp(path.dirname(abs));
			r = this.resolve(abs);
		}
		if (r.exists) {
			if (r.isDir) return;
			throw errnoError("EEXIST", "file already exists", "mkdir", abs);
		}
		await this.open(abs, "mkdir", "mkdir");
	}

	async readdir(abs: string): Promise<string[]> {
		const fd = await this.open(abs, "dir", "scandir");
		try {
			return readdirOf(fd);
		} finally {
			fs.closeSync(fd);
		}
	}

	/**
	 * Metadata only, no open. A path whose canonical form is readable reports its target. A symlink to a denied target
	 * reports itself, unfollowed, and a denied path is refused.
	 */
	stat(abs: string): fs.Stats {
		this.checkAsGiven(abs);
		let r: Resolved;
		try {
			r = this.resolve(abs);
		} catch (error) {
			throw mirror(error, "stat", abs);
		}
		if (!r.exists) throw errnoError("ENOENT", "no such file or directory", "stat", abs);
		if (readDenial(r.canon, this.policy) === undefined) return fs.lstatSync(r.canon);
		const own = fs.lstatSync(abs);
		if (own.isSymbolicLink()) return own;
		this.check(r.canon, "read", abs);
		return own;
	}

	/** Whether a path exists. A denied path is refused rather than reported. */
	exists(abs: string): boolean {
		this.checkAsGiven(abs);
		let r: Resolved;
		try {
			r = this.resolve(abs);
		} catch {
			return false;
		}
		if (!r.exists) return false;
		this.check(r.canon, "read", abs);
		return true;
	}

	/**
	 * The search root of grep or find: canonical and readable, or refused. A missing root returns undefined, so pi's
	 * own tool words the error.
	 */
	searchRoot(abs: string): Resolved | undefined {
		this.checkAsGiven(abs);
		let r: Resolved;
		try {
			r = this.resolve(abs);
		} catch {
			return undefined;
		}
		if (!r.exists) return undefined;
		this.check(r.canon, "read", abs);
		if (!r.isDir) {
			// A file search opens the file: it must be a regular file, never a FIFO rg would block on.
			const st = fs.lstatSync(r.canon);
			if (!st.isFile()) throw new Refused(`${abs} is not a regular file`);
		}
		return r;
	}
}
