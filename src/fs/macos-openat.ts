// The loader of the macos verified open (src/fs/addon/openat.c, ledger L-065). macos has no /proc/self/fd, so the file
// worker opens a name relative to a verified parent descriptor through this addon instead, and the host-side scan
// (src/scan/hostfs.ts) removes and renames names relative to verified descriptors through it.
//
// The addon is a prebuilt binary in src/fs/addon, one per arch. Before node loads it, this module checks that the
// addon directory is a real directory and the binary and hashes.json regular files (none a symlink), that neither the
// directory nor the binary is writable by group or other, and that the binary's sha256 matches both
// src/fs/addon/hashes.json and `ADDON_SHA256` below. The pin lives in this source too, so replacing the binary takes a
// change here as well as in hashes.json. hashes.json and the binary are each opened once with O_NOFOLLOW and
// O_NONBLOCK, checked to be regular files with fstat before any read, and read from that descriptor, so a FIFO or
// device at either name fails the check instead of blocking the load. node loads the binary only while the path still
// names the same file (device and inode) as the hashed descriptor, which stays open until the load is done.
//
// node loads an addon by path (dlopen), never from a descriptor, so a window between the hash and the load remains.
// The addon directory is write-denied in every sandbox profile, also when the ikeda checkout itself is the writable
// project (`DenyContext.addonDir` in src/paths/denies.ts), and no widening may reach it. So no sandboxed process (bash,
// the file worker) can swap the file in that window. Only the host user, who could change this source as well, can.
//
// The addon's errors carry only `errno` and `syscall`, and this module adds node's `code` and message, so an
// error reads as node's own fs error would.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import util from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";

/** The pinned sha256 of each addon binary, by file name. */
export const AddonHashes = Type.Record(Type.String(), Type.String({ pattern: "^[0-9a-f]{64}$" }));

/** The sha256 of each addon binary, by file name, as reviewed with this source. hashes.json must agree. */
export const ADDON_SHA256: Readonly<Record<string, string>> = {
	"macos-openat-arm64.node": "64542851331dea67af6afe7af2d408b6501c09729b6e4ca3bcefa42907fea08a",
};

export interface MacosOpenAt {
	/** openat(2) of one path component relative to `dirFd`. */
	openAt(dirFd: number, name: string, flags: number, mode?: number): number;
	/** mkdirat(2) of one path component relative to `dirFd`. */
	mkdirAt(dirFd: number, name: string, mode?: number): void;
	/**
	 * The entry names of the directory open at `dirFd`, without `.` and `..`, sorted by byte order. With `maxEntries`
	 * (a whole number, 0 or more), the read stops at that many names, the first in the directory's own order.
	 */
	readdirAt(dirFd: number, maxEntries?: number): string[];
	/** unlinkat(2) of one path component relative to `dirFd`. `flags` is 0 or `AT_REMOVEDIR`. */
	unlinkAt(dirFd: number, name: string, flags?: number): void;
	/** renameat(2) of one path component relative to `oldDirFd` to one relative to `newDirFd`. */
	renameAt(oldDirFd: number, oldName: string, newDirFd: number, newName: string): void;
	/** macos's open flag that refuses a symlink in any component of the path. */
	readonly O_NOFOLLOW_ANY: number;
	/** unlinkat's flag that removes an empty directory. */
	readonly AT_REMOVEDIR: number;
}

export const ADDON_DIR = fileURLToPath(new URL("./addon/", import.meta.url));

export const addonFile = (arch: string): string => `macos-openat-${arch}.node`;

/** A checked addon binary: its path, and a descriptor open on the bytes that were hashed. The caller closes `fd`. */
export interface VerifiedAddon {
	file: string;
	fd: number;
}

const GROUP_OR_OTHER_WRITE = 0o022;

/**
 * Opens a file that must be regular, without following a final symlink and without blocking on a FIFO, and checks
 * its type from the descriptor before anything reads it. Throws with nothing left open.
 */
function openRegularFile(file: string, what: string): { fd: number; stat: fs.Stats } {
	let fd: number;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") throw new Error(`${what} ${file} is missing`);
		if (code === "ELOOP") throw new Error(`${what} ${file} is not a regular file`);
		throw error;
	}
	try {
		const stat = fs.fstatSync(fd);
		if (!stat.isFile()) throw new Error(`${what} ${file} is not a regular file`);
		return { fd, stat };
	} catch (error) {
		fs.closeSync(fd);
		throw error;
	}
}

/** The first `size` bytes of the regular file open at `fd`, or fewer when it is shorter now. */
function readFd(fd: number, size: number): Buffer {
	const bytes = Buffer.alloc(size);
	let read = 0;
	while (read < size) {
		const n = fs.readSync(fd, bytes, read, size - read, read);
		if (n === 0) break;
		read += n;
	}
	return bytes.subarray(0, read);
}

/** Refuses a directory or file that is writable by group or other. */
function checkNotShared(what: string, mode: number): void {
	if ((mode & GROUP_OR_OTHER_WRITE) !== 0)
		throw new Error(`${what} is writable by group or other (mode ${(mode & 0o7777).toString(8)})`);
}

/**
 * Checks the addon in `dir` for `arch` and opens it: the directory and the binary are neither symlinks nor writable by
 * group or other, and the binary's sha256, read from the descriptor returned, matches hashes.json and `pinned`.
 * Throws on any mismatch, with nothing left open.
 */
