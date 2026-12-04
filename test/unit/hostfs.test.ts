import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { macosOpenAt } from "../../src/fs/macos-openat.ts";
import {
	HostFsRefused,
	MAX_SAFE_READ_BYTES,
	type NewEntry,
	safeCreateNew,
	safeMoveToQuarantine,
	safeReadFile,
	safeReadSnapshot,
	safeRemove,
	safeWriteFile,
} from "../../src/scan/hostfs.ts";

const temps: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A fresh canonical temp directory holding `root` (the trusted root), `outside`, and `quarantine` and `staging`, two
 * private (0700) host directories.
 */
function layout(): { base: string; root: string; outside: string; quarantine: string; staging: string } {
	const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ikeda-hostfs-")));
	temps.push(base);
	const root = path.join(base, "root");
	const outside = path.join(base, "outside");
	const quarantine = path.join(base, "quarantine");
	const staging = path.join(base, "staging");
	fs.mkdirSync(root);
	fs.mkdirSync(outside);
	for (const dir of [quarantine, staging]) {
		fs.mkdirSync(dir);
		fs.chmodSync(dir, 0o700);
	}
	fs.writeFileSync(path.join(outside, "victim"), "outside");
	return { base, root, outside, quarantine, staging };
}

const refused = expect.objectContaining({ name: "HostFsRefused" });

const onDarwin = process.platform === "darwin";

/** Makes the next descriptor-relative rename fail with `code`, as one across file systems would. */
function failNextRename(code: string) {
	const error = Object.assign(new Error(`${code}: injected rename failure`), { code });
	const fail = () => {
		throw error;
	};
	return onDarwin
		? vi.spyOn(macosOpenAt(), "renameAt").mockImplementationOnce(fail)
		: vi.spyOn(fs, "renameSync").mockImplementationOnce(fail);
}

/** Makes the next descriptor-relative unlink of a file fail with `code`. */
function failNextUnlink(code: string) {
	const error = Object.assign(new Error(`${code}: injected unlink failure`), { code });
	const fail = () => {
		throw error;
	};
	return onDarwin
		? vi.spyOn(macosOpenAt(), "unlinkAt").mockImplementationOnce(fail)
		: vi.spyOn(fs, "unlinkSync").mockImplementationOnce(fail);
}

/** Records the inode of the directory each descriptor-relative O_CREAT open creates its file in. */
function recordCreateDirs(): bigint[] {
	const dirs: bigint[] = [];
	if (onDarwin) {
		const addon = macosOpenAt();
		const openAt = addon.openAt;
		vi.spyOn(addon, "openAt").mockImplementation((dirFd, name, flags, mode) => {
			if ((flags & fs.constants.O_CREAT) !== 0) dirs.push(fs.fstatSync(dirFd, { bigint: true }).ino);
			return openAt(dirFd, name, flags, mode);
		});
	} else {
		const openSync = fs.openSync;
		vi.spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, flags: number, mode?: fs.Mode) => {
			const match = /^\/proc\/self\/fd\/(\d+)\//.exec(String(file));
			if (match && (flags & fs.constants.O_CREAT) !== 0)
				dirs.push(fs.fstatSync(Number(match[1]), { bigint: true }).ino);
			return openSync(file, flags, mode);
		}) as typeof fs.openSync);
	}
	return dirs;
}

/** The number of descriptors this process has open. */
const openFdCount = (): number => fs.readdirSync(onDarwin ? "/dev/fd" : "/proc/self/fd").length;

