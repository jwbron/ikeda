// node's file system for the scan's index (`dirindex.ts`), and the full walk in a worker thread (`walk-worker.ts`).
import { type BigIntStats, lstatSync, readdirSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { INDEX_TIMEOUT_MS } from "../paths/index.ts";
import type { DirIndex, IndexEntryType, IndexFs, IndexInput, IndexStat } from "./dirindex.ts";

const typeOf = (stat: BigIntStats): IndexEntryType => {
	if (stat.isDirectory()) return "dir";
	if (stat.isSymbolicLink()) return "symlink";
	if (stat.isFile()) return "file";
	return "other";
};

export function statOf(stat: BigIntStats): IndexStat {
	return {
		type: typeOf(stat),
		ino: stat.ino,
		size: stat.size,
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
		mode: Number(stat.mode & 0o7777n),
	};
}

export const nodeIndexFs: IndexFs = {
	lstat: (path) => {
		try {
			const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
			return stat === undefined ? undefined : statOf(stat);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
			throw error;
		}
	},
	readdir: (path) => readdirSync(path),
	nowNs: () => BigInt(Date.now()) * 1_000_000n,
};

/** The bound on one full walk, as on the secret-file index's walk (`paths/index.ts` `INDEX_TIMEOUT_MS`). */
export const SCAN_WALK_TIMEOUT_MS = INDEX_TIMEOUT_MS;

/**
 * One full walk in a worker thread. An abort, or a walk past `timeoutMs`, terminates the worker and rejects once it has
 * stopped.
 */
export function walkIndexInWorker(
	input: IndexInput,
	signal?: AbortSignal,
	timeoutMs = SCAN_WALK_TIMEOUT_MS,
): Promise<DirIndex> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("the scan's full walk was aborted"));
			return;
		}
		const worker = new Worker(new URL("./walk-worker.ts", import.meta.url), {
			workerData: { roots: [...input.roots], pruned: [...input.pruned] },
		});
		let settled = false;
		const finish = () => {
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const stop = (error: Error) => {
			if (settled) return;
			finish();
			worker.terminate().then(
				() => reject(error),
				() => reject(error),
			);
		};
		const onAbort = () => stop(new Error("the scan's full walk was aborted"));
		const timer = setTimeout(() => stop(new Error(`the scan's full walk took longer than ${timeoutMs} ms`)), timeoutMs);
		signal?.addEventListener("abort", onAbort, { once: true });
		worker.once("message", (index: DirIndex) => {
			if (settled) return;
			finish();
			resolve(index);
		});
		worker.once("error", (error) => {
			if (settled) return;
			finish();
			reject(error);
		});
		worker.once("exit", (code) => {
			if (settled) return;
			finish();
			reject(new Error(`the scan's walk worker exited with code ${code} before answering`));
		});
	});
}
