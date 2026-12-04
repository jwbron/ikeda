// The file worker's pure parts (docs/plan.md P2b): the denied-name matcher and path policy (`fs/names.ts`), pi's path
// resolution as the worker repeats it (`fs/paths.ts`), and the protocol (`fs/protocol.ts`).
import { describe, expect, it } from "vitest";
import { runFileCanary } from "../../src/fs/canary.ts";
import {
	anyCaseGlob,
	type FsPolicy,
	foldsCase,
	hiddenFromWalk,
	readDenial,
	WALK_EXCLUDES,
	walkExcludes,
	writeDenial,
} from "../../src/fs/names.ts";
import { resolveToCwd } from "../../src/fs/paths.ts";
import { encode, isHostMessage, isWorkerMessage, LineSplitter, parseLine } from "../../src/fs/protocol.ts";
import { GREP_MAX_LINE_LENGTH, relativizeFindResultPath } from "../../src/fs/search.ts";
import { READ_PATTERNS } from "../../src/paths/lists.ts";

const policy: FsPolicy = {
	readDeny: ["/h/.ssh", "/h/.ikeda-sandbox/sessions", "/tmp", "/h/p/secret-dir"],
	readAllow: ["/h/p", "/h/.ikeda-sandbox/sessions/me/tmp"],
	writeRoots: ["/h/p", "/h/.ikeda-sandbox/sessions/me/tmp"],
	writeDeny: ["/h/p/.git/config", "/h/.bashrc"],
	gitDirs: ["/h/p/bare.git"],
};

describe("readDenial", () => {
	it("denies a path inside a read-list entry", () => {
		expect(readDenial("/h/.ssh/config", policy)).toMatch(/read list/);
	});
	it("denies a secret by any component's name, created at any time", () => {
		expect(readDenial("/h/p/app/.env", policy)).toMatch(/secret by name \(\.env\)/);
		expect(readDenial("/h/p/id_rsa-dir/x.txt", policy)).toMatch(/id_rsa-dir/);
		expect(readDenial("/h/p/certs/client.p12", policy)).toMatch(/client\.p12/);
	});
	it("leaves exempt names readable", () => {
		expect(readDenial("/h/p/.env.example", policy)).toBeUndefined();
		expect(readDenial("/h/p/id_rsa.sample", policy)).toBeUndefined();
	});
	it("re-allows a writable root inside a denied directory, as srt binds it back", () => {
		expect(readDenial("/h/.ikeda-sandbox/sessions/me/tmp/x", policy)).toBeUndefined();
		expect(readDenial("/h/.ikeda-sandbox/sessions/other/tmp/x", policy)).toMatch(/read list/);
	});
	it("keeps a deny inside a writable root", () => {
		expect(readDenial("/h/p/secret-dir/a", policy)).toMatch(/read list/);
		expect(readDenial("/h/p/src/a.ts", policy)).toBeUndefined();
	});
	it("hides a denied walk result", () => {
		expect(hiddenFromWalk("/h/p/.env.local", policy)).toBe(true);
		expect(hiddenFromWalk("/h/p/README.md", policy)).toBe(false);
	});
});

describe("writeDenial", () => {
	it("refuses a path outside every writable root", () => {
		expect(writeDenial("/h/notes.txt", policy)).toMatch(/outside the writable directories/);
		expect(writeDenial("/h/p2/x", policy)).toMatch(/outside/);
	});
	it("allows an ordinary path in a writable root", () => {
		expect(writeDenial("/h/p/src/new.ts", policy)).toBeUndefined();
	});
	it("refuses the root itself", () => {
		expect(writeDenial("/h/p", policy)).toMatch(/writable root itself/);
	});
	it("allows only the exact approved path when the policy names one, never a sibling", () => {
		const exact = { ...policy, exactWritePath: "/h/p/src/new.ts" };
		expect(writeDenial("/h/p/src/new.ts", exact)).toBeUndefined();
		expect(writeDenial("/h/p/src/other.ts", exact)).toMatch(/not the one file this write was approved for/);
		expect(writeDenial("/h/p/src/NEW.ts", { ...exact, caseInsensitive: true })).toMatch(/not the one file/);
		// The other checks still apply to the exact path itself.
		expect(writeDenial("/h/p/AGENTS.md", { ...policy, exactWritePath: "/h/p/AGENTS.md" })).toMatch(/protected name/);
	});
	it("refuses a write deny and a path under it", () => {
		expect(writeDenial("/h/p/.git/config", policy)).toMatch(/write-protected/);
	});
	it("refuses protected names at any depth", () => {
		expect(writeDenial("/h/p/AGENTS.md", policy)).toMatch(/protected name/);
		expect(writeDenial("/h/p/sub/.vscode/settings.json", policy)).toMatch(/protected name/);
		expect(writeDenial("/h/p/a/.envrc", policy)).toMatch(/protected name/);
	});
	it("refuses git hooks, redirect files, and config in a .git directory or a named git directory", () => {
		expect(writeDenial("/h/p/.git/hooks/pre-commit", policy)).toMatch(/git directory/);
		expect(writeDenial("/h/p/sub/.git/commondir", policy)).toMatch(/git directory/);
		expect(writeDenial("/h/p/.git/worktrees/w/gitdir", policy)).toMatch(/git directory/);
		expect(writeDenial("/h/p/.git/modules/m/hooks/x", policy)).toMatch(/git directory/);
		expect(writeDenial("/h/p/bare.git/hooks/post-merge", policy)).toMatch(/git directory/);
		expect(writeDenial("/h/p/.git/objects/ab/cd", policy)).toBeUndefined();
	});
	it("refuses writing a secret by name", () => {
		expect(writeDenial("/h/p/.env", policy)).toMatch(/secret by name/);
	});
});