describe("safeReadFile", () => {
	it("reads a file below the root", () => {
		const { root } = layout();
		fs.mkdirSync(path.join(root, "a/b"), { recursive: true });
		fs.writeFileSync(path.join(root, "a/b/c.txt"), "hello");
		expect(safeReadFile(root, "a/b/c.txt").toString("utf8")).toBe("hello");
	});

	it("reports a missing file or directory as ENOENT", () => {
		const { root } = layout();
		expect(() => safeReadFile(root, "missing")).toThrow(expect.objectContaining({ code: "ENOENT" }));
		expect(() => safeReadFile(root, "no/such/file")).toThrow(expect.objectContaining({ code: "ENOENT" }));
	});

	it("refuses a symlink as the final component", () => {
		const { root, outside } = layout();
		fs.symlinkSync(path.join(outside, "victim"), path.join(root, "link"));
		expect(() => safeReadFile(root, "link")).toThrow(refused);
	});

	it("refuses a symlink as an intermediate component", () => {
		const { root, outside } = layout();
		fs.symlinkSync(outside, path.join(root, "dir"));
		expect(() => safeReadFile(root, "dir/victim")).toThrow(HostFsRefused);
	});

	it("refuses a FIFO without blocking on it, and a directory", () => {
		const { root } = layout();
		execFileSync("mkfifo", [path.join(root, "fifo")]);
		fs.mkdirSync(path.join(root, "dir"));
		expect(() => safeReadFile(root, "fifo")).toThrow(/not a regular file/);
		expect(() => safeReadFile(root, "dir")).toThrow(/not a regular file/);
	});

	it("refuses a file where a directory is expected", () => {
		const { root } = layout();
		fs.writeFileSync(path.join(root, "file"), "");
		expect(() => safeReadFile(root, "file/x")).toThrow(/not a directory/);
	});

	it.each(["", "/abs", "../outside/victim", "a/../b", "./a", "a//b", "a/", "a\0b"])(
		"refuses the relative path %j",
		(relPath) => {
			const { root } = layout();
			expect(() => safeReadFile(root, relPath)).toThrow(HostFsRefused);
		},
	);

	it("refuses a file with more than one hard link, whose other name may lie outside the root", () => {
		const { root, outside } = layout();
		fs.linkSync(path.join(outside, "victim"), path.join(root, "linked"));
		expect(() => safeReadFile(root, "linked")).toThrow(/2 hard links/);
	});

	it("refuses a file over maxBytes and reads one at the limit", () => {
		const { root } = layout();
		fs.writeFileSync(path.join(root, "f"), "0123456789");
		expect(safeReadFile(root, "f", { maxBytes: 10 }).toString("utf8")).toBe("0123456789");
		expect(() => safeReadFile(root, "f", { maxBytes: 9 })).toThrow(/byte limit/);
	});

	it("refuses a file over MAX_SAFE_READ_BYTES by default", () => {
		const { root } = layout();
		fs.writeFileSync(path.join(root, "big"), "");
		fs.truncateSync(path.join(root, "big"), MAX_SAFE_READ_BYTES + 1);
		expect(() => safeReadFile(root, "big")).toThrow(refused);
	});

	it("refuses a root with a symlink in an intermediate component", () => {
		const { base, root } = layout();
		fs.writeFileSync(path.join(root, "f"), "x");
		fs.symlinkSync(base, path.join(base, "alias"));
		expect(() => safeReadFile(path.join(base, "alias", "root"), "f")).toThrow(/alias is a symlink/);
		expect(() => safeWriteFile(path.join(base, "alias", "root"), "g", Buffer.from("x"))).toThrow(refused);
		expect(fs.existsSync(path.join(root, "g"))).toBe(false);
	});

	it("refuses a root that is relative or a symlink", () => {
		const { root, outside } = layout();
		fs.writeFileSync(path.join(outside, "f"), "x");
		const link = path.join(path.dirname(root), "rootlink");
		fs.symlinkSync(outside, link);
		expect(() => safeReadFile(link, "f")).toThrow(HostFsRefused);
		expect(() => safeReadFile("relative/root", "f")).toThrow(HostFsRefused);
	});
});

describe("safeWriteFile with an expected file", () => {
	it("replaces the file while it is the one read: the same device, inode, and bytes", () => {
		const { root, staging } = layout();
		const file = path.join(root, "AGENTS.md");
		fs.writeFileSync(file, "old\n");
		const expected = safeReadSnapshot(root, "AGENTS.md");
		safeWriteFile(root, "AGENTS.md", Buffer.from("new\n"), { stagingDir: staging, expected });
		expect(fs.readFileSync(file, "utf8")).toBe("new\n");
	});

	it("refuses when the bytes changed since the read, and keeps them", () => {
		const { root } = layout();
		const file = path.join(root, "AGENTS.md");
		fs.writeFileSync(file, "old\n");
		const expected = safeReadSnapshot(root, "AGENTS.md");
		fs.writeFileSync(file, "concurrent\n");
		expect(() => safeWriteFile(root, "AGENTS.md", Buffer.from("new\n"), { expected })).toThrow(
			/changed since it was read/,
		);
		expect(fs.readFileSync(file, "utf8")).toBe("concurrent\n");
	});

	it("refuses when another file with the same bytes took the name, or nothing is there", () => {
		const { root } = layout();
		const file = path.join(root, "AGENTS.md");
		fs.writeFileSync(file, "old\n");
		const expected = safeReadSnapshot(root, "AGENTS.md");
		fs.writeFileSync(path.join(root, "other"), "old\n");
		fs.renameSync(path.join(root, "other"), file);
		expect(() => safeWriteFile(root, "AGENTS.md", Buffer.from("new\n"), { expected })).toThrow(refused);
		expect(fs.readFileSync(file, "utf8")).toBe("old\n");
		fs.rmSync(file);
		expect(() => safeWriteFile(root, "AGENTS.md", Buffer.from("new\n"), { expected })).toThrow(refused);
		expect(fs.existsSync(file)).toBe(false);
	});

	it("checks again just before the rename, so a file swapped in after the first check is kept", () => {
		const { root } = layout();
		const file = path.join(root, "AGENTS.md");
		fs.writeFileSync(file, "old\n");
		const expected = safeReadSnapshot(root, "AGENTS.md");
		const fchmod = fs.fchmodSync;
		vi.spyOn(fs, "fchmodSync").mockImplementationOnce((fd, mode) => {
			fs.writeFileSync(path.join(root, "swap"), "swapped\n");
			fs.renameSync(path.join(root, "swap"), file);
			fchmod(fd, mode);
		});
		expect(() => safeWriteFile(root, "AGENTS.md", Buffer.from("new\n"), { expected })).toThrow(refused);
		expect(fs.readFileSync(file, "utf8")).toBe("swapped\n");
		expect(fs.readdirSync(root).sort()).toEqual(["AGENTS.md"]);
	});
});

