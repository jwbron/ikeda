// Host-side file operations on sandbox-writable paths (docs/plan.md P3a `scan/hostfs.ts`, design "Protected paths and
// the post-command scan"): the scan's copies, reverts, removals, and quarantine moves, the stub sweep
// (`safeRemoveStub`), and the writes the human approves (`approval/lane.ts`: a replacement checked against the file the
// human saw, `SafeWriteOptions.expected`, or a new file made with O_EXCL, `safeCreateNew`). A sandboxed process may swap any
// component under a writable root for a symlink at any moment, so nothing here looks a path up by its full name after
// checking it.
//
// The mutations here (writes, removals, quarantine moves) run under post-command writer exclusion: the scan calls them
// only after `killCommandTree` has finished, so no sandboxed process is left to race them. The checks below still hold
// without that, a swap making an operation fail rather than reach outside the root, but a file the scan reads, copies,
// or moves can only be trusted to stay what was checked while no writer is alive.
//
// Every operation opens the trusted root by walking its components from `/`, and then each component of the relative
// path in turn, relative to the descriptor of the one before: lstat it (refusing a symlink, and anything but a
// directory before the last), open it with O_NOFOLLOW and O_NONBLOCK, and compare the descriptor's device and inode
// with the lstat. A symlink anywhere in the root's own path is refused too, so the root must be canonical. The last
// component is then read, created, renamed, or unlinked relative to its verified parent descriptor, so a swap after
// the check moves nothing outside the root. On linux the descriptor-relative calls go through /proc/self/fd/<fd>/<name>.
// On macos, which has no /proc/self/fd, they are openat(2), mkdirat(2), unlinkat(2), and renameat(2) through the addon
// in `fs/macos-openat.ts`, with O_NOFOLLOW_ANY in place of O_NOFOLLOW (macos refuses the two together), and the lstat
// before each open is by path, a first check only: the descriptor's device, inode, and type decide. Every descriptor
// opened is closed on every path out, an error included.
//
// A read refuses a symlink or anything but a regular file as the last component, a file with more than one hard link
// (another name for it may lie outside the root), and a file over `maxBytes` (`MAX_SAFE_READ_BYTES` by default). A
// write refuses a symlink, a directory, or a FIFO there, writes a temporary file, and renames that over the target, so
// a hard link from the target to a file outside the root is replaced, never written through. The temporary file is
// made in `stagingDir` when the caller gives one (a host-only private directory) on the target's file system, and
// beside the target otherwise. A removal acts on the last component itself, a symlink as a link, never following it.
//
// A quarantine move takes a private directory (mode 0700 or tighter, owned by this user, no symlink in its path),
// makes a new unique slot directory in it, and moves the entry into the slot, so it never replaces anything. A file
// with one link is renamed. A file with more than one link, or one on another file system than the quarantine
// (EXDEV), is copied (at most `maxBytes`) from its verified descriptor into a new file the slot did not hold, which is
// synced and closed, and only then is the source name unlinked, so the quarantine never shares an inode with a file
// outside it. A directory, a symlink, or anything else moves only by rename, and EXDEV refuses it. Before a directory
// moves, its tree is walked without following a symlink, and each regular file in it with more than one link is
// replaced in place by an independent copy (at most `maxBytes` in all, and `MAX_QUARANTINE_TREE_ENTRIES` entries), so
// no hard link left outside the quarantine shares an inode with what it holds.
//
// A creation (`safeCreateNew`, for `/ikeda restore`) never replaces anything: a file is opened with O_CREAT and O_EXCL
// relative to its verified parent, and a directory is built under a temporary name in the same parent and renamed into
// place only while nothing is at its name (a rename never replaces a regular file or a non-empty directory). What a
// failed creation made is removed, so a retry finds the name free.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { macosOpenAt } from "../fs/macos-openat.ts";
import type { StubRemoval } from "../paths/stubs.ts";

const { O_RDONLY, O_WRONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_EXCL } = fs.constants;

/** The largest file `safeReadFile` reads and `safeMoveToQuarantine` copies, unless the caller gives another. */
export const MAX_SAFE_READ_BYTES = 16 * 1024 * 1024;

/** The most entries `safeMoveToQuarantine` walks in a directory it moves, to copy out its hard-linked files. */
export const MAX_QUARANTINE_TREE_ENTRIES = 100_000;

const COPY_CHUNK_BYTES = 64 * 1024;

/** A path the host refuses to touch: a symlink, an unexpected file type, or a component that changed under a check. */
export class HostFsRefused extends Error {
	override name = "HostFsRefused";
}

const onDarwin = (): boolean => process.platform === "darwin";
const procPath = (dirFd: number, name: string): string => `/proc/self/fd/${dirFd}/${name}`;
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