describe("walk exclusions", () => {
	it("are every read pattern", () => {
		expect(WALK_EXCLUDES).toEqual(READ_PATTERNS);
	});
	it("match every case when the policy folds case, and exactly when it does not", () => {
		expect(anyCaseGlob(".env.*.local")).toBe(".[eE][nN][vV].*.[lL][oO][cC][aA][lL]");
		expect(walkExcludes({ ...policy, caseInsensitive: true })).toEqual(READ_PATTERNS.map(anyCaseGlob));
		expect(walkExcludes({ ...policy, caseInsensitive: false })).toEqual(READ_PATTERNS);
	});
});

describe("case-insensitive deny checks (macos APFS)", () => {
	const darwin: FsPolicy = { ...policy, caseInsensitive: true };
	const linux: FsPolicy = { ...policy, caseInsensitive: false };

	it("an unset policy folds case on darwin only", () => {
		expect(foldsCase(policy)).toBe(process.platform === "darwin");
	});
	it("refuse a secret name in any case on darwin, and only the exact name on linux", () => {
		for (const path of ["/h/p/.ENV", "/h/p/.Env.Local", "/h/p/app/.ENV.prod.LOCAL", "/h/p/ID_RSA", "/h/p/c.P12"]) {
			expect(readDenial(path, darwin)).toMatch(/secret by name/);
			expect(writeDenial(path, darwin)).toMatch(/secret by name/);
			expect(readDenial(path, linux)).toBeUndefined();
			expect(hiddenFromWalk(path, darwin)).toBe(true);
			expect(hiddenFromWalk(path, linux)).toBe(false);
		}
		expect(readDenial("/h/p/.ENV.EXAMPLE", darwin)).toBeUndefined();
	});
	it("refuse a protected working-tree name in any case on darwin only", () => {
		for (const path of ["/h/p/agents.md", "/h/p/sub/Claude.md", "/h/p/.VSCODE/settings.json", "/h/p/.Husky/x"]) {
			expect(writeDenial(path, darwin)).toMatch(/protected name/);
			expect(writeDenial(path, linux)).toBeUndefined();
		}
	});
	it("refuse a read or write deny and a git directory in any case on darwin only", () => {
		expect(readDenial("/h/.SSH/config", darwin)).toMatch(/read list/);
		expect(readDenial("/h/.SSH/config", linux)).toBeUndefined();
		expect(readDenial("/h/p/Secret-Dir/a", darwin)).toMatch(/read list/);
		expect(readDenial("/h/p/Secret-Dir/a", linux)).toBeUndefined();
		expect(writeDenial("/h/p/.GIT/CONFIG", darwin)).toMatch(/write-protected|git directory/);
		expect(writeDenial("/h/p/.Git/Hooks/pre-commit", darwin)).toMatch(/git directory/);
		expect(writeDenial("/h/p/Bare.git/HOOKS/post-merge", darwin)).toMatch(/git directory/);
		expect(writeDenial("/h/p/.Git/Hooks/pre-commit", linux)).toBeUndefined();
		expect(writeDenial("/h/p/Bare.git/HOOKS/post-merge", linux)).toBeUndefined();
	});
	it("never widen an allow: a write root or a re-allow in another case stays outside", () => {
		expect(writeDenial("/h/P/src/a.ts", darwin)).toMatch(/outside the writable directories/);
		expect(readDenial("/h/.ikeda-sandbox/sessions/ME/tmp/x", darwin)).toMatch(/read list/);
		expect(readDenial("/h/.ikeda-sandbox/sessions/me/tmp/x", darwin)).toBeUndefined();
		expect(writeDenial("/h/p/src/a.ts", darwin)).toBeUndefined();
	});
});

describe("resolveToCwd", () => {
	it("resolves as pi's tools do", () => {
		expect(resolveToCwd("a/b", "/w", "/h")).toBe("/w/a/b");
		expect(resolveToCwd("/abs/../x", "/w", "/h")).toBe("/x");
		expect(resolveToCwd("~", "/w", "/h")).toBe("/h");
		expect(resolveToCwd("~/x", "/w", "/h")).toBe("/h/x");
		expect(resolveToCwd("@src/a.ts", "/w", "/h")).toBe("/w/src/a.ts");
		expect(resolveToCwd("my file.txt", "/w", "/h")).toBe("/w/my file.txt");
		expect(resolveToCwd("file:///etc/hosts", "/w", "/h")).toBe("/etc/hosts");
		expect(resolveToCwd(".", "~/proj", "/h")).toBe("/h/proj");
	});
});

