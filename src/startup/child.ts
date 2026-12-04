// The child spawn environment (docs/plan.md P8, design "Subagents", ledger L-089). A parent starts a child pi through
// the launcher with `IKEDA_CHILD_HANDSHAKE`, `IKEDA_TREE_SOCKET`, `IKEDA_TREE_TOKEN`, and `IKEDA_CHILD_DEPTH`
// (`startup/secret-names.ts` `CHILD_ENV_NAMES`). ikeda takes them out of its environment at load, right after the
// launch nonce and before the environment check, so the tree token never stays in pi's environment and never reaches a
// sandbox. A process with the handshake and the tree socket is a child, and a malformed child environment closes it.
// Any other process is a root: its stray child names are dropped, except a tree token, which the environment check
// finds and closes on (a root never takes the token from its environment). An `IKEDA_CANARY_DIGEST` is taken out and
// ignored: a child reads the root's canary digest from the root's tree service, never from whoever started it.
//
// The tree socket must be the root's (`treeSocketProblem`): it lies in a directory under the launcher's per-user temp
// root (`paths/state.ts` `piTmpRoot`), which every sandbox profile denies, and every directory from that root down to
// the socket is a real directory (no symlink) of this user's with mode 0700, so no other user and no sandboxed process
// can have planted it.
//
// As with the launch nonce, deleting a name does not clear it from /proc/<pid>/environ (F-0.17), which same-user host
// processes can read and sandboxes cannot (G-0.10).
import { lstatSync } from "node:fs";
import { posix } from "node:path";
import { CHILD_ENV_NAMES, isChildSpawnEnv } from "./secret-names.ts";

export interface ChildEnv {
	/** The value the child records with `pi.appendEntry` at session start (`subagent/handshake.ts`). */
	handshake: string;
	/** The root's tree service socket. */
	treeSocket: string;
	/** The child's own tree token, attached by the root to this process's pid. */
	treeToken: string;
	/** How deep the child is: 1 for a child of the root. */
	depth: number;
}

export class ChildEnvError extends Error {
	override name = "ChildEnvError";
}

const VALUE = /^[A-Za-z0-9_-]{16,256}$/;
const DEPTH = /^[1-9][0-9]{0,2}$/;
/** Whether `text` holds a C0 control, DEL, or a C1 control. */
const hasControl = (text: string): boolean =>
	[...text].some((c) => {
		const code = c.codePointAt(0) ?? 0;
		return code < 0x20 || (code >= 0x7f && code <= 0x9f);
	});

/**
 * Takes the child names out of `env`. Returns the child's environment, undefined for a root, and throws ChildEnvError
 * for a child whose environment is malformed. A child's names are all gone either way.
 */
export function takeChildEnv(env: Record<string, string | undefined>): ChildEnv | undefined {
	const child = isChildSpawnEnv(env);
	const values = new Map(CHILD_ENV_NAMES.map((name) => [name, env[name]]));
	for (const name of CHILD_ENV_NAMES) if (child || name !== "IKEDA_TREE_TOKEN") delete env[name];
	if (!child) return undefined;
	const bad = (name: string, why: string) => new ChildEnvError(`the child environment's ${name} ${why}`);
	const handshake = values.get("IKEDA_CHILD_HANDSHAKE") ?? "";
	if (!VALUE.test(handshake)) throw bad("IKEDA_CHILD_HANDSHAKE", "is not a handshake value");
	const treeSocket = values.get("IKEDA_TREE_SOCKET") ?? "";
	if (!treeSocket.startsWith("/") || hasControl(treeSocket) || treeSocket.length > 1024)
		throw bad("IKEDA_TREE_SOCKET", "is not an absolute socket path");
	const treeToken = values.get("IKEDA_TREE_TOKEN");
	if (treeToken === undefined) throw bad("IKEDA_TREE_TOKEN", "is missing");
	if (!VALUE.test(treeToken)) throw bad("IKEDA_TREE_TOKEN", "is not a tree token");
	const depth = values.get("IKEDA_CHILD_DEPTH");
	if (depth === undefined || !DEPTH.test(depth)) throw bad("IKEDA_CHILD_DEPTH", "is not a depth of 1 or more");
	return { handshake, treeSocket, treeToken, depth: Number(depth) };
}

/** What `treeSocketProblem` reads of a path, without following a symlink. */
export interface SocketPathStat {
	isDirectory(): boolean;
	isSocket(): boolean;
	isSymbolicLink(): boolean;
	uid: number;
	mode: number;
}

export interface SocketPathFs {
	lstat: (path: string) => SocketPathStat;
	/** This process's user id. */
	uid: number;
}

const hostSocketPathFs = (): SocketPathFs => ({ lstat: (path) => lstatSync(path), uid: process.getuid?.() ?? -1 });

/**
 * Why `socketPath` may not be the root's tree socket, or undefined: it must be a normalized absolute path strictly
 * inside a directory under `piTmpRoot`, every directory from `piTmpRoot` down to the socket's (both included) must be a
 * real directory, not a symlink, owned by this user with mode 0700, and the socket must be a socket of this user's.
 */
export function treeSocketProblem(
	socketPath: string,
	piTmpRoot: string,
	fs: SocketPathFs = hostSocketPathFs(),
): string | undefined {
	const root = posix.normalize(piTmpRoot);
	const outside = `the root's tree socket ${socketPath} is not inside a private directory under ${root}`;
	if (!root.startsWith("/") || posix.normalize(socketPath) !== socketPath) return outside;
	const rel = posix.relative(root, socketPath);
	const parts = rel.split("/");
	if (rel.startsWith("..") || posix.isAbsolute(rel) || parts.length < 2 || parts.includes("..")) return outside;
	const dirs = [root];
	for (const part of parts.slice(0, -1)) dirs.push(posix.join(dirs[dirs.length - 1] ?? root, part));
	for (const dir of dirs) {
		let stat: SocketPathStat;
		try {
			stat = fs.lstat(dir);
		} catch (error) {
			return `the root's tree socket directory ${dir} cannot be checked: ${error instanceof Error ? error.message : String(error)}`;
		}
		if (stat.isSymbolicLink() || !stat.isDirectory())
			return `the root's tree socket directory ${dir} is not a directory`;
		if (stat.uid !== fs.uid) return `the root's tree socket directory ${dir} is not this user's`;
		if ((stat.mode & 0o777) !== 0o700) return `the root's tree socket directory ${dir} does not have mode 0700`;
	}
	let socket: SocketPathStat;
	try {
		socket = fs.lstat(socketPath);
	} catch (error) {
		return `the root's tree socket ${socketPath} cannot be checked: ${error instanceof Error ? error.message : String(error)}`;
	}
	if (socket.isSymbolicLink() || !socket.isSocket()) return `the root's tree socket ${socketPath} is not a socket`;
	if (socket.uid !== fs.uid) return `the root's tree socket ${socketPath} is not this user's`;
	return undefined;
}
