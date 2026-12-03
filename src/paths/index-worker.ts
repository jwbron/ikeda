// The worker-thread entry for one index walk (`paths/index.ts`). It runs the synchronous walk with node's file system
// and posts the result. `readdirSync` with file types and no per-entry stat is what made the walk 1.4 s (G-0.13).
import { type Dirent, lstatSync, readdirSync, realpathSync, type Stats, statSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { type EntryType, type WalkFs, type WalkInput, walk } from "./index.ts";

const typeOf = (entry: Dirent | Stats): EntryType => {
	if (entry.isDirectory()) return "dir";
	if (entry.isSymbolicLink()) return "symlink";
	if (entry.isFile()) return "file";
	if (entry.isFIFO() || entry.isSocket() || entry.isBlockDevice() || entry.isCharacterDevice()) return "other";
	return "unknown";
};

export const nodeWalkFs: WalkFs = {
	readdir: (path) =>
		readdirSync(path, { withFileTypes: true }).map((entry) => ({ name: entry.name, type: typeOf(entry) })),
	lstatType: (path) => typeOf(lstatSync(path)),
	statType: (path) => {
		try {
			return typeOf(statSync(path));
		} catch {
			return undefined;
		}
	},
	realpath: (path) => realpathSync(path),
};

if (parentPort) parentPort.postMessage(walk(workerData as WalkInput, nodeWalkFs));