function noEntry(display: string, syscall: string): NodeJS.ErrnoException {
	const error = new Error(`ENOENT: no such file or directory, ${syscall} '${display}'`) as NodeJS.ErrnoException;
	error.code = "ENOENT";
	error.syscall = syscall;
	error.path = display;
	return error;
}

/** Closes a descriptor on a path that is already failing, keeping that failure as the one reported. */
function closeQuietly(fd: number): void {
	try {
		fs.closeSync(fd);
	} catch {
		// The error that led here is the one the caller sees.
	}
}

/** The components of a relative path: no empty, `.`, or `..` component, no NUL, not absolute. */
function components(relPath: string): string[] {
	const parts = relPath.split("/");
	if (relPath.length === 0 || relPath.includes("\0") || parts.some((p) => p === "" || p === "." || p === ".."))
		throw new HostFsRefused(`${JSON.stringify(relPath)} is not a plain relative path`);
	return parts;
}

/** Opens `name` relative to the directory open at `dirFd`, never through a symlink, never blocking. */
function openIn(dirFd: number, name: string, flags: number, mode?: number): number {
	if (!onDarwin()) return fs.openSync(procPath(dirFd, name), flags | O_NOFOLLOW | O_NONBLOCK, mode);
	const addon = macosOpenAt();
	return addon.openAt(dirFd, name, flags | O_NONBLOCK | addon.O_NOFOLLOW_ANY, mode);
}

function mkdirIn(dirFd: number, name: string, mode: number): void {
	if (!onDarwin()) fs.mkdirSync(procPath(dirFd, name), { mode });
	else macosOpenAt().mkdirAt(dirFd, name, mode);
}

function unlinkIn(dirFd: number, name: string, directory: boolean): void {
	if (!onDarwin()) {
		if (directory) fs.rmdirSync(procPath(dirFd, name));
		else fs.unlinkSync(procPath(dirFd, name));
		return;
	}
	const addon = macosOpenAt();
	addon.unlinkAt(dirFd, name, directory ? addon.AT_REMOVEDIR : 0);
}

function renameIn(fromFd: number, fromName: string, toFd: number, toName: string): void {
	if (!onDarwin()) fs.renameSync(procPath(fromFd, fromName), procPath(toFd, toName));
	else macosOpenAt().renameAt(fromFd, fromName, toFd, toName);
}

/** The names in the directory open at `dirFd`. */
function listIn(dirFd: number): string[] {
	return onDarwin() ? macosOpenAt().readdirAt(dirFd) : fs.readdirSync(procPath(dirFd, "."));
}

/** Removes an entry after a failed operation, keeping the operation's own error as the one reported. */
function removeQuietly(dirFd: number, name: string, directory: boolean): void {
	try {
		unlinkIn(dirFd, name, directory);
	} catch {
		// The failed operation's error is the one the caller sees.
	}
}

/** The lstat of `name` in the directory open at `dirFd` (whose path is `dirPath`), or undefined when it is absent. */
function lstatIn(dirFd: number, dirPath: string, name: string): fs.BigIntStats | undefined {
	const at = onDarwin() ? path.join(dirPath, name) : procPath(dirFd, name);
	return fs.lstatSync(at, { bigint: true, throwIfNoEntry: false });
}