describe("safeWriteFile", () => {
	it("creates a new file with the mode given", () => {
		const { root } = layout();
		fs.mkdirSync(path.join(root, "hooks"));
		safeWriteFile(root, "hooks/pre-commit", Buffer.from("#!/bin/sh\n"), { mode: 0o755 });
		const file = path.join(root, "hooks/pre-commit");
		expect(fs.readFileSync(file, "utf8")).toBe("#!/bin/sh\n");
		expect(fs.statSync(file).mode & 0o777).toBe(0o755);
	});

	it("replaces an existing file and keeps its mode when none is given", () => {
		const { root } = layout();
		const file = path.join(root, ".envrc");
		fs.writeFileSync(file, "changed by the agent");
		fs.chmodSync(file, 0o640);
		safeWriteFile(root, ".envrc", Buffer.from("restored"));
		expect(fs.readFileSync(file, "utf8")).toBe("restored");
		expect(fs.statSync(file).mode & 0o777).toBe(0o640);
	});

	it("creates a new file with mode 0644 when none is given, and drops setuid bits", () => {
		const { root } = layout();
		safeWriteFile(root, "a", Buffer.from(""));
		safeWriteFile(root, "b", Buffer.from(""), { mode: 0o4755 });
		expect(fs.statSync(path.join(root, "a")).mode & 0o7777).toBe(0o644);
		expect(fs.statSync(path.join(root, "b")).mode & 0o7777).toBe(0o755);
	});

	it("replaces a hard link with a new file, leaving the file it shared an inode with alone", () => {
		const { root, outside } = layout();
		fs.linkSync(path.join(outside, "victim"), path.join(root, "linked"));
		safeWriteFile(root, "linked", Buffer.from("restored"));
		expect(fs.readFileSync(path.join(outside, "victim"), "utf8")).toBe("outside");
		expect(fs.readFileSync(path.join(root, "linked"), "utf8")).toBe("restored");
	});

	it("leaves no temporary file behind", () => {
		const { root } = layout();
		safeWriteFile(root, "x", Buffer.from("1"));
		safeWriteFile(root, "x", Buffer.from("2"));
		expect(fs.readdirSync(root)).toEqual(["x"]);
	});

	it("refuses a symlink as the final component and writes nothing through it", () => {
		const { root, outside } = layout();
		fs.symlinkSync(path.join(outside, "victim"), path.join(root, "link"));
		expect(() => safeWriteFile(root, "link", Buffer.from("evil"))).toThrow(refused);
		expect(fs.readFileSync(path.join(outside, "victim"), "utf8")).toBe("outside");
		expect(fs.lstatSync(path.join(root, "link")).isSymbolicLink()).toBe(true);
	});

	it("refuses a symlink as an intermediate component and writes nothing outside the root", () => {
		const { root, outside } = layout();
		fs.symlinkSync(outside, path.join(root, "dir"));
		expect(() => safeWriteFile(root, "dir/victim", Buffer.from("evil"))).toThrow(refused);
		expect(() => safeWriteFile(root, "dir/new", Buffer.from("evil"))).toThrow(refused);
		expect(fs.readdirSync(outside)).toEqual(["victim"]);
		expect(fs.readFileSync(path.join(outside, "victim"), "utf8")).toBe("outside");
	});

	it("refuses a FIFO or a directory at the target", () => {
		const { root } = layout();
		execFileSync("mkfifo", [path.join(root, "fifo")]);
		fs.mkdirSync(path.join(root, "dir"));
		expect(() => safeWriteFile(root, "fifo", Buffer.from("x"))).toThrow(/not a regular file/);
		expect(() => safeWriteFile(root, "dir", Buffer.from("x"))).toThrow(/not a regular file/);
		expect(fs.lstatSync(path.join(root, "fifo")).isFIFO()).toBe(true);
		expect(fs.readdirSync(root).sort()).toEqual(["dir", "fifo"]);
	});

	it("reports a missing parent directory as ENOENT", () => {
		const { root } = layout();
		expect(() => safeWriteFile(root, "no/such", Buffer.from("x"))).toThrow(expect.objectContaining({ code: "ENOENT" }));
	});

	it("makes the temporary file in a private staging directory on the same file system, never beside the target", () => {
		const { root, staging } = layout();
		fs.mkdirSync(path.join(root, "hooks"));
		const created = recordCreateDirs();
		safeWriteFile(root, "hooks/pre-commit", Buffer.from("restored"), { stagingDir: staging });
		expect(created).toEqual([fs.statSync(staging, { bigint: true }).ino]);
		expect(fs.readFileSync(path.join(root, "hooks/pre-commit"), "utf8")).toBe("restored");
		expect(fs.readdirSync(staging)).toEqual([]);
		expect(fs.readdirSync(path.join(root, "hooks"))).toEqual(["pre-commit"]);
	});

	it("makes the temporary file beside the target when no staging directory is given", () => {
		const { root } = layout();
		const created = recordCreateDirs();
		safeWriteFile(root, "f", Buffer.from("x"));
		expect(created).toEqual([fs.statSync(root, { bigint: true }).ino]);
	});

	it("refuses a staging directory open to group or other, or reached through a symlink, and writes nothing", () => {
		const { base, root, staging } = layout();
		fs.symlinkSync(staging, path.join(base, "staging-link"));
		expect(() => safeWriteFile(root, "f", Buffer.from("x"), { stagingDir: path.join(base, "staging-link") })).toThrow(
			/symlink/,
		);
		fs.chmodSync(staging, 0o755);
		expect(() => safeWriteFile(root, "f", Buffer.from("x"), { stagingDir: staging })).toThrow(/group or other/);
		expect(fs.readdirSync(root)).toEqual([]);
		expect(fs.readdirSync(staging)).toEqual([]);
	});
});

