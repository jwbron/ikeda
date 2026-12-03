// node's file system for the state directory's records: the broker CA, the session record, and the branches record.
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname } from "node:path";

export interface StateFs {
	/** A file's text, or undefined when it does not exist. */
	read(path: string): string | undefined;
	/** A file's type, owner, and mode bits without following a symlink, or undefined when it does not exist. */
	lstat(path: string): { file: boolean; uid: number; mode: number } | undefined;
	/** Makes a directory and its parents, and sets the last one's mode. */
	mkdir(path: string, mode: number): void;
	/** Makes a mode 0700 directory, or checks one there is a real directory of this user's with mode 0700. */
	privateDir(path: string): void;
	/** Writes a file with `mode` through a temp file in the same directory renamed over the name. */
	writeAtomic(path: string, text: string, mode: number): void;
	/** Removes a socket file at `path`. Nothing there is fine. Anything but a socket throws. */
	removeSocket(path: string): void;
}

export const nodeStateFs: StateFs = {
	read(path) {
		try {
			return readFileSync(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	},
	lstat(path) {
		try {
			const stat = lstatSync(path);
			return { file: stat.isFile(), uid: stat.uid, mode: stat.mode & 0o7777 };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}
	},
	mkdir(path, mode) {
		mkdirSync(path, { recursive: true, mode });
		chmodSync(path, mode);
	},
	privateDir(path) {
		// The parent is pi's temp directory, which exists, or a test's. It is never chmodded: it may be the shared /tmp.
		mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
		try {
			mkdirSync(path, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		const stat = lstatSync(path);
		if (!stat.isDirectory() || stat.uid !== userInfo().uid || (stat.mode & 0o7777) !== 0o700)
			throw new Error(`${path} is not a mode 0700 directory of this user's, so it was not used`);
	},
	writeAtomic(path, text, mode) {
		const temp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
		try {
			writeFileSync(temp, text, { mode, flag: "wx" });
			renameSync(temp, path);
		} catch (error) {
			rmSync(temp, { force: true });
			throw error;
		}
	},
	removeSocket(path) {
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		if (!stat.isSocket()) throw new Error(`${path} is not a socket, so it was left in place`);
		unlinkSync(path);
	},
};
