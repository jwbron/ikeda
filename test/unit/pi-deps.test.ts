// The project MCP config read (src/pi/deps.ts `readProjectMcpConfig`): the file is opened relative to the held
// descriptor of its `.pi` directory (`readProjectFileIn`), so a `.pi` replaced after its open, by another directory or
// by a symlink, cannot redirect the read. Also the canary digest's tree hash (`sha256Tree`), which hashes what a
// symlink resolves to, the external helper binaries' hash (`helpersHash`), and the host digest a child compares with
// the root's (P8 `hostCanaryDigest`), which is unknown whenever one of its inputs cannot be read, srt's `apply-seccomp`
// on linux included, found where srt looks in its own package (`srtApplySeccompPath`).
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CanaryHelper,
	canaryHelpers,
	helpersHash,
	hostCanaryDigest,
	readProjectFileIn,
	readProjectMcpConfig,
	sha256Tree,
} from "../../src/pi/deps.ts";
import { loadPolicy } from "../../src/policy/load.ts";
import { srtApplySeccompPath, srtPackageRoot } from "../../src/sandbox/srt.ts";

const conformance = { tags: ["conformance"] };

const temps: string[] = [];
afterEach(() => {
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ORIGINAL = '{"mcpServers":{"original":{"url":"https://original.example"}}}';
const SWAPPED = '{"mcpServers":{"swapped":{"url":"https://swapped.example"}}}';

/** A project whose `.pi/mcp.json` holds `ORIGINAL`, and a directory elsewhere whose `mcp.json` holds `SWAPPED`. */
function project(): { dir: string; dotPi: string; elsewhere: string } {
	const dir = mkdtempSync(join(tmpdir(), "ikeda-pi-deps-"));
	const elsewhere = mkdtempSync(join(tmpdir(), "ikeda-pi-deps-elsewhere-"));
	temps.push(dir, elsewhere);
	const dotPi = join(dir, ".pi");
	mkdirSync(dotPi);
	writeFileSync(join(dotPi, "mcp.json"), ORIGINAL);
	writeFileSync(join(elsewhere, "mcp.json"), SWAPPED);
	return { dir, dotPi, elsewhere };
}

describe("readProjectMcpConfig", () => {
	it("reads .pi/mcp.json, and is undefined when there is none", conformance, () => {
		const { dir } = project();
		expect(readProjectMcpConfig(dir, ".pi/mcp.json")).toBe(ORIGINAL);
		expect(readProjectMcpConfig(dir, ".mcp.json")).toBeUndefined();
		rmSync(join(dir, ".pi", "mcp.json"));
		expect(readProjectMcpConfig(dir, ".pi/mcp.json")).toBeUndefined();
		rmSync(join(dir, ".pi"), { recursive: true });
		expect(readProjectMcpConfig(dir, ".pi/mcp.json")).toBeUndefined();
	});

	const swaps: [string, (dotPi: string, elsewhere: string) => void][] = [
		[
			"another directory",
			(dotPi, elsewhere) => {
				renameSync(dotPi, `${dotPi}.old`);
				renameSync(elsewhere, dotPi);
			},
		],
		[
			"a symlink",
			(dotPi, elsewhere) => {
				renameSync(dotPi, `${dotPi}.old`);
				symlinkSync(elsewhere, dotPi);
			},
		],
	];
	for (const [what, swap] of swaps) {
		it(`reads mcp.json from the .pi it opened, after .pi is replaced by ${what}`, conformance, () => {
			const { dotPi, elsewhere } = project();
			const dirFd = openSync(dotPi, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
			try {
				swap(dotPi, elsewhere);
				expect(readProjectFileIn(dirFd, join(dotPi, "mcp.json"), "mcp.json")).toBe(ORIGINAL);
			} finally {
				closeSync(dirFd);
			}
		});
	}
});

describe("sha256Tree", () => {
	const tree = () => {
		const dir = mkdtempSync(join(tmpdir(), "ikeda-tree-hash-"));
		temps.push(dir);
		mkdirSync(join(dir, "sub"));
		writeFileSync(join(dir, "a"), "one");
		writeFileSync(join(dir, "sub/b"), "two");
		return dir;
	};

	it("is the same for the same tree, and changes with a file's content, name, or a new entry", () => {
		const dir = tree();
		const first = sha256Tree(dir);
		expect(first).toMatch(/^[0-9a-f]{64}$/);
		expect(sha256Tree(tree())).toBe(first);
		writeFileSync(join(dir, "sub/b"), "three");
		expect(sha256Tree(dir)).not.toBe(first);
		const renamed = tree();
		renameSync(join(renamed, "a"), join(renamed, "c"));
		expect(sha256Tree(renamed)).not.toBe(first);
		const grown = tree();
		writeFileSync(join(grown, "z"), "");
		expect(sha256Tree(grown)).not.toBe(first);
	});

	it("hashes what a symlink resolves to, so changing its target file changes the digest", conformance, () => {
		const dir = tree();
		const outside = mkdtempSync(join(tmpdir(), "ikeda-tree-hash-outside-"));
		temps.push(outside);
		writeFileSync(join(outside, "target"), "x");
		symlinkSync(join(outside, "target"), join(dir, "link"));
		const before = sha256Tree(dir);
		writeFileSync(join(outside, "target"), "y");
		expect(sha256Tree(dir)).not.toBe(before);
		// A copy of the resolved bytes under the same name hashes the same: the target's name is not hashed.
		const copy = tree();
		writeFileSync(join(copy, "link"), "y");
		expect(sha256Tree(copy)).toBe(sha256Tree(dir));
	});

	it("hashes a symlinked directory's files, and changes when one of them does", () => {
		const dir = tree();
		const outside = mkdtempSync(join(tmpdir(), "ikeda-tree-hash-outside-"));
		temps.push(outside);
		writeFileSync(join(outside, "secret"), "x");
		symlinkSync(outside, join(dir, "linked"));
		const before = sha256Tree(dir);
		writeFileSync(join(outside, "secret"), "y");
		expect(sha256Tree(dir)).not.toBe(before);
	});

	it("throws on a symlink that does not resolve or loops back", () => {
		const dangling = tree();
		symlinkSync(join(dangling, "missing"), join(dangling, "link"));
		expect(() => sha256Tree(dangling)).toThrow();
		const looping = tree();
		symlinkSync(looping, join(looping, "sub", "up"));
		expect(() => sha256Tree(looping)).toThrow(/loops back/);
	});
});

describe("helpersHash", () => {
	const helperDir = () => {
		const dir = mkdtempSync(join(tmpdir(), "ikeda-helpers-"));
		temps.push(dir);
		writeFileSync(join(dir, "bwrap-1"), "bwrap one", { mode: 0o755 });
		symlinkSync(join(dir, "bwrap-1"), join(dir, "bwrap"));
		return dir;
	};
	const helper = (name: string, path: string | undefined, required = true): CanaryHelper => ({
		name,
		find: () => path,
		required,
	});

	it("changes with a helper's resolved bytes, read through its symlink", conformance, () => {
		const dir = helperDir();
		const helpers = [helper("bwrap", join(dir, "bwrap"))];
		const before = helpersHash(helpers);
		expect(before).toMatch(/^[0-9a-f]{64}$/);
		writeFileSync(join(dir, "bwrap-1"), "bwrap two");
		expect(helpersHash(helpers)).not.toBe(before);
	});

	it("throws when a required helper is missing or a found one cannot be read", conformance, () => {
		const dir = helperDir();
		expect(() => helpersHash([helper("socat", undefined)])).toThrow(/socat was not found/);
		expect(() => helpersHash([helper("bwrap", join(dir, "nowhere"))])).toThrow();
		// An optional helper's absence is part of what is hashed, not an unknown.
		const absent = helpersHash([helper("rg", undefined, false)]);
		expect(absent).toMatch(/^[0-9a-f]{64}$/);
		expect(helpersHash([helper("rg", join(dir, "bwrap"), false)])).not.toBe(absent);
	});

	it("finds bwrap, socat, rg, and fd on linux, and python3, rg, and fd on macos", () => {
		const dir = helperDir();
		writeFileSync(join(dir, "socat"), "socat", { mode: 0o755 });
		writeFileSync(join(dir, "fdfind"), "fd", { mode: 0o755 });
		const seccomp = join(dir, "apply-seccomp");
		const linux = canaryHelpers("linux", { PATH: dir }, () => seccomp);
		expect(linux.map(({ name, required }) => [name, required])).toEqual([
			["bwrap", true],
			["socat", true],
			["apply-seccomp", true],
			["rg", false],
			["fd", false],
		]);
		expect(linux.map(({ find }) => find())).toEqual([
			...[join(dir, "bwrap-1"), join(dir, "socat")].map((path) => realpathSync(path)),
			seccomp,
			undefined,
			realpathSync(join(dir, "fdfind")),
		]);
		expect(canaryHelpers("darwin", { PATH: dir }).map(({ name, required }) => [name, required])).toEqual([
			["python3", true],
			["rg", false],
			["fd", false],
		]);
	});
});

describe("hostCanaryDigest", () => {
	const load = (files: Record<string, string>) =>
		loadPolicy(
			(path) => files[path],
			(path) => path in files,
			"/h",
			"/w",
		);
	const helpers = (text: string): CanaryHelper[] => {
		const dir = mkdtempSync(join(tmpdir(), "ikeda-digest-helpers-"));
		temps.push(dir);
		writeFileSync(join(dir, "helper"), text);
		return [{ name: "bwrap", find: () => join(dir, "helper"), required: true }];
	};

	it("is a sha256 digest that changes with the policy, not with the project root", conformance, () => {
		const base = load({});
		const fixed = helpers("bwrap");
		const digest = hostCanaryDigest(base, fixed);
		expect(digest).toMatch(/^[0-9a-f]{64}$/);
		expect(hostCanaryDigest({ ...base, projectRoot: "/elsewhere" }, fixed)).toBe(digest);
		const stricter = load({ "/h/.config/ikeda/policy.jsonc": '{ "mode": "strict" }' });
		expect(hostCanaryDigest(stricter, fixed)).not.toBe(digest);
	});

	it("changes with an external helper binary's bytes", conformance, () => {
		const base = load({});
		expect(hostCanaryDigest(base, helpers("bwrap two"))).not.toBe(hostCanaryDigest(base, helpers("bwrap one")));
	});

	it("is unknown, so the child runs its canary, when a required helper is missing", conformance, () => {
		expect(hostCanaryDigest(load({}), [{ name: "socat", find: () => undefined, required: true }])).toBeUndefined();
	});

	it("changes on linux with srt's apply-seccomp bytes, and is unknown without one", conformance, () => {
		const dir = mkdtempSync(join(tmpdir(), "ikeda-digest-seccomp-"));
		temps.push(dir);
		const seccomp = join(dir, "vendor/seccomp/x64/apply-seccomp");
		mkdirSync(dirname(seccomp), { recursive: true });
		for (const name of ["bwrap", "socat"]) writeFileSync(join(dir, name), name, { mode: 0o755 });
		const linux = () =>
			canaryHelpers("linux", { PATH: dir }, () => srtApplySeccompPath(dir, "x64", existsSync)).filter(
				({ required }) => required,
			);
		expect(hostCanaryDigest(load({}), linux())).toBeUndefined();
		writeFileSync(seccomp, "seccomp one", { mode: 0o755 });
		const one = hostCanaryDigest(load({}), linux());
		expect(one).toMatch(/^[0-9a-f]{64}$/);
		writeFileSync(seccomp, "seccomp two", { mode: 0o755 });
		expect(hostCanaryDigest(load({}), linux())).not.toBe(one);
		// Unreadable: the digest is unknown, and the child runs its canary.
		chmodSync(seccomp, 0o000);
		expect(hostCanaryDigest(load({}), linux())).toBeUndefined();
	});
});

describe("srtApplySeccompPath", () => {
	const SECCOMP = "vendor/seccomp/x64/apply-seccomp";
	const packageWith = (...relatives: string[]) => {
		const dir = mkdtempSync(join(tmpdir(), "ikeda-srt-package-"));
		temps.push(dir);
		for (const relative of relatives) {
			mkdirSync(dirname(join(dir, relative)), { recursive: true });
			writeFileSync(join(dir, relative), relative);
		}
		return dir;
	};

	it("finds the helper where srt looks in its own package, in srt's order", conformance, () => {
		const all = packageWith(`dist/sandbox/${SECCOMP}`, SECCOMP, `dist/${SECCOMP}`);
		expect(srtApplySeccompPath(all, "x64", existsSync)).toBe(join(all, "dist/sandbox", SECCOMP));
		const root = packageWith(SECCOMP, `dist/${SECCOMP}`);
		expect(srtApplySeccompPath(root, "x64", existsSync)).toBe(join(root, SECCOMP));
		const dist = packageWith(`dist/${SECCOMP}`);
		expect(srtApplySeccompPath(dist, "x64", existsSync)).toBe(join(dist, "dist", SECCOMP));
	});

	it("is undefined without one in the package or for an architecture srt ships none for", conformance, () => {
		expect(srtApplySeccompPath(packageWith(), "x64", existsSync)).toBeUndefined();
		expect(srtApplySeccompPath(packageWith(SECCOMP), "arm64", existsSync)).toBeUndefined();
		expect(srtApplySeccompPath(packageWith(SECCOMP), "ia32", () => true)).toBeUndefined();
	});

	it("finds the pinned srt's own helper", () => {
		const shipped = process.arch === "x64" || process.arch === "arm64";
		expect(srtApplySeccompPath(srtPackageRoot(), process.arch, existsSync)).toBe(
			shipped ? join(srtPackageRoot(), "vendor/seccomp", process.arch, "apply-seccomp") : undefined,
		);
	});
});
