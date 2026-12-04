// Credential sources (docs/plan.md P6 "Credential", design "Credentials and brokers"): a policy `Source`, a file or a
// command on the host, resolved into a token that only the broker holds, in memory. Environment sources do not exist.
//
// A file is opened with O_RDONLY, O_NOFOLLOW, and O_NONBLOCK, so a symlink or a FIFO there is refused, and read only
// when the open file is a regular file of this user's with no group or other permission bits, at most
// `MAX_CREDENTIAL_BYTES`. A command is run by an injected runner (only src/sandbox, src/fs, and src/scan start
// processes, scripts/check-boundaries.mjs) with its argument list and no shell, within a timeout and an output bound.
// Either way the text must be one token: surrounding whitespace is trimmed, and what is left must be printable ASCII
// with no space. No error message here quotes the token: a failing dependency call is reported by a fixed message, with
// neither its error nor that error's message attached.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { Value } from "typebox/value";
import { type Source, SourceSchema } from "../policy/schema.ts";

/** The most bytes a credential file or a credential command's output may hold. */
export const MAX_CREDENTIAL_BYTES = 8 * 1024;
/** How long a credential command may run. */
export const CREDENTIAL_COMMAND_TIMEOUT_MS = 30_000;

export const CREDENTIAL_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** The file calls credential reading needs, node's in `nodeCredentialFs`. */
export interface CredentialFs {
	/** Opens `path` with `flags`. Throws with node's error code on failure. */
	open(path: string, flags: number): number;
	fstat(fd: number): { isFile: boolean; uid: number; mode: number };
	/** Reads into `buffer` from `position`, returning the bytes read, 0 at the end of the file. */
	read(fd: number, buffer: Buffer, position: number): number;
	close(fd: number): void;
}

export const nodeCredentialFs: CredentialFs = {
	open: (path, flags) => openSync(path, flags),
	fstat: (fd) => {
		const stat = fstatSync(fd);
		return { isFile: stat.isFile(), uid: stat.uid, mode: stat.mode };
	},
	read: (fd, buffer, position) => readSync(fd, buffer, 0, buffer.length, position),
	close: (fd) => closeSync(fd),
};

export interface CommandRunResult {
	/** The exit code, or null when the command did not exit on its own. */
	exitCode: number | null;
	signal: string | null;
	/** Standard output, at most `maxBytes` of it. */
	stdout: Buffer;
	timedOut: boolean;
	/** Whether the command printed more than `maxBytes` and was stopped. */
	truncated: boolean;
}

/**
 * Runs a host command the way execFile does with `shell: false`: `command` with `args`, standard input closed, standard
 * error discarded, killed at `timeoutMs` or once standard output passes `maxBytes`.
 */
export interface CommandRunner {
	run(
		command: string,
		args: readonly string[],
		options: { timeoutMs: number; maxBytes: number },
	): Promise<CommandRunResult>;
}

export interface CredentialDeps {
	fs: CredentialFs;
	runner: CommandRunner;
	/** This process's user id: a credential file must be this user's. */
	uid: number;
}

/**
 * The one token in `bytes`: surrounding spaces, tabs, and line ends trimmed, then printable ASCII with no space. Throws
 * on anything else, never quoting the token.
 */
export function parseCredentialToken(bytes: Buffer): string {
	let start = 0;
	let end = bytes.length;
	const blank = (byte: number | undefined) => byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
	while (start < end && blank(bytes[start])) start++;
	while (end > start && blank(bytes[end - 1])) end--;
	if (start === end) throw new Error("the credential is empty");
	for (let index = start; index < end; index++) {
		const byte = bytes[index] ?? 0;
		if (byte < 0x21 || byte > 0x7e)
			throw new Error(
				"the credential is not one token of printable ASCII (it holds a space, a line end, or a control character)",
			);
	}
	return bytes.toString("latin1", start, end);
}

/** The error's `code` property when it is a string, compared against known codes and never printed. */
function errnoCode(error: unknown): string | undefined {
	const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
	return typeof code === "string" ? code : undefined;
}

/** Runs one dependency call, replacing anything it throws with the fixed `failure` message. */
function guarded<T>(call: () => T, failure: string): T {
	try {
		return call();
	} catch {
		throw new Error(failure);
	}
}