const sameFile = (a: fs.BigIntStats, b: fs.BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino;

/** A verified directory descriptor for the parent of the last component, which the caller closes. */
interface Parent {
	fd: number;
	path: string;
	name: string;
	display: string;
}

/** Opens the directory `name` relative to `dirFd`, refusing a symlink or a swap between the lstat and the open. */
function openChildDir(dirFd: number, dirPath: string, name: string, display: string): number {
	const here = path.join(dirPath, name);
	const before = lstatIn(dirFd, dirPath, name);
	if (before === undefined) throw noEntry(display, "open");
	if (before.isSymbolicLink()) throw new HostFsRefused(`${here} is a symlink`);
	if (!before.isDirectory()) throw new HostFsRefused(`${here} is not a directory`);
	let fd: number;
	try {
		fd = openIn(dirFd, name, O_RDONLY | O_DIRECTORY);
	} catch (error) {
		const code = codeOf(error);
		if (code === "ELOOP" || code === "ENOTDIR" || code === "ENOENT")
			throw new HostFsRefused(`${here} changed between the check and the open`);
		throw error;
	}
	try {
		const after = fs.fstatSync(fd, { bigint: true });
		if (!after.isDirectory() || !sameFile(before, after))
			throw new HostFsRefused(`${here} changed between the check and the open`);
		return fd;
	} catch (error) {
		closeQuietly(fd);
		throw error;
	}
}

/**
 * Walks from the directory open at `fd` (at `dirPath`) through `parts`, one verified descriptor at a time. Takes
 * ownership of `fd`: it is closed on the way, or on any error.
 */
function walkDirs(
	fd: number,
	dirPath: string,
	parts: readonly string[],
	display: string,
): { fd: number; path: string } {
	let current = fd;
	let currentPath = dirPath;
	try {
		for (const part of parts) {
			const child = openChildDir(current, currentPath, part, display);
			const previous = current;
			current = child;
			currentPath = path.join(currentPath, part);
			fs.closeSync(previous);
		}
		return { fd: current, path: currentPath };
	} catch (error) {
		closeQuietly(current);
		throw error;
	}
}

/**
 * Opens an absolute directory by walking its components from `/`, so a symlink anywhere in it is refused. The caller
 * closes the descriptor.
 */
function openAbsoluteDir(dir: string, what: string): number {
	if (!path.isAbsolute(dir)) throw new HostFsRefused(`${what} ${dir} is not absolute`);
	const parts = dir.split("/").filter((part) => part !== "");
	if (parts.some((part) => part === "." || part === ".." || part.includes("\0")))
		throw new HostFsRefused(`${what} ${dir} is not a canonical path`);
	return walkDirs(fs.openSync("/", O_RDONLY | O_DIRECTORY | O_NONBLOCK), "/", parts, dir).fd;
}

/**
 * Opens a directory only this user can enter: walked from `/` without a symlink, owned by this user, and with no
 * permission bit for group or other. The caller closes the descriptor.
 */
function openPrivateDir(dir: string, what: string): number {
	const fd = openAbsoluteDir(dir, what);
	try {
		checkPrivate(fd, `${what} ${dir}`);
		return fd;
	} catch (error) {
		closeQuietly(fd);
		throw error;
	}
}

/** Refuses `dir` unless it is a directory reached from `/` without a symlink anywhere in its path. */
export function checkRealDir(dir: string, what: string): void {
	fs.closeSync(openAbsoluteDir(dir, what));
}

/**
 * Refuses `dir` unless it is a directory reached from `/` without a symlink, owned by this user, and with no permission
 * bit for group or other.
 */
export function checkPrivateRealDir(dir: string, what: string): void {
	fs.closeSync(openPrivateDir(dir, what));
}

function checkPrivate(fd: number, what: string): void {
	const stat = fs.fstatSync(fd, { bigint: true });
	if (!stat.isDirectory()) throw new HostFsRefused(`${what} is not a directory`);
	if (process.getuid !== undefined && stat.uid !== BigInt(process.getuid()))
		throw new HostFsRefused(`${what} is not owned by this user`);
	if ((stat.mode & 0o077n) !== 0n)
		throw new HostFsRefused(`${what} is open to group or other (mode ${(stat.mode & 0o7777n).toString(8)})`);
}

/** Walks from `root` to the parent of the last component of `relPath`, one verified descriptor at a time. */
function openParent(root: string, relPath: string): Parent {
	const parts = components(relPath);
	const display = path.join(root, relPath);
	const rootFd = openAbsoluteDir(root, "the root");
	const parent = walkDirs(rootFd, root, parts.slice(0, -1), display);
	return { fd: parent.fd, path: parent.path, name: parts[parts.length - 1] as string, display };
}

function withParent<T>(root: string, relPath: string, use: (parent: Parent) => T): T {
	const parent = openParent(root, relPath);
	try {
		return use(parent);
	} finally {
		closeQuietly(parent.fd);
	}
}

/** Opens the last component as a regular file, refusing a symlink, a FIFO, a device, a directory, or a swap. */
function openRegularIn(parent: Parent, flags: number): { fd: number; stat: fs.BigIntStats } {
	const before = lstatIn(parent.fd, parent.path, parent.name);
	if (before === undefined) throw noEntry(parent.display, "open");
	if (before.isSymbolicLink()) throw new HostFsRefused(`${parent.display} is a symlink`);
	if (!before.isFile()) throw new HostFsRefused(`${parent.display} is not a regular file`);
	let fd: number;
	try {
		fd = openIn(parent.fd, parent.name, flags);
	} catch (error) {
		const code = codeOf(error);
		if (code === "ELOOP" || code === "ENOENT")
			throw new HostFsRefused(`${parent.display} changed between the check and the open`);
		throw error;
	}
	try {
		const stat = fs.fstatSync(fd, { bigint: true });
		if (!stat.isFile() || !sameFile(before, stat))
			throw new HostFsRefused(`${parent.display} changed between the check and the open`);
		return { fd, stat };
	} catch (error) {
		closeQuietly(fd);
		throw error;
	}
}

function checkSize(stat: fs.BigIntStats, maxBytes: number, display: string): void {
	if (stat.size > BigInt(maxBytes))
		throw new HostFsRefused(`${display} holds ${stat.size} bytes, over the ${maxBytes} byte limit`);
}

/**
 * Reads the open file from the start in chunks, handing each to `use`, and refuses it once it passes `maxBytes`, so
 * a file that grew after its fstat is bounded too.
 */
function readChunks(fd: number, maxBytes: number, display: string, use: (chunk: Buffer) => void): void {
	let total = 0;
	for (;;) {
		const chunk = Buffer.alloc(Math.min(COPY_CHUNK_BYTES, maxBytes - total + 1));
		const n = fs.readSync(fd, chunk, 0, chunk.length, total);
		if (n === 0) return;
		total += n;
		if (total > maxBytes) throw new HostFsRefused(`${display} is over the ${maxBytes} byte limit`);
		use(chunk.subarray(0, n));
	}
}

function writeAll(fd: number, bytes: Uint8Array): void {
	let offset = 0;
	while (offset < bytes.length) offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
}

export interface SafeReadOptions {
	/** The largest file read, in bytes. Defaults to `MAX_SAFE_READ_BYTES`. */
	maxBytes?: number;
}

/** A regular file's bytes and its identity, read through one open descriptor. */
export interface FileSnapshot {
	bytes: Buffer;
	dev: bigint;
	ino: bigint;
}

/** The open regular file's snapshot. Refuses a file with more than one hard link and one over `maxBytes`. */
function readSnapshot(parent: Parent, maxBytes: number): FileSnapshot {
	const { fd, stat } = openRegularIn(parent, O_RDONLY);
	try {
		if (stat.nlink > 1n) throw new HostFsRefused(`${parent.display} has ${stat.nlink} hard links`);
		checkSize(stat, maxBytes, parent.display);
		const chunks: Buffer[] = [];
		readChunks(fd, maxBytes, parent.display, (chunk) => chunks.push(chunk));
		return { bytes: Buffer.concat(chunks), dev: stat.dev, ino: stat.ino };
	} finally {
		closeQuietly(fd);
	}
}

/**
 * The bytes of the regular file at `relPath` below `root`. Refuses a file with more than one hard link and one over
 * `maxBytes`.
 */
export function safeReadFile(root: string, relPath: string, options: SafeReadOptions = {}): Buffer {
	return safeReadSnapshot(root, relPath, options).bytes;
}

/** As `safeReadFile`, with the file's device and inode, so a later write can check it is still the same file. */
export function safeReadSnapshot(root: string, relPath: string, options: SafeReadOptions = {}): FileSnapshot {
	const maxBytes = options.maxBytes ?? MAX_SAFE_READ_BYTES;
	return withParent(root, relPath, (parent) => readSnapshot(parent, maxBytes));
}

/** Refuses unless the file at the target is still `expected`: the same device, inode, and bytes. */
function checkExpected(parent: Parent, expected: FileSnapshot): void {
	let now: FileSnapshot;
	try {
		now = readSnapshot(parent, expected.bytes.length);
	} catch (error) {
		if (error instanceof HostFsRefused || codeOf(error) === "ENOENT")
			throw new HostFsRefused(`${parent.display} changed since it was read`);
		throw error;
	}
	if (now.dev !== expected.dev || now.ino !== expected.ino || !now.bytes.equals(expected.bytes))
		throw new HostFsRefused(`${parent.display} changed since it was read`);
}

/** Refuses anything at the target but a regular file, so a rename never replaces a link, directory, or FIFO. */
function checkWriteTarget(parent: Parent): fs.BigIntStats | undefined {
	const existing = lstatIn(parent.fd, parent.path, parent.name);
	if (existing?.isSymbolicLink()) throw new HostFsRefused(`${parent.display} is a symlink`);
	if (existing !== undefined && !existing.isFile()) throw new HostFsRefused(`${parent.display} is not a regular file`);
	return existing;
}

export interface SafeWriteOptions {
	/** Permission bits only. Defaults to the replaced file's, or 0644 for a new file. */
	mode?: number;
	/**
	 * A host-only private directory (mode 0700 or tighter, owned by this user, no symlink in its path) for the
	 * temporary file, used when it is on the target's file system, so the temporary file never appears in a
	 * sandbox-writable directory.
	 */
	stagingDir?: string;
	/**
	 * The file the write may replace (`safeReadSnapshot`): checked before the temporary file is made and again just
	 * before the rename, which is refused when anything else is at the target, nothing included.
	 */
	expected?: FileSnapshot;
}

const tempName = (): string => `.ikeda-${randomBytes(8).toString("hex")}.tmp`;

/**
 * Writes `bytes` to `relPath` below `root` through a temporary file renamed over the target. The parent directory
 * must exist.
 */
export function safeWriteFile(root: string, relPath: string, bytes: Uint8Array, options: SafeWriteOptions = {}): void {
	withParent(root, relPath, (parent) => {
		if (options.expected !== undefined) checkExpected(parent, options.expected);
		const existing = checkWriteTarget(parent);
		const bits = (options.mode ?? (existing ? Number(existing.mode) : 0o644)) & 0o777;
		const stagingFd =
			options.stagingDir === undefined ? undefined : openPrivateDir(options.stagingDir, "the staging directory");
		try {
			const sameDevice =
				stagingFd !== undefined &&
				fs.fstatSync(stagingFd, { bigint: true }).dev === fs.fstatSync(parent.fd, { bigint: true }).dev;
			const tempDirFd = stagingFd !== undefined && sameDevice ? stagingFd : parent.fd;
			const temp = tempName();
			let fileFd: number | undefined = openIn(tempDirFd, temp, O_WRONLY | O_CREAT | O_EXCL, 0o600);
			let placed = false;
			try {
				writeAll(fileFd, bytes);
				fs.fchmodSync(fileFd, bits);
				const done = fileFd;
				fileFd = undefined;
				fs.closeSync(done);
				checkWriteTarget(parent);
				if (options.expected !== undefined) checkExpected(parent, options.expected);
				renameIn(tempDirFd, temp, parent.fd, parent.name);
				placed = true;
			} finally {
				if (fileFd !== undefined) closeQuietly(fileFd);
				if (!placed) removeQuietly(tempDirFd, temp, false);
			}
		} finally {
			if (stagingFd !== undefined) closeQuietly(stagingFd);
		}
	});
}

/**
 * Makes the directory `relPath` below `root` with `mode`, relative to its verified parent. A directory already there is
 * left as it is, and anything else there (a symlink included) is refused. The parent must exist.
 */
export function safeMakeDir(root: string, relPath: string, mode = 0o755): void {
	withParent(root, relPath, (parent) => {
		const existing = lstatIn(parent.fd, parent.path, parent.name);
		if (existing?.isSymbolicLink()) throw new HostFsRefused(`${parent.display} is a symlink`);
		if (existing !== undefined && !existing.isDirectory())
			throw new HostFsRefused(`${parent.display} is not a directory`);
		if (existing === undefined) mkdirIn(parent.fd, parent.name, mode & 0o777);
	});
}

/** Removes the file, symlink (as a link), or empty directory at `relPath` below `root`. */
export function safeRemove(root: string, relPath: string): void {
	withParent(root, relPath, (parent) => {
		const existing = lstatIn(parent.fd, parent.path, parent.name);
		if (existing === undefined) throw noEntry(parent.display, "unlink");
		unlinkIn(parent.fd, parent.name, existing.isDirectory());
	});
}

/**
 * Removes srt's leftover placeholder at `relPath` below `root` (`paths/stubs.ts`): an empty regular file with no write
 * permission bit, or an empty directory. Anything else there is kept: a file with content or a write bit, a non-empty
 * directory, or any other type. A symlink anywhere on the way, the last component included, is refused, never followed.
 * A directory is removed with rmdir, which fails on one that is no longer empty.
 */
export function safeRemoveStub(root: string, relPath: string): StubRemoval {
	return withParent(root, relPath, (parent) => {
		const existing = lstatIn(parent.fd, parent.path, parent.name);
		if (existing === undefined) return { removed: false, absent: true };
		if (existing.isSymbolicLink()) throw new HostFsRefused(`${parent.display} is a symlink`);
		if (existing.isDirectory()) {
			const fd = openChildDir(parent.fd, parent.path, parent.name, parent.display);
			try {
				if (listIn(fd).length > 0) return { removed: false, kept: "a directory that is not empty" };
			} finally {
				closeQuietly(fd);
			}
			try {
				unlinkIn(parent.fd, parent.name, true);
			} catch (error) {
				const code = codeOf(error);
				if (code === "ENOTEMPTY" || code === "EEXIST") return { removed: false, kept: "a directory that is not empty" };
				throw error;
			}
			return { removed: true };
		}
		if (!existing.isFile()) return { removed: false, kept: "neither a regular file nor a directory" };
		const { fd, stat } = openRegularIn(parent, O_RDONLY);
		try {
			if (stat.size !== 0n) return { removed: false, kept: "a file that is not empty" };
			if ((stat.mode & 0o222n) !== 0n) return { removed: false, kept: "a file with a write permission bit" };
			const now = lstatIn(parent.fd, parent.path, parent.name);
			if (now === undefined || !sameFile(now, stat))
				throw new HostFsRefused(`${parent.display} changed between the check and the removal`);
			unlinkIn(parent.fd, parent.name, false);
			return { removed: true };
		} finally {
			closeQuietly(fd);
		}
	});
}

/** A new slot directory in the quarantine, open and private. */
interface Slot {
	fd: number;
	name: string;
	path: string;
}

/** Makes a new uniquely named 0700 directory in the quarantine and opens it, refusing one that already existed. */
function makeSlot(quarantineFd: number, quarantineDir: string): Slot {
	const name = randomBytes(16).toString("hex");
	mkdirIn(quarantineFd, name, 0o700);
	const slotPath = path.join(quarantineDir, name);
	try {
		const fd = openChildDir(quarantineFd, quarantineDir, name, slotPath);
		try {
			checkPrivate(fd, `the quarantine slot ${slotPath}`);
			if ((onDarwin() ? macosOpenAt().readdirAt(fd) : fs.readdirSync(procPath(fd, "."))).length > 0)
				throw new HostFsRefused(`the quarantine slot ${slotPath} is not empty`);
			return { fd, name, path: slotPath };
		} catch (error) {
			closeQuietly(fd);
			throw error;
		}
	} catch (error) {
		removeQuietly(quarantineFd, name, true);
		throw error;
	}
}

/**
 * Copies the open source file (at most `maxBytes`) into a new 0600 file `name` in the slot, synced and closed. A failed
 * copy, a failed close included, leaves no file behind.
 */
function copyIntoSlot(sourceFd: number, slot: Slot, name: string, maxBytes: number, display: string): void {
	let destFd: number | undefined = openIn(slot.fd, name, O_WRONLY | O_CREAT | O_EXCL, 0o600);
	try {
		const fd = destFd;
		readChunks(sourceFd, maxBytes, display, (chunk) => writeAll(fd, chunk));
		fs.fsyncSync(fd);
		destFd = undefined;
		fs.closeSync(fd);
	} catch (error) {
		if (destFd !== undefined) closeQuietly(destFd);
		removeQuietly(slot.fd, name, false);
		throw error;
	}
}

/**
 * Moves a regular file into the slot: a rename when it has one link, or a copy into an independent inode followed by
 * an unlink of the source when it has more, or when the rename fails with EXDEV. The copy is removed from the slot
 * when the source changed during the copy or its unlink fails, so the source stays the only copy.
 */
function quarantineRegularFile(parent: Parent, slot: Slot, maxBytes: number): void {
	const { fd, stat } = openRegularIn(parent, O_RDONLY);
	try {
		if (stat.nlink === 1n) {
			try {
				renameIn(parent.fd, parent.name, slot.fd, parent.name);
				return;
			} catch (error) {
				if (codeOf(error) !== "EXDEV") throw error;
			}
		}
		checkSize(stat, maxBytes, parent.display);
		copyIntoSlot(fd, slot, parent.name, maxBytes, parent.display);
		try {
			const now = lstatIn(parent.fd, parent.path, parent.name);
			if (now === undefined || !sameFile(now, stat))
				throw new HostFsRefused(`${parent.display} changed while it was copied to the quarantine`);
			unlinkIn(parent.fd, parent.name, false);
		} catch (error) {
			removeQuietly(slot.fd, parent.name, false);
			throw error;
		}
	} finally {
		closeQuietly(fd);
	}
}

export interface SafeQuarantineOptions {
	/**
	 * The largest file copied when a rename cannot move it, and the most bytes copied out of a directory's hard-linked
	 * files, in bytes. Defaults to `MAX_SAFE_READ_BYTES`.
	 */
	maxBytes?: number;
	/** The most entries walked in a directory. Defaults to `MAX_QUARANTINE_TREE_ENTRIES`. */
	maxEntries?: number;
}

/** What is left of the limits on the copies one directory's quarantine makes. */
interface TreeBudget {
	bytes: number;
	entries: number;
}

/**
 * Replaces the regular file `name` (open as a directory entry under `dirFd`) with an independent copy when it has more
 * than one link: the bytes go to a new file beside it, which is synced and renamed over the name, so the other links
 * keep the old inode. The copy counts against `budget`.
 */
function isolateLinkedFile(dirFd: number, dirPath: string, name: string, display: string, budget: TreeBudget): void {
	const parent: Parent = { fd: dirFd, path: dirPath, name, display };
	const { fd, stat } = openRegularIn(parent, O_RDONLY);
	try {
		if (stat.nlink <= 1n) return;
		if (stat.size > BigInt(budget.bytes))
			throw new HostFsRefused(`${display} has hard links and holds more than the ${budget.bytes} bytes left to copy`);
		const temp = tempName();
		let tempFd: number | undefined = openIn(dirFd, temp, O_WRONLY | O_CREAT | O_EXCL, 0o600);
		let placed = false;
		try {
			const out = tempFd;
			let copied = 0;
			readChunks(fd, budget.bytes, display, (chunk) => {
				writeAll(out, chunk);
				copied += chunk.length;
			});
			fs.fchmodSync(out, Number(stat.mode & 0o777n));
			fs.fsyncSync(out);
			tempFd = undefined;
			fs.closeSync(out);
			const now = lstatIn(dirFd, dirPath, name);
			if (now === undefined || !sameFile(now, stat))
				throw new HostFsRefused(`${display} changed while it was copied out of its hard links`);
			renameIn(dirFd, temp, dirFd, name);
			placed = true;
			budget.bytes -= copied;
		} finally {
			if (tempFd !== undefined) closeQuietly(tempFd);
			if (!placed) removeQuietly(dirFd, temp, false);
		}
	} finally {
		closeQuietly(fd);
	}
}

/**
 * Walks the directory open at `dirFd` (at `dirPath`) without following a symlink, and replaces every regular file in
 * it with more than one link by an independent copy (`isolateLinkedFile`). Refuses a tree past the budget's entries.
 */
function isolateHardLinks(dirFd: number, dirPath: string, display: string, budget: TreeBudget): void {
	for (const name of listIn(dirFd)) {
		budget.entries -= 1;
		if (budget.entries < 0) throw new HostFsRefused(`${display} holds more entries than ikeda walks to quarantine it`);
		const here = path.join(dirPath, name);
		const stat = lstatIn(dirFd, dirPath, name);
		if (stat === undefined) continue;
		if (stat.isDirectory()) {
			const childFd = openChildDir(dirFd, dirPath, name, here);
			try {
				isolateHardLinks(childFd, here, here, budget);
			} finally {
				closeQuietly(childFd);
			}
		} else if (stat.isFile() && stat.nlink > 1n) isolateLinkedFile(dirFd, dirPath, name, here, budget);
	}
}

/**
 * Moves the entry at `relPath` below `root` (a file, a directory with what it holds, or a symlink as a link) into a
 * new slot directory in `quarantineDir`, which must exist and be private (mode 0700 or tighter, owned by this user, no
 * symlink in its path). Returns the entry's absolute path in the quarantine. A failed move leaves no slot behind.
 */
export function safeMoveToQuarantine(
	root: string,
	relPath: string,
	quarantineDir: string,
	options: SafeQuarantineOptions = {},
): string {
	const maxBytes = options.maxBytes ?? MAX_SAFE_READ_BYTES;
	const quarantineFd = openPrivateDir(quarantineDir, "the quarantine directory");
	try {
		return withParent(root, relPath, (parent) => {
			const source = lstatIn(parent.fd, parent.path, parent.name);
			if (source === undefined) throw noEntry(parent.display, "rename");
			if (source.isDirectory()) {
				const dirFd = openChildDir(parent.fd, parent.path, parent.name, parent.display);
				try {
					const budget = { bytes: maxBytes, entries: options.maxEntries ?? MAX_QUARANTINE_TREE_ENTRIES };
					isolateHardLinks(dirFd, path.join(parent.path, parent.name), parent.display, budget);
				} finally {
					closeQuietly(dirFd);
				}
			}
			const slot = makeSlot(quarantineFd, quarantineDir);
			let moved = false;
			try {
				if (lstatIn(slot.fd, slot.path, parent.name) !== undefined)
					throw new HostFsRefused(`the quarantine slot ${slot.path} already holds ${parent.name}`);
				if (source.isFile()) quarantineRegularFile(parent, slot, maxBytes);
				else {
					try {
						renameIn(parent.fd, parent.name, slot.fd, parent.name);
					} catch (error) {
						if (codeOf(error) === "EXDEV")
							throw new HostFsRefused(
								`${parent.display} is not a regular file and is on another file system than the quarantine`,
							);
						throw error;
					}
				}
				moved = true;
				return path.join(slot.path, parent.name);
			} finally {
				closeQuietly(slot.fd);
				if (!moved) removeQuietly(quarantineFd, slot.name, true);
			}
		});
	} finally {
		closeQuietly(quarantineFd);
	}
}

/** What `safeCreateNew` makes: a regular file, or a directory with what it holds. Modes are permission bits. */
export type NewEntry =
	| { type: "file"; mode: number; bytes: () => Uint8Array }
	| { type: "dir"; mode: number; entries: ReadonlyArray<readonly [string, NewEntry]> };

const somethingThere = (display: string): HostFsRefused =>
	new HostFsRefused(`something is at ${display} now: move it away first`);

/**
 * Creates the file `name` in the directory open at `dirFd` with O_CREAT and O_EXCL, so it never replaces anything, and
 * writes, chmods, and syncs it. A failure after the create removes the file, when it is still the one created.
 */
function createFileIn(
	dirFd: number,
	dirPath: string,
	name: string,
	file: { mode: number; bytes: () => Uint8Array },
	display: string,
): void {
	let fd: number | undefined;
	try {
		fd = openIn(dirFd, name, O_WRONLY | O_CREAT | O_EXCL, 0o600);
	} catch (error) {
		if (codeOf(error) === "EEXIST") throw somethingThere(display);
		throw error;
	}
	let created: fs.BigIntStats | undefined;
	try {
		created = fs.fstatSync(fd, { bigint: true });
		writeAll(fd, file.bytes());
		fs.fchmodSync(fd, file.mode & 0o777);
		fs.fsyncSync(fd);
		const done = fd;
		fd = undefined;
		fs.closeSync(done);
	} catch (error) {
		if (fd !== undefined) closeQuietly(fd);
		// Only the file this call created is removed, which it knows by its fstat.
		const now = created === undefined ? undefined : lstatIn(dirFd, dirPath, name);
		if (now !== undefined && created !== undefined && sameFile(now, created)) removeQuietly(dirFd, name, false);
		throw error;
	}
}

/** Fills the new directory open at `dirFd` (at `dirPath`) with `entries`, each made new, and sets its mode last. */
function fillDir(dirFd: number, dirPath: string, entry: Extract<NewEntry, { type: "dir" }>): void {
	for (const [name, child] of entry.entries) {
		if (components(name).length !== 1) throw new HostFsRefused(`${JSON.stringify(name)} is not one path component`);
		const here = path.join(dirPath, name);
		if (child.type === "file") {
			createFileIn(dirFd, dirPath, name, child, here);
			continue;
		}
		mkdirIn(dirFd, name, 0o700);
		const childFd = openChildDir(dirFd, dirPath, name, here);
		try {
			fillDir(childFd, here, child);
		} finally {
			closeQuietly(childFd);
		}
	}
	fs.fchmodSync(dirFd, entry.mode & 0o777);
}

/** Removes `name` in the directory open at `dirFd` and everything under it, never following a symlink. Best effort. */
function removeTreeQuietly(dirFd: number, dirPath: string, name: string): void {
	try {
		const stat = lstatIn(dirFd, dirPath, name);
		if (stat === undefined) return;
		if (stat.isDirectory()) {
			const here = path.join(dirPath, name);
			const childFd = openChildDir(dirFd, dirPath, name, here);
			try {
				fs.fchmodSync(childFd, 0o700);
				for (const inner of listIn(childFd)) removeTreeQuietly(childFd, here, inner);
			} finally {
				closeQuietly(childFd);
			}
		}
		unlinkIn(dirFd, name, stat.isDirectory());
	} catch {
		// What could not be removed stays under its temporary name, which blocks nothing.
	}
}

/**
 * Creates `entry` at `relPath` below `root`, never replacing anything there: a file with O_CREAT and O_EXCL, and a
 * directory built under a temporary name in the same parent, then renamed into place while nothing is at its name.
 * Throws HostFsRefused when something is there, and removes whatever it made when it fails. The parent must exist.
 */
export function safeCreateNew(root: string, relPath: string, entry: NewEntry): void {
	withParent(root, relPath, (parent) => {
		if (lstatIn(parent.fd, parent.path, parent.name) !== undefined) throw somethingThere(parent.display);
		if (entry.type === "file") {
			createFileIn(parent.fd, parent.path, parent.name, entry, parent.display);
			return;
		}
		const temp = tempName();
		mkdirIn(parent.fd, temp, 0o700);
		let placed = false;
		try {
			const tempPath = path.join(parent.path, temp);
			const tempFd = openChildDir(parent.fd, parent.path, temp, tempPath);
			try {
				fillDir(tempFd, tempPath, entry);
			} finally {
				closeQuietly(tempFd);
			}
			if (lstatIn(parent.fd, parent.path, parent.name) !== undefined) throw somethingThere(parent.display);
			try {
				renameIn(parent.fd, temp, parent.fd, parent.name);
			} catch (error) {
				const code = codeOf(error);
				if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR" || code === "EISDIR")
					throw somethingThere(parent.display);
				throw error;
			}
			placed = true;
		} finally {
			if (!placed) removeTreeQuietly(parent.fd, parent.path, temp);
		}
	});
}
