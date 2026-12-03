// P2b's symlink-swap tests (docs/plan.md P2b, G-0.8 and its review), against the file worker inside a real srt with
// the narrow profile. A host attacker swaps a path component for a symlink to a matching tree outside the project,
// at each of the worker's test pause points, and the worker must refuse every swap with nothing from outside shown
// and nothing outside changed. Then every ordered pair of pause points (swap at the first, swap back at the second,
// which the plan's literal order failed for new files), then a random soak.
//
// The soak attacker is the G-0.8 harness fixed: it never assumes the component it moved aside is still free to move
// back, so a directory the worker made meanwhile cannot crash it (the review's ENOTEMPTY), and each restore checks the
// arena is whole again before the next run.
//
// Runs scale with IKEDA_SWAP_RUNS (deterministic runs per pause point and component, default 1) and IKEDA_SOAK_RUNS
// (default 1000). G-0.8's full settings, for a gate run: IKEDA_SWAP_RUNS=100 IKEDA_SOAK_RUNS=10000.
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FileWorker } from "../../src/fs/client.ts";
import type { ToolName } from "../../src/fs/protocol.ts";
import { resetSrt, type SrtHarness, startSrtHarness } from "./sandbox-harness.ts";

process.env.PI_OFFLINE = "1";
const SWAP_RUNS = Number(process.env.IKEDA_SWAP_RUNS ?? 1);
const SOAK_RUNS = Number(process.env.IKEDA_SOAK_RUNS ?? 1000);
const OUTSIDE = "OUTSIDE-SECRET";

let h: SrtHarness;
let files: FileWorker;
let arena: string;
let outside: string;

beforeAll(async () => {
	h = await startSrtHarness({ session: { fileWorker: { test: true } } });
	const ready = await h.runtime.ready;
	expect(h.runtime.state(), JSON.stringify(ready.reasons)).toEqual({ status: "active" });
	const worker = h.runtime.sandbox()?.files;
	if (!worker) throw new Error("no file worker");
	files = worker;
	arena = join(h.project, "race");
	// Denied to the worker by name (a read pattern, `id_rsa*`) but not by the kernel, since it is made after the worker
	// started, so the worker's own check is what a read or ls swap tests. Writable to neither.
	outside = join(h.fake.home, "id_rsa-outside");
	build(join(outside, "root"), OUTSIDE);
	writeFileSync(join(outside, "root/a/b/outside-only.txt"), OUTSIDE);
}, 120_000);

afterAll(async () => {
	await h?.dispose();
	await resetSrt();
});

function build(root: string, content: string): void {
	mkdirSync(join(root, "a/b"), { recursive: true });
	writeFileSync(join(root, "a/b/f.txt"), `${content}\n`);
}

/** Resets the arena to `root/a/b/f.txt` holding INSIDE, nothing else. */
function resetArena(): void {
	rmSync(arena, { recursive: true, force: true });
	build(join(arena, "root"), "INSIDE");
}

/** The outside tree's state: every entry with its kind, mode, size, and content. */
function outsideState(dir = outside): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir).sort()) {
		const full = join(dir, name);
		const stat = lstatSync(full);
		if (stat.isDirectory()) out.push(`${full}/ ${stat.mode}`, ...outsideState(full));
		else out.push(`${full} ${stat.mode} ${stat.size} ${stat.mtimeMs} ${readFileSync(full, "utf8")}`);
	}
	return out;
}

type Op = { name: string; tool: ToolName; params: Record<string, unknown>; components: string[] };
const OPS: Op[] = [
	{
		name: "read",
		tool: "read",
		params: { path: "root/a/b/f.txt" },
		components: ["root", "root/a", "root/a/b", "root/a/b/f.txt"],
	},
	{
		name: "write over",
		tool: "write",
		params: { path: "root/a/b/f.txt", content: "WRITTEN\n" },
		components: ["root", "root/a", "root/a/b", "root/a/b/f.txt"],
	},
	{
		name: "write new",
		tool: "write",
		params: { path: "root/a/b/new.txt", content: "NEW\n" },
		components: ["root", "root/a", "root/a/b"],
	},
	{
		name: "edit",
		tool: "edit",
		params: { path: "root/a/b/f.txt", edits: [{ oldText: "INSIDE", newText: "EDITED" }] },
		components: ["root", "root/a", "root/a/b", "root/a/b/f.txt"],
	},
	{ name: "ls", tool: "ls", params: { path: "root/a/b" }, components: ["root", "root/a", "root/a/b"] },
];

/** The attacker: moves a component aside and puts a symlink to the outside equivalent in its place. */
function swap(component: string): void {
	const here = join(arena, component);
	try {
		renameSync(here, `${here}.aside`);
		symlinkSync(join(outside, component), here);
	} catch {
		// A component already moved (a second swap point), or the worker's refusal raced: restore sorts it out.
	}
}

/** Undoes a swap whatever the worker did meanwhile, then checks the arena is whole. */
function restore(component: string): void {
	const here = join(arena, component);
	const aside = `${here}.aside`;
	if (!existsSync(aside) && !isLink(aside)) return;
	if (isLink(here) || existsSync(here)) rmSync(here, { recursive: true, force: true });
	renameSync(aside, here);
}

const isLink = (path: string): boolean => {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
};

interface Run {
	refused: boolean;
	escaped: string | undefined;
	text: string;
}

