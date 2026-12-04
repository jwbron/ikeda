// srt's leftover deny stubs (docs/plan.md P3b `paths/stubs.ts`): the record each session keeps, the startup sweep of
// dead sessions' stubs through `scan/hostfs.ts` (skipped whole while any other session or run may be live), the safe
// reads of the records, the ESRCH-only liveness check, and `isStub` in the post-command scan. Real directories, with
// the liveness checks injected so a pid or another run is dead or alive on purpose. Also the stub lock a startup sweep
// holds, so a second session's startup waits for a sweep in progress before it wraps anything, a dead owner's lock is
// reclaimed only under the reclaim lock and only while it is the file that was read, a reclaim lock left behind fails
// the startup instead of being unlinked, and a release never unlinks another contender's lock.
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	nodeStubFs,
	type StubFs,
	type StubLockDeps,
	type StubRecord,
	StubRecorder,
	stubLockPath,
	stubPaths,
	stubReclaimPath,
	stubsDir,
	sweepDeadStubs,
	withStubLock,
} from "../../src/paths/stubs.ts";
import { processAlive, removeStubOnHost } from "../../src/sandbox/session.ts";
import { refreshIndex } from "../../src/scan/dirindex.ts";
import { nodeIndexFs } from "../../src/scan/node-fs.ts";
import { PostCommandScan } from "../../src/scan/scan.ts";

const temps: string[] = [];
afterEach(() => {
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const conformance = { tags: ["conformance"] };

function layout(): { base: string; state: string; repo: string; outside: string } {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "ikeda-stubs-")));
	temps.push(base);
	const dirs = { state: join(base, "state"), repo: join(base, "repo"), outside: join(base, "outside") };
	for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
	return { base, ...dirs };
}

const DEAD = 999_999_001;
const LIVE = 999_999_002;
const alive = (pid: number) => pid !== DEAD;

/** Writes a stub record as a session with `pid` would have. */
function writeRecord(state: string, sessionId: string, pid: number, paths: string[]): string {
	const recorder = new StubRecorder({ stateDir: state, sessionId, pid, fs: nodeStubFs });
	recorder.record(paths);
	return join(stubsDir(state), `${sessionId}.json`);
}

/** An empty read-only file, as bubblewrap makes for a file deny's mount point. */
function stubFile(path: string): void {
	writeFileSync(path, "");
	chmodSync(path, 0o444);
}

const sweep = (state: string, otherRunLive = false) =>
	sweepDeadStubs({
		stateDir: state,
		fs: nodeStubFs,
		alive,
		otherRunLive: () => otherRunLive,
		remove: removeStubOnHost,
	});

describe("stubPaths", () => {
	it("names the first missing component of each absent deny under a writable root", () => {
		const present = new Set(["/r", "/r/.git", "/r/exists", "/o"]);
		const exists = (path: string) => present.has(path);
		expect(stubPaths(["/r/.git/hooks", "/r/a/b/c", "/r/exists", "/o/x", "/r"], ["/r"], exists)).toEqual([
			"/r/.git/hooks",
			"/r/a",
		]);
	});
});

describe("the stub record", () => {
	it("records the session id, the pid, and the paths in a 0600 file in a 0700 directory", () => {
		const l = layout();
		const file = writeRecord(l.state, "s1", 4242, [join(l.repo, "b"), join(l.repo, "a")]);
		const record = JSON.parse(readFileSync(file, "utf8")) as StubRecord;
		expect(record).toEqual({ version: 1, sessionId: "s1", pid: 4242, paths: [join(l.repo, "a"), join(l.repo, "b")] });
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(stubsDir(l.state)).mode & 0o777).toBe(0o700);
	});

	it("answers isStub for recorded paths only, and forget removes the record", () => {
		const l = layout();
		const recorder = new StubRecorder({ stateDir: l.state, sessionId: "s2", pid: 1, fs: nodeStubFs });
		recorder.record([join(l.repo, ".git/hooks")]);
		expect(recorder.isStub(join(l.repo, ".git/hooks"))).toBe(true);
		expect(recorder.isStub(join(l.repo, ".envrc"))).toBe(false);
		recorder.forget();
		expect(existsSync(join(stubsDir(l.state), "s2.json"))).toBe(false);
	});

	it("refuses a session id that is not a safe file name", () => {
		const l = layout();
		expect(() => new StubRecorder({ stateDir: l.state, sessionId: "../x", pid: 1, fs: nodeStubFs })).toThrow(
			/not a safe name/,
		);
	});
});

