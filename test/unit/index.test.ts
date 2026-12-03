// The secret-file index walk over an in-memory tree (docs/plan.md P2a `paths/index.ts`), including the three gaps
// G-0.13's review named, and the index's rebuild schedule.
import { describe, expect, it } from "vitest";
import { type EntryType, SecretIndex, type WalkFs, type WalkResult, walk } from "../../src/paths/index.ts";

type Node =
	| { type: "file" }
	| { type: "dir"; unlistable?: boolean; unknownTypes?: boolean }
	| { type: "link"; to: string };

/** An in-memory tree keyed by absolute path. Directories are implied by their children. */
function memoryFs(nodes: Record<string, Node>): WalkFs {
	const all = new Map<string, Node>(Object.entries(nodes));
	for (const path of [...all.keys()]) {
		for (let dir = path.slice(0, path.lastIndexOf("/")); dir.length > 0; dir = dir.slice(0, dir.lastIndexOf("/")))
			if (!all.has(dir)) all.set(dir, { type: "dir" });
	}
	const resolve = (path: string, depth = 0): string => {
		if (depth > 20) throw Object.assign(new Error("loop"), { code: "ELOOP" });
		const parts = path.split("/").filter(Boolean);
		let current = "";
		for (const part of parts) {
			current = `${current}/${part}`;
			const node = all.get(current);
			if (node?.type === "link") current = resolve(node.to, depth + 1);
		}
		return current;
	};
	const typeOf = (node: Node | undefined): EntryType =>
		node === undefined ? "unknown" : node.type === "link" ? "symlink" : node.type;
	return {
		readdir(path) {
			const real = resolve(path);
			const node = all.get(real);
			if (!node) throw Object.assign(new Error("absent"), { code: "ENOENT" });
			if (node.type !== "dir") throw Object.assign(new Error("not a dir"), { code: "ENOTDIR" });
			if (node.unlistable) throw Object.assign(new Error("denied"), { code: "EACCES" });
			const children = [...all.keys()].filter(
				(p) => p.startsWith(`${real}/`) && !p.slice(real.length + 1).includes("/"),
			);
			return children.map((child) => ({
				name: child.slice(real.length + 1),
				type: node.unknownTypes ? "unknown" : typeOf(all.get(child)),
			}));
		},
		lstatType: (path) => typeOf(all.get(path)),
		statType: (path) => {
			try {
				const node = all.get(resolve(path));
				return node ? typeOf(node) : undefined;
			} catch {
				return undefined;
			}
		},
		realpath: (path) => {
			const real = resolve(path);
			if (!all.has(real)) throw Object.assign(new Error("absent"), { code: "ENOENT" });
			return real;
		},
	};
}

const H = "/h";
const run = (nodes: Record<string, Node>, writableRoots: string[] = [], pruned: string[] = []) =>
	walk({ home: H, writableRoots, pruned }, memoryFs(nodes), () => 0);

