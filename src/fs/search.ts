// modeled on pi-coding-agent 1.7.0 dist/core/tools/grep.js and dist/core/tools/find.js
//
// grep and find inside the file worker (docs/plan.md P2b, design "File tools inside srt"). pi's own grep and find take
// no operation that changes how rg and fd are run, so the worker runs them itself, with pi's arguments, pi's output
// handling, and pi's messages, plus three things pi's tools lack (G-0.8 review):
//
//   the search root is resolved by hand and checked against the policy before rg or fd starts: a denied root (an
//   explicit `.env`, a credential directory, a symlink to one) is refused, and a root that is a file must be a regular
//   file, so rg never blocks on a FIFO;
//   every read pattern is excluded by name inside the walk (rg `--glob '!<name>'` after the caller's glob, which rg
//   gives precedence to the later glob; fd `--exclude <name>`, which overrides every other rule), in any case when the
//   policy folds case (macos), since `.ENV` opens `.env` there;
//   every result whose canonical path the policy denies is dropped, for denies created after the worker started.
//
// rg and fd run with the search root's canonical path, so a symlinked root is followed once, by the worker's check.
// Neither follows symlinks inside the walk, and srt confines what either can open, so a swap during the walk is the
// kernel's to stop, not the worker's (G-0.8 "Not covered"). Output order is rg's and fd's, which is not deterministic
// (G-0.8), so callers compare grep and find as line sets.
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { posix } from "node:path";
import { createInterface } from "node:readline";
import { type FsPolicy, hiddenFromWalk, walkExcludes } from "./names.ts";
import type { Resolved } from "./vfs.ts";

/** pi's truncation helpers and limits, passed in from `src/pi`, which alone imports pi. */
export interface Format {
	DEFAULT_MAX_BYTES: number;
	formatSize(bytes: number): string;
	truncateHead(
		content: string,
		options?: { maxLines?: number; maxBytes?: number },
	): { content: string; truncated: boolean; totalLines: number; totalBytes: number };
	truncateLine(line: string, maxChars?: number): { text: string; wasTruncated: boolean };
}

/** pi 1.7.0's `GREP_MAX_LINE_LENGTH` (dist/core/tools/truncate.js), which pi does not export. */
export const GREP_MAX_LINE_LENGTH = 500;
const GREP_DEFAULT_LIMIT = 100;
const FIND_DEFAULT_LIMIT = 1000;

export interface SearchDeps {
	rg: string | undefined;
	fd: string | undefined;
	spawn: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
	format: Format;
	policy: FsPolicy;
	/** The worker's checked search root (`Vfs.searchRoot`): undefined when missing, throws when refused. */
	searchRoot: (abs: string) => Resolved | undefined;
	/** Whether a path exists (pi's `pathExists`), for find's git repository test. */
	exists: (abs: string) => boolean;
	/** pi's `resolveToCwd`. */
	resolve: (path: string, cwd: string) => string;
}

export interface ToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: Record<string, unknown> | undefined;
}

export interface GrepParams {
	pattern: string;
	path?: string;
	glob?: string;
	ignoreCase?: boolean;
	literal?: boolean;
	context?: number;
	limit?: number;
}

export interface FindParams {
	pattern: string;
	path?: string;
	limit?: number;
}

interface RgText {
	text?: string;
	bytes?: string;
}

/** A ripgrep JSON text field. Non-UTF-8 data arrives base64-encoded in `bytes`. */
function decodeRgText(data: RgText | undefined): string {
	if (typeof data?.text === "string") return data.text;
	if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
	return "";
}

const aborted = () => new Error("Operation aborted");

/** An rg error line for a file the sandbox does not let it read: EACCES on linux, EPERM from Seatbelt on macos. */
const DENIED_LINE = /: (?:Permission denied \(os error 13\)|Operation not permitted \(os error 1\))$/;

const skippedNotice = (count: number): string =>
	`ikeda: ${count} ${count === 1 ? "path" : "paths"} the sandbox does not let the search read ${count === 1 ? "was" : "were"} skipped`;

