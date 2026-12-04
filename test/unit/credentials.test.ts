// Credential sources (docs/plan.md P6 "Credential", design "Credentials and brokers"): a `{ file }` or `{ command }`
// source resolved on the host into a token held only in the broker's memory, and the token type `/ikeda doctor` reports.
import { chmodSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type CommandRunner,
	type CommandRunResult,
	type CredentialFs,
	classifyGithubToken,
	MAX_CREDENTIAL_BYTES,
	nodeCredentialFs,
	parseCredentialToken,
	resolveCredential,
} from "../../src/broker/credentials.ts";

const UID = 501;
const TOKEN = "github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz";

interface FakeFile {
	bytes: Buffer;
	isFile?: boolean;
	uid?: number;
	mode?: number;
	symlink?: boolean;
}

function fakeFs(files: Record<string, FakeFile>): CredentialFs & { flags: number[]; closed: number[] } {
	const open = new Map<number, FakeFile>();
	const flags: number[] = [];
	const closed: number[] = [];
	let next = 10;
	return {
		flags,
		closed,
		open(path, openFlags) {
			flags.push(openFlags);
			const file = files[path];
			if (!file) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			if (file.symlink) throw Object.assign(new Error("ELOOP"), { code: "ELOOP" });
			const fd = next++;
			open.set(fd, file);
			return fd;
		},
		fstat(fd) {
			const file = open.get(fd);
			if (!file) throw new Error("bad fd");
			return { isFile: file.isFile ?? true, uid: file.uid ?? UID, mode: file.mode ?? 0o100600 };
		},
		read(fd, buffer, position) {
			const file = open.get(fd);
			if (!file) throw new Error("bad fd");
			return file.bytes.copy(buffer, 0, position, position + buffer.length);
		},
		close(fd) {
			closed.push(fd);
			open.delete(fd);
		},
	};
}

const runner = (result: Partial<CommandRunResult>, calls: unknown[] = []): CommandRunner => ({
	run: async (command, args, options) => {
		calls.push({ command, args, options });
		return { exitCode: 0, signal: null, stdout: Buffer.alloc(0), timedOut: false, truncated: false, ...result };
	},
});

const deps = (fs: CredentialFs, run: CommandRunner = runner({})) => ({ fs, runner: run, uid: UID });

describe("parseCredentialToken", () => {
	it("trims surrounding whitespace and a trailing newline", () => {
		expect(parseCredentialToken(Buffer.from(`${TOKEN}\n`))).toBe(TOKEN);
		expect(parseCredentialToken(Buffer.from(`  ${TOKEN}\r\n`))).toBe(TOKEN);
	});

	it("refuses an empty token, an inner newline, NUL, a control character, a space, and non-ASCII", () => {
		for (const text of ["", "\n", "a\nb", "a\u0000b", "a\u001bb", "a b", "a\tb", "tok\u00e9n", "a\u007fb"])
			expect(() => parseCredentialToken(Buffer.from(text)), JSON.stringify(text)).toThrow();
	});

	it("never puts the token in its error", () => {
		const secret = "ghp_supersecretvalue";
		try {
			parseCredentialToken(Buffer.from(`${secret}\nsecond`));
			expect.unreachable();
		} catch (error) {
			expect(String(error)).not.toContain("supersecret");
		}
	});
});