describe("the index walk", () => {
	it("finds pattern matches at any depth, hidden directories included, and skips exempt names", () => {
		const result = run({
			"/h/a/.env": { type: "file" },
			"/h/.config/x/deep/id_rsa": { type: "file" },
			"/h/a/id_rsa.example": { type: "file" },
			"/h/a/README.md": { type: "file" },
		});
		expect(result.secrets).toEqual(["/h/.config/x/deep/id_rsa", "/h/a/.env"]);
	});

	it("denies an unlistable directory whole, as srt does", () => {
		const result = run({ "/h/locked": { type: "dir", unlistable: true }, "/h/a/.env": { type: "file" } });
		expect(result.unlistable).toEqual(["/h/locked"]);
	});

	it("lstats an entry of unknown type, and descends into it when it is a directory", () => {
		const result = run({
			"/h/odd": { type: "dir", unknownTypes: true },
			"/h/odd/inner/.env": { type: "file" },
		});
		expect(result.secrets).toEqual(["/h/odd/inner/.env"]);
	});

	it("follows a symlinked directory that leads out of home, and denies the real paths", () => {
		const result = run({
			"/h/link": { type: "link", to: "/outside/store" },
			"/outside/store/service-account-1.json": { type: "file" },
		});
		expect(result.secrets).toEqual(["/outside/store/service-account-1.json"]);
	});

	it("stops at a symlink cycle", () => {
		const result = run({
			"/h/link": { type: "link", to: "/outside/a" },
			"/outside/a/back": { type: "link", to: "/outside/a" },
			"/outside/a/.env": { type: "file" },
		});
		expect(result.secrets).toEqual(["/outside/a/.env"]);
	});

	it("does not follow a symlinked directory inside home, whose target the walk reaches directly", () => {
		const result = run({ "/h/link": { type: "link", to: "/h/real" }, "/h/real/.env": { type: "file" } });
		expect(result.secrets).toEqual(["/h/real/.env"]);
	});

	it("denies both a symlinked match and its target", () => {
		const result = run({ "/h/a/.env": { type: "link", to: "/h/b/plain.txt" }, "/h/b/plain.txt": { type: "file" } });
		expect(result.secrets).toEqual(["/h/a/.env", "/h/b/plain.txt"]);
	});

	it("collects at-any-depth names only under the writable roots, and not in node_modules or pruned caches", () => {
		const result = run(
			{
				"/h/repo/AGENTS.md": { type: "file" },
				"/h/repo/sub/.envrc": { type: "file" },
				"/h/repo/node_modules/pkg/.npmrc": { type: "file" },
				"/h/cache/x/.vscode/settings.json": { type: "file" },
				"/h/elsewhere/.envrc": { type: "file" },
			},
			["/h/repo", "/h/cache"],
			["/h/cache"],
		);
		expect(result.protectedNames).toEqual(["/h/repo/AGENTS.md", "/h/repo/sub/.envrc"]);
	});

	it("collects a git directory's hooks, worktree and module entries, redirecting .git files, and its config", () => {
		const result = run(
			{
				"/h/repo/.git/HEAD": { type: "file" },
				"/h/repo/.git/objects/x": { type: "file" },
				"/h/repo/.git/refs/heads/main": { type: "file" },
				"/h/repo/.git/config": { type: "file" },
				"/h/repo/.git/hooks/pre-commit": { type: "file" },
				"/h/repo/.git/worktrees/w1/gitdir": { type: "file" },
				"/h/repo/.git/modules/lib/config": { type: "file" },
				"/h/repo/lib/.git": { type: "file" },
			},
			["/h/repo"],
		);
		expect(result.protectedNames).toEqual([
			"/h/repo/.git/hooks",
			"/h/repo/.git/modules/lib/config",
			"/h/repo/.git/worktrees/w1/gitdir",
			"/h/repo/lib/.git",
		]);
		expect(result.gitConfigs).toEqual(["/h/repo/.git/config"]);
	});

	it("walks a writable root outside home too", () => {
		const result = run({ "/work/repo/.envrc": { type: "file" }, "/work/repo/.env": { type: "file" } }, ["/work/repo"]);
		expect(result.protectedNames).toEqual(["/work/repo/.envrc"]);
		expect(result.secrets).toEqual(["/work/repo/.env"]);
	});
});

const empty: WalkResult = {
	secrets: [],
	protectedNames: [],
	unlistable: [],
	gitConfigs: [],
	gitDirs: [],
	entries: 0,
	ms: 0,
};