describe("the startup sweep", () => {
	it("removes a dead session's empty read-only file and empty directory, then its record", conformance, () => {
		const l = layout();
		const file = join(l.repo, "hooks");
		const dir = join(l.repo, "stubdir");
		stubFile(file);
		mkdirSync(dir);
		const record = writeRecord(l.state, "dead", DEAD, [file, dir, join(l.repo, "gone")]);
		const result = sweep(l.state);
		expect(result.removed.sort()).toEqual([dir, file].sort());
		expect(existsSync(file)).toBe(false);
		expect(existsSync(dir)).toBe(false);
		expect(existsSync(record)).toBe(false);
		expect(result.deleted).toEqual([record]);
	});

	it("never deletes a non-empty file, a writable empty file, or a non-empty directory", conformance, () => {
		const l = layout();
		const full = join(l.repo, "full");
		writeFileSync(full, "the human's\n");
		chmodSync(full, 0o444);
		const writable = join(l.repo, "writable");
		writeFileSync(writable, "");
		const dir = join(l.repo, "dir");
		mkdirSync(dir);
		writeFileSync(join(dir, "inside"), "x");
		writeRecord(l.state, "dead", DEAD, [full, writable, dir]);
		const result = sweep(l.state);
		expect(result.removed).toEqual([]);
		expect(result.kept.map((entry) => entry.path).sort()).toEqual([dir, full, writable].sort());
		expect(readFileSync(full, "utf8")).toBe("the human's\n");
		expect(existsSync(writable)).toBe(true);
		expect(existsSync(join(dir, "inside"))).toBe(true);
	});

	it("leaves a live session's stubs and record alone", conformance, () => {
		const l = layout();
		const file = join(l.repo, "hooks");
		stubFile(file);
		const record = writeRecord(l.state, "live", LIVE, [file]);
		const result = sweep(l.state);
		expect(result).toEqual({
			removed: [],
			kept: [],
			deleted: [],
			skipped: "the session of live.json may still be live",
		});
		expect(existsSync(file)).toBe(true);
		expect(existsSync(record)).toBe(true);
	});

	it("removes nothing of a dead session while another session's record has a live pid", conformance, () => {
		const l = layout();
		const deadStub = join(l.repo, "hooks");
		const other = join(l.repo, "other");
		stubFile(deadStub);
		stubFile(other);
		writeRecord(l.state, "live", LIVE, [other]);
		const deadRecord = writeRecord(l.state, "dead", DEAD, [deadStub]);
		const result = sweep(l.state);
		expect(result.removed).toEqual([]);
		expect(result.deleted).toEqual([]);
		expect(result.skipped).toMatch(/live\.json may still be live/);
		expect(existsSync(deadStub)).toBe(true);
		expect(existsSync(deadRecord)).toBe(true);
	});

	it("removes nothing while another pi run or session may be live, or liveness is unknown", conformance, () => {
		const l = layout();
		const file = join(l.repo, "hooks");
		stubFile(file);
		const record = writeRecord(l.state, "dead", DEAD, [file]);
		const result = sweep(l.state, true);
		expect(result.removed).toEqual([]);
		expect(result.skipped).toMatch(/another pi run or ikeda session may be live/);
		expect(existsSync(file)).toBe(true);
		expect(existsSync(record)).toBe(true);
	});

	it("refuses a symlink at the path or on the way, and removes nothing it points at", conformance, () => {
		const l = layout();
		const target = join(l.outside, "victim");
		stubFile(target);
		const emptyDir = join(l.outside, "emptydir");
		mkdirSync(emptyDir);
		const link = join(l.repo, "link");
		symlinkSync(target, link);
		const via = join(l.repo, "via");
		symlinkSync(l.outside, via);
		writeRecord(l.state, "dead", DEAD, [link, join(via, "victim"), join(via, "emptydir")]);
		const result = sweep(l.state);
		expect(result.removed).toEqual([]);
		expect(result.kept.map((entry) => entry.path).sort()).toEqual(
			[link, join(via, "emptydir"), join(via, "victim")].sort(),
		);
		expect(existsSync(target)).toBe(true);
		expect(existsSync(emptyDir)).toBe(true);
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
	});

	it("deletes a record that does not parse, removing nothing", () => {
		const l = layout();
		const file = join(l.repo, "hooks");
		stubFile(file);
		mkdirSync(stubsDir(l.state), { recursive: true, mode: 0o700 });
		const bad = join(stubsDir(l.state), "bad.json");
		writeFileSync(bad, JSON.stringify({ version: 1, sessionId: "other", pid: DEAD, paths: [file] }), { mode: 0o600 });
		const result = sweep(l.state);
		expect(result.deleted).toEqual([bad]);
		expect(existsSync(file)).toBe(true);
	});

	it("throws when the stubs directory is not a private directory of this user's", () => {
		const l = layout();
		writeRecord(l.state, "dead", DEAD, [join(l.repo, "x")]);
		chmodSync(stubsDir(l.state), 0o755);
		expect(() => sweep(l.state)).toThrow(/mode 0700/);
	});

	it(
		"checks the stubs directory before listing it, so a symlink to a private directory is refused",
		conformance,
		() => {
			const l = layout();
			const file = join(l.repo, "hooks");
			stubFile(file);
			writeRecord(join(l.outside, "planted"), "dead", DEAD, [file]);
			symlinkSync(join(l.outside, "planted/stubs"), stubsDir(l.state));
			expect(() => sweep(l.state)).toThrow(/mode 0700/);
			expect(existsSync(file)).toBe(true);
		},
	);

	it("refuses a record that is a symlink, and removes nothing it names", conformance, () => {
		const l = layout();
		const file = join(l.repo, "hooks");
		stubFile(file);
		const planted = writeRecord(join(l.outside, "planted"), "dead", DEAD, [file]);
		mkdirSync(stubsDir(l.state), { recursive: true, mode: 0o700 });
		symlinkSync(planted, join(stubsDir(l.state), "dead.json"));
		expect(() => sweep(l.state)).toThrow(/is a symlink/);
		expect(existsSync(file)).toBe(true);
		expect(existsSync(planted)).toBe(true);
	});

	it("refuses a record open to group or other, and removes nothing it names", () => {
		const l = layout();
		const file = join(l.repo, "hooks");
		stubFile(file);
		const record = writeRecord(l.state, "dead", DEAD, [file]);
		chmodSync(record, 0o644);
		expect(() => sweep(l.state)).toThrow(/not a private regular file/);
		expect(existsSync(file)).toBe(true);
		expect(existsSync(record)).toBe(true);
	});
});