function readCredentialFile(path: string, deps: CredentialDeps): Buffer {
	let fd: number;
	try {
		fd = deps.fs.open(path, CREDENTIAL_OPEN_FLAGS);
	} catch (error) {
		const code = errnoCode(error);
		if (code === "ENOENT") throw new Error(`the credential file ${path} does not exist`);
		if (code === "ELOOP" || code === "EMLINK")
			throw new Error(`the credential file ${path} is a symlink, so it was not read`);
		throw new Error(`the credential file ${path} could not be opened`);
	}
	let bytes: Buffer;
	try {
		bytes = readOpenCredentialFile(fd, path, deps);
	} catch (error) {
		// The first failure is the one reported, so a failed close here does not replace it.
		try {
			deps.fs.close(fd);
		} catch {}
		throw error;
	}
	guarded(() => deps.fs.close(fd), `the credential file ${path} could not be closed`);
	return bytes;
}

/** The bytes of the open credential file `fd`, after its type, owner, mode, and size checks. */
function readOpenCredentialFile(fd: number, path: string, deps: CredentialDeps): Buffer {
	const stat = guarded(() => deps.fs.fstat(fd), `the credential file ${path} could not be inspected`);
	if (!stat.isFile) throw new Error(`the credential file ${path} is not a regular file, so it was not read`);
	if (stat.uid !== deps.uid || (stat.mode & 0o077) !== 0)
		throw new Error(
			`the credential file ${path} is not private to this user (owner only, mode 0600), so it was not read`,
		);
	const buffer = Buffer.alloc(MAX_CREDENTIAL_BYTES + 1);
	let size = 0;
	while (size < buffer.length) {
		const read = guarded(
			() => deps.fs.read(fd, buffer.subarray(size), size),
			`the credential file ${path} could not be read`,
		);
		if (read === 0) break;
		size += read;
	}
	if (size > MAX_CREDENTIAL_BYTES)
		throw new Error(`the credential file ${path} is larger than ${MAX_CREDENTIAL_BYTES} bytes`);
	return buffer.subarray(0, size);
}

async function runCredentialCommand(command: string, args: readonly string[], deps: CredentialDeps): Promise<Buffer> {
	let result: CommandRunResult;
	try {
		result = await deps.runner.run(command, args, {
			timeoutMs: CREDENTIAL_COMMAND_TIMEOUT_MS,
			maxBytes: MAX_CREDENTIAL_BYTES,
		});
	} catch {
		throw new Error(`the credential command ${command} could not be run`);
	}
	if (result.timedOut)
		throw new Error(`the credential command ${command} did not finish within ${CREDENTIAL_COMMAND_TIMEOUT_MS} ms`);
	if (result.truncated || result.stdout.length > MAX_CREDENTIAL_BYTES)
		throw new Error(`the credential command ${command} printed more than ${MAX_CREDENTIAL_BYTES} bytes`);
	if (result.exitCode !== 0)
		throw new Error(
			`the credential command ${command} failed (${result.exitCode === null ? `signal ${result.signal ?? "unknown"}` : `exit ${result.exitCode}`})`,
		);
	return result.stdout;
}

/** Resolves a credential source into its token. Throws on any source but a policy `Source`. */
export async function resolveCredential(source: unknown, deps: CredentialDeps): Promise<string> {
	if (!Value.Check(SourceSchema, source))
		throw new Error("not a credential source: a source is { file } or { command, args } with an absolute path");
	const checked: Source = source;
	const bytes =
		"file" in checked
			? readCredentialFile(checked.file, deps)
			: await runCredentialCommand(checked.command, checked.args ?? [], deps);
	return parseCredentialToken(bytes);
}

export type GithubTokenKind = "fine-grained" | "classic" | "oauth" | "unknown";

/**
 * A GitHub token's type by its prefix, for `/ikeda doctor`, with warnings for any but a fine-grained token. Never
 * returns the token.
 */
export function classifyGithubToken(token: string): { kind: GithubTokenKind; warnings: string[] } {
	if (token.startsWith("github_pat_")) return { kind: "fine-grained", warnings: [] };
	if (token.startsWith("ghp_"))
		return {
			kind: "classic",
			warnings: [
				"the GitHub credential is a classic token, which reaches every repository the account can: use a fine-grained token without the workflows permission",
			],
		};
	if (token.startsWith("gho_"))
		return {
			kind: "oauth",
			warnings: [
				"the GitHub credential is an OAuth token (as gh auth token prints), which carries the app's broad scopes: use a fine-grained token without the workflows permission",
			],
		};
	return {
		kind: "unknown",
		warnings: [
			"the GitHub credential is not a recognized personal access token, so its permissions could not be judged: use a fine-grained token without the workflows permission",
		],
	};
}
