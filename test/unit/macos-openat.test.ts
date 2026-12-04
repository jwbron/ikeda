import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	ADDON_DIR,
	ADDON_SHA256,
	addonFile,
	loadMacosOpenAt,
	type MacosOpenAt,
	openVerifiedAddon,
	verifiedAddonPath,
} from "../../src/fs/macos-openat.ts";

const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_DIRECTORY } = fs.constants;
const ARM64 = addonFile("arm64");

const temps: string[] = [];
afterEach(() => {
	for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tempDir = (): string => {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ikeda-openat-")));
	temps.push(dir);
	return dir;
};

/** A copy of the addon directory (mode 0700, binary 0755) whose hashes.json pins `hash` (default: the real one). */
function addonCopy(hash?: string): string {
	const dir = tempDir();
	fs.chmodSync(dir, 0o700);
	const bytes = fs.readFileSync(path.join(ADDON_DIR, ARM64));
	fs.writeFileSync(path.join(dir, ARM64), bytes);
	fs.chmodSync(path.join(dir, ARM64), 0o755);
	const pinned = hash ?? createHash("sha256").update(bytes).digest("hex");
	fs.writeFileSync(path.join(dir, "hashes.json"), JSON.stringify({ [ARM64]: pinned }));
	return dir;
}

describe("macos-openat addon checks", () => {
	it("accepts the pinned binary", () => {
		expect(verifiedAddonPath(ADDON_DIR, "arm64")).toBe(path.join(ADDON_DIR, ARM64));
	});

	it("pins the same sha256 in the source and in hashes.json, and the binary has it", () => {
		const listed: unknown = JSON.parse(fs.readFileSync(path.join(ADDON_DIR, "hashes.json"), "utf8"));
		expect(listed).toEqual(ADDON_SHA256);
		const actual = createHash("sha256")
			.update(fs.readFileSync(path.join(ADDON_DIR, ARM64)))
			.digest("hex");
		expect(actual).toBe(ADDON_SHA256[ARM64]);
	});

	it("hashes the bytes of the descriptor it returns, which is open on the binary", () => {
		const { file, fd } = openVerifiedAddon(ADDON_DIR, "arm64");
		try {
			const opened = fs.fstatSync(fd);
			const named = fs.lstatSync(file);
			expect([opened.dev, opened.ino]).toEqual([named.dev, named.ino]);
		} finally {
			fs.closeSync(fd);
		}
	});

	it("refuses a binary whose sha256 does not match the pin", () => {
		const zeros = "0".repeat(64);
		const dir = addonCopy(zeros);
		expect(() => verifiedAddonPath(dir, "arm64", { [ARM64]: zeros })).toThrow(
			/has sha256 [0-9a-f]{64}, hashes.json pins 0{64}/,
		);
		expect(() => loadMacosOpenAt(dir, "arm64", { [ARM64]: zeros })).toThrow(/hashes.json pins/);
	});

	it("refuses a hashes.json that disagrees with the pin in the source, even when it matches the binary", () => {
		const dir = addonCopy();
		expect(() => verifiedAddonPath(dir, "arm64", { [ARM64]: "1".repeat(64) })).toThrow(
			/hashes.json pins [0-9a-f]{64} for macos-openat-arm64.node, ikeda's source pins 1{64}/,
		);
		const swapped = addonCopy("2".repeat(64));
		expect(() => loadMacosOpenAt(swapped, "arm64")).toThrow(/ikeda's source pins/);
	});

	it("refuses an addon directory or binary writable by group or other", () => {
		const dir = addonCopy();
		fs.chmodSync(dir, 0o770);
		expect(() => verifiedAddonPath(dir, "arm64")).toThrow(/directory .* is writable by group or other \(mode 770\)/);
		fs.chmodSync(dir, 0o700);
		fs.chmodSync(path.join(dir, ARM64), 0o757);
		expect(() => verifiedAddonPath(dir, "arm64")).toThrow(/addon .* is writable by group or other \(mode 757\)/);
	});

	it("refuses an addon directory reached through a symlink", () => {
		const dir = addonCopy();
		const link = path.join(tempDir(), "addon");
		fs.symlinkSync(dir, link);
		expect(() => verifiedAddonPath(link, "arm64")).toThrow(/is not a directory/);
		expect(() => verifiedAddonPath(`${link}/`, "arm64")).toThrow(/is not a directory/);
	});

	it("refuses a binary changed after it was pinned", () => {
		const dir = addonCopy();
		fs.appendFileSync(path.join(dir, ARM64), "x");
		expect(() => loadMacosOpenAt(dir, "arm64")).toThrow(/hashes.json pins/);
	});

	it("refuses an arch with no pinned binary", () => {
		expect(() => verifiedAddonPath(ADDON_DIR, "x64")).toThrow("ikeda has no macos openat addon for x64");
	});

	it("refuses a pinned binary that is missing", () => {
		const dir = addonCopy();
		fs.rmSync(path.join(dir, ARM64));
		expect(() => verifiedAddonPath(dir, "arm64")).toThrow(/is missing/);
	});

	it("refuses a binary reached through a symlink", () => {
		const dir = addonCopy();
		fs.renameSync(path.join(dir, ARM64), path.join(dir, "real.node"));
		fs.symlinkSync(path.join(dir, "real.node"), path.join(dir, ARM64));
		expect(() => verifiedAddonPath(dir, "arm64")).toThrow(/is not a regular file/);
	});

	it.each([
		["hashes.json", "the macos openat addon manifest"],
		[ARM64, "the macos openat addon"],
	])("refuses a FIFO at %s without blocking on it", (name, what) => {
		const dir = addonCopy();
		fs.rmSync(path.join(dir, name));
		execFileSync("mkfifo", [path.join(dir, name)]);
		expect(() => verifiedAddonPath(dir, "arm64")).toThrow(`${what} ${path.join(dir, name)} is not a regular file`);
		expect(() => loadMacosOpenAt(dir, "arm64")).toThrow(/is not a regular file/);
	});

	it("refuses a hashes.json reached through a symlink", () => {
		const dir = addonCopy();
		fs.renameSync(path.join(dir, "hashes.json"), path.join(dir, "real.json"));
		fs.symlinkSync(path.join(dir, "real.json"), path.join(dir, "hashes.json"));
		expect(() => verifiedAddonPath(dir, "arm64")).toThrow(/manifest .*hashes.json is not a regular file/);
	});

	it("refuses a malformed hashes.json", () => {
		const dir = addonCopy();
		fs.writeFileSync(path.join(dir, "hashes.json"), JSON.stringify({ [ARM64]: "not-a-hash" }));
		expect(() => verifiedAddonPath(dir, "arm64")).toThrow(/hashes.json is malformed/);
	});
});

describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")("macos-openat addon calls", () => {
	// Loaded in beforeAll, never while vitest collects, so collection on linux never touches the arm64 Mach-O binary.
	let addon: MacosOpenAt;
	beforeAll(() => {
		addon = loadMacosOpenAt();
	});

	/** Runs `use` with a directory descriptor on a fresh temp directory. */
	function withDir<T>(use: (dirFd: number, dir: string) => T): T {
		const dir = tempDir();
		const dirFd = fs.openSync(dir, O_RDONLY | O_DIRECTORY);
		try {
			return use(dirFd, dir);
		} finally {
			fs.closeSync(dirFd);
		}
	}

	it("exports O_NOFOLLOW_ANY as macos defines it", () => {
		expect(addon.O_NOFOLLOW_ANY).toBe(0x20000000);
	});

	it("openAt opens a name relative to the directory descriptor", () => {
		withDir((dirFd, dir) => {
			fs.writeFileSync(path.join(dir, "a.txt"), "hello");
			const fd = addon.openAt(dirFd, "a.txt", O_RDONLY);
			try {
				expect(fs.readFileSync(fd, "utf8")).toBe("hello");
			} finally {
				fs.closeSync(fd);
			}
		});
	});

	it("openAt creates a new file with O_CREAT | O_EXCL and the mode given", () => {
		withDir((dirFd, dir) => {
			const fd = addon.openAt(dirFd, "new.txt", O_WRONLY | O_CREAT | O_EXCL, 0o600);
			fs.writeSync(fd, "made");
			fs.closeSync(fd);
			expect(fs.readFileSync(path.join(dir, "new.txt"), "utf8")).toBe("made");
			expect(fs.statSync(path.join(dir, "new.txt")).mode & 0o077).toBe(0);
			expect(() => addon.openAt(dirFd, "new.txt", O_WRONLY | O_CREAT | O_EXCL, 0o600)).toThrow(
				expect.objectContaining({ code: "EEXIST", syscall: "openat" }),
			);
		});
	});

	it.each(["a/b", "..", ".", "", "a\0b", "/abs"])("openAt and mkdirAt refuse %j as more than one component", (name) => {
		withDir((dirFd) => {
			const einval = { code: "EINVAL", errno: -22, message: "EINVAL: invalid argument, openat", syscall: "openat" };
			expect(() => addon.openAt(dirFd, name, O_RDONLY)).toThrow(expect.objectContaining(einval));
			expect(() => addon.mkdirAt(dirFd, name)).toThrow(
				expect.objectContaining({ code: "EINVAL", message: "EINVAL: invalid argument, mkdirat", syscall: "mkdirat" }),
			);
		});
	});

	it("openAt throws node's errno error for a missing name", () => {
		withDir((dirFd) => {
			expect(() => addon.openAt(dirFd, "missing", O_RDONLY)).toThrow(
				expect.objectContaining({
					code: "ENOENT",
					errno: -2,
					message: "ENOENT: no such file or directory, openat",
					syscall: "openat",
				}),
			);
		});
	});

	it("openAt with O_NOFOLLOW_ANY refuses a symlink", () => {
		withDir((dirFd, dir) => {
			fs.writeFileSync(path.join(dir, "target.txt"), "secret");
			fs.symlinkSync(path.join(dir, "target.txt"), path.join(dir, "link"));
			fs.mkdirSync(path.join(dir, "real"));
			fs.symlinkSync(path.join(dir, "real"), path.join(dir, "dirlink"));
			const eloop = expect.objectContaining({ code: "ELOOP", syscall: "openat" });
			expect(() => addon.openAt(dirFd, "link", O_RDONLY | addon.O_NOFOLLOW_ANY)).toThrow(eloop);
			expect(() => addon.openAt(dirFd, "dirlink", O_RDONLY | O_DIRECTORY | addon.O_NOFOLLOW_ANY)).toThrow(eloop);
		});
	});

	it("mkdirAt creates a directory relative to the descriptor and reports EEXIST", () => {
		withDir((dirFd, dir) => {
			addon.mkdirAt(dirFd, "sub", 0o777);
			expect(fs.lstatSync(path.join(dir, "sub")).isDirectory()).toBe(true);
			expect(() => addon.mkdirAt(dirFd, "sub")).toThrow(
				expect.objectContaining({ code: "EEXIST", syscall: "mkdirat" }),
			);
		});
	});

	it("readdirAt lists the entries in byte order, without . and .., and leaves the descriptor open", () => {
		withDir((dirFd, dir) => {
			for (const name of ["b", "a", "C", "é", ".hidden"]) fs.writeFileSync(path.join(dir, name), "");
			fs.symlinkSync("/nowhere", path.join(dir, "z-link"));
			expect(addon.readdirAt(dirFd)).toEqual([".hidden", "C", "a", "b", "z-link", "é"]);
			// A second read starts from the top again, and the caller's descriptor still works.
			expect(addon.readdirAt(dirFd)).toEqual(fs.readdirSync(dir));
			expect(fs.fstatSync(dirFd).isDirectory()).toBe(true);
		});
	});

	it("readdirAt with maxEntries stops reading at that many names, the first in the directory's own order", () => {
		withDir((dirFd, dir) => {
			for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(dir, `n${(i * 7919) % 1000}`), "");
			const order: string[] = [];
			const handle = fs.opendirSync(dir);
			for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) order.push(entry.name);
			handle.closeSync();
			// Read in the directory's order and stopped, then sorted: never the whole listing sorted and cut.
			expect(addon.readdirAt(dirFd, 3)).toEqual(order.slice(0, 3).sort());
			expect(addon.readdirAt(dirFd, 0)).toEqual([]);
			expect(addon.readdirAt(dirFd, 40)).toEqual(fs.readdirSync(dir));
			expect(addon.readdirAt(dirFd, 1000)).toEqual(fs.readdirSync(dir));
			expect(addon.readdirAt(dirFd, undefined)).toEqual(fs.readdirSync(dir));
		});
	});

	it.each([
		["a fraction", 2.5],
		["a negative number", -1],
		["NaN", Number.NaN],
		["an infinity", Number.POSITIVE_INFINITY],
		["a number past int32", 2 ** 31],
		["a string", "3"],
	])("readdirAt refuses %s as maxEntries", (_what, bad) => {
		withDir((dirFd) => {
			expect(() => addon.readdirAt(dirFd, bad as number)).toThrow(expect.objectContaining({ name: "TypeError" }));
		});
	});

	it("readdirAt of an empty directory is an empty list", () => {
		withDir((dirFd) => {
			expect(addon.readdirAt(dirFd)).toEqual([]);
			expect(addon.readdirAt(dirFd)).toEqual([]);
		});
	});

	it("readdirAt reads its own descriptor: the caller's stays open and usable across calls", () => {
		withDir((dirFd, dir) => {
			fs.writeFileSync(path.join(dir, "x"), "");
			for (let i = 0; i < 3; i++) expect(addon.readdirAt(dirFd)).toEqual(["x"]);
			expect(fs.fstatSync(dirFd).isDirectory()).toBe(true);
			const fd = addon.openAt(dirFd, "x", O_RDONLY);
			fs.closeSync(fd);
		});
	});

	it("openAt's descriptor is close-on-exec", () => {
		withDir((dirFd, dir) => {
			fs.writeFileSync(path.join(dir, "x"), "");
			const fd = addon.openAt(dirFd, "x", O_RDONLY);
			try {
				// lsof's +fg shows a descriptor's flags, CX for close-on-exec.
				const out = execFileSync("lsof", ["+fg", "-a", "-p", String(process.pid), "-d", String(fd)], {
					encoding: "utf8",
				});
				expect(out).toMatch(/\bCX\b/);
			} finally {
				fs.closeSync(fd);
			}
		});
	});

	it.each([
		["a fraction", 3.5],
		["a negative descriptor", -1],
		["NaN", Number.NaN],
		["an infinity", Number.POSITIVE_INFINITY],
		["a number past int32", 2 ** 31],
		["a string", "3"],
	])("openAt, mkdirAt, and readdirAt refuse %s as dirFd", (_what, bad) => {
		const dirFd = bad as number;
		const typeError = expect.objectContaining({ name: "TypeError" });
		expect(() => addon.openAt(dirFd, "x", O_RDONLY)).toThrow(typeError);
		expect(() => addon.mkdirAt(dirFd, "x")).toThrow(typeError);
		expect(() => addon.readdirAt(dirFd)).toThrow(typeError);
	});

	it("openAt and mkdirAt refuse a fractional or out-of-range flags or mode", () => {
		withDir((dirFd) => {
			const typeError = expect.objectContaining({ name: "TypeError" });
			expect(() => addon.openAt(dirFd, "x", 0.5)).toThrow(typeError);
			expect(() => addon.openAt(dirFd, "x", O_WRONLY | O_CREAT, 0o600 + 0.5)).toThrow(typeError);
			expect(() => addon.openAt(dirFd, "x", O_WRONLY | O_CREAT, 0o10000)).toThrow(typeError);
			expect(() => addon.mkdirAt(dirFd, "x", -1)).toThrow(typeError);
			expect(() => addon.openAt(dirFd, "x", -1)).toThrow(typeError);
		});
	});

	it("openAt requires flags: undefined throws a TypeError instead of opening with 0", () => {
		withDir((dirFd, dir) => {
			fs.writeFileSync(path.join(dir, "x"), "");
			const typeError = expect.objectContaining({ name: "TypeError" });
			expect(() => addon.openAt(dirFd, "x", undefined as unknown as number)).toThrow(typeError);
			expect(() => addon.openAt(dirFd, "x", undefined as unknown as number, 0o600)).toThrow(typeError);
			const withoutFlags = addon.openAt as unknown as (dirFd: number, name: string) => number;
			expect(() => withoutFlags(dirFd, "x")).toThrow(typeError);
			const fd = addon.openAt(dirFd, "x", O_RDONLY);
			fs.closeSync(fd);
		});
	});

	it("exports AT_REMOVEDIR as macos defines it", () => {
		expect(addon.AT_REMOVEDIR).toBe(0x80);
	});

	it("unlinkAt removes a file relative to the descriptor, and an empty directory with AT_REMOVEDIR", () => {
		withDir((dirFd, dir) => {
			fs.writeFileSync(path.join(dir, "f"), "x");
			fs.mkdirSync(path.join(dir, "d"));
			addon.unlinkAt(dirFd, "f");
			expect(fs.existsSync(path.join(dir, "f"))).toBe(false);
			expect(() => addon.unlinkAt(dirFd, "d")).toThrow(expect.objectContaining({ code: "EPERM", syscall: "unlinkat" }));
			addon.unlinkAt(dirFd, "d", addon.AT_REMOVEDIR);
			expect(fs.existsSync(path.join(dir, "d"))).toBe(false);
			expect(() => addon.unlinkAt(dirFd, "d", addon.AT_REMOVEDIR)).toThrow(
				expect.objectContaining({ code: "ENOENT", errno: -2, syscall: "unlinkat" }),
			);
		});
	});

	it("unlinkAt removes a symlink itself, never its target", () => {
		withDir((dirFd, dir) => {
			fs.writeFileSync(path.join(dir, "target"), "keep");
			fs.mkdirSync(path.join(dir, "real"));
			fs.symlinkSync(path.join(dir, "target"), path.join(dir, "link"));
			fs.symlinkSync(path.join(dir, "real"), path.join(dir, "dirlink"));
			addon.unlinkAt(dirFd, "link");
			expect(() => addon.unlinkAt(dirFd, "dirlink", addon.AT_REMOVEDIR)).toThrow(
				expect.objectContaining({ code: "ENOTDIR", syscall: "unlinkat" }),
			);
			addon.unlinkAt(dirFd, "dirlink");
			expect(fs.readdirSync(dir)).toEqual(["real", "target"]);
			expect(fs.readFileSync(path.join(dir, "target"), "utf8")).toBe("keep");
		});
	});

	it("unlinkAt refuses a non-empty directory and any flag but 0 or AT_REMOVEDIR", () => {
		withDir((dirFd, dir) => {
			fs.mkdirSync(path.join(dir, "d"));
			fs.writeFileSync(path.join(dir, "d", "inner"), "");
			expect(() => addon.unlinkAt(dirFd, "d", addon.AT_REMOVEDIR)).toThrow(
				expect.objectContaining({ code: "ENOTEMPTY", syscall: "unlinkat" }),
			);
			expect(() => addon.unlinkAt(dirFd, "d", 0x40)).toThrow(
				expect.objectContaining({ code: "EINVAL", syscall: "unlinkat" }),
			);
			expect(() => addon.unlinkAt(dirFd, "d", 0.5)).toThrow(expect.objectContaining({ name: "TypeError" }));
			expect(fs.existsSync(path.join(dir, "d", "inner"))).toBe(true);
		});
	});

	it("renameAt moves a name between two directory descriptors, a symlink as itself", () => {
		withDir((fromFd, from) => {
			withDir((toFd, to) => {
				fs.writeFileSync(path.join(from, "f"), "moved");
				fs.symlinkSync("/nowhere", path.join(from, "link"));
				addon.renameAt(fromFd, "f", toFd, "g");
				addon.renameAt(fromFd, "link", toFd, "link");
				expect(fs.readdirSync(from)).toEqual([]);
				expect(fs.readFileSync(path.join(to, "g"), "utf8")).toBe("moved");
				expect(fs.readlinkSync(path.join(to, "link"))).toBe("/nowhere");
				expect(() => addon.renameAt(fromFd, "f", toFd, "h")).toThrow(
					expect.objectContaining({ code: "ENOENT", syscall: "renameat" }),
				);
			});
		});
	});

	it.each(["a/b", "..", ".", "", "a\0b", "/abs"])(
		"unlinkAt and renameAt refuse %j as more than one component",
		(name) => {
			withDir((dirFd, dir) => {
				fs.writeFileSync(path.join(dir, "ok"), "");
				expect(() => addon.unlinkAt(dirFd, name)).toThrow(
					expect.objectContaining({ code: "EINVAL", message: "EINVAL: invalid argument, unlinkat" }),
				);
				const renameEinval = expect.objectContaining({ code: "EINVAL", syscall: "renameat" });
				expect(() => addon.renameAt(dirFd, name, dirFd, "ok2")).toThrow(renameEinval);
				expect(() => addon.renameAt(dirFd, "ok", dirFd, name)).toThrow(renameEinval);
				expect(fs.readdirSync(dir)).toEqual(["ok"]);
			});
		},
	);

	it.each([
		["a fraction", 3.5],
		["a negative descriptor", -1],
		["a string", "3"],
	])("unlinkAt and renameAt refuse %s as a directory descriptor", (_what, bad) => {
		withDir((dirFd) => {
			const badFd = bad as number;
			const typeError = expect.objectContaining({ name: "TypeError" });
			expect(() => addon.unlinkAt(badFd, "x")).toThrow(typeError);
			expect(() => addon.renameAt(badFd, "x", dirFd, "y")).toThrow(typeError);
			expect(() => addon.renameAt(dirFd, "x", badFd, "y")).toThrow(typeError);
		});
	});

	it("readdirAt of a descriptor that is not a directory throws ENOTDIR", () => {
		withDir((_dirFd, dir) => {
			fs.writeFileSync(path.join(dir, "f"), "");
			const fd = fs.openSync(path.join(dir, "f"), O_RDONLY);
			try {
				expect(() => addon.readdirAt(fd)).toThrow(expect.objectContaining({ code: "ENOTDIR", syscall: "scandir" }));
			} finally {
				fs.closeSync(fd);
			}
		});
	});
});