const lockDeps = (state: string, pid: number, over: Partial<StubLockDeps> = {}): StubLockDeps => ({
	stateDir: state,
	fs: nodeStubFs,
	pid,
	alive,
	sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	stepMs: 5,
	...over,
});

describe("the stub lock", () => {
	it(
		"makes a second startup wait until the sweep in progress finishes, and sweep only after it",
		conformance,
		async () => {
			const l = layout();
			const file = join(l.repo, "hooks");
			stubFile(file);
			writeRecord(l.state, "dead", DEAD, [file]);
			const order: string[] = [];
			let finish = () => {};
			const unlinking = new Promise<void>((resolve) => {
				finish = resolve;
			});
			// The first session holds the lock across its sweep, which is still unlinking when the second one starts.
			const first = withStubLock(lockDeps(l.state, 101), async () => {
				order.push("first sweep starts");
				const result = sweep(l.state);
				await unlinking;
				order.push("first sweep ends");
				return result;
			});
			expect(JSON.parse(readFileSync(stubLockPath(l.state), "utf8"))).toEqual({
				pid: 101,
				token: expect.stringMatching(/^[0-9a-f]{32}$/),
			});
			const second = withStubLock(lockDeps(l.state, 102), () => {
				order.push("second sweep");
				return sweep(l.state, true);
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(order).toEqual(["first sweep starts"]);
			finish();
			const [swept, skipped] = await Promise.all([first, second]);
			expect(order).toEqual(["first sweep starts", "first sweep ends", "second sweep"]);
			expect(swept.removed).toEqual([file]);
			expect(skipped.removed).toEqual([]);
			expect(existsSync(stubLockPath(l.state))).toBe(false);
		},
	);

	it("is made with O_EXCL as a private file holding the pid, and removed when the work fails", async () => {
		const l = layout();
		await expect(
			withStubLock(lockDeps(l.state, 103), () => {
				const stat = lstatSync(stubLockPath(l.state));
				expect(stat.isFile()).toBe(true);
				expect(stat.mode & 0o777).toBe(0o600);
				throw new Error("the sweep failed");
			}),
		).rejects.toThrow("the sweep failed");
		expect(existsSync(stubLockPath(l.state))).toBe(false);
	});

	it("reclaims a lock whose pid is gone (ESRCH)", conformance, async () => {
		const l = layout();
		mkdirSync(stubsDir(l.state), { recursive: true, mode: 0o700 });
		writeFileSync(stubLockPath(l.state), JSON.stringify({ pid: DEAD }), { mode: 0o600 });
		expect(await withStubLock(lockDeps(l.state, 104), () => "swept")).toBe("swept");
		expect(existsSync(stubLockPath(l.state))).toBe(false);
	});

	it("fails the startup when a live process still holds the lock after the wait, naming it", conformance, async () => {
		const l = layout();
		mkdirSync(stubsDir(l.state), { recursive: true, mode: 0o700 });
		writeFileSync(stubLockPath(l.state), JSON.stringify({ pid: LIVE }), { mode: 0o600 });
		let ran = false;
		await expect(
			withStubLock(lockDeps(l.state, 105, { waitMs: 20 }), () => {
				ran = true;
			}),
		).rejects.toThrow(`the stub lock ${stubLockPath(l.state)} is still held by the live process ${LIVE} after 20 ms`);
		expect(ran).toBe(false);
		expect(readFileSync(stubLockPath(l.state), "utf8")).toBe(JSON.stringify({ pid: LIVE }));
	});

	it("never removes a lock another session made after the dead owner's lock was read", conformance, async () => {
		const l = layout();
		mkdirSync(stubsDir(l.state), { recursive: true, mode: 0o700 });
		const lock = stubLockPath(l.state);
		writeFileSync(lock, JSON.stringify({ pid: LIVE }), { mode: 0o600 });
		let stale = true;
		// The first read sees the crashed owner's lock, which a live session has replaced by the time it is reclaimed.
		const fs: StubFs = {
			...nodeStubFs,
			readLock: (path) => {
				const read = nodeStubFs.readLock(path);
				if (path === lock && stale && read !== undefined) {
					stale = false;
					return { ...read, text: JSON.stringify({ pid: DEAD }) };
				}
				return read;
			},
		};
		await expect(withStubLock(lockDeps(l.state, 106, { fs, waitMs: 0 }), () => undefined)).rejects.toThrow(
			/still held by the live process 999999002/,
		);
		expect(readFileSync(lock, "utf8")).toBe(JSON.stringify({ pid: LIVE }));
		expect(nodeStubFs.list(stubsDir(l.state))).toEqual([".lock"]);
	});

	it(
		"lets one of three contenders hold the lock at a time when two reclaim the same dead owner's lock",
		conformance,
		async () => {
			const l = layout();
			mkdirSync(stubsDir(l.state), { recursive: true, mode: 0o700 });
			const lock = stubLockPath(l.state);
			writeFileSync(lock, JSON.stringify({ pid: DEAD }), { mode: 0o600 });
			const holders: number[] = [];
			let active = 0;
			let most = 0;
			const releases = new Map<number, () => void>();
			const work = (pid: number) => async () => {
				active++;
				most = Math.max(most, active);
				holders.push(pid);
				expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(pid);
				await new Promise<void>((resolve) => releases.set(pid, resolve));
				expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(pid);
				active--;
			};
			const running: Promise<void>[] = [];
			let interleaved = false;
			// B reads the dead owner's lock, then, before B takes the reclaim lock, A reclaims it and takes the stub lock,
			// and C starts and waits for A. B must then find a lock that is not the one it read, and leave it alone.
			const fsB: StubFs = {
				...nodeStubFs,
				readLock: (path) => {
					const read = nodeStubFs.readLock(path);
					if (path === lock && !interleaved) {
						interleaved = true;
						expect(JSON.parse(read?.text ?? "").pid).toBe(DEAD);
						running.push(withStubLock(lockDeps(l.state, 201), work(201)));
						running.push(withStubLock(lockDeps(l.state, 203), work(203)));
					}
					return read;
				},
			};
			running.push(withStubLock(lockDeps(l.state, 202, { fs: fsB }), work(202)));
			const settle = () => new Promise((resolve) => setTimeout(resolve, 40));
			await settle();
			expect(holders).toEqual([201]);
			expect(nodeStubFs.list(stubsDir(l.state))).toEqual([".lock"]);
			releases.get(201)?.();
			await settle();
			expect(holders).toHaveLength(2);
			releases.get(holders[1] as number)?.();
			await settle();
			expect(holders).toHaveLength(3);
			releases.get(holders[2] as number)?.();
			await Promise.all(running);
			expect(holders.sort()).toEqual([201, 202, 203]);
			expect(most).toBe(1);
			expect(nodeStubFs.list(stubsDir(l.state))).toEqual([]);
		},
	);

	it("never unlinks on release a lock that is not the one it made", conformance, async () => {
		const l = layout();
		const lock = stubLockPath(l.state);
		await withStubLock(lockDeps(l.state, 107), () => {
			rmSync(lock);
			writeFileSync(lock, JSON.stringify({ pid: LIVE }), { mode: 0o600 });
		});
		expect(readFileSync(lock, "utf8")).toBe(JSON.stringify({ pid: LIVE }));
	});

	it(
		"never unlinks a reclaim lock whose pid is gone, and fails the startup naming it and its pid",
		conformance,
		async () => {
			const l = layout();
			mkdirSync(stubsDir(l.state), { recursive: true, mode: 0o700 });
			writeFileSync(stubLockPath(l.state), JSON.stringify({ pid: DEAD }), { mode: 0o600 });
			writeFileSync(stubReclaimPath(l.state), JSON.stringify({ pid: DEAD }), { mode: 0o600 });
			let ran = false;
			await expect(
				withStubLock(lockDeps(l.state, 108, { waitMs: 20 }), () => {
					ran = true;
				}),
			).rejects.toThrow(
				`the reclaim lock ${stubReclaimPath(l.state)} still names the process ${DEAD}, which is gone, after 20 ms: remove it once no ikeda session is starting`,
			);
			expect(ran).toBe(false);
			expect(readFileSync(stubReclaimPath(l.state), "utf8")).toBe(JSON.stringify({ pid: DEAD }));
			expect(readFileSync(stubLockPath(l.state), "utf8")).toBe(JSON.stringify({ pid: DEAD }));
		},
	);

	it("waits for a reclaim lock a live process holds, and fails naming it", conformance, async () => {
		const l = layout();
		mkdirSync(stubsDir(l.state), { recursive: true, mode: 0o700 });
		writeFileSync(stubLockPath(l.state), JSON.stringify({ pid: DEAD }), { mode: 0o600 });
		writeFileSync(stubReclaimPath(l.state), JSON.stringify({ pid: LIVE }), { mode: 0o600 });
		await expect(withStubLock(lockDeps(l.state, 109, { waitMs: 20 }), () => undefined)).rejects.toThrow(
			`the reclaim lock ${stubReclaimPath(l.state)} is held by the live process ${LIVE} after 20 ms`,
		);
		expect(readFileSync(stubLockPath(l.state), "utf8")).toBe(JSON.stringify({ pid: DEAD }));
	});
});

describe("processAlive", () => {
	it("counts only ESRCH as dead: this process and an EPERM answer are alive", conformance, () => {
		expect(processAlive(process.pid)).toBe(true);
		// pid 1 belongs to root: signal 0 answers EPERM, which is not proof the process is gone.
		expect(processAlive(1)).toBe(true);
		expect(processAlive(2_147_483_646)).toBe(false);
	});
});

describe("isStub in the post-command scan", () => {
	it("keeps an empty file at a recorded stub path and reverts one that is not recorded or not empty", async () => {
		const l = layout();
		const recorder = new StubRecorder({ stateDir: l.state, sessionId: "scan", pid: 1, fs: nodeStubFs });
		recorder.record([join(l.repo, ".envrc")]);
		const reverts: string[] = [];
		const scan = new PostCommandScan({
			context: async () => ({ roots: [l.repo], pruned: [], sessionTmp: join(l.base, "tmp"), explicit: [] }),
			stateDir: l.state,
			sessionId: "scan",
			home: join(l.base, "home"),
			caseInsensitive: process.platform === "darwin",
			findings: () => undefined,
			addRevert: () => reverts.length,
			close: () => undefined,
			audit: (kind, data) => {
				if (kind === "scan_revert") reverts.push(String((data as { path: string }).path));
			},
			stockSamples: () => new Set(),
			trustedConfigFiles: () => [],
			walk: async (input) => refreshIndex(undefined, input, nodeIndexFs),
			isStub: (path) => recorder.isStub(path),
		});
		const run = async (id: string, change: () => void) => {
			await scan.begin(id);
			scan.covered(id, []);
			change();
			return scan.end(id, true);
		};
		const stub = await run("c1", () => stubFile(join(l.repo, ".envrc")));
		expect(stub?.reverts).toEqual([]);
		rmSync(join(l.repo, ".envrc"), { force: true });
		await run("c2", () => undefined);
		const unrecorded = await run("c3", () => stubFile(join(l.repo, ".mcp.json")));
		expect(unrecorded?.reverts.map((revert) => revert.path)).toEqual([join(l.repo, ".mcp.json")]);
		const full = await run("c4", () => writeFileSync(join(l.repo, ".envrc"), "export X=1\n"));
		expect(full?.reverts.map((revert) => revert.path)).toEqual([join(l.repo, ".envrc")]);
		await run("c5", () => rmSync(join(l.repo, ".envrc"), { force: true }));
		// An empty file with a write bit at a recorded path is not srt's placeholder, so it is reverted.
		const writable = await run("c6", () => writeFileSync(join(l.repo, ".envrc"), "", { mode: 0o644 }));
		expect(writable?.reverts.map((revert) => revert.path)).toEqual([join(l.repo, ".envrc")]);
		await scan.stop();
	});
});