export function openVerifiedAddon(
	dir: string,
	arch: string,
	pinned: Readonly<Record<string, string>> = ADDON_SHA256,
): VerifiedAddon {
	const root = path.resolve(dir);
	const name = addonFile(arch);
	const rootStat = fs.lstatSync(root);
	if (!rootStat.isDirectory()) throw new Error(`the macos openat addon directory ${root} is not a directory`);
	checkNotShared(`the macos openat addon directory ${root}`, rootStat.mode);
	const manifest = openRegularFile(path.join(root, "hashes.json"), "the macos openat addon manifest");
	let text: string;
	try {
		text = readFd(manifest.fd, manifest.stat.size).toString("utf8");
	} finally {
		fs.closeSync(manifest.fd);
	}
	const hashes: unknown = JSON.parse(text);
	if (!Value.Check(AddonHashes, hashes)) throw new Error(`${root}/hashes.json is malformed`);
	const listed = hashes[name];
	const expected = pinned[name];
	if (listed === undefined || expected === undefined) throw new Error(`ikeda has no macos openat addon for ${arch}`);
	if (listed !== expected)
		throw new Error(`${root}/hashes.json pins ${listed} for ${name}, ikeda's source pins ${expected}`);
	const file = path.join(root, name);
	const { fd, stat } = openRegularFile(file, "the macos openat addon");
	try {
		checkNotShared(`the macos openat addon ${file}`, stat.mode);
		const actual = createHash("sha256").update(readFd(fd, stat.size)).digest("hex");
		if (actual !== expected)
			throw new Error(`the macos openat addon ${file} has sha256 ${actual}, hashes.json pins ${expected}`);
		return { file, fd };
	} catch (error) {
		fs.closeSync(fd);
		throw error;
	}
}

/** The addon's path in `dir` for `arch`, after the checks of `openVerifiedAddon`. Throws on any mismatch. */
export function verifiedAddonPath(
	dir: string,
	arch: string,
	pinned: Readonly<Record<string, string>> = ADDON_SHA256,
): string {
	const { file, fd } = openVerifiedAddon(dir, arch, pinned);
	fs.closeSync(fd);
	return file;
}

/** Turns the addon's error into node's errno error: `code`, `errno`, `syscall`, and node's wording. */
function nodeError(error: unknown): unknown {
	if (!(error instanceof Error) || !("errno" in error) || !("syscall" in error)) return error;
	const { errno, syscall } = error;
	if (typeof errno !== "number" || typeof syscall !== "string") return error;
	const code = util.getSystemErrorName(errno);
	const out = new Error(`${code}: ${util.getSystemErrorMessage(errno)}, ${syscall}`) as NodeJS.ErrnoException;
	out.code = code;
	out.errno = errno;
	out.syscall = syscall;
	return out;
}

function translated<A extends unknown[], R>(call: (...args: A) => R): (...args: A) => R {
	return (...args) => {
		try {
			return call(...args);
		} catch (error) {
			throw nodeError(error);
		}
	};
}

/** Checks and loads the addon in `dir` for `arch`. */
export function loadMacosOpenAt(
	dir: string = ADDON_DIR,
	arch: string = process.arch,
	pinned: Readonly<Record<string, string>> = ADDON_SHA256,
): MacosOpenAt {
	const { file, fd } = openVerifiedAddon(dir, arch, pinned);
	let raw: unknown;
	try {
		// The path must still name the file that was hashed. The open descriptor keeps its inode from being reused.
		const hashed = fs.fstatSync(fd);
		const now = fs.lstatSync(file);
		if (!now.isFile() || now.dev !== hashed.dev || now.ino !== hashed.ino)
			throw new Error(`the macos openat addon ${file} changed after it was hashed`);
		raw = createRequire(import.meta.url)(file);
	} finally {
		fs.closeSync(fd);
	}
	if (typeof raw !== "object" || raw === null) throw new Error("the macos openat addon exports nothing");
	const addon = raw as Partial<MacosOpenAt>;
	const { openAt, mkdirAt, readdirAt, unlinkAt, renameAt, O_NOFOLLOW_ANY, AT_REMOVEDIR } = addon;
	if (
		typeof openAt !== "function" ||
		typeof mkdirAt !== "function" ||
		typeof readdirAt !== "function" ||
		typeof unlinkAt !== "function" ||
		typeof renameAt !== "function" ||
		typeof O_NOFOLLOW_ANY !== "number" ||
		typeof AT_REMOVEDIR !== "number"
	)
		throw new Error(
			"the macos openat addon does not export openAt, mkdirAt, readdirAt, unlinkAt, renameAt, O_NOFOLLOW_ANY, and AT_REMOVEDIR",
		);
	return {
		openAt: translated(openAt),
		mkdirAt: translated(mkdirAt),
		readdirAt: translated(readdirAt),
		unlinkAt: translated(unlinkAt),
		renameAt: translated(renameAt),
		O_NOFOLLOW_ANY,
		AT_REMOVEDIR,
	};
}

let loaded: MacosOpenAt | undefined;

/** The checked addon for this process's arch, loaded on first use. */
export function macosOpenAt(): MacosOpenAt {
	loaded ??= loadMacosOpenAt();
	return loaded;
}