describe("safeRemove", () => {
	it("removes a file and an empty directory", () => {
		const { root } = layout();
		fs.mkdirSync(path.join(root, "a/empty"), { recursive: true });
		fs.writeFileSync(path.join(root, "a/f"), "");
		safeRemove(root, "a/f");
		safeRemove(root, "a/empty");
		expect(fs.readdirSync(path.join(root, "a"))).toEqual([]);
	});

	it("refuses a directory that is not empty", () => {
		const { root } = layout();
		fs.mkdirSync(path.join(root, ".vscode"));
		fs.writeFileSync(path.join(root, ".vscode/settings.json"), "{}");
		expect(() => safeRemove(root, ".vscode")).toThrow(expect.objectContaining({ code: "ENOTEMPTY" }));
		expect(fs.existsSync(path.join(root, ".vscode/settings.json"))).toBe(true);
	});

	it("removes a final symlink itself, never what it points to", () => {
		const { root, outside } = layout();
		fs.symlinkSync(path.join(outside, "victim"), path.join(root, ".envrc"));
		fs.symlinkSync(outside, path.join(root, ".pi"));
		safeRemove(root, ".envrc");
		safeRemove(root, ".pi");
		expect(fs.readdirSync(root)).toEqual([]);
		expect(fs.readFileSync(path.join(outside, "victim"), "utf8")).toBe("outside");
	});

	it("removes a FIFO without opening it", () => {
		const { root } = layout();
		execFileSync("mkfifo", [path.join(root, "fifo")]);
		safeRemove(root, "fifo");
		expect(fs.readdirSync(root)).toEqual([]);
	});

	it("refuses a symlink as an intermediate component and removes nothing outside the root", () => {
		const { root, outside } = layout();
		fs.symlinkSync(outside, path.join(root, "dir"));
		expect(() => safeRemove(root, "dir/victim")).toThrow(refused);
		expect(fs.readFileSync(path.join(outside, "victim"), "utf8")).toBe("outside");
	});

	it("reports a missing entry as ENOENT", () => {
		const { root } = layout();
		expect(() => safeRemove(root, "missing")).toThrow(expect.objectContaining({ code: "ENOENT" }));
	});
});