export function grep(
	deps: SearchDeps,
	params: GrepParams,
	cwd: string,
	signal: AbortSignal | undefined,
): Promise<ToolResult> {
	const { format } = deps;
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(aborted());
			return;
		}
		let settled = false;
		const settle = (fn: () => void) => {
			if (!settled) {
				settled = true;
				fn();
			}
		};
		try {
			if (!deps.rg) {
				reject(new Error("ripgrep (rg) is not available and could not be downloaded"));
				return;
			}
			const searchPath = deps.resolve(params.path || ".", cwd);
			const root = deps.searchRoot(searchPath);
			if (!root) {
				reject(new Error(`Path not found: ${searchPath}`));
				return;
			}
			const isDirectory = root.isDir;
			const context = params.context;
			const contextValue = context && context > 0 ? Math.min(Math.floor(context), Number.MAX_SAFE_INTEGER) : 0;
			const effectiveLimit = Math.max(1, Math.floor(params.limit ?? GREP_DEFAULT_LIMIT));
			const formatPath = (filePath: string): string => {
				if (isDirectory) {
					const relative = posix.relative(root.canon, posix.resolve(root.canon, filePath));
					if (relative && !relative.startsWith("..")) return relative.replace(/\\/g, "/");
				}
				return posix.basename(searchPath);
			};
			const canonicalOf = (filePath: string): string =>
				isDirectory ? posix.resolve(root.canon, filePath) : root.canon;
			const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
			if (params.ignoreCase) args.push("--ignore-case");
			if (params.literal) args.push("--fixed-strings");
			if (params.glob) args.push("--glob", params.glob.replace(/^(!?)(?:\.\/)+/, "$1"));
			// After the caller's glob, so these win (rg: a later glob takes precedence over an earlier one).
			for (const name of walkExcludes(deps.policy)) args.push("--glob", `!${name}`);
			if (contextValue > 0) args.push("--context", String(contextValue));
			args.push("--", params.pattern, isDirectory ? "." : root.canon);
			const child = deps.spawn(deps.rg, args, {
				cwd: isDirectory ? root.canon : undefined,
				stdio: ["ignore", "pipe", "pipe"],
			});
			const stdout = child.stdout;
			if (!stdout) throw new Error("ripgrep started without an output pipe");
			const rl = createInterface({ input: stdout });
			let stderr = "";
			let matchCount = 0;
			let matchLimitReached = false;
			let linesTruncated = false;
			let wasAborted = false;
			let killedDueToLimit = false;
			const outputLines: string[] = [];
			const onAbort = () => {
				wasAborted = true;
				stopChild();
			};
			const cleanup = () => {
				rl.close();
				signal?.removeEventListener("abort", onAbort);
			};
			const stopChild = (dueToLimit = false) => {
				if (!child.killed) {
					killedDueToLimit = dueToLimit;
					child.kill();
				}
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			child.stderr?.on("data", (chunk: Buffer) => {
				stderr += chunk.toString();
			});
			let outputBytes = 0;
			let outputLineCount = 0;
			let lastFile: string | undefined;
			let limitHit = false;
			let trailingContextEnd = 0;
			let done = false;
			const finish = () => {
				done = true;
				stopChild(true);
			};
			const pushLine = (filePath: string, lineNumber: number, lineText: string, isMatch: boolean) => {
				lastFile = filePath;
				const relativePath = formatPath(filePath);
				const sanitized = lineText.replace(/\r?\n?$/, "");
				const { text: truncatedText, wasTruncated } = format.truncateLine(sanitized);
				if (wasTruncated) linesTruncated = true;
				const line = isMatch
					? `${relativePath}:${lineNumber}: ${truncatedText}`
					: `${relativePath}-${lineNumber}- ${truncatedText}`;
				if (outputBytes - 1 <= format.DEFAULT_MAX_BYTES) outputLines.push(line);
				outputBytes += Buffer.byteLength(line, "utf-8") + 1;
				outputLineCount++;
			};
			rl.on("line", (line: string) => {
				if (done || !line.trim()) return;
				let event: { type?: string; data?: { path?: RgText; line_number?: unknown; lines?: RgText } };
				try {
					event = JSON.parse(line);
				} catch {
					return;
				}
				const isMatch = event.type === "match";
				if (!isMatch && event.type !== "context") return;
				const filePath = decodeRgText(event.data?.path);
				const lineNumber = event.data?.line_number;
				if (!filePath || typeof lineNumber !== "number") return;
				// A file the policy denies, created after the worker started: never shown, never counted.
				if (hiddenFromWalk(canonicalOf(filePath), deps.policy)) return;
				const lineText = decodeRgText(event.data?.lines);
				if (!limitHit) {
					pushLine(filePath, lineNumber, lineText, isMatch);
					if (!isMatch) return;
					matchCount++;
					if (matchCount >= effectiveLimit) {
						limitHit = true;
						trailingContextEnd = lineNumber + contextValue;
					}
					return;
				}
				const inWindow = filePath === lastFile && lineNumber <= trailingContextEnd;
				if (inWindow) pushLine(filePath, lineNumber, lineText, false);
				if (isMatch) matchLimitReached = true;
				if (matchLimitReached && !(inWindow && lineNumber < trailingContextEnd)) finish();
			});
			child.on("error", (error) => {
				cleanup();
				settle(() => reject(new Error(`Failed to run ripgrep: ${error.message}`)));
			});
			child.on("close", (code) => {
				cleanup();
				if (wasAborted) {
					settle(() => reject(aborted()));
					return;
				}
				// rg exits 2 when any file was unreadable. Inside srt that is every denied file the walk met, which pi on the
				// host would have read, so those alone are skipped with a notice rather than failing the whole search.
				const errors = stderr.split("\n").filter((line) => line.trim().length > 0);
				const denied = errors.filter((line) => DENIED_LINE.test(line));
				if (!killedDueToLimit && code !== 0 && code !== 1 && denied.length < errors.length) {
					const errorMsg = stderr.trim() || `ripgrep exited with code ${code}`;
					settle(() => reject(new Error(errorMsg)));
					return;
				}
				const skipped = denied.length > 0 ? ` (${skippedNotice(denied.length)})` : "";
				if (matchCount === 0) {
					settle(() =>
						resolve({ content: [{ type: "text", text: `No matches found${skipped}` }], details: undefined }),
					);
					return;
				}
				const truncation = format.truncateHead(outputLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
				truncation.totalLines = outputLineCount;
				truncation.totalBytes = outputBytes - 1;
				let output = truncation.content;
				const details: Record<string, unknown> = {};
				const notices: string[] = [];
				if (matchLimitReached) {
					notices.push(
						`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
					);
					details.matchLimitReached = effectiveLimit;
				}
				if (truncation.truncated) {
					notices.push(`${format.formatSize(format.DEFAULT_MAX_BYTES)} limit reached`);
					details.truncation = truncation;
				}
				if (linesTruncated) {
					notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
					details.linesTruncated = true;
				}
				if (denied.length > 0) notices.push(skippedNotice(denied.length));
				if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
				settle(() =>
					resolve({
						content: [{ type: "text", text: output }],
						details: Object.keys(details).length > 0 ? details : undefined,
					}),
				);
			});
		} catch (error) {
			settle(() => reject(error));
		}
	});
}

/** pi's `relativizeFindResultPath`, on posix. */
export function relativizeFindResultPath(resultPath: string, searchPath: string): string {
	const hadTrailingSeparator = resultPath.endsWith("/");
	const relativePath = posix.isAbsolute(resultPath) ? posix.relative(searchPath, resultPath) : resultPath;
	return hadTrailingSeparator && !relativePath.endsWith("/") ? `${relativePath}/` : relativePath;
}

export function find(
	deps: SearchDeps,
	params: FindParams,
	cwd: string,
	signal: AbortSignal | undefined,
): Promise<ToolResult> {
	const { format } = deps;
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(aborted());
			return;
		}
		let settled = false;
		let stopChild: (() => void) | undefined;
		const onAbort = () => {
			stopChild?.();
			settle(() => reject(aborted()));
		};
		const settle = (fn: () => void) => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener("abort", onAbort);
			stopChild = undefined;
			fn();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			const requested = deps.resolve(params.path || ".", cwd);
			const effectiveLimit = Math.max(1, Math.floor(params.limit ?? FIND_DEFAULT_LIMIT));
			if (!deps.fd) {
				settle(() => reject(new Error("fd is not available and could not be downloaded")));
				return;
			}
			// A missing root goes to fd as given, so the error is fd's own, as in pi.
			const root = deps.searchRoot(requested);
			const searchPath = root ? root.canon : requested;
			const args = ["--color=never", "--hidden"];
			let insideGitRepo = false;
			// From the requested path, as pi does, not the resolved one.
			for (let current = requested; ; ) {
				if (deps.exists(posix.join(current, ".git"))) {
					insideGitRepo = true;
					break;
				}
				const parent = posix.dirname(current);
				if (parent === current) break;
				current = parent;
			}
			if (!insideGitRepo) args.push("--no-require-git");
			let effectivePattern = params.pattern.replace(/^(?:\.\/)+/, "");
			const isPathPattern = effectivePattern.includes("/");
			const ignoreCase = effectivePattern === effectivePattern.toLowerCase();
			const isRelativePathPattern = isPathPattern && !posix.isAbsolute(effectivePattern);
			// No `--max-results`: fd would count results the policy drops below, so the worker counts and stops fd itself,
			// as pi does where fd cannot match (pi-coding-agent dist/core/tools/find.js, the windows path).
			args.push("--glob");
			if (isPathPattern) args.push("--full-path");
			if (isRelativePathPattern) {
				const escapedRoot = searchPath.replace(/\/+$/, "").replace(/[\\*?[\]{}]/g, "\\$&");
				effectivePattern = `${escapedRoot}/${effectivePattern}`;
				if (ignoreCase) args.push("--ignore-case");
			}
			for (const name of walkExcludes(deps.policy)) args.push("--exclude", name);
			args.push("--", effectivePattern, searchPath);
			if (signal?.aborted) return;
			const fd = deps.fd;
			const child = deps.spawn(fd, args, { stdio: ["ignore", "pipe", "pipe"] });
			const stdout = child.stdout;
			if (!stdout) throw new Error("fd started without an output pipe");
			const rl = createInterface({ input: stdout });
			let stderr = "";
			const storedResults: string[] = [];
			let resultCount = 0;
			let outputBytes = 0;
			let resultLimitReached = false;
			stopChild = () => {
				if (!child.killed) child.kill();
			};
			child.stderr?.on("data", (chunk: Buffer) => {
				stderr += chunk.toString();
			});
			rl.on("line", (rawLine: string) => {
				const line = rawLine.replace(/\r$/, "").trim();
				if (!line) return;
				if (hiddenFromWalk(posix.resolve(searchPath, line), deps.policy)) return;
				const result = relativizeFindResultPath(line, searchPath);
				if (resultCount === effectiveLimit) {
					resultLimitReached = true;
					stopChild?.();
					return;
				}
				resultCount++;
				if (outputBytes - 1 <= format.DEFAULT_MAX_BYTES) storedResults.push(result);
				outputBytes += Buffer.byteLength(result, "utf-8") + 1;
			});
			child.on("error", (error) => {
				rl.close();
				settle(() => reject(new Error(`Failed to run fd: ${error.message}`)));
			});
			child.on("close", (code) => {
				rl.close();
				if (signal?.aborted) {
					settle(() => reject(aborted()));
					return;
				}
				if (code !== 0 && resultCount === 0) {
					const errorMsg = stderr.trim() || `fd exited with code ${code}`;
					settle(() => reject(new Error(errorMsg)));
					return;
				}
				if (resultCount === 0) {
					settle(() =>
						resolve({ content: [{ type: "text", text: "No files found matching pattern" }], details: undefined }),
					);
					return;
				}
				const truncation = {
					...format.truncateHead(storedResults.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER }),
					totalLines: resultCount,
					totalBytes: outputBytes - 1,
				};
				let resultOutput = truncation.content;
				const details: Record<string, unknown> = {};
				const notices: string[] = [];
				if (resultLimitReached) {
					notices.push(
						`${effectiveLimit} results limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`,
					);
					details.resultLimitReached = effectiveLimit;
				}
				if (truncation.truncated) {
					notices.push(`${format.formatSize(format.DEFAULT_MAX_BYTES)} limit reached`);
					details.truncation = truncation;
				}
				if (notices.length > 0) resultOutput += `\n\n[${notices.join(". ")}]`;
				settle(() =>
					resolve({
						content: [{ type: "text", text: resultOutput }],
						details: Object.keys(details).length > 0 ? details : undefined,
					}),
				);
			});
		} catch (error) {
			settle(() => reject(error instanceof Error ? error : new Error(String(error))));
		}
	});
}
