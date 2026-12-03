// pi's own read, write, edit, and ls, as the file worker hosts them inside srt (docs/plan.md P2b, design "File tools
// inside srt", G-0.8). Each takes operations, so the worker gives it operations that go through its verified file layer
// (`src/fs/vfs.ts`) and pi's code formats every result. grep and find take no operation that changes how rg and fd
// run, so the worker runs them itself (`src/fs/search.ts`) with pi's truncation helpers, exported from here because
// only `src/pi` imports pi.
//
// This module is loaded by the worker process, never by pi's: the file tools pi's process registers are in
// `fs-tools.ts`.
import { closeSync, createReadStream, fstatSync } from "node:fs";
import {
	createEditToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	DEFAULT_MAX_BYTES,
	detectSupportedImageMimeTypeFromFile,
	formatSize,
	truncateHead,
	truncateLine,
} from "@earendil-works/pi-coding-agent";
import type { Format } from "../fs/search.ts";
import type { Vfs } from "../fs/vfs.ts";

export const piFormat: Format = { DEFAULT_MAX_BYTES, formatSize, truncateHead, truncateLine };

/** A tool as the worker runs it: pi's `execute`, with pi's parameters already checked by pi on the host. */
export interface HostedTool {
	execute(
		toolCallId: string,
		params: never,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: never,
	): Promise<unknown>;
}

/** The file's bytes from a verified descriptor, as pi's own stream reads them (to the size at open, then EOF). */
async function* chunks(vfs: Vfs, path: string): AsyncIterable<Uint8Array> {
	const fd = await vfs.open(path, "read", "open");
	try {
		const stats = fstatSync(fd);
		const end = stats.isFile() && stats.size > 0 ? stats.size - 1 : undefined;
		yield* createReadStream("", { fd, end, autoClose: false, start: 0 });
	} finally {
		closeSync(fd);
	}
}

/** pi's read, write, edit, and ls over a verified file layer, for one working directory. */
export function hostedTools(
	vfs: Vfs,
	cwd: string,
	options: { autoResizeImages: boolean },
): Record<"read" | "write" | "edit" | "ls", HostedTool> {
	const read = createReadToolDefinition(cwd, {
		autoResizeImages: options.autoResizeImages,
		operations: {
			readFile: (path) => vfs.readFile(path),
			access: (path) => vfs.access(path, false),
			detectImageMimeType: async (path) => {
				const fd = await vfs.open(path, "read", "open");
				try {
					// The magic link reopens the verified descriptor's own file, whatever the path now names. macos has no
					// /proc/self/fd, and its /dev/fd/<fd> duplicates the descriptor.
					const self = process.platform === "darwin" ? `/dev/fd/${fd}` : `/proc/self/fd/${fd}`;
					return await detectSupportedImageMimeTypeFromFile(self);
				} finally {
					closeSync(fd);
				}
			},
			createReadStream: (path) => chunks(vfs, path),
		},
	});
	const write = createWriteToolDefinition(cwd, {
		operations: { writeFile: (path, content) => vfs.writeFile(path, content), mkdir: (dir) => vfs.mkdirp(dir) },
	});
	const edit = createEditToolDefinition(cwd, {
		operations: {
			readFile: (path) => vfs.readFile(path),
			writeFile: (path, content) => vfs.writeFile(path, content),
			access: (path) => vfs.access(path, true),
		},
	});
	const ls = createLsToolDefinition(cwd, {
		operations: {
			exists: (path) => vfs.exists(path),
			stat: (path) => vfs.stat(path),
			readdir: (path) => vfs.readdir(path),
		},
	});
	return { read, write, edit, ls } as unknown as Record<"read" | "write" | "edit" | "ls", HostedTool>;
}
