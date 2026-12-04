// The child spawn environment contract (docs/plan.md P8, design "Subagents", ledger L-089): a child pi started by its
// parent through the launcher gets `IKEDA_CHILD_HANDSHAKE`, `IKEDA_TREE_SOCKET`, `IKEDA_TREE_TOKEN`, and
// `IKEDA_CHILD_DEPTH`. The launcher keeps the tree token only for such a spawn, the child's ikeda takes all of them out
// of its environment before the startup environment check, an `IKEDA_CANARY_DIGEST` included, whose value it ignores,
// and a root (no handshake and tree socket) still closes on a tree token. The tree socket must lie in a private
// directory under the launcher's temp root (`treeSocketProblem`).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ChildEnvError, type SocketPathStat, takeChildEnv, treeSocketProblem } from "../../src/startup/child.ts";
import { environmentProblems } from "../../src/startup/env.ts";
import { CHILD_ENV_NAMES, isChildSpawnEnv, launcherNamesToStrip } from "../../src/startup/secret-names.ts";
import { repoRoot, run } from "./cli.ts";

const conformance = { tags: ["conformance"] };

const HANDSHAKE = "h".repeat(64);
const TOKEN = "0123456789abcdef".repeat(4);
const DIGEST = "d".repeat(64);
const childEnv = (extra: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
	PATH: "/bin",
	IKEDA_CHILD_HANDSHAKE: HANDSHAKE,
	IKEDA_TREE_SOCKET: "/var/tmp/ikeda-1/pi.abc/ikeda-tree-s1/tree.sock",
	IKEDA_TREE_TOKEN: TOKEN,
	IKEDA_CHILD_DEPTH: "1",
	...extra,
});

describe("takeChildEnv", () => {
	it("takes every child name out of a child's environment and returns them, but a canary digest", conformance, () => {
		const env = childEnv({ IKEDA_CANARY_DIGEST: DIGEST });
		expect(takeChildEnv(env)).toEqual({
			handshake: HANDSHAKE,
			treeSocket: "/var/tmp/ikeda-1/pi.abc/ikeda-tree-s1/tree.sock",
			treeToken: TOKEN,
			depth: 1,
		});
		expect(env).toEqual({ PATH: "/bin" });
		// So the environment check that follows finds nothing reserved.
		expect(environmentProblems(env, [])).toEqual([]);
	});

	it("leaves a root's tree token for the environment check, which closes on it", conformance, () => {
		const env: Record<string, string | undefined> = {
			PATH: "/bin",
			IKEDA_TREE_TOKEN: TOKEN,
			IKEDA_CHILD_DEPTH: "1",
			IKEDA_CANARY_DIGEST: DIGEST,
		};
		expect(takeChildEnv(env)).toBeUndefined();
		// The other child names mean nothing to a root and are dropped.
		expect(env).toEqual({ PATH: "/bin", IKEDA_TREE_TOKEN: TOKEN });
		expect(environmentProblems(env, ["IKEDA_TREE_TOKEN"])).toEqual([
			"IKEDA_TREE_TOKEN is reserved for ikeda and may not be in pi's environment",
		]);
	});

	it.each([
		["IKEDA_CHILD_HANDSHAKE", { IKEDA_TREE_SOCKET: undefined }],
		["IKEDA_TREE_SOCKET", { IKEDA_CHILD_HANDSHAKE: undefined }],
		["both empty", { IKEDA_CHILD_HANDSHAKE: "", IKEDA_TREE_SOCKET: "" }],
	])("is a root when only %s is set", (_name, extra) => {
		const env = childEnv(extra);
		expect(takeChildEnv(env)).toBeUndefined();
		expect(env.IKEDA_TREE_TOKEN).toBe(TOKEN);
		expect(env.IKEDA_CHILD_HANDSHAKE).toBeUndefined();
		expect(env.IKEDA_TREE_SOCKET).toBeUndefined();
	});

	it.each([
		["a missing tree token", { IKEDA_TREE_TOKEN: undefined }, /IKEDA_TREE_TOKEN/],
		["a short tree token", { IKEDA_TREE_TOKEN: "short" }, /IKEDA_TREE_TOKEN/],
		["a handshake with spaces", { IKEDA_CHILD_HANDSHAKE: `${HANDSHAKE} x` }, /IKEDA_CHILD_HANDSHAKE/],
		["a relative socket", { IKEDA_TREE_SOCKET: "tree.sock" }, /IKEDA_TREE_SOCKET/],
		["a socket with a newline", { IKEDA_TREE_SOCKET: "/a\n/b" }, /IKEDA_TREE_SOCKET/],
		["a missing depth", { IKEDA_CHILD_DEPTH: undefined }, /IKEDA_CHILD_DEPTH/],
		["depth zero", { IKEDA_CHILD_DEPTH: "0" }, /IKEDA_CHILD_DEPTH/],
		["a fractional depth", { IKEDA_CHILD_DEPTH: "1.5" }, /IKEDA_CHILD_DEPTH/],
	])("refuses a child environment with %s, after taking every name out", conformance, (_what, extra, pattern) => {
		const env = childEnv(extra);
		expect(() => takeChildEnv(env)).toThrow(ChildEnvError);
		expect(() => takeChildEnv(childEnv(extra))).toThrow(pattern);
		for (const name of CHILD_ENV_NAMES) expect(env[name]).toBeUndefined();
	});
});

