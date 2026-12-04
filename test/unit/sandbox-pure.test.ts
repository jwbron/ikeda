// The pure parts of P2a: deny lists, profiles, network rules, srt checks, the environment, prewrap, and the cleanup
// ledger (docs/plan.md P2a).
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { wrapCommandWithSandboxMacOS } from "@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js";
import { describe, expect, it } from "vitest";
import { GH_SHIM_DIR, GH_SHIM_PATHS } from "../../src/broker/gh.ts";
import { ADDON_DIR } from "../../src/fs/macos-openat.ts";
import { type FsPolicy, readDenial, writeDenial } from "../../src/fs/names.ts";
import {
	assertNoGlobs,
	CHILD_GIT_SHARED,
	childWorktreeUnder,
	computeDenies,
	type DenyContext,
} from "../../src/paths/denies.ts";
import type { WalkResult } from "../../src/paths/index.ts";
import type { ListContext } from "../../src/paths/lists.ts";
import { sandboxPaths, within } from "../../src/paths/lists.ts";
import { allowedNames, PARTIAL_EFFECTS_HINT, refusalHint, sandboxEnv } from "../../src/sandbox/bash.ts";
import { createCleanupLedger, KILL_ATTEMPTS, killCommandTree, type ProcessTable } from "../../src/sandbox/cleanup.ts";
import { pythonRuntime, pythonRuntimeProblem } from "../../src/sandbox/macos-reaper.ts";
import { askHost, canonicalHost, fetchOnly } from "../../src/sandbox/network.ts";
import {
	prepareAnchor,
	type SettleFs,
	SRT_LONGEST_SOCKET,
	settleAnchor,
	socketPathProblems,
	staleAnchors,
} from "../../src/sandbox/prewrap.ts";
import {
	backgroundProfile,
	narrowProfile,
	type ProfileContext,
	profileHash,
	protectedProfile,
	protectedWidening,
	widenedProfile,
	withMarkerReads,
	writableRoots,
} from "../../src/sandbox/profiles.ts";
import { ownPiTmpDir, stalePiTmpDirs, staleSessionDirs } from "../../src/sandbox/residue.ts";
import { dependencyProblems, SRT_HOST_ENV_DENY, srtSetNames, wrapConfig, wrapProblems } from "../../src/sandbox/srt.ts";
import { LAUNCHER_PATHS } from "../../src/sandbox/subagent-proc.ts";

const home = "/home/u";
const lists: ListContext = {
	home,
	platform: "linux",
	stateDir: `${home}/.local/state/ikeda`,
	piAgentDir: `${home}/.pi/agent`,
	env: { PATH: "/usr/bin" },
	piTmpDir: "/tmp",
	piTmpRoot: "/var/tmp/ikeda-1000",
	uid: 1000,
};
const index: WalkResult = {
	secrets: [`${home}/repo/.env`],
	protectedNames: [`${home}/repo/AGENTS.md`, `${home}/other/AGENTS.md`],
	unlistable: [`${home}/locked`],
	gitConfigs: [],
	gitDirs: [],
	entries: 0,
	ms: 0,
};

const denyContext = (exists: (path: string) => boolean, over: Partial<DenyContext> = {}): DenyContext => ({
	lists,
	writableRoots: [`${home}/repo`],
	appDataAllow: [],
	denyRead: [],
	denyWrite: [],
	credentialFiles: [],
	caDir: "/tmp/srt-ca-x",
	index,
	exists,
	sandbox: sandboxPaths(home, "s"),
	gitDirs: [],
	addonDir: "/opt/ikeda/src/fs/addon",
	ghShimPaths: ["/opt/ikeda/src/broker/shim", "/opt/ikeda/src/git/config-allow.ts"],
	launcherPaths: [
		"/opt/ikeda/launcher",
		"/opt/ikeda/pins.json",
		"/opt/ikeda/src/startup/secret-names.ts",
		"/opt/ikeda/src/policy/jsonc.ts",
	],
	childWorktree: undefined,
	childGit: undefined,
	markers: `${home}/.ikeda-sandbox/markers`,
	pythonTree: undefined,
	scripts: [`${home}/.ikeda-sandbox/scripts`],
	...over,
});