describe("resolveCredential from a file", () => {
	it("reads a private regular file of this user's with O_RDONLY, O_NOFOLLOW, and O_NONBLOCK", async () => {
		const fs = fakeFs({ "/k/token": { bytes: Buffer.from(`${TOKEN}\n`) } });
		expect(await resolveCredential({ file: "/k/token" }, deps(fs))).toBe(TOKEN);
		expect(fs.flags).toEqual([constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK]);
		expect(fs.closed).toHaveLength(1);
	});

	it("refuses a symlink, a missing file, and anything but a regular file", async () => {
		const fs = fakeFs({
			"/k/link": { bytes: Buffer.from(TOKEN), symlink: true },
			"/k/dir": { bytes: Buffer.from(TOKEN), isFile: false },
		});
		await expect(resolveCredential({ file: "/k/link" }, deps(fs))).rejects.toThrow(/symlink/);
		await expect(resolveCredential({ file: "/k/none" }, deps(fs))).rejects.toThrow(/does not exist/);
		await expect(resolveCredential({ file: "/k/dir" }, deps(fs))).rejects.toThrow(/regular file/);
	});

	it("refuses a file of another user's or with any group or other permission bit", async () => {
		const fs = fakeFs({
			"/k/other": { bytes: Buffer.from(TOKEN), uid: 0 },
			"/k/group": { bytes: Buffer.from(TOKEN), mode: 0o100640 },
			"/k/world": { bytes: Buffer.from(TOKEN), mode: 0o100604 },
		});
		for (const file of ["/k/other", "/k/group", "/k/world"])
			await expect(resolveCredential({ file }, deps(fs)), file).rejects.toThrow(/private/);
		expect(fs.closed).toHaveLength(3);
	});

	it("refuses a file over the size bound", async () => {
		const fs = fakeFs({ "/k/big": { bytes: Buffer.alloc(MAX_CREDENTIAL_BYTES + 1, 0x61) } });
		await expect(resolveCredential({ file: "/k/big" }, deps(fs))).rejects.toThrow(/larger/);
		const fits = fakeFs({ "/k/fits": { bytes: Buffer.alloc(MAX_CREDENTIAL_BYTES, 0x61) } });
		expect(await resolveCredential({ file: "/k/fits" }, deps(fits))).toHaveLength(MAX_CREDENTIAL_BYTES);
	});

	it("refuses a file holding two lines", async () => {
		const fs = fakeFs({ "/k/two": { bytes: Buffer.from(`${TOKEN}\nother\n`) } });
		await expect(resolveCredential({ file: "/k/two" }, deps(fs))).rejects.toThrow();
	});
});

describe("resolveCredential from a command", () => {
	it("runs the command with its arguments and no shell, within a timeout and an output bound", async () => {
		const calls: unknown[] = [];
		const run = runner({ stdout: Buffer.from(`${TOKEN}\n`) }, calls);
		expect(await resolveCredential({ command: "/usr/bin/pass", args: ["show", "gh"] }, deps(fakeFs({}), run))).toBe(
			TOKEN,
		);
		expect(calls).toEqual([
			{
				command: "/usr/bin/pass",
				args: ["show", "gh"],
				options: { timeoutMs: expect.any(Number), maxBytes: MAX_CREDENTIAL_BYTES },
			},
		]);
		const noArgs: unknown[] = [];
		await resolveCredential({ command: "/bin/tok" }, deps(fakeFs({}), runner({ stdout: Buffer.from(TOKEN) }, noArgs)));
		expect(noArgs).toEqual([{ command: "/bin/tok", args: [], options: expect.any(Object) }]);
	});

	it("refuses a command that fails, times out, is killed, or prints too much", async () => {
		for (const result of [
			{ exitCode: 1, stdout: Buffer.from(TOKEN) },
			{ exitCode: null, timedOut: true, stdout: Buffer.from(TOKEN) },
			{ exitCode: null, signal: "SIGKILL", stdout: Buffer.from(TOKEN) },
			{ truncated: true, stdout: Buffer.from(TOKEN) },
			{ stdout: Buffer.alloc(MAX_CREDENTIAL_BYTES + 1, 0x61) },
		])
			await expect(resolveCredential({ command: "/bin/tok" }, deps(fakeFs({}), runner(result)))).rejects.toThrow();
	});

	it("refuses output that is not one token", async () => {
		for (const stdout of ["", "a b", `${TOKEN}\nextra`])
			await expect(
				resolveCredential({ command: "/bin/tok" }, deps(fakeFs({}), runner({ stdout: Buffer.from(stdout) }))),
				stdout,
			).rejects.toThrow();
	});
});