describe("treeSocketProblem", () => {
	const UID = 501;
	const ROOT = "/var/tmp/ikeda-501";
	const SOCKET = `${ROOT}/pi.abc/ikeda-tree-s1/tree.sock`;
	type Kind = "dir" | "socket" | "symlink" | "file";
	const stat = (kind: Kind, mode = 0o700, uid = UID): SocketPathStat => ({
		isDirectory: () => kind === "dir",
		isSocket: () => kind === "socket",
		isSymbolicLink: () => kind === "symlink",
		uid,
		mode,
	});
	const layout = (over: Record<string, SocketPathStat> = {}): Record<string, SocketPathStat> => ({
		[ROOT]: stat("dir"),
		[`${ROOT}/pi.abc`]: stat("dir"),
		[`${ROOT}/pi.abc/ikeda-tree-s1`]: stat("dir"),
		[SOCKET]: stat("socket", 0o755),
		...over,
	});
	const fsOf = (paths: Record<string, SocketPathStat>) => ({
		uid: UID,
		lstat: (path: string) => {
			const found = paths[path];
			if (!found) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
			return found;
		},
	});

	it("accepts a socket of this user's in mode 0700 directories under the temp root", conformance, () => {
		expect(treeSocketProblem(SOCKET, ROOT, fsOf(layout()))).toBeUndefined();
	});

	it.each([
		["outside the temp root", "/var/tmp/other/pi.abc/ikeda-tree-s1/tree.sock"],
		["in a sibling of the temp root", "/var/tmp/ikeda-5012/pi.abc/tree.sock"],
		["directly in the temp root", `${ROOT}/tree.sock`],
		["not normalized", `${ROOT}/pi.abc/../pi.abc/ikeda-tree-s1/tree.sock`],
		["with a doubled slash", `${ROOT}//pi.abc/ikeda-tree-s1/tree.sock`],
	])("refuses a socket %s", conformance, (_what, socket) => {
		expect(treeSocketProblem(socket, ROOT, fsOf(layout()))).toMatch(/is not inside a private directory under/);
	});

	it.each([
		["a symlinked directory", { [`${ROOT}/pi.abc`]: stat("symlink") }, /is not a directory/],
		["a directory open to the group", { [`${ROOT}/pi.abc/ikeda-tree-s1`]: stat("dir", 0o750) }, /mode 0700/],
		["a temp root of another user's", { [ROOT]: stat("dir", 0o700, 0) }, /is not this user's/],
		["a missing directory", { [`${ROOT}/pi.abc`]: undefined }, /cannot be checked/],
		["a socket that is a symlink", { [SOCKET]: stat("symlink") }, /is not a socket/],
		["a regular file", { [SOCKET]: stat("file") }, /is not a socket/],
		["a socket of another user's", { [SOCKET]: stat("socket", 0o755, 0) }, /is not this user's/],
		["no socket", { [SOCKET]: undefined }, /cannot be checked/],
	])("refuses %s", conformance, (_what, over, pattern) => {
		const paths = layout(over as Record<string, SocketPathStat>);
		for (const [path, value] of Object.entries(over)) if (value === undefined) delete paths[path];
		expect(treeSocketProblem(SOCKET, ROOT, fsOf(paths))).toMatch(pattern);
	});
});

describe("launcherNamesToStrip", () => {
	it("keeps the tree token only for a child spawn", conformance, () => {
		expect(isChildSpawnEnv(childEnv())).toBe(true);
		expect(launcherNamesToStrip(childEnv({ IKEDA_BROKER_TOKEN: "b", GITHUB_TOKEN: "g" }), [])).toEqual([
			"IKEDA_BROKER_TOKEN",
			"GITHUB_TOKEN",
		]);
	});

	it("strips the tree token and every other child name from a root launch", conformance, () => {
		const env = {
			PATH: "/bin",
			IKEDA_TREE_TOKEN: TOKEN,
			IKEDA_CHILD_HANDSHAKE: HANDSHAKE,
			IKEDA_CHILD_DEPTH: "1",
			IKEDA_CANARY_DIGEST: DIGEST,
		};
		expect(isChildSpawnEnv(env)).toBe(false);
		expect(launcherNamesToStrip(env, ["IKEDA_TREE_TOKEN"]).sort()).toEqual(
			["IKEDA_CANARY_DIGEST", "IKEDA_CHILD_DEPTH", "IKEDA_CHILD_HANDSHAKE", "IKEDA_TREE_TOKEN"].sort(),
		);
	});
});

describe("launcher/strip-env.ts", () => {
	const strip = (env: Record<string, string | undefined>): string[] => {
		const home = mkdtempSync(join(tmpdir(), "ikeda-strip-"));
		try {
			const result = run(process.execPath, ["--no-warnings", join(repoRoot, "launcher/strip-env.ts")], {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: home,
				...env,
			});
			expect(result.status).toBe(0);
			return result.output.split("\n").filter((line) => line.length > 0);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	};

	it("keeps a child spawn's tree token and strips a root's", conformance, () => {
		expect(strip(childEnv({ IKEDA_BROKER_TOKEN: "b" }))).toEqual(["IKEDA_BROKER_TOKEN"]);
		expect(strip({ IKEDA_TREE_TOKEN: TOKEN, IKEDA_CHILD_DEPTH: "1" }).sort()).toEqual([
			"IKEDA_CHILD_DEPTH",
			"IKEDA_TREE_TOKEN",
		]);
	});
});