describe("deny lists", () => {
	it("passes only read denies that exist", () => {
		const present = new Set([`${home}/.ssh`, `${home}/repo/.env`, `${home}/locked`, "/tmp", `${home}/.npm/_logs`]);
		const { denyRead } = computeDenies(denyContext((path) => present.has(path)));
		expect(denyRead.sort()).toEqual([...present].sort());
	});

	it("read-denies srt's CA directory and its home convenience directories, so srt drops their write binds", () => {
		const { denyRead } = computeDenies(denyContext(() => true));
		expect(denyRead).toEqual(expect.arrayContaining(["/tmp/srt-ca-x", `${home}/.npm/_logs`, `${home}/.claude/debug`]));
	});

	it("passes write denies only inside a writable root, and only ones that exist", () => {
		const present = new Set([`${home}/repo/AGENTS.md`, `${home}/other/AGENTS.md`]);
		const { denyWrite } = computeDenies(
			denyContext((path) => present.has(path), {
				index: { ...index, protectedNames: [...index.protectedNames, `${home}/repo/.envrc`] },
				denyWrite: ["~/repo/policy-denied"],
			}),
		);
		// An absent policy deny would get a placeholder in the working tree (P2b review): P3a's scan covers it.
		expect(denyWrite.sort()).toEqual([`${home}/repo/AGENTS.md`]);
	});

	it("passes an absent deny only inside a git directory, where git ignores the placeholder", () => {
		const { denyWrite } = computeDenies(
			denyContext(() => false, { gitDirs: [`${home}/repo/.git`, `${home}/repo/bare.git`] }),
		);
		expect(denyWrite.sort()).toEqual([`${home}/repo/.git/hooks`, `${home}/repo/bare.git/hooks`]);
	});

	it("write-denies /tmp/claude when it exists, since srt always binds it writable", () => {
		const { denyWrite } = computeDenies(denyContext((path) => path === "/tmp/claude"));
		expect(denyWrite).toContain("/tmp/claude");
	});

	it("on macos denies srt's writable extras whether or not they exist, since no deny leaves a placeholder there", {
		tags: ["conformance"],
	}, () => {
		const darwin = computeDenies(denyContext(() => false, { lists: { ...lists, platform: "darwin" } }));
		expect(darwin.denyRead).toEqual(expect.arrayContaining([`${home}/.npm/_logs`, `${home}/.claude/debug`]));
		expect(darwin.denyWrite).toEqual(expect.arrayContaining(["/tmp/claude", "/private/tmp/claude"]));
		const linux = computeDenies(denyContext(() => false));
		expect(linux.denyRead).toEqual([]);
		expect(linux.denyWrite).toEqual([]);
	});

	it("on macos re-allows reads of this session's own temp directory under the denied sessions directory", {
		tags: ["conformance"],
	}, () => {
		const sandbox = sandboxPaths(home, "s");
		const darwin = computeDenies(denyContext(() => true, { lists: { ...lists, platform: "darwin" } }));
		expect(darwin.denyRead).toContain(sandbox.sessions);
		expect(darwin.allowRead).toContain(sandbox.sessionTmp);
		expect(computeDenies(denyContext(() => true)).allowRead).not.toContain(sandbox.sessionTmp);
	});

	it("on macos re-allows reads of the one writer subagent worktree the subagent runs in, and nothing else under sessions", {
		tags: ["conformance"],
	}, () => {
		const sandbox = sandboxPaths(home, "child");
		const rootTmp = sandboxPaths(home, "root").sessionTmp;
		const worktree = `${rootTmp}/worktrees/sa-0123456789abcdef`;
		const over = {
			sandbox,
			childWorktree: worktree,
			writableRoots: [worktree, `${home}/repo/.git`, sandbox.sessionTmp],
		};
		const darwin = computeDenies(denyContext(() => true, { ...over, lists: { ...lists, platform: "darwin" } }));
		expect(darwin.denyRead).toContain(sandbox.sessions);
		expect(darwin.allowRead.sort()).toEqual([sandbox.sessionTmp, worktree].sort());
		// The root's other files stay unreadable, and linux binds the worktree back as a writable root instead.
		expect(darwin.allowRead).not.toContain(rootTmp);
		expect(computeDenies(denyContext(() => true, over)).allowRead).toEqual([]);
	});

	it("on macos keeps sessions itself, a sibling session, and an allowWrite root under sessions read-denied", {
		tags: ["conformance"],
	}, () => {
		const sandbox = sandboxPaths(home, "child");
		const sibling = sandboxPaths(home, "sibling").sessionDir;
		const userRoot = `${sandbox.sessions}/root/tmp/scratch`;
		const darwin = computeDenies(
			denyContext(() => true, {
				sandbox,
				lists: { ...lists, platform: "darwin" },
				// Every one a writable root, as an allowWrite entry would make it: none is re-allowed for reads.
				writableRoots: [sandbox.sessions, sibling, userRoot, sandbox.sessionTmp],
			}),
		);
		expect(darwin.denyRead).toContain(sandbox.sessions);
		expect(darwin.allowRead).toEqual([sandbox.sessionTmp]);
		for (const path of [sandbox.sessions, sibling, userRoot]) expect(darwin.allowRead).not.toContain(path);
	});

	it("on macos leaves a writer subagent's worktree read-denied when the policy's denyRead covers it", {
		tags: ["conformance"],
	}, () => {
		const sandbox = sandboxPaths(home, "child");
		const worktree = `${sandboxPaths(home, "root").sessionTmp}/worktrees/sa-1`;
		const darwin = computeDenies(
			denyContext(() => true, {
				sandbox,
				lists: { ...lists, platform: "darwin" },
				childWorktree: worktree,
				writableRoots: [worktree, sandbox.sessionTmp],
				denyRead: [`${sandboxPaths(home, "root").sessionDir}`],
			}),
		);
		expect(darwin.allowRead).toEqual([sandbox.sessionTmp]);
	});

	it("never re-allows a path the policy's denyRead is or holds, this session's temp directory and appDataAllow included", {
		tags: ["conformance"],
	}, () => {
		const sandbox = sandboxPaths(home, "child");
		const worktree = `${sandboxPaths(home, "root").sessionTmp}/worktrees/sa-1`;
		const darwin = computeDenies(
			denyContext(() => true, {
				sandbox,
				lists: { ...lists, platform: "darwin" },
				childWorktree: worktree,
				writableRoots: [worktree, sandbox.sessionTmp],
				denyRead: [worktree, `${sandbox.sessionTmp}/`],
			}),
		);
		expect(darwin.allowRead).toEqual([]);
		expect(darwin.denyRead).toEqual(expect.arrayContaining([worktree, sandbox.sessionTmp]));
	});

	it("takes a project root as a writer subagent's worktree only exactly at <sessions>/<id>/tmp/worktrees/<child>", () => {
		const { sessions } = sandboxPaths(home, "child");
		expect(childWorktreeUnder(sessions, `${sessions}/root/tmp/worktrees/sa-1`)).toBe(
			`${sessions}/root/tmp/worktrees/sa-1`,
		);
		expect(childWorktreeUnder(`${sessions}/`, `${sessions}/root/tmp/worktrees/sa-1`)).toBe(
			`${sessions}/root/tmp/worktrees/sa-1`,
		);
		for (const path of [
			sessions,
			`${sessions}/root`,
			`${sessions}/root/tmp`,
			`${sessions}/root/tmp/worktrees`,
			`${sessions}/root/tmp/worktrees/sa-1/sub`,
			`${sessions}/root/tmp/scratch/sa-1`,
			`${sessions}/../tmp/worktrees/sa-1`,
			`${sessions}/root/tmp/worktrees/..`,
			`${sessions}-other/root/tmp/worktrees/sa-1`,
			`${home}/repo`,
		])
			expect(childWorktreeUnder(sessions, path)).toBeUndefined();
	});

	it("write-denies a writer subagent's shared refs, HEAD, packed-refs, index, and sibling worktree records", {
		tags: ["conformance"],
	}, () => {
		const common = `${home}/repo/.git`;
		const worktree = `${sandboxPaths(home, "root").sessionTmp}/worktrees/sa-1`;
		const siblings = [`${common}/worktrees/sa-2`, `${common}/worktrees/user-feature`];
		const shared = CHILD_GIT_SHARED.map((name) => `${common}/${name}`);
		expect(shared).toEqual([`${common}/refs`, `${common}/HEAD`, `${common}/packed-refs`, `${common}/index`]);
		for (const platform of ["linux", "darwin"]) {
			const denies = computeDenies(
				denyContext(() => true, {
					lists: { ...lists, platform },
					writableRoots: [worktree, common],
					gitDirs: [common],
					childGit: { commonGitDir: common, siblingWorktrees: siblings },
				}),
			);
			expect(denies.denyWrite).toEqual(expect.arrayContaining([...shared, ...siblings]));
			// The subagent's own record and the shared objects stay writable, so it can commit on its detached HEAD.
			expect(denies.denyWrite).not.toContain(`${common}/worktrees/sa-1`);
			expect(denies.denyWrite).not.toContain(`${common}/objects`);
			expect(denies.denyWrite).not.toContain(`${common}/worktrees`);
			// Never write-list entries, which the post-command scan would revert when the human's git moves them.
			for (const path of [...shared, ...siblings]) expect(denies.writeList).not.toContain(path);
		}
		// On linux only existing paths, but packed-refs, whose placeholder git reads as empty, get a deny.
		const linuxAbsent = computeDenies(
			denyContext(() => false, {
				writableRoots: [worktree, common],
				childGit: { commonGitDir: common, siblingWorktrees: siblings },
			}),
		);
		expect(linuxAbsent.denyWrite).toContain(`${common}/packed-refs`);
		for (const path of [`${common}/index`, `${common}/refs`, ...siblings])
			expect(linuxAbsent.denyWrite).not.toContain(path);
		// The root writes its shared refs as before.
		const root = computeDenies(denyContext(() => true, { writableRoots: [`${home}/repo`, common], gitDirs: [common] }));
		for (const path of shared) expect(root.denyWrite).not.toContain(path);
	});

	it("read-denies every session directory but this session's own", { tags: ["conformance"] }, () => {
		const sandbox = sandboxPaths(home, "s");
		const { denyRead, allowRead } = computeDenies(denyContext(() => true, { sandbox }));
		expect(denyRead).toContain(sandbox.sessions);
		// The session temp directory comes back as a writable root. A read re-allow would make it read-only.
		expect(allowRead).not.toContain(sandbox.sessionDir);
	});

	it("write-denies the behavior-changing configuration inside the shared toolchain caches", {
		tags: ["conformance"],
	}, () => {
		const sandbox = sandboxPaths(home, "s");
		// The session creates each of them at start, so they exist when a wrap computes its denies.
		const { denyWrite } = computeDenies(denyContext(() => true, { sandbox, writableRoots: [sandbox.userCache] }));
		const c = sandbox.userCache;
		expect(denyWrite).toEqual(
			expect.arrayContaining([
				`${c}/cargo/config.toml`,
				`${c}/cargo/config`,
				`${c}/cargo/credentials`,
				`${c}/cargo/credentials.toml`,
				`${c}/go/env`,
				`${c}/npm/.npmrc`,
				`${c}/npm/npmrc`,
				`${c}/pnpm-store/.npmrc`,
				`${c}/pnpm-store/rc`,
				`${c}/pip/pip.conf`,
				`${c}/xdg/pip/pip.conf`,
				`${c}/gradle/gradle.properties`,
				`${c}/gradle/init.gradle`,
				`${c}/gradle/init.gradle.kts`,
				`${c}/gradle/init.d`,
			]),
		);
	});

	it("treats a widened path as a writable root, so the write lists under it stay denied", {
		tags: ["conformance"],
	}, () => {
		const { denyWrite } = computeDenies(
			denyContext(() => true, {
				writableRoots: [`${home}/repo`, `${home}/.config/nvim`],
				index: { ...index, protectedNames: [`${home}/.config/nvim/.envrc`] },
			}),
		);
		expect(denyWrite).toContain(`${home}/.config/nvim/.envrc`);
	});

	it("write-denies the hooks of every git directory, there or not, and lists its config for the background profile only", {
		tags: ["conformance"],
	}, () => {
		const { denyWrite, gitConfigs } = computeDenies(
			denyContext((path) => path === `${home}/repo/.git/config`, { gitDirs: [`${home}/repo/.git`] }),
		);
		expect(denyWrite).toContain(`${home}/repo/.git/hooks`);
		// From P3a foreground commands may write .git/config, and the post-command scan checks the change.
		expect(denyWrite).not.toContain(`${home}/repo/.git/config`);
		expect(gitConfigs).toEqual([`${home}/repo/.git/config`]);
	});

	it("on macos write-denies the command markers in every profile, also under a writable root covering them", {
		tags: ["conformance"],
	}, () => {
		const markers = `${home}/.ikeda-sandbox/markers`;
		const darwinLists = { ...lists, platform: "darwin" };
		for (const writableRoots of [[`${home}/repo`], [`${home}/.ikeda-sandbox`]]) {
			const denies = computeDenies(denyContext(() => false, { lists: darwinLists, writableRoots }));
			expect(denies.denyWrite).toContain(markers);
			expect(denies.writeList).toContain(markers);
			const ctx: ProfileContext = {
				home,
				roots: writableRoots,
				denyRead: denies.denyRead,
				allowRead: denies.allowRead,
				denyWrite: denies.denyWrite,
				allowedDomains: [],
				deniedDomains: [],
				gitConfigs: [],
				writeList: denies.writeList,
				caseInsensitive: true,
			};
			for (const profile of [narrowProfile(ctx), backgroundProfile(ctx), widenedProfile(ctx, [`${home}/elsewhere`])])
				expect(profile.denyWrite).toContain(markers);
			expect(() => widenedProfile(ctx, [`${home}/.ikeda-sandbox`])).toThrow(/write-list entry/);
		}
		// linux keeps the rule for absent write denies: no placeholder outside a git directory.
		expect(computeDenies(denyContext(() => false)).denyWrite).not.toContain(markers);
		expect(computeDenies(denyContext(() => false)).writeList).toContain(markers);
	});

	it("on macos write-denies the host python3's runtime tree in every profile, and refuses to widen to it", {
		tags: ["conformance"],
	}, () => {
		const tree = "/opt/homebrew/Cellar/python@3.15/3.15.2/Frameworks/Python.framework/Versions/3.15";
		const darwinLists = { ...lists, platform: "darwin" };
		const denies = computeDenies(denyContext(() => false, { lists: darwinLists, pythonTree: tree }));
		expect(denies.denyWrite).toContain(tree);
		expect(denies.writeList).toContain(tree);
		const ctx: ProfileContext = {
			home,
			roots: [`${home}/repo`],
			denyRead: denies.denyRead,
			allowRead: denies.allowRead,
			denyWrite: denies.denyWrite,
			allowedDomains: [],
			deniedDomains: [],
			gitConfigs: [],
			writeList: denies.writeList,
			caseInsensitive: true,
		};
		for (const profile of [narrowProfile(ctx), backgroundProfile(ctx), widenedProfile(ctx, [`${home}/elsewhere`])])
			expect(profile.denyWrite).toContain(tree);
		for (const widen of [tree, "/opt/homebrew", `${tree}/lib/python3.15`])
			expect(() => widenedProfile(ctx, [widen])).toThrow(/write-list entry/);
		expect(computeDenies(denyContext(() => false, { lists: darwinLists })).writeList).not.toContain(tree);
	});

	it("write-denies the pinned scripts directory, as named and canonical, in every profile, also under a trailing /** root", {
		tags: ["conformance"],
	}, () => {
		const named = `${home}/.ikeda-sandbox/scripts`;
		const canonical = "/data/u/.ikeda-sandbox/scripts";
		// srt strips the trailing /** and makes the directory writable, which the raw path never lies in.
		for (const writableRoots of [[`${home}/repo`], [`${home}/.ikeda-sandbox/**`], ["/data/u/.ikeda-sandbox/**"]]) {
			const denies = computeDenies(denyContext(() => true, { writableRoots, scripts: [named, canonical] }));
			const ctx: ProfileContext = {
				home,
				roots: writableRoots,
				denyRead: denies.denyRead,
				allowRead: denies.allowRead,
				denyWrite: denies.denyWrite,
				allowedDomains: [],
				deniedDomains: [],
				gitConfigs: [],
				writeList: denies.writeList,
				caseInsensitive: false,
			};
			for (const profile of [
				narrowProfile(ctx),
				backgroundProfile(ctx),
				widenedProfile(ctx, [`${home}/elsewhere`]),
				protectedProfile(ctx, [`${home}/.bashrc`]),
			])
				expect(profile.denyWrite).toEqual(expect.arrayContaining([named, canonical]));
		}
		// An absent directory gets no deny, so srt leaves no placeholder for it on linux.
		const absent = computeDenies(denyContext(() => false, { scripts: [named, canonical] }));
		expect(absent.denyWrite).not.toContain(named);
	});

	it("resolves the host python3 to its canonical executable and framework or prefix tree", () => {
		const links: Record<string, string> = {
			"/opt/homebrew/bin/python3":
				"/opt/homebrew/Cellar/python@3.15/3.15.2/Frameworks/Python.framework/Versions/3.15/bin/python3.15",
			"/Library/Developer/CommandLineTools/usr/bin/python3":
				"/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/bin/python3.9",
			"/usr/local/bin/python3": "/usr/local/Cellar/python/3.12/bin/python3.12",
			"/weird/python3": "/python3",
		};
		const realpath = (path: string) => links[path] ?? path;
		expect(pythonRuntime("/opt/homebrew/bin/python3", realpath)).toEqual({
			executable: "/opt/homebrew/Cellar/python@3.15/3.15.2/Frameworks/Python.framework/Versions/3.15/bin/python3.15",
			tree: "/opt/homebrew/Cellar/python@3.15/3.15.2/Frameworks/Python.framework/Versions/3.15",
		});
		expect(pythonRuntime("/Library/Developer/CommandLineTools/usr/bin/python3", realpath).tree).toBe(
			"/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9",
		);
		expect(pythonRuntime("/usr/local/bin/python3", realpath).tree).toBe("/usr/local/Cellar/python/3.12");
		expect(() => pythonRuntime("/weird/python3", realpath)).toThrow(/outside a bin directory/);
		expect(() =>
			pythonRuntime("/gone/python3", () => {
				throw new Error("ENOENT");
			}),
		).toThrow(/ENOENT/);
	});

	it("refuses a host python3 whose runtime tree is, holds, or lies in a writable root", {
		tags: ["conformance"],
	}, () => {
		const runtime = {
			executable: "/opt/homebrew/Cellar/python@3.15/3.15.2/Frameworks/Python.framework/Versions/3.15/bin/python3.15",
			tree: "/opt/homebrew/Cellar/python@3.15/3.15.2/Frameworks/Python.framework/Versions/3.15",
		};
		expect(pythonRuntimeProblem(runtime, [`${home}/repo`, "/tmp/x"], true)).toBeUndefined();
		for (const root of ["/opt/homebrew", runtime.tree, `${runtime.tree}/lib/python3.15`, "/OPT/HOMEBREW/Cellar"])
			expect(pythonRuntimeProblem(runtime, [`${home}/repo`, root], true)).toMatch(
				/overlaps the writable root .*macos reaper/,
			);
		expect(pythonRuntimeProblem(runtime, ["/OPT/HOMEBREW"], false)).toBeUndefined();
	});

	it("re-allows a command's own .allow marker by exact path, so a read deny over the markers cannot hide it", {
		tags: ["conformance"],
	}, () => {
		const markers = `${home}/.ikeda-sandbox/markers`;
		const denies = computeDenies(
			denyContext((path) => path === markers, { denyRead: [markers], lists: { ...lists, platform: "darwin" } }),
		);
		expect(denies.denyRead).toContain(markers);
		const ctx: ProfileContext = {
			home,
			roots: [`${home}/repo`],
			denyRead: denies.denyRead,
			allowRead: denies.allowRead,
			denyWrite: denies.denyWrite,
			allowedDomains: [],
			deniedDomains: [],
			gitConfigs: [],
			writeList: denies.writeList,
			caseInsensitive: true,
		};
		const profile = withMarkerReads(narrowProfile(ctx), {
			deny: [`${markers}/s/m1.deny`],
			allow: [`${markers}/s/m1.allow`],
		});
		expect(profile.denyRead).toEqual(expect.arrayContaining([markers, `${markers}/s/m1.deny`]));
		expect(profile.allowRead).toContain(`${markers}/s/m1.allow`);
		expect(profile.allowRead).not.toContain(`${markers}/s/m1.deny`);
		expect(profile.allowRead).not.toContain(markers);
		expect(withMarkerReads(narrowProfile(ctx), { deny: [], allow: [] })).toEqual(narrowProfile(ctx));
	});

	it("write-denies the macos openat addon directory when the ikeda checkout itself is the project, and refuses to widen to it", {
		tags: ["conformance"],
	}, () => {
		const addonDir = posix.resolve(ADDON_DIR);
		const checkout = posix.resolve(addonDir, "../../..");
		const denies = computeDenies(denyContext(() => true, { writableRoots: [checkout], addonDir }));
		expect(denies.denyWrite).toContain(addonDir);
		expect(denies.writeList).toContain(addonDir);
		const ctx: ProfileContext = {
			home,
			roots: [checkout],
			denyRead: denies.denyRead,
			allowRead: denies.allowRead,
			denyWrite: denies.denyWrite,
			allowedDomains: [],
			deniedDomains: [],
			gitConfigs: [],
			writeList: denies.writeList,
			caseInsensitive: false,
		};
		for (const profile of [narrowProfile(ctx), backgroundProfile(ctx)]) expect(profile.denyWrite).toContain(addonDir);
		for (const path of [addonDir, posix.join(addonDir, "hashes.json"), posix.dirname(addonDir)])
			expect(() => widenedProfile(ctx, [path])).toThrow(/write-list entry/);
		// A trailing slash names the same directory, so it overlaps the addon directory just the same.
		for (const path of [`${checkout}/`, `${checkout}///`, `${addonDir}/`, `${posix.dirname(addonDir)}//`])
			expect(() => widenedProfile(ctx, [path])).toThrow(/write-list entry/);
	});

	it("write-denies the gh shim directory and the modules it imports when the ikeda checkout itself is the project, and refuses to widen to them", {
		tags: ["conformance"],
	}, () => {
		const ghShimDir = posix.resolve(GH_SHIM_DIR);
		const checkout = posix.resolve(ghShimDir, "../../..");
		const configAllow = posix.join(checkout, "src/git/config-allow.ts");
		const ghShimPaths = GH_SHIM_PATHS.map((path) => posix.resolve(path));
		expect(ghShimPaths).toEqual([ghShimDir, configAllow]);
		for (const platform of ["linux", "darwin"]) {
			const denies = computeDenies(
				denyContext(() => true, { lists: { ...lists, platform }, writableRoots: [checkout], ghShimPaths }),
			);
			expect(denies.denyWrite).toEqual(expect.arrayContaining(ghShimPaths));
			expect(denies.writeList).toEqual(expect.arrayContaining(ghShimPaths));
			const ctx: ProfileContext = {
				home,
				roots: [checkout],
				denyRead: denies.denyRead,
				allowRead: denies.allowRead,
				denyWrite: denies.denyWrite,
				allowedDomains: [],
				deniedDomains: [],
				gitConfigs: [],
				writeList: denies.writeList,
				caseInsensitive: platform === "darwin",
			};
			for (const profile of [narrowProfile(ctx), backgroundProfile(ctx), widenedProfile(ctx, [`${home}/elsewhere`])])
				expect(profile.denyWrite).toEqual(expect.arrayContaining(ghShimPaths));
			for (const path of [
				ghShimDir,
				posix.join(ghShimDir, "gh"),
				posix.dirname(ghShimDir),
				configAllow,
				posix.dirname(configAllow),
				`${checkout}/`,
			])
				expect(() => widenedProfile(ctx, [path])).toThrow(/write-list entry/);
		}
	});

	it("write-denies the subagent launcher and what it reads, as named and canonical, in every profile, and refuses to widen to them", {
		tags: ["conformance"],
	}, () => {
		const launcherDir = posix.resolve(LAUNCHER_PATHS[0] ?? "");
		const checkout = posix.dirname(launcherDir);
		const named = LAUNCHER_PATHS.map((path) => posix.resolve(path));
		expect(named).toEqual([
			`${checkout}/launcher`,
			`${checkout}/pins.json`,
			`${checkout}/src/startup/secret-names.ts`,
			`${checkout}/src/policy/jsonc.ts`,
		]);
		const canonical = named.map((path) => path.replace(checkout, "/data/ikeda"));
		const launcherPaths = [...named, ...canonical];
		for (const platform of ["linux", "darwin"])
			for (const writableRoots of [
				[checkout],
				[`${launcherDir}/ikeda-pi.sh`],
				["/data/ikeda/launcher"],
				[`${home}/repo`],
			]) {
				const denies = computeDenies(
					denyContext(() => true, { lists: { ...lists, platform }, writableRoots, launcherPaths }),
				);
				expect(denies.denyWrite).toEqual(expect.arrayContaining(launcherPaths));
				expect(denies.writeList).toEqual(expect.arrayContaining(launcherPaths));
				const ctx: ProfileContext = {
					home,
					roots: writableRoots,
					denyRead: denies.denyRead,
					allowRead: denies.allowRead,
					denyWrite: denies.denyWrite,
					allowedDomains: [],
					deniedDomains: [],
					gitConfigs: [],
					writeList: denies.writeList,
					caseInsensitive: platform === "darwin",
				};
				for (const profile of [
					narrowProfile(ctx),
					backgroundProfile(ctx),
					widenedProfile(ctx, [`${home}/elsewhere`]),
					protectedProfile(ctx, [`${home}/.bashrc`]),
				])
					expect(profile.denyWrite).toEqual(expect.arrayContaining(launcherPaths));
				for (const path of [launcherDir, `${launcherDir}/strip-env.ts`, `${checkout}/pins.json`, `${checkout}/`])
					expect(() => widenedProfile(ctx, [path])).toThrow(/write-list entry/);
			}
		// An absent path gets no deny, so srt leaves no placeholder for it on linux.
		const absent = computeDenies(denyContext(() => false, { launcherPaths }));
		for (const path of launcherPaths) expect(absent.denyWrite).not.toContain(path);
	});

	it("lists every module the launcher's strip-env.ts imports in LAUNCHER_PATHS", () => {
		const launcherDir = posix.resolve(LAUNCHER_PATHS[0] ?? "");
		const stripEnv = readFileSync(posix.join(launcherDir, "strip-env.ts"), "utf8");
		const imported = [...stripEnv.matchAll(/^import\b[^;]*?\bfrom\s+"(\.{1,2}\/[^"]+)";/gm)].map((match) =>
			posix.resolve(launcherDir, match[1] ?? ""),
		);
		const listed = LAUNCHER_PATHS.map((path) => posix.resolve(path));
		expect(imported.length).toBeGreaterThan(0);
		for (const path of imported) expect(listed).toContain(path);
		// Each listed module imports nothing itself, so the list is closed.
		for (const path of listed.filter((path) => path.endsWith(".ts")))
			expect(readFileSync(path, "utf8")).not.toMatch(/^import\b/m);
	});

	it("lists every module the gh shim imports in GH_SHIM_PATHS", () => {
		const shim = readFileSync(posix.join(GH_SHIM_DIR, "gh"), "utf8");
		const imported = [...shim.matchAll(/^import\b[^;]*?\bfrom\s+"(\.{1,2}\/[^"]+)";/gm)].map((match) =>
			posix.resolve(GH_SHIM_DIR, match[1] ?? ""),
		);
		expect(imported).toEqual([posix.resolve(GH_SHIM_DIR, "../../git/config-allow.ts")]);
		const listed = GH_SHIM_PATHS.map((path) => posix.resolve(path));
		for (const path of imported) expect(listed).toContain(path);
		// Each listed module imports nothing itself, so the list is closed.
		for (const path of listed.filter((path) => path.endsWith(".ts")))
			expect(readFileSync(path, "utf8")).not.toMatch(/^import\b/m);
	});

	it("write-denies the gh shim directory and the modules it imports, as named and canonical, in every profile, also when a writable root names the gh executable or an imported module", {
		tags: ["conformance"],
	}, () => {
		const named = "/opt/ikeda/src/broker/shim";
		const canonical = "/data/ikeda/src/broker/shim";
		const namedModule = "/opt/ikeda/src/git/config-allow.ts";
		const canonicalModule = "/data/ikeda/src/git/config-allow.ts";
		const ghShimPaths = [named, canonical, namedModule, canonicalModule];
		for (const platform of ["linux", "darwin"])
			for (const writableRoots of [
				[`${named}/gh`],
				[`${canonical}/gh`],
				[namedModule],
				[posix.dirname(canonicalModule)],
				[`${home}/repo`],
			]) {
				const denies = computeDenies(
					denyContext(() => true, { lists: { ...lists, platform }, writableRoots, ghShimPaths }),
				);
				const ctx: ProfileContext = {
					home,
					roots: writableRoots,
					denyRead: denies.denyRead,
					allowRead: denies.allowRead,
					denyWrite: denies.denyWrite,
					allowedDomains: [],
					deniedDomains: [],
					gitConfigs: [],
					writeList: denies.writeList,
					caseInsensitive: platform === "darwin",
				};
				for (const profile of [
					narrowProfile(ctx),
					backgroundProfile(ctx),
					widenedProfile(ctx, [`${home}/elsewhere`]),
					protectedProfile(ctx, [`${home}/.bashrc`]),
				])
					expect(profile.denyWrite).toEqual(expect.arrayContaining(ghShimPaths));
			}
		// An absent path gets no deny, so srt leaves no placeholder for it on linux.
		const absent = computeDenies(denyContext(() => false, { ghShimPaths }));
		for (const path of ghShimPaths) expect(absent.denyWrite).not.toContain(path);
	});

	it("keeps protected names and git directories under a writable root configured in another case on macos", {
		tags: ["conformance"],
	}, () => {
		const over: Partial<DenyContext> = {
			writableRoots: [`${home}/REPO/`],
			index: { ...index, protectedNames: [`${home}/repo/AGENTS.md`], gitDirs: [`${home}/repo/.git`] },
		};
		const darwin = computeDenies(denyContext(() => true, { ...over, lists: { ...lists, platform: "darwin" } }));
		expect(darwin.denyWrite).toEqual(expect.arrayContaining([`${home}/repo/AGENTS.md`, `${home}/repo/.git/hooks`]));
		expect(darwin.gitConfigs).toContain(`${home}/repo/.git/config`);
		const linux = computeDenies(denyContext(() => true, over));
		expect(linux.denyWrite).not.toContain(`${home}/repo/AGENTS.md`);
	});

	it("reads a policy deny with a trailing slash as the directory itself", () => {
		const { denyWrite, denyRead } = computeDenies(
			denyContext(() => true, { denyWrite: ["~/repo/secret-dir/"], denyRead: ["/srv/keys//"] }),
		);
		expect(denyWrite).toContain(`${home}/repo/secret-dir`);
		expect(denyRead).toContain("/srv/keys");
	});

	it("keeps the addon directory out of denyWrite when no writable root holds it, but in the write list", () => {
		const denies = computeDenies(denyContext(() => true));
		expect(denies.denyWrite).not.toContain("/opt/ikeda/src/fs/addon");
		expect(denies.writeList).toContain("/opt/ikeda/src/fs/addon");
	});

	it("refuses a glob in any list, since srt would walk its base at every wrap (G-0.13)", () => {
		expect(() => computeDenies(denyContext(() => true, { denyRead: ["~/**/.env"] }))).toThrow(/glob characters/);
		expect(() => assertNoGlobs({ allowRead: ["/a/*.txt"] })).toThrow(/allowRead holds glob/);
		expect(() => assertNoGlobs({ denyRead: ["/a/b"] })).not.toThrow();
	});
});