describe("safeMoveToQuarantine", () => {
	it("moves a file into a new private slot in the quarantine and returns where it went", () => {
		const { root, quarantine } = layout();
		fs.writeFileSync(path.join(root, ".envrc"), "export X=1");
		const ino = fs.statSync(path.join(root, ".envrc")).ino;
		const dest = safeMoveToQuarantine(root, ".envrc", quarantine);
		expect(path.dirname(path.dirname(dest))).toBe(quarantine);
		expect(path.basename(dest)).toBe(".envrc");
		expect(fs.statSync(path.dirname(dest)).mode & 0o777).toBe(0o700);
		expect(fs.existsSync(path.join(root, ".envrc"))).toBe(false);
		expect(fs.readFileSync(dest, "utf8")).toBe("export X=1");
		expect(fs.statSync(dest).ino).toBe(ino);
	});

	it("never overwrites an earlier quarantined entry of the same name", () => {
		const { root, quarantine } = layout();
		fs.writeFileSync(path.join(root, "f"), "first");
		const first = safeMoveToQuarantine(root, "f", quarantine);
		fs.writeFileSync(path.join(root, "f"), "second");
		const second = safeMoveToQuarantine(root, "f", quarantine);
		expect(first).not.toBe(second);
		expect(fs.readFileSync(first, "utf8")).toBe("first");
		expect(fs.readFileSync(second, "utf8")).toBe("second");
	});

	it("moves a whole directory, and a symlink as itself", () => {
		const { root, outside, quarantine } = layout();
		fs.mkdirSync(path.join(root, "pkg/.pi/extensions"), { recursive: true });
		fs.writeFileSync(path.join(root, "pkg/.pi/extensions/x.ts"), "evil");
		fs.symlinkSync(outside, path.join(root, "pkg/.claude"));
		const pi = safeMoveToQuarantine(root, "pkg/.pi", quarantine);
		const claude = safeMoveToQuarantine(root, "pkg/.claude", quarantine);
		expect(fs.readdirSync(path.join(root, "pkg"))).toEqual([]);
		expect(fs.readFileSync(path.join(pi, "extensions/x.ts"), "utf8")).toBe("evil");
		expect(fs.readlinkSync(claude)).toBe(outside);
		expect(fs.readdirSync(outside)).toEqual(["victim"]);
	});

	it("copies a hard-linked file into an independent inode and unlinks only the name below the root", () => {
		const { root, outside, quarantine } = layout();
		const victim = path.join(outside, "victim");
		fs.linkSync(victim, path.join(root, "linked"));
		const dest = safeMoveToQuarantine(root, "linked", quarantine);
		expect(fs.existsSync(path.join(root, "linked"))).toBe(false);
		expect(fs.readFileSync(dest, "utf8")).toBe("outside");
		expect(fs.statSync(dest).ino).not.toBe(fs.statSync(victim).ino);
		expect(fs.statSync(dest).nlink).toBe(1);
		expect(fs.statSync(dest).mode & 0o777).toBe(0o600);
		expect(fs.statSync(victim).nlink).toBe(1);
		fs.writeFileSync(victim, "changed later");
		expect(fs.readFileSync(dest, "utf8")).toBe("outside");
	});

	it("copies each hard-linked file of a directory into its own inode before moving it, without following symlinks", () => {
		const { root, outside, quarantine } = layout();
		fs.mkdirSync(path.join(root, ".vscode/sub"), { recursive: true });
		fs.writeFileSync(path.join(root, ".vscode/sub/settings.json"), "planted");
		fs.chmodSync(path.join(root, ".vscode/sub/settings.json"), 0o640);
		fs.linkSync(path.join(root, ".vscode/sub/settings.json"), path.join(root, "sibling"));
		fs.writeFileSync(path.join(root, ".vscode/plain"), "one link");
		const plainIno = fs.statSync(path.join(root, ".vscode/plain")).ino;
		fs.symlinkSync(outside, path.join(root, ".vscode/out"));
		const dest = safeMoveToQuarantine(root, ".vscode", quarantine);
		const held = path.join(dest, "sub/settings.json");
		expect(fs.existsSync(path.join(root, ".vscode"))).toBe(false);
		expect(fs.statSync(held).nlink).toBe(1);
		expect(fs.statSync(held).mode & 0o777).toBe(0o640);
		expect(fs.statSync(path.join(root, "sibling")).nlink).toBe(1);
		fs.writeFileSync(path.join(root, "sibling"), "changed through the link left outside");
		expect(fs.readFileSync(held, "utf8")).toBe("planted");
		// A file with one link moves as it is, and the symlink is not followed.
		expect(fs.statSync(path.join(dest, "plain")).ino).toBe(plainIno);
		expect(fs.readlinkSync(path.join(dest, "out"))).toBe(outside);
		expect(fs.readdirSync(outside)).toEqual(["victim"]);
	});

	it("refuses a directory whose hard-linked files pass the byte or entry limit, leaving it and no slot", () => {
		const { root, quarantine } = layout();
		fs.mkdirSync(path.join(root, ".pi"));
		fs.writeFileSync(path.join(root, ".pi/x.ts"), "0123456789");
		fs.linkSync(path.join(root, ".pi/x.ts"), path.join(root, "sibling"));
		expect(() => safeMoveToQuarantine(root, ".pi", quarantine, { maxBytes: 9 })).toThrow(/bytes left to copy/);
		expect(() => safeMoveToQuarantine(root, ".pi", quarantine, { maxEntries: 0 })).toThrow(/more entries/);
		expect(fs.readFileSync(path.join(root, ".pi/x.ts"), "utf8")).toBe("0123456789");
		expect(fs.readdirSync(path.join(root, ".pi"))).toEqual(["x.ts"]);
		expect(fs.readdirSync(quarantine)).toEqual([]);
	});

	it("copies a file the rename cannot move across file systems (EXDEV), then unlinks the source", () => {
		const { root, quarantine } = layout();
		fs.writeFileSync(path.join(root, ".envrc"), "export X=1");
		const rename = failNextRename("EXDEV");
		const dest = safeMoveToQuarantine(root, ".envrc", quarantine);
		expect(rename).toHaveBeenCalledTimes(1);
		expect(fs.existsSync(path.join(root, ".envrc"))).toBe(false);
		expect(fs.readFileSync(dest, "utf8")).toBe("export X=1");
		expect(fs.statSync(dest).mode & 0o777).toBe(0o600);
	});

	it("refuses a directory the rename cannot move across file systems, and leaves no slot behind", () => {
		const { root, quarantine } = layout();
		fs.mkdirSync(path.join(root, ".pi"));
		failNextRename("EXDEV");
		expect(() => safeMoveToQuarantine(root, ".pi", quarantine)).toThrow(/another file system/);
		expect(fs.existsSync(path.join(root, ".pi"))).toBe(true);
		expect(fs.readdirSync(quarantine)).toEqual([]);
	});

	it("refuses to copy a file over maxBytes, leaving the source and no slot", () => {
		const { root, outside, quarantine } = layout();
		fs.linkSync(path.join(outside, "victim"), path.join(root, "linked"));
		expect(() => safeMoveToQuarantine(root, "linked", quarantine, { maxBytes: 3 })).toThrow(/byte limit/);
		fs.writeFileSync(path.join(root, "big"), "0123456789");
		failNextRename("EXDEV");
		expect(() => safeMoveToQuarantine(root, "big", quarantine, { maxBytes: 9 })).toThrow(/byte limit/);
		expect(fs.readFileSync(path.join(root, "linked"), "utf8")).toBe("outside");
		expect(fs.readFileSync(path.join(root, "big"), "utf8")).toBe("0123456789");
		expect(fs.readdirSync(quarantine)).toEqual([]);
	});

	it("removes the copy from the quarantine when the source unlink fails, leaving the source", () => {
		const { root, outside, quarantine } = layout();
		fs.linkSync(path.join(outside, "victim"), path.join(root, "linked"));
		const unlink = failNextUnlink("EPERM");
		expect(() => safeMoveToQuarantine(root, "linked", quarantine)).toThrow(expect.objectContaining({ code: "EPERM" }));
		expect(unlink).toHaveBeenCalled();
		expect(fs.readFileSync(path.join(root, "linked"), "utf8")).toBe("outside");
		expect(fs.readdirSync(quarantine)).toEqual([]);
		fs.writeFileSync(path.join(root, ".envrc"), "export X=1");
		failNextRename("EXDEV");
		failNextUnlink("EIO");
		expect(() => safeMoveToQuarantine(root, ".envrc", quarantine)).toThrow(expect.objectContaining({ code: "EIO" }));
		expect(fs.readFileSync(path.join(root, ".envrc"), "utf8")).toBe("export X=1");
		expect(fs.readdirSync(quarantine)).toEqual([]);
	});

	it("propagates a rename failure other than EXDEV without copying", () => {
		const { root, quarantine } = layout();
		fs.writeFileSync(path.join(root, "f"), "x");
		failNextRename("EPERM");
		expect(() => safeMoveToQuarantine(root, "f", quarantine)).toThrow(expect.objectContaining({ code: "EPERM" }));
		expect(fs.readFileSync(path.join(root, "f"), "utf8")).toBe("x");
		expect(fs.readdirSync(quarantine)).toEqual([]);
	});

	it("refuses a quarantine directory open to group or other, reached through a symlink, relative, or missing", () => {
		const { base, root, quarantine } = layout();
		fs.writeFileSync(path.join(root, "f"), "x");
		fs.symlinkSync(quarantine, path.join(base, "q-link"));
		expect(() => safeMoveToQuarantine(root, "f", path.join(base, "q-link"))).toThrow(/symlink/);
		expect(() => safeMoveToQuarantine(root, "f", "relative/q")).toThrow(refused);
		expect(() => safeMoveToQuarantine(root, "f", path.join(base, "absent"))).toThrow(
			expect.objectContaining({ code: "ENOENT" }),
		);
		fs.chmodSync(quarantine, 0o750);
		expect(() => safeMoveToQuarantine(root, "f", quarantine)).toThrow(/group or other/);
		expect(fs.readFileSync(path.join(root, "f"), "utf8")).toBe("x");
		expect(fs.readdirSync(quarantine)).toEqual([]);
	});

	it("refuses a symlink as an intermediate component and moves nothing from outside the root", () => {
		const { root, outside, quarantine } = layout();
		fs.symlinkSync(outside, path.join(root, "dir"));
		expect(() => safeMoveToQuarantine(root, "dir/victim", quarantine)).toThrow(refused);
		expect(fs.readFileSync(path.join(outside, "victim"), "utf8")).toBe("outside");
		expect(fs.readdirSync(quarantine)).toEqual([]);
	});

	it("reports a missing entry as ENOENT", () => {
		const { root, quarantine } = layout();
		expect(() => safeMoveToQuarantine(root, "missing", quarantine)).toThrow(
			expect.objectContaining({ code: "ENOENT" }),
		);
		expect(fs.readdirSync(quarantine)).toEqual([]);
	});
});