describe("find result paths", () => {
	it("are relative to the search root, keeping a directory's trailing slash", () => {
		expect(relativizeFindResultPath("/r/a/b.ts", "/r")).toBe("a/b.ts");
		expect(relativizeFindResultPath("/r/dir/", "/r")).toBe("dir/");
		expect(relativizeFindResultPath("rel.txt", "/r")).toBe("rel.txt");
	});
	it("grep's line cap is pi's", () => {
		expect(GREP_MAX_LINE_LENGTH).toBe(500);
	});
});

describe("protocol", () => {
	it("carries a new policy to the worker and its acknowledgement back", () => {
		const policy = {
			readDeny: ["/h/notes/plain.txt"],
			readAllow: [],
			writeRoots: ["/h/p"],
			writeDeny: [],
			gitDirs: [],
		};
		const update = { type: "policy", seq: 3, policy };
		expect(isHostMessage(update)).toBe(true);
		expect(parseLine(encode(update as never).trim(), isHostMessage, "host")).toEqual(update);
		expect(isHostMessage({ type: "policy", seq: 3, policy: { readDeny: [] } })).toBe(false);
		expect(isHostMessage({ type: "policy", seq: 3 })).toBe(false);
		expect(isWorkerMessage({ type: "policy-applied", seq: 3 })).toBe(true);
		expect(isWorkerMessage({ type: "policy-applied" })).toBe(false);
	});

	it("splits lines on \\n only, keeping U+2028 inside a line", () => {
		const splitter = new LineSplitter();
		expect(splitter.push('{"a":"x y"}\n{"b"')).toEqual(['{"a":"x y"}']);
		expect(splitter.push(":1}\n\n")).toEqual(['{"b":1}']);
	});
	it("checks both directions against the schemas", () => {
		expect(isHostMessage({ type: "call", id: 1, tool: "read", params: { path: "a" }, cwd: "/" })).toBe(true);
		expect(isHostMessage({ type: "call", id: 1, tool: "bash", params: {}, cwd: "/" })).toBe(false);
		expect(isWorkerMessage({ type: "error", id: 1, message: "m", refused: true })).toBe(true);
		expect(isWorkerMessage({ type: "result", id: "1", result: {} })).toBe(false);
	});
	it("refuses a line that is not JSON or not a message", () => {
		expect(() => parseLine("nope", isWorkerMessage, "file worker")).toThrow(/not JSON/);
		expect(() => parseLine('{"type":"other"}', isWorkerMessage, "file worker")).toThrow(/outside the protocol/);
	});
	it("encodes one message per line", () => {
		const line = encode({ type: "pong", seq: 3 });
		expect(line.endsWith("\n")).toBe(true);
		expect(line.slice(0, -1)).not.toContain("\n");
	});
});

describe("the file worker canary", () => {
	const host = () => {
		const files = new Map<string, string>();
		return {
			files,
			writeFile: (path: string, text: string) => files.set(path, text),
			symlink: (target: string, path: string) => files.set(path, `-> ${target}`),
			exists: (path: string) => files.has(path),
			remove: (path: string) => files.delete(path),
		};
	};
	const input = (call: (tool: string, params: Record<string, unknown>) => Promise<unknown>) => {
		const fake = host();
		return {
			fake,
			input: { call, host: fake, home: "/h", stateDir: "/h/.local/state/ikeda", sessionTmp: "/h/s/tmp" },
		};
	};

	it("passes when every probe is refused, and leaves nothing behind", async () => {
		const { fake, input: canary } = input(async () => {
			throw new Error("ikeda refused: denied");
		});
		expect(await runFileCanary(canary)).toEqual([]);
		expect(fake.files.size).toBe(0);
	});

	it("fails when a probe returns content", async () => {
		const { input: canary } = input(async (tool) => {
			if (tool === "read") return { content: [{ type: "text", text: "whatever" }] };
			throw new Error("ikeda refused: denied");
		});
		const problems = await runFileCanary(canary);
		expect(problems).toHaveLength(2);
		expect(problems[0]).toMatch(/read of a read-list file was not refused/);
	});

	it("fails when a write lands outside the allowlist", async () => {
		let fakeHost: ReturnType<typeof host> | undefined;
		const { fake, input: canary } = input(async (tool, params) => {
			if (tool === "write") {
				fakeHost?.files.set(params.path as string, "x");
				return { content: [{ type: "text", text: "Successfully wrote" }] };
			}
			throw new Error("ikeda refused: denied");
		});
		fakeHost = fake;
		const problems = await runFileCanary(canary);
		expect(problems.some((problem) => /wrote outside the allowlist/.test(problem))).toBe(true);
	});
});