describe("the file worker's read policy", () => {
	const { sessions, sessionTmp } = sandboxPaths(home, "child");
	const rootSession = `${sessions}/root`;
	const worktree = `${rootSession}/tmp/worktrees/sa-1`;
	const policy = (over: Partial<FsPolicy> = {}): FsPolicy => ({
		readDeny: [sessions, rootSession],
		readAllow: [sessionTmp, worktree],
		writeRoots: [sessionTmp, worktree],
		writeDeny: [],
		gitDirs: [],
		caseInsensitive: false,
		...over,
	});

	it("lets the policy's own denyRead beat a writer subagent worktree's re-allow", { tags: ["conformance"] }, () => {
		// Read-list denies alone: the worktree is re-allowed inside them, as srt binds it back.
		expect(readDenial(`${worktree}/a.txt`, policy())).toBeUndefined();
		const explicit = policy({ readDenyExplicit: [rootSession] });
		expect(readDenial(`${worktree}/a.txt`, explicit)).toBe(
			`${worktree}/a.txt is denied by the policy's denyRead (${rootSession})`,
		);
		expect(writeDenial(`${worktree}/a.txt`, explicit)).toMatch(/denied by the policy's denyRead/);
		// This session's own temp directory, which the explicit deny does not hold, stays readable.
		expect(readDenial(`${sessionTmp}/x`, explicit)).toBeUndefined();
		// In another case on macos too.
		expect(
			readDenial(`${worktree}/a.txt`, policy({ readDenyExplicit: [rootSession.toUpperCase()], caseInsensitive: true })),
		).toMatch(/denied by the policy's denyRead/);
	});
});

describe("profiles", () => {
	const paths = sandboxPaths(home, "s");
	const roots = (over: Partial<Parameters<typeof writableRoots>[0]> = {}) =>
		writableRoots({
			home,
			projectRoot: `${home}/repo`,
			projectKind: "git",
			commonGitDir: undefined,
			isChild: false,
			ownWorktreeRecord: undefined,
			...paths,
			sessionsDirs: [paths.sessions],
			canonical: (path) => path,
			allowWrite: [],
			caseInsensitive: false,
			...over,
		});

	it("makes a git root writable, with the session temp, caches, and state", () => {
		expect(roots()).toEqual([`${home}/repo`, paths.sessionTmp, paths.userCache, paths.userState]);
	});

	it("adds a linked worktree's common git directory", () => {
		expect(roots({ commonGitDir: `${home}/main/.git` })).toContain(`${home}/main/.git`);
	});

	describe("a writer subagent's common git directory", () => {
		const common = `${home}/main/.git`;
		const worktree = `${paths.sessionTmp}/worktrees/sa-1`;
		const own = `${common}/worktrees/sa-1`;
		const child = (over: Partial<Parameters<typeof writableRoots>[0]> = {}) =>
			roots({ projectRoot: worktree, commonGitDir: common, isChild: true, ownWorktreeRecord: own, ...over });

		it("is writable only in objects and the subagent's own worktree record", { tags: ["conformance"] }, () => {
			const made = child();
			expect(made).toEqual([worktree, `${common}/objects`, own, paths.sessionTmp, paths.userCache, paths.userState]);
			expect(made).not.toContain(common);
			// With its own record unknown, or one that is not exactly a record of this directory, only objects.
			for (const record of [
				undefined,
				`${common}/worktrees`,
				`${common}/worktrees/..`,
				`${home}/other/.git/worktrees/x`,
			])
				expect(child({ ownWorktreeRecord: record }).filter((root) => within(root, common))).toEqual([
					`${common}/objects`,
				]);
		});

		it("cannot write or create the shared index, refs, HEAD, packed-refs, or a sibling's record", {
			tags: ["conformance"],
		}, () => {
			const made = child();
			const policy: FsPolicy = {
				readDeny: [],
				readAllow: [],
				writeRoots: made,
				writeDeny: [],
				gitDirs: [common],
				caseInsensitive: false,
			};
			// Absent or present alike: nothing writable holds them, so neither srt nor the file worker lets one be made.
			for (const path of [
				`${common}/index`,
				`${common}/refs`,
				`${common}/refs/heads/main`,
				`${common}/HEAD`,
				`${common}/packed-refs`,
				`${common}/worktrees/sa-2/HEAD`,
				`${common}/config`,
			]) {
				expect(made.some((root) => within(path, root))).toBe(false);
				expect(narrowProfile({ ...ctx, roots: made }).allowWrite.some((root) => within(path, root))).toBe(false);
				expect(writeDenial(path, policy)).toBe(`${path} is outside the writable directories`);
			}
			// Its commits and its own worktree's HEAD and index stay writable.
			for (const path of [`${common}/objects/ab/cdef`, `${own}/HEAD`, `${own}/index`])
				expect(writeDenial(path, policy)).toBeUndefined();
		});

		it("stays whole in the root, which moves its own branches", () => {
			expect(roots({ commonGitDir: common, ownWorktreeRecord: own })).toContain(common);
		});

		it("refuses an allowWrite overlapping the common git directory outside objects and its own record", {
			tags: ["conformance"],
		}, () => {
			for (const path of [
				`${home}/main`,
				common,
				`${common}/`,
				`${common}/refs`,
				`${common}/HEAD`,
				`${common}/worktrees`,
				`${common}/worktrees/sa-2`,
				"~/main/.git/index",
			])
				expect(() => child({ allowWrite: [path] }), path).toThrow(/may not overlap its common git directory/);
			// A symlink that resolves into it, its own canonical spelling, and another case on macos.
			const canonical = (path: string) =>
				path === "/srv/link" ? `${common}/refs` : path === common ? "/data/main/.git" : path;
			expect(() => child({ allowWrite: ["/srv/link"], canonical })).toThrow(/common git directory .*\/srv\/link/);
			expect(() => child({ allowWrite: ["/data/main/.git/packed-refs"], canonical })).toThrow(/common git directory/);
			expect(() => child({ allowWrite: [`${home}/MAIN/.git/refs`], caseInsensitive: true })).toThrow(
				/common git directory/,
			);
			// With its own record unknown, every record is refused.
			expect(() => child({ ownWorktreeRecord: undefined, allowWrite: [`${own}/x`] })).toThrow(/common git directory/);
			// Inside objects or its own record, and beside the directory, it is fine.
			for (const path of [`${common}/objects`, `${common}/objects/pack`, own, `${own}/logs`, `${home}/main-other`])
				expect(child({ allowWrite: [path] }), path).toContain(path);
			// The root keeps its whole common git directory and may name it.
			expect(roots({ commonGitDir: common, allowWrite: [`${common}/refs`] })).toContain(`${common}/refs`);
		});
	});

	it("refuses an allowWrite that is, holds, or lies in ikeda's sessions directory, as named or canonical", {
		tags: ["conformance"],
	}, () => {
		for (const path of [
			paths.sessions,
			`${paths.sessions}/`,
			`${paths.sessions}/other-session`,
			`${paths.sessions}/s/tmp`,
			`${home}/.ikeda-sandbox`,
			"~/.ikeda-sandbox/sessions/x/tmp/worktrees/sa-1",
		])
			expect(() => roots({ allowWrite: [path] })).toThrow(/sessions directory/);
		// A symlink that resolves into it, and another case on macos.
		const canonical = (path: string) => (path === "/srv/link" ? `${paths.sessions}/x` : path);
		expect(() => roots({ allowWrite: ["/srv/link"], canonical })).toThrow(/sessions directory .*\/srv\/link/);
		expect(() =>
			roots({ allowWrite: [paths.sessions.toUpperCase().replace("/HOME/U", home)], caseInsensitive: true }),
		).toThrow(/sessions directory/);
		// A sibling of it is fine.
		expect(roots({ allowWrite: [`${home}/.ikeda-sandbox-other`] })).toContain(`${home}/.ikeda-sandbox-other`);
	});

	it("refuses an allowWrite holding a glob character, which srt would expand past every overlap check", {
		tags: ["conformance"],
	}, () => {
		for (const path of [
			"~/.ikeda-sandbox/**",
			`${home}/repo/extensions/**`,
			"/srv/out/*",
			"/srv/o?t",
			"/srv/[ab]",
			"/srv/{a,b}",
			"/srv/a]",
			"/srv/a}",
		])
			expect(() => roots({ allowWrite: [path] }), path).toThrow(/allowWrite may not hold a glob character/);
	});

	it("refuses a relative allowWrite, which srt would resolve against the working directory", {
		tags: ["conformance"],
	}, () => {
		for (const path of ["out", "./out", "../out", ".", "..", "~out", "repo/.git/refs"])
			expect(() => roots({ allowWrite: [path] }), path).toThrow(/allowWrite paths must be absolute/);
		expect(() => roots({ allowWrite: ["/srv/out", "out"] })).toThrow(/allowWrite paths must be absolute: out$/);
		expect(roots({ allowWrite: ["~/out", "/srv/out"] })).toEqual(expect.arrayContaining([`${home}/out`, "/srv/out"]));
	});

	it("leaves the launch directory read-only when it is not a git repository or workspace, or is home", () => {
		expect(roots({ projectKind: "none" })).not.toContain(`${home}/repo`);
		expect(roots({ projectRoot: home })).not.toContain(home);
	});

	it("refuses an allowWrite of / or the home directory", () => {
		expect(() => roots({ allowWrite: ["~"] })).toThrow(/may not name/);
		expect(() => roots({ allowWrite: ["/"] })).toThrow(/may not name/);
	});

	it("refuses / or the home directory with trailing slashes, and in another case on macos", {
		tags: ["conformance"],
	}, () => {
		for (const path of ["~/", "~//", `${home}/`, `${home}///`, "//", "/home/"])
			expect(() => roots({ allowWrite: [path] })).toThrow(/may not name/);
		expect(() => roots({ allowWrite: ["/HOME/U"], caseInsensitive: true })).toThrow(/may not name/);
		expect(roots({ allowWrite: ["/HOME/U"] })).toContain("/HOME/U");
	});

	it("writes every writable root without a trailing slash", () => {
		expect(roots({ projectRoot: `${home}/repo/`, allowWrite: ["/srv/out/"] })).toEqual([
			`${home}/repo`,
			paths.sessionTmp,
			paths.userCache,
			paths.userState,
			"/srv/out",
		]);
	});

	const ctx: ProfileContext = {
		home,
		roots: [`${home}/repo`],
		denyRead: ["/r"],
		allowRead: [],
		denyWrite: ["/w"],
		allowedDomains: ["registry.npmjs.org"],
		deniedDomains: ["registry.npmjs.org"],
		gitConfigs: [`${home}/repo/.git/config`],
		writeList: [],
		caseInsensitive: false,
	};

	it("gives every profile the full lists", () => {
		for (const profile of [narrowProfile(ctx), backgroundProfile(ctx), widenedProfile(ctx, ["/extra"])]) {
			expect(profile.denyRead).toEqual(["/r"]);
			expect(profile.denyWrite).toContain("/w");
			expect(profile.allowedDomains).toEqual(["registry.npmjs.org"]);
		}
	});

	it("carries the policy's denied hosts in every profile, also a host the allow list names", {
		tags: ["conformance"],
	}, () => {
		for (const profile of [narrowProfile(ctx), backgroundProfile(ctx), widenedProfile(ctx, ["/extra"])])
			expect(profile.deniedDomains).toEqual(["registry.npmjs.org"]);
		const open = narrowProfile({ ...ctx, deniedDomains: [] });
		expect(profileHash(open)).not.toBe(profileHash(narrowProfile(ctx)));
	});

	it("denies every .git/config to the background and widened profiles, and leaves it to the narrow one", () => {
		expect(backgroundProfile(ctx).denyWrite).toContain(`${home}/repo/.git/config`);
		expect(widenedProfile(ctx, ["/extra"]).denyWrite).toContain(`${home}/repo/.git/config`);
		expect(narrowProfile(ctx).denyWrite).not.toContain(`${home}/repo/.git/config`);
	});

	it("refuses to widen a path that is, holds, or lies in a write-list entry", { tags: ["conformance"] }, () => {
		const guarded = { ...ctx, writeList: [`${home}/.config/git`, `${home}/.config/systemd/user`, `${home}/.bashrc`] };
		for (const path of ["~/.config", "~/.config/git", "~/.config/git/sub", "~/.bashrc", "~/.config/systemd"])
			expect(() => widenedProfile(guarded, [path])).toThrow(/write-list entry|may not add/);
		expect(widenedProfile(guarded, ["~/.config/nvim"]).allowWrite).toContain(`${home}/.config/nvim`);
	});

	it("refuses a widened path with trailing slashes that overlaps the write list or is home", {
		tags: ["conformance"],
	}, () => {
		const guarded = { ...ctx, writeList: ["/h/ikeda/src/fs/addon", `${home}/.config/git`] };
		for (const path of ["/h/ikeda/", "/h/ikeda///", "/h/ikeda/src/fs/addon/", "~/.config/", "~/.config/git//"])
			expect(() => widenedProfile(guarded, [path])).toThrow(/write-list entry/);
		for (const path of ["~/", "~//", `${home}/`, "//"])
			expect(() => widenedProfile(guarded, [path])).toThrow(/may not add/);
		expect(widenedProfile(guarded, ["/extra/"]).allowWrite).toEqual([`${home}/repo`, "/extra"]);
	});

	it("on macos, refuses a widened path that overlaps the write list or is home in another case", {
		tags: ["conformance"],
	}, () => {
		const guarded = { ...ctx, writeList: [`${home}/.config/git`], caseInsensitive: true };
		for (const path of ["~/.CONFIG", "~/.Config/Git/hooks"])
			expect(() => widenedProfile(guarded, [path])).toThrow(/write-list entry/);
		expect(() => widenedProfile(guarded, ["/HOME/U/"])).toThrow(/may not add/);
		expect(widenedProfile({ ...guarded, caseInsensitive: false }, ["~/.CONFIG"]).allowWrite).toContain(
			`${home}/.CONFIG`,
		);
	});

	it("widens by specific paths only, never / or home", () => {
		expect(widenedProfile(ctx, ["/extra"]).allowWrite).toEqual([`${home}/repo`, "/extra"]);
		expect(() => widenedProfile(ctx, ["/"])).toThrow(/may not add/);
		expect(() => widenedProfile(ctx, ["~"])).toThrow(/may not add/);
		expect(() => widenedProfile(ctx, ["relative"])).toThrow(/may not add/);
	});

	it("refuses to widen a path that is or lies in a protected working-tree name or a git directory", {
		tags: ["conformance"],
	}, () => {
		for (const path of ["/extra/.pi", "/extra/.pi/extensions", "/extra/.git", "/extra/.git/hooks", "/extra/.husky"])
			expect(() => widenedProfile(ctx, [path])).toThrow(/is or lies in a protected path/);
		expect(() => widenedProfile({ ...ctx, caseInsensitive: true }, ["/extra/.GIT/hooks"])).toThrow(/protected path/);
		expect(widenedProfile(ctx, ["/extra/.pip"]).allowWrite).toContain("/extra/.pip");
	});

	it("finds a widening in a git directory, a hooks directory, or a protected name with the file system's knowledge", () => {
		const known = { gitDirs: ["/w/bare.git"], hooksPaths: ["/w/shared-hooks"], caseInsensitive: false };
		expect(protectedWidening("/w/bare.git", known)).toBe(true);
		expect(protectedWidening("/w/bare.git/hooks", known)).toBe(true);
		expect(protectedWidening("/w/bare.git/objects", known)).toBe(true);
		expect(protectedWidening("/w/shared-hooks", known)).toBe(true);
		expect(protectedWidening("/w/shared-hooks/sub", known)).toBe(true);
		expect(protectedWidening("/w/r/.vscode", known)).toBe(true);
		expect(protectedWidening("/w/other", known)).toBe(false);
		// A protected name right under / keeps its first character.
		expect(protectedWidening("/.husky/sub", known)).toBe(true);
		expect(protectedWidening("/.husky", known)).toBe(true);
		expect(protectedWidening("/w", known)).toBe(false);
	});

	it("hashes a profile stably, whatever the list order", () => {
		const a = narrowProfile(ctx);
		const b = { ...a, denyRead: [...a.denyRead].reverse() };
		expect(profileHash(a)).toBe(profileHash(b));
		expect(profileHash(a)).not.toBe(profileHash(backgroundProfile(ctx)));
	});
});

describe("the ask callback", () => {
	// The spellings G-0.7's review saw reach a host listener through srt.
	const literals = [
		"127.0.0.1",
		"127.1",
		"2130706433",
		"0x7f000001",
		"0x7f.1",
		"0177.0.0.1",
		"127.0.0.1.",
		"0",
		"0.0.0.0",
		"[::1]",
		"::1",
		"[0:0:0:0:0:0:0:1]",
		"[::ffff:127.0.0.1]",
		"[::ffff:7f00:1]",
		"[::]",
		"127.0.0.2",
		"10.1.2.3",
		"169.254.169.254",
		"192.168.1.175",
		"3232235951",
	];
	it.each(literals)("refuses the IP literal %s", { tags: ["conformance"] }, (host) => {
		const answer = askHost(host);
		expect(answer).not.toBe(true);
		expect(answer === true ? "" : answer.reason).toMatch(/IP addresses/);
	});
	it.each(["localhost", "foo.localhost", "localhost.", "LOCALHOST"])(
		"refuses the localhost name %s",
		{ tags: ["conformance"] },
		(host) => {
			const answer = askHost(host);
			expect(answer === true ? "" : answer.reason).toMatch(/localhost names/);
		},
	);
	it("refuses any other host in this phase", () => {
		const answer = askHost("example.com");
		expect(answer === true ? "" : answer.reason).toMatch(/registries and git hosts/);
	});
	it("canonicalizes the way srt dials", () => {
		expect(canonicalHost("0x7f.1")).toBe("127.0.0.1");
		expect(canonicalHost("[::ffff:7f00:1]")).toBe("127.0.0.1");
		expect(canonicalHost("Example.COM.")).toBe("example.com");
	});
});

describe("the request decider", () => {
	it.each([
		["GET", "https://registry.npmjs.org/left-pad", "allow"],
		["HEAD", "https://registry.npmjs.org/left-pad", "allow"],
		["GET", "https://github.com/o/r.git/info/refs?service=git-upload-pack", "allow"],
		["POST", "https://github.com/o/r.git/git-upload-pack", "allow"],
		["GET", "https://github.com/o/r.git/info/refs?service=git-receive-pack", "deny"],
		["POST", "https://github.com/o/r.git/git-receive-pack", "deny"],
		["PUT", "https://registry.npmjs.org/left-pad", "deny"],
		["POST", "https://registry.npmjs.org/-/npm/v1/security/advisories/bulk", "deny"],
	])("%s %s is %s", (method, url, action) => expect(fetchOnly(method, url).action).toBe(action));
});

describe("srt checks", () => {
	const good =
		"bwrap --new-session --die-with-parent --unshare-net --unshare-pid --proc /proc /x/apply-seccomp bash -c true";
	it("accepts a wrap with every required part", () => expect(wrapProblems(good, "linux")).toEqual([]));
	it.each(["--unshare-pid", "--die-with-parent", "--unshare-net", "apply-seccomp", "--proc /proc"])(
		"names a wrap without %s",
		{ tags: ["conformance"] },
		(part) => expect(wrapProblems(good.replace(part, ""), "linux").length).toBeGreaterThan(0),
	);
	it("treats a missing seccomp helper as fatal and other warnings as not", { tags: ["conformance"] }, () => {
		expect(
			dependencyProblems({ errors: [], warnings: ["seccomp not available - unix socket access not restricted"] }),
		).toHaveLength(1);
		expect(dependencyProblems({ errors: [], warnings: ["bubblewrap is old"] })).toEqual([]);
		expect(dependencyProblems({ errors: ["socat not installed"], warnings: [] })).toHaveLength(1);
	});
	it("reads srt's own variable names from a wrap", () => {
		expect(srtSetNames("bwrap --setenv HTTP_PROXY 'x' --setenv 'NO_PROXY' y --bind a b")).toEqual([
			"HTTP_PROXY",
			"NO_PROXY",
		]);
	});
	it("denies srt the host's JAVA_TOOL_OPTIONS at every wrap, per wrap only", { tags: ["conformance"] }, () => {
		const profile = narrowProfile({
			home,
			roots: [`${home}/repo`],
			denyRead: [],
			allowRead: [],
			denyWrite: [],
			allowedDomains: ["registry.npmjs.org"],
			deniedDomains: [],
			gitConfigs: [],
			writeList: [],
			caseInsensitive: false,
		});
		const config = wrapConfig(profile, ["/tmp/claude-http-1.sock"]);
		expect(SRT_HOST_ENV_DENY).toContain("JAVA_TOOL_OPTIONS");
		expect(config.credentials?.envVars).toEqual([{ name: "JAVA_TOOL_OPTIONS", mode: "deny" }]);
		expect(config.filesystem?.allowRead).toContain("/tmp/claude-http-1.sock");
	});

	it("keeps a host JAVA_TOOL_OPTIONS out of srt's macos wrap once denied, and srt's own flags in", {
		tags: ["conformance"],
	}, () => {
		const before = process.env.JAVA_TOOL_OPTIONS;
		process.env.JAVA_TOOL_OPTIONS = "-Dikeda.host.sentinel=1";
		try {
			const wrap = (unsetEnvVars: string[]) =>
				wrapCommandWithSandboxMacOS({
					command: "true",
					commandId: "c",
					needsNetworkRestriction: true,
					httpProxyPort: 40123,
					socksProxyPort: 40123,
					readConfig: { denyOnly: [], allowWithinDeny: [] },
					writeConfig: { allowOnly: ["/tmp/x"], denyWithinAllow: [] },
					unsetEnvVars,
					binShell: "bash",
				});
			expect(wrap([])).toContain("ikeda.host.sentinel");
			const denied = wrap([...SRT_HOST_ENV_DENY]);
			expect(denied).not.toContain("ikeda.host.sentinel");
			expect(denied).toContain("-u JAVA_TOOL_OPTIONS");
			expect(denied).toContain("JAVA_TOOL_OPTIONS=-Djava.net.preferIPv4Stack=true");
		} finally {
			if (before === undefined) delete process.env.JAVA_TOOL_OPTIONS;
			else process.env.JAVA_TOOL_OPTIONS = before;
		}
	});
});

describe("the sandbox environment", () => {
	const paths = sandboxPaths(home, "s");
	const host = {
		PATH: "/usr/bin",
		HOME: home,
		LANG: "C",
		LC_ALL: "C",
		OPENROUTER_API_KEY: "k",
		SSH_AUTH_SOCK: "/run/agent",
		DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1/bus",
		MY_VAR: "v",
		MY_TOKEN: "t",
		HTTP_PROXY: "http://p",
		RUSTUP_HOME: `${home}/.rustup`,
	};
	const env = sandboxEnv(host, { envAllow: ["MY_VAR", "MY_TOKEN"], paths, marker: "m" });

	it("passes exactly the allowlist, envAllow minus secret names, and ikeda's settings", {
		tags: ["conformance"],
	}, () => {
		expect(Object.keys(env).sort()).toEqual(
			[
				"PATH",
				"HOME",
				"LANG",
				"LC_ALL",
				"MY_VAR",
				"IKEDA_SANDBOX_MARKER",
				"NODE_USE_ENV_PROXY",
				"TMPDIR",
				"TMP",
				"TEMP",
				"XDG_STATE_HOME",
				"XDG_DATA_HOME",
				"XDG_RUNTIME_DIR",
				"XDG_CACHE_HOME",
				"npm_config_cache",
				"pnpm_config_store_dir",
				"YARN_CACHE_FOLDER",
				"GOMODCACHE",
				"GOCACHE",
				"CARGO_HOME",
				"PIP_CACHE_DIR",
				"UV_CACHE_DIR",
				"GRADLE_USER_HOME",
				"GOPATH",
				"GOENV",
				"GOTELEMETRY",
				"MAVEN_OPTS",
			].sort(),
		);
	});

	it("points temp at the session directory, state and caches under the sandbox root, and sets node's proxy switch", () => {
		expect(env.TMPDIR).toBe(paths.sessionTmp);
		expect(env.XDG_STATE_HOME).toBe(paths.userState);
		expect(env.XDG_DATA_HOME).toBe(`${paths.userState}/data`);
		expect(env.XDG_RUNTIME_DIR).toBe(`${paths.sessionTmp}/runtime`);
		expect(env.pnpm_config_store_dir).toBe(`${paths.userCache}/pnpm-store`);
		expect(env.npm_config_cache).toBe(`${paths.userCache}/npm`);
		expect(env.MAVEN_OPTS).toBe(`-Dmaven.repo.local=${paths.userCache}/m2`);
		expect(env.NODE_USE_ENV_PROXY).toBe("1");
	});

	it("keeps go's path, env file, and telemetry off the host, and never passes RUSTUP_HOME", {
		tags: ["conformance"],
	}, () => {
		expect(env.GOPATH).toBe(`${paths.userCache}/go/path`);
		expect(env.GOENV).toBe(`${paths.userCache}/go/env`);
		expect(env.GOTELEMETRY).toBe("off");
		expect(env.RUSTUP_HOME).toBeUndefined();
	});

	it("allows srt's own names and the shell's in printenv, and nothing else outside the list", () => {
		const allowed = allowedNames([], ["HTTPS_PROXY"]);
		expect(["HTTPS_PROXY", "PWD", "SHLVL", "LC_CTYPE", "PATH"].every(allowed)).toBe(true);
		expect(allowed("OPENROUTER_API_KEY")).toBe(false);
	});
});

describe("the refusal hint", () => {
	it("is added to a failed command whose output shows a refusal", () => {
		expect(refusalHint("bash: x: Read-only file system", 1)).toBe(PARTIAL_EFFECTS_HINT);
		expect(refusalHint("bash: x: Read-only file system", 0)).toBeUndefined();
		expect(refusalHint("no such file", 1)).toBeUndefined();
	});
});

describe("the anchor", () => {
	it("is made when absent and accepted only when empty", () => {
		const made: string[] = [];
		expect(prepareAnchor("/a", { mkdir: (path) => made.push(path), list: () => [] })).toEqual([]);
		expect(made).toEqual(["/a"]);
		expect(prepareAnchor("/a", { mkdir: () => undefined, list: () => [".bashrc"] })[0]).toMatch(/not empty/);
	});
});

describe("the cleanup ledger", () => {
	it("calls srt's cleanup once per counted wrap, however often release is called", { tags: ["conformance"] }, () => {
		let calls = 0;
		const ledger = createCleanupLedger(() => calls++);
		const a = ledger.counted("a");
		const b = ledger.counted("b");
		a.release();
		a.release();
		expect(calls).toBe(1);
		expect(ledger.outstanding).toBe(1);
		b.release();
		expect(calls).toBe(2);
		expect(ledger.outstanding).toBe(0);
	});
});

describe("killCommandTree", () => {
	const table = (alive: () => number[]): ProcessTable & { kills: number[] } => {
		const kills: number[] = [];
		return { withMarker: alive, kill: (pid) => kills.push(pid), pause: async () => undefined, kills };
	};

	it("kills the processes carrying the marker", async () => {
		let alive = [11, 12];
		const t = table(() => alive);
		t.kill = (pid) => {
			t.kills.push(pid);
			alive = alive.filter((p) => p !== pid);
		};
		expect(await killCommandTree({ marker: "m" }, t)).toBe(true);
		expect(t.kills).toEqual([11, 12]);
	});

	it("reports a process that survives three attempts", { tags: ["conformance"] }, async () => {
		const t = table(() => [13]);
		expect(await killCommandTree({ marker: "m" }, t)).toBe(false);
		expect(t.kills).toHaveLength(KILL_ATTEMPTS);
	});
});

describe("residue of dead runs", () => {
	const root = "/var/tmp/ikeda-1000";
	const now = 1_000_000_000;
	const old = now - 10 * 60_000;
	const mtimes: Record<string, number> = {
		[`${root}/pi.own`]: old,
		[`${root}/pi.live`]: old,
		[`${root}/pi.dead`]: old,
		[`${root}/pi.young`]: now - 1000,
		[`${root}/other`]: old,
	};
	const input = (live: () => ReadonlySet<string> | undefined, order: string[] = []) => ({
		root,
		own: `${root}/pi.own/`,
		live,
		now,
		mtime: (path: string) => mtimes[path],
		list: (dir: string) => {
			order.push("list");
			return dir === root ? Object.keys(mtimes).map((path) => path.slice(root.length + 1)) : [];
		},
	});

	it("names dead runs' pi temp directories only, never this one, a live one, or a just-made one", {
		tags: ["conformance"],
	}, () => {
		expect(stalePiTmpDirs(input(() => new Set([`${root}/pi.live/`])))).toEqual([`${root}/pi.dead`]);
	});

	it("lists the pi temp directories before reading the live processes", { tags: ["conformance"] }, () => {
		const order: string[] = [];
		stalePiTmpDirs(
			input(() => {
				order.push("live");
				return new Set();
			}, order),
		);
		expect(order).toEqual(["list", "live"]);
	});

	it("names nothing when live processes cannot be known, or pi's TMPDIR is not the launcher's", () => {
		expect(stalePiTmpDirs(input(() => undefined))).toEqual([]);
		expect(stalePiTmpDirs({ ...input(() => new Set()), own: "/tmp" })).toEqual([]);
	});

	it("takes pi's TMPDIR for the launcher's only when it is a pi directory right under the root", () => {
		expect(ownPiTmpDir(root, `${root}/pi.ab12CD34/`)).toBe(`${root}/pi.ab12CD34`);
		expect(ownPiTmpDir(root, root)).toBeUndefined();
		expect(ownPiTmpDir(root, `${root}/pi.x/sub`)).toBeUndefined();
		expect(ownPiTmpDir(root, "/tmp")).toBeUndefined();
		expect(ownPiTmpDir(root, `${root}/other`)).toBeUndefined();
	});

	const sessions = "/h/.ikeda-sandbox/sessions";
	const anchors = "/h/.ikeda-sandbox/anchor";
	it("names dead sessions' directories only: live by pi's anchor or by a command's TMPDIR inside", {
		tags: ["conformance"],
	}, () => {
		const order: string[] = [];
		const stale = staleSessionDirs({
			sessions,
			anchors,
			own: `${sessions}/s1`,
			list: () => {
				order.push("list");
				return ["s1", "s2", "s3", "s4"];
			},
			liveCwds: () => {
				order.push("cwds");
				return new Set([`${anchors}/s2`]);
			},
			liveTmpDirs: () => {
				order.push("tmps");
				return new Set([`${sessions}/s3/tmp`]);
			},
		});
		expect(order).toEqual(["list", "cwds", "tmps"]);
		expect(stale).toEqual([`${sessions}/s4`]);
	});

	it("names no session directory when live processes cannot be known", () => {
		const base = { sessions, anchors, own: `${sessions}/s1`, list: () => ["s4"] };
		expect(staleSessionDirs({ ...base, liveCwds: () => undefined, liveTmpDirs: () => new Set() })).toEqual([]);
		expect(staleSessionDirs({ ...base, liveCwds: () => new Set(), liveTmpDirs: () => undefined })).toEqual([]);
	});
});

describe("srt's unix socket paths", () => {
	it("are within the limit for the launcher's temp directory under any HOME", { tags: ["conformance"] }, () => {
		expect(socketPathProblems("/var/tmp/ikeda-4294967294/pi.abcdefgh", "linux")).toEqual([]);
		expect(socketPathProblems("/private/var/tmp/ikeda-4294967294/pi.abcdefgh", "darwin")).toEqual([]);
	});

	it("close the session, naming the cause, when pi's TMPDIR is too long for them", { tags: ["conformance"] }, () => {
		// The old layout under a 44-character HOME: the socket path came to 113 bytes.
		const tmp = "/var/tmp/ikeda-realpi/ikeda-fake-home-uPvn1I/.local/state/ikeda/tmp/pi.abcdefgh";
		const [problem] = socketPathProblems(tmp, "linux");
		expect(problem).toContain(`${tmp}/${SRT_LONGEST_SOCKET}`);
		expect(problem).toContain("114 bytes");
		expect(problem).toContain("107");
		expect(socketPathProblems("/x".repeat(35), "linux")).toEqual([]);
		expect(socketPathProblems("/x".repeat(35), "darwin")).toHaveLength(1);
	});
});

describe("the per-session anchor", () => {
	const memory = (files: Record<string, "file" | "dir">) => {
		const fs: SettleFs = {
			list: (dir) =>
				Object.keys(files)
					.filter((path) => path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes("/"))
					.map((path) => ({ name: path.slice(dir.length + 1), file: files[path] === "file" })),
			moveNoReplace: (from, to) => {
				if (files[to]) throw Object.assign(new Error("exists"), { code: "EEXIST" });
				files[to] = files[from] as "file";
				delete files[from];
			},
			rmdir: (dir) => {
				if (Object.keys(files).some((path) => path.startsWith(`${dir}/`))) throw new Error("not empty");
				delete files[dir];
			},
		};
		return { fs, files };
	};

	it("moves pi's files into the launch directory without overwriting, then removes the anchor", () => {
		const { fs, files } = memory({
			"/a/s1": "dir",
			"/a/s1/session.jsonl": "file",
			"/a/s1/new.html": "file",
			"/p/session.jsonl": "file",
		});
		const result = settleAnchor("/a/s1", "/p", fs);
		expect(result.moved).toEqual([
			{ from: "/a/s1/new.html", to: "/p/new.html" },
			{ from: "/a/s1/session.jsonl", to: "/p/session-1.jsonl" },
		]);
		expect(result.left).toEqual([]);
		expect(files["/p/session.jsonl"]).toBe("file");
		expect(files["/a/s1"]).toBeUndefined();
	});

	it("leaves anything but a regular file, and then keeps the anchor", () => {
		const { fs } = memory({ "/a/s1": "dir", "/a/s1/sub": "dir" });
		expect(settleAnchor("/a/s1", "/p", fs)).toEqual({ moved: [], left: ["/a/s1/sub"], removed: false });
	});

	it("lists the anchors before reading the live processes, so a session made in between is never stale", {
		tags: ["conformance"],
	}, () => {
		const order: string[] = [];
		const stale = staleAnchors(
			{
				anchors: "/a",
				own: "/a/s1",
				live: () => {
					order.push("live");
					// A session that started after the listing: its anchor and its cwd appear only now.
					return new Set(["/a/s9"]);
				},
			},
			() => {
				order.push("list");
				return ["s1", "s3"];
			},
		);
		expect(order).toEqual(["list", "live"]);
		expect(stale).toEqual(["/a/s3"]);
	});

	it("names the anchors of dead sessions only, never this one or a live one", { tags: ["conformance"] }, () => {
		expect(
			staleAnchors({ anchors: "/a", own: "/a/s1", live: () => new Set(["/a/s2"]) }, () => ["s1", "s2", "s3"]),
		).toEqual(["/a/s3"]);
		expect(staleAnchors({ anchors: "/a", own: "/a/s1", live: () => undefined }, () => ["s3"])).toEqual([]);
	});
});