describe("the index schedule", () => {
	it("makes the first caller wait for the first build, and rebuilds every 5 minutes and on request", async () => {
		let builds = 0;
		let tick: (() => void) | undefined;
		let interval = 0;
		const index = new SecretIndex({
			input: () => ({ home: H, writableRoots: [], pruned: [] }),
			run: async () => ({ ...empty, entries: ++builds }),
			onError: () => undefined,
			setInterval: (fn, ms) => {
				tick = fn;
				interval = ms;
				return {};
			},
			clearInterval: () => undefined,
		});
		expect((await index.current()).entries).toBe(1);
		expect(interval).toBe(5 * 60 * 1000);
		tick?.();
		await new Promise((resolve) => setImmediate(resolve));
		expect((await index.current()).entries).toBe(2);
		index.rebuild();
		await new Promise((resolve) => setImmediate(resolve));
		expect((await index.current()).entries).toBe(3);
	});

	it("reports a failed build, and rejects callers waiting for the first", async () => {
		const errors: unknown[] = [];
		const index = new SecretIndex({
			input: () => ({ home: H, writableRoots: [], pruned: [] }),
			run: async () => {
				throw new Error("walk failed");
			},
			onError: (error) => errors.push(error),
			setInterval: () => ({}),
			clearInterval: () => undefined,
		});
		await expect(index.current()).rejects.toThrow("walk failed");
		expect(errors).toHaveLength(1);
	});

	it("does nothing once stopped: no rebuild, no start, and the running walk is aborted without an error", async () => {
		const errors: unknown[] = [];
		const signals: AbortSignal[] = [];
		let runs = 0;
		let finish: (() => void) | undefined;
		const index = new SecretIndex({
			input: () => ({ home: H, writableRoots: [], pruned: [] }),
			run: (_input, signal) => {
				runs++;
				if (signal) signals.push(signal);
				return runs === 1
					? Promise.resolve({ ...empty })
					: new Promise((_resolve, reject) => {
							finish = () => reject(new Error("worker terminated"));
						});
			},
			onError: (error) => errors.push(error),
			setInterval: () => ({}),
			clearInterval: () => undefined,
		});
		await index.current();
		index.rebuild();
		index.stop();
		expect(signals[1]?.aborted).toBe(true);
		finish?.();
		await new Promise((resolve) => setImmediate(resolve));
		index.rebuild();
		await expect(index.start()).rejects.toThrow(/stopped/);
		expect(runs).toBe(2);
		expect(errors).toEqual([]);
	});

	/** An index whose walks finish only when the test says, each returning its own number in `entries`. */
	function controlledIndex(options: { timeoutMs?: number } = {}) {
		const walks: Array<{ finish: () => void; fail: (error: Error) => void; signal: AbortSignal | undefined }> = [];
		const errors: unknown[] = [];
		let tick: (() => void) | undefined;
		const index = new SecretIndex({
			input: () => ({ home: H, writableRoots: [], pruned: [] }),
			run: (_input, signal) =>
				new Promise<WalkResult>((resolve, reject) => {
					const n = walks.length + 1;
					walks.push({ finish: () => resolve({ ...empty, entries: n }), fail: reject, signal });
				}),
			onError: (error) => errors.push(error),
			setInterval: (fn) => {
				tick = fn;
				return {};
			},
			clearInterval: () => undefined,
			...options,
		});
		return { index, walks, errors, tick: () => tick?.() };
	}
	const settle = () => new Promise((resolve) => setImmediate(resolve));

	it("makes callers wait for a rebuild a user turn started, and takes its result", async () => {
		const { index, walks } = controlledIndex();
		const first = index.current();
		walks[0]?.finish();
		expect((await first).entries).toBe(1);
		index.rebuildForTurn();
		await settle();
		let taken: WalkResult | undefined;
		void index.current().then((result) => {
			taken = result;
		});
		await settle();
		expect(walks).toHaveLength(2);
		expect(taken).toBeUndefined();
		walks[1]?.finish();
		await settle();
		expect(taken?.entries).toBe(2);
	});

	it("does not make callers wait for the timer's rebuild", async () => {
		const { index, walks, tick } = controlledIndex();
		const first = index.current();
		walks[0]?.finish();
		await first;
		tick();
		await settle();
		expect(walks).toHaveLength(2);
		expect((await index.current()).entries).toBe(1);
		walks[1]?.finish();
		await settle();
		expect((await index.current()).entries).toBe(2);
	});

	it("runs a fresh walk for a user turn that starts while the timer's rebuild runs, and waits for it", async () => {
		const { index, walks, tick } = controlledIndex();
		const first = index.current();
		walks[0]?.finish();
		await first;
		tick();
		await settle();
		index.rebuildForTurn();
		// A second request before the fresh walk starts is folded into it.
		index.rebuildForTurn();
		let taken: WalkResult | undefined;
		void index.current().then((result) => {
			taken = result;
		});
		walks[1]?.finish();
		await settle();
		expect(walks).toHaveLength(3);
		expect(taken).toBeUndefined();
		walks[2]?.finish();
		await settle();
		expect(taken?.entries).toBe(3);
		expect(walks).toHaveLength(3);
	});

	it("fails closed when a user turn's rebuild fails: callers reject and the error is reported", async () => {
		const { index, walks, errors } = controlledIndex();
		const first = index.current();
		walks[0]?.finish();
		await first;
		index.rebuildForTurn();
		await settle();
		const waiting = index.current();
		walks[1]?.fail(new Error("walk failed"));
		await expect(waiting).rejects.toThrow("walk failed");
		expect(errors).toHaveLength(1);
		// Every later caller is refused too, not handed the old index.
		await expect(index.current()).rejects.toThrow("walk failed");
	});

	it("bounds a rebuild by its timeout: the walk is aborted, callers reject, and the error is reported", async () => {
		const { index, walks, errors } = controlledIndex({ timeoutMs: 50 });
		const first = index.current();
		walks[0]?.finish();
		await first;
		index.rebuildForTurn();
		await expect(index.current()).rejects.toThrow(/did not finish within 50 ms/);
		expect(walks[1]?.signal?.aborted).toBe(true);
		expect(errors).toHaveLength(1);
	});
});