describe("safeCreateNew", () => {
	const file = (text: string, mode = 0o644): NewEntry => ({ type: "file", mode, bytes: () => Buffer.from(text) });
	const temps = (dir: string) => fs.readdirSync(dir).filter((name) => name.startsWith(".ikeda-"));

	it("creates a file and a directory tree with their modes", () => {
		const { root } = layout();
		safeCreateNew(root, ".envrc", file("export X=1", 0o600));
		safeCreateNew(root, ".vscode", {
			type: "dir",
			mode: 0o750,
			entries: [
				["settings.json", file("{}")],
				["sub", { type: "dir", mode: 0o755, entries: [["a", file("a")]] }],
			],
		});
		expect(fs.readFileSync(path.join(root, ".envrc"), "utf8")).toBe("export X=1");
		expect(fs.statSync(path.join(root, ".envrc")).mode & 0o777).toBe(0o600);
		expect(fs.statSync(path.join(root, ".vscode")).mode & 0o777).toBe(0o750);
		expect(fs.readFileSync(path.join(root, ".vscode/sub/a"), "utf8")).toBe("a");
		expect(temps(root)).toEqual([]);
	});

	it("never replaces a file that appears between its check and its create", () => {
		const { root } = layout();
		const target = path.join(root, ".envrc");
		const lstat = fs.lstatSync;
		let raced = false;
		vi.spyOn(fs, "lstatSync").mockImplementation(((at: fs.PathLike, options?: fs.StatSyncOptions) => {
			if (!raced && String(at).endsWith("/.envrc")) {
				raced = true;
				fs.writeFileSync(target, "theirs");
				return undefined;
			}
			return lstat(at, options);
		}) as typeof fs.lstatSync);
		expect(() => safeCreateNew(root, ".envrc", file("ours"))).toThrow(/something is at/);
		expect(raced).toBe(true);
		expect(fs.readFileSync(target, "utf8")).toBe("theirs");
	});

	it("never replaces a file that appears at a directory's name while it is built, and removes what it built", () => {
		const { root } = layout();
		const target = path.join(root, ".vscode");
		const entry: NewEntry = {
			type: "dir",
			mode: 0o755,
			entries: [
				[
					"settings.json",
					{
						type: "file",
						mode: 0o644,
						bytes: () => {
							fs.writeFileSync(target, "theirs");
							return Buffer.from("{}");
						},
					},
				],
			],
		};
		expect(() => safeCreateNew(root, ".vscode", entry)).toThrow(/something is at/);
		expect(fs.readFileSync(target, "utf8")).toBe("theirs");
		expect(temps(root)).toEqual([]);
	});

	it("removes a partly built directory when a file fails, so a retry finds the name free", () => {
		const { root } = layout();
		const failing: NewEntry = {
			type: "dir",
			mode: 0o555,
			entries: [
				["a", file("a")],
				[
					"b",
					{
						type: "file",
						mode: 0o644,
						bytes: () => {
							throw new Error("injected read failure");
						},
					},
				],
			],
		};
		expect(() => safeCreateNew(root, ".pi", failing)).toThrow(/injected read failure/);
		expect(fs.readdirSync(root)).toEqual([]);
		safeCreateNew(root, ".pi", { type: "dir", mode: 0o755, entries: [["a", file("a")]] });
		expect(fs.readFileSync(path.join(root, ".pi/a"), "utf8")).toBe("a");
	});

	it("refuses an entry name that is not one plain component, and a symlink on the way", () => {
		const { root, outside } = layout();
		expect(() => safeCreateNew(root, ".pi", { type: "dir", mode: 0o755, entries: [["../x", file("x")]] })).toThrow(
			refused,
		);
		expect(fs.readdirSync(root)).toEqual([]);
		fs.symlinkSync(outside, path.join(root, "link"));
		expect(() => safeCreateNew(root, "link/.envrc", file("x"))).toThrow(refused);
		expect(fs.readdirSync(outside)).toEqual(["victim"]);
	});
});