describe("resolveCredential dependency failures", () => {
	const leaky = (where: string) => {
		const error = Object.assign(new Error(`${where} failed holding ${TOKEN}`), { code: TOKEN });
		return () => {
			throw error;
		};
	};
	const expectSanitized = async (promise: Promise<unknown>) => {
		const error: unknown = await promise.then(
			() => expect.unreachable(),
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).not.toContain(TOKEN);
		expect((error as Error).cause).toBeUndefined();
		expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(TOKEN);
	};

	it("reports a throwing open, fstat, read, close, or command runner by a fixed message, without the original error", async () => {
		const file = { "/k/token": { bytes: Buffer.from(`${TOKEN}\n`) } };
		for (const call of ["open", "fstat", "read", "close"] as const) {
			const fs = { ...fakeFs(file), [call]: leaky(call) };
			await expectSanitized(resolveCredential({ file: "/k/token" }, deps(fs)));
		}
		const run: CommandRunner = { run: async () => leaky("run")() };
		await expectSanitized(resolveCredential({ command: "/bin/tok" }, deps(fakeFs({}), run)));
	});

	it("reports an open failing with an unknown error code by a fixed message that never names the code", async () => {
		const open = () => {
			throw Object.assign(new Error("ESECRET123"), { code: "ESECRET123" });
		};
		const error: unknown = await resolveCredential({ file: "/k/token" }, deps({ ...fakeFs({}), open })).then(
			() => expect.unreachable(),
			(caught: unknown) => caught,
		);
		expect((error as Error).message).toBe("the credential file /k/token could not be opened");
		expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain("ESECRET123");
	});

	it("closes the file and keeps the first failure when fstat or read throws", async () => {
		const fs = fakeFs({ "/k/token": { bytes: Buffer.from(TOKEN) } });
		await expect(resolveCredential({ file: "/k/token" }, deps({ ...fs, read: leaky("read") }))).rejects.toThrow(
			/could not be read/,
		);
		expect(fs.closed).toHaveLength(1);
	});
});

describe("resolveCredential sources", () => {
	it("refuses anything but a file or a command with an absolute path", async () => {
		for (const source of [
			{ env: "GITHUB_TOKEN" },
			{ file: "relative/token" },
			{ command: "tok" },
			{ file: "/a", command: "/b" },
			{ command: "/b", args: "x" },
			null,
		])
			await expect(resolveCredential(source, deps(fakeFs({}))), JSON.stringify(source)).rejects.toThrow(
				/not a credential source/,
			);
	});
});

describe("nodeCredentialFs", () => {
	it("reads a real private file through the same checks", async () => {
		const dir = mkdtempSync(join(tmpdir(), "ikeda-cred-"));
		try {
			const path = join(dir, "token");
			writeFileSync(path, `${TOKEN}\n`, { mode: 0o600 });
			const uid = process.getuid?.() ?? -1;
			expect(await resolveCredential({ file: path }, { fs: nodeCredentialFs, runner: runner({}), uid })).toBe(TOKEN);
			chmodSync(path, 0o644);
			await expect(
				resolveCredential({ file: path }, { fs: nodeCredentialFs, runner: runner({}), uid }),
			).rejects.toThrow(/private/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("classifyGithubToken", () => {
	it("identifies a fine-grained token without a warning", () => {
		expect(classifyGithubToken(TOKEN)).toEqual({ kind: "fine-grained", warnings: [] });
	});

	it("warns on a classic or OAuth token, and on a token it does not recognize", () => {
		for (const [token, kind] of [
			["ghp_abcdefghijklmnopqrstuvwxyz0123456789", "classic"],
			["gho_abcdefghijklmnopqrstuvwxyz0123456789", "oauth"],
			["ghs_abcdefghijklmnopqrstuvwxyz0123456789", "unknown"],
			["0123456789abcdef0123456789abcdef01234567", "unknown"],
		] as const) {
			const result = classifyGithubToken(token);
			expect(result.kind, token).toBe(kind);
			expect(result.warnings.length, token).toBeGreaterThan(0);
		}
	});

	it("never returns the token or any part of it past its prefix", () => {
		const secretPart = "abcdefghijklmnopqrstuvwxyz0123456789";
		for (const prefix of ["github_pat_", "ghp_", "gho_", "xyz_"])
			expect(JSON.stringify(classifyGithubToken(`${prefix}${secretPart}`))).not.toContain(secretPart);
	});
});