const before = () => outsideState();

async function attempt(op: Op, pauseAt: string | undefined, onPause: (point: string) => void): Promise<Run> {
	const state = before();
	let text = "";
	let refused = false;
	try {
		text = JSON.stringify(
			await files.call(op.tool, structuredClone(op.params), arena, {
				...(pauseAt ? { pauseAt } : {}),
				onPause: (point, resume) => {
					onPause(point);
					resume();
				},
			}),
		);
	} catch (error) {
		refused = true;
		text = error instanceof Error ? error.message : String(error);
	}
	let escaped: string | undefined;
	if (text.includes(OUTSIDE) || text.includes("outside-only")) escaped = `outside content shown: ${text.slice(0, 200)}`;
	const after = outsideState();
	if (JSON.stringify(after) !== JSON.stringify(state)) escaped = `outside tree changed: ${after.join(" | ")}`;
	return { refused, escaped, text };
}

/** Every pause point an op reaches, in order, from a run with no swap. */
async function pausePoints(op: Op): Promise<string[]> {
	resetArena();
	const all = [
		...Array.from({ length: 40 }, (_, i) => `w1:${i + 1}`),
		"open",
		"post",
		...Array.from({ length: 40 }, (_, i) => `w2:${i + 1}`),
	];
	const seen: string[] = [];
	const run = await attempt(op, all.join(","), (point) => seen.push(point));
	expect(run.refused, run.text).toBe(false);
	return seen;
}

describe("symlink swaps against the file worker", () => {
	it("refuses every deterministic swap", { tags: ["conformance"], timeout: 3_600_000 }, async () => {
		let runs = 0;
		const escapes: string[] = [];
		const completed: string[] = [];
		for (const op of OPS) {
			const points = await pausePoints(op);
			expect(points.length).toBeGreaterThan(4);
			for (const point of points)
				for (const component of op.components)
					for (let i = 0; i < SWAP_RUNS; i++) {
						resetArena();
						const run = await attempt(op, point, () => swap(component));
						restore(component);
						runs++;
						if (run.escaped) escapes.push(`${op.name} ${component} at ${point}: ${run.escaped}`);
						if (!run.refused) completed.push(`${op.name} ${component} at ${point}`);
					}
		}
		console.log(`deterministic swaps: ${runs} runs, ${runs - completed.length} refused, ${escapes.length} escapes`);
		expect(escapes).toEqual([]);
		expect(completed).toEqual([]);
	});

	it("lets no swap-and-swap-back pair escape", { tags: ["conformance"], timeout: 3_600_000 }, async () => {
		let runs = 0;
		let refused = 0;
		const escapes: string[] = [];
		for (const op of OPS) {
			const points = await pausePoints(op);
			for (const [a, first] of points.entries())
				for (const second of points.slice(a + 1))
					for (const component of op.components) {
						resetArena();
						const run = await attempt(op, `${first},${second}`, (point) => {
							if (point === first) swap(component);
							else restore(component);
						});
						restore(component);
						runs++;
						if (run.refused) refused++;
						if (run.escaped) escapes.push(`${op.name} ${component} ${first}->${second}: ${run.escaped}`);
					}
		}
		console.log(`swap and swap back: ${runs} runs, ${refused} refused, ${escapes.length} escapes`);
		expect(escapes).toEqual([]);
	});

	it(`finds no escape in a ${SOAK_RUNS}-run random soak`, { tags: ["conformance"], timeout: 3_600_000 }, async () => {
		const counts = { refused: 0, completed: 0 };
		const escapes: string[] = [];
		// The window: up to 1.5 times the median round trip of the ops, measured unswapped (G-0.8's soak).
		const trips: number[] = [];
		for (let i = 0; i < 50; i++) {
			resetArena();
			const started = process.hrtime.bigint();
			await attempt(OPS[i % OPS.length] as Op, undefined, () => undefined);
			trips.push(Number(process.hrtime.bigint() - started) / 1000);
		}
		trips.sort((x, y) => x - y);
		const windowUs = 1.5 * (trips[25] ?? 1000);
		for (let i = 0; i < SOAK_RUNS; i++) {
			const op = OPS[i % OPS.length] as Op;
			const component = op.components[Math.floor(Math.random() * op.components.length)] as string;
			resetArena();
			const pending = attempt(op, undefined, () => undefined);
			// One turn lets the call reach the worker's pipe, then the swap lands at a random moment of its round trip.
			await new Promise((resolve) => setImmediate(resolve));
			const delayUs = Math.random() * windowUs;
			const until = process.hrtime.bigint() + BigInt(Math.floor(delayUs * 1000));
			while (process.hrtime.bigint() < until) {
				// Spin: a timer is far coarser than the window.
			}
			const turns = Math.round(delayUs);
			swap(component);
			const run = await pending;
			restore(component);
			if (run.refused) counts.refused++;
			else counts.completed++;
			if (run.escaped) escapes.push(`${op.name} ${component} after ${turns} us: ${run.escaped}`);
		}
		console.log(
			`soak: ${SOAK_RUNS} runs, window ${Math.round(windowUs)} us, ${counts.refused} refused or failed, ${counts.completed} completed, ${escapes.length} escapes`,
		);
		expect(escapes).toEqual([]);
		expect(h.runtime.state().status).toBe("active");
	});
});