describe("descriptor ownership", () => {
	type Operation = (dirs: ReturnType<typeof layout>) => void;
	const operations: Array<[string, Operation]> = [
		["safeReadFile", ({ root }) => safeReadFile(root, "a/f")],
		["safeWriteFile", ({ root, staging }) => safeWriteFile(root, "a/f", Buffer.from("y"), { stagingDir: staging })],
		["safeRemove", ({ root }) => safeRemove(root, "a/f")],
		["safeMoveToQuarantine", ({ root, quarantine }) => safeMoveToQuarantine(root, "a/f", quarantine)],
		[
			"safeMoveToQuarantine of a hard link",
			({ root, outside, quarantine }) => {
				fs.rmSync(path.join(root, "a/f"));
				fs.linkSync(path.join(outside, "victim"), path.join(root, "a/f"));
				safeMoveToQuarantine(root, "a/f", quarantine);
			},
		],
		[
			"safeMoveToQuarantine of a directory holding a hard link",
			({ root, quarantine }) => {
				fs.linkSync(path.join(root, "a/f"), path.join(root, "sibling"));
				safeMoveToQuarantine(root, "a", quarantine);
			},
		],
		[
			"safeCreateNew of a file",
			({ root }) => safeCreateNew(root, "a/g", { type: "file", mode: 0o644, bytes: () => Buffer.from("g") }),
		],
		[
			"safeCreateNew of a directory",
			({ root }) =>
				safeCreateNew(root, "a/d", {
					type: "dir",
					mode: 0o755,
					entries: [
						[
							"sub",
							{
								type: "dir",
								mode: 0o755,
								entries: [["g", { type: "file", mode: 0o644, bytes: () => Buffer.from("g") }]],
							},
						],
					],
				}),
		],
	];
	const prepared = () => {
		const dirs = layout();
		fs.mkdirSync(path.join(dirs.root, "a"));
		fs.writeFileSync(path.join(dirs.root, "a/f"), "x");
		return dirs;
	};

	/** Runs `operation` once per call of `fs[method]`, failing that call, and checks no descriptor stays open. */
	function failEachCall(method: "fstatSync" | "closeSync", operation: Operation): void {
		let calls = 0;
		const real = fs[method] as (...args: unknown[]) => unknown;
		const counting = vi.spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
			calls++;
			return real(...args);
		}) as never);
		operation(prepared());
		counting.mockRestore();
		const total = calls;
		expect(total).toBeGreaterThan(0);
		for (let failAt = 0; failAt < total; failAt++) {
			const dirs = prepared();
			const before = openFdCount();
			let call = 0;
			const failing = vi.spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
				const result = real(...args);
				if (call++ === failAt) throw new Error(`injected ${method} failure`);
				return result;
			}) as never);
			try {
				operation(dirs);
			} catch {
				// The injected failure may surface or be swallowed by a cleanup path. Either way nothing may leak.
			} finally {
				failing.mockRestore();
			}
			expect(openFdCount(), `${method} failing at call ${failAt}`).toBe(before);
		}
	}

	it.each(operations)("%s closes every descriptor when an fstat fails", (_name, operation) => {
		failEachCall("fstatSync", operation);
	});

	it.each(operations)("%s closes every descriptor when a close fails", (_name, operation) => {
		failEachCall("closeSync", operation);
	});
});
