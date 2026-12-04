// What the sandbox refused during a command (src/sandbox/denials.ts): on linux the errno messages in its output, on
// macos srt's violation log for its command id first, then the same output lines.
import { describe, expect, it } from "vitest";
import {
	type Denial,
	denialKind,
	denialNotice,
	denialReporter,
	linuxDenials,
	macosDenials,
	NOTICE_KINDS,
	outputDenials,
	type ViolationLog,
} from "../../src/sandbox/denials.ts";

const output = [
	"bash: /home/u/.zshrc: Read-only file system",
	"cat: /home/u/.ssh/id_ed25519: Permission denied",
	"ok, carrying on",
	"touch: /x: Operation not permitted",
	"bash: /home/u/.zshrc: Read-only file system",
	"",
].join("\n");

const log = (entries: Record<string, string[]>): ViolationLog => ({
	getViolationsForCommand: (command) => (entries[command] ?? []).map((line) => ({ line })),
});

describe("denials in a command's output", () => {
	it("are the lines with a refusal's errno message, each once", () => {
		expect(outputDenials(output)).toEqual([
			{ source: "output", line: "bash: /home/u/.zshrc: Read-only file system" },
			{ source: "output", line: "cat: /home/u/.ssh/id_ed25519: Permission denied" },
			{ source: "output", line: "touch: /x: Operation not permitted" },
		]);
	});

	it("include srt's own marker and bare errno names", () => {
		expect(outputDenials("x blocked-by-sandbox-runtime\nconnect EPERM 127.0.0.1:1\nfine")).toHaveLength(2);
	});

	it("are none for clean output", () => {
		expect(outputDenials("all good\n")).toEqual([]);
	});
});

describe("the platform reporters", () => {
	it("on linux read the output only", () => {
		expect(linuxDenials.denials("call-1", output)).toHaveLength(3);
		expect(denialReporter("linux", undefined)).toBe(linuxDenials);
	});

	it("on macos put srt's violation log for the command first", () => {
		const reporter = macosDenials(
			log({
				"call-1": [
					"deny(1) file-read-data /Users/u/.ssh/id_ed25519",
					"deny(1) mach-lookup com.apple.SecurityServer",
					"",
				],
				"call-2": ["deny(1) file-write-create /Users/u/.zshrc"],
			}),
		);
		expect(reporter.denials("call-1", "Permission denied")).toEqual([
			{ source: "log", line: "deny(1) file-read-data /Users/u/.ssh/id_ed25519" },
			{ source: "log", line: "deny(1) mach-lookup com.apple.SecurityServer" },
			{ source: "output", line: "Permission denied" },
		]);
		expect(reporter.denials("call-3", "")).toEqual([]);
	});

	it("on macos need srt's violation log", () => {
		expect(() => denialReporter("darwin", undefined)).toThrow(/violation log/);
		expect(denialReporter("darwin", log({})).denials("c", "")).toEqual([]);
	});
});

describe("the notice for a command's refusals", () => {
	it("names the kind of each refusal and nothing of its line", () => {
		expect(denialKind({ source: "log", line: "cat(42) deny(1) file-read-data /Users/u/.ssh/id_ed25519" })).toBe(
			"file-read-data",
		);
		expect(denialKind({ source: "log", line: "deny http-request GET https://evil.example/x?token=1 (refused)" })).toBe(
			"http-request",
		);
		expect(denialKind({ source: "log", line: "something /Users/u/secret else" })).toBe("a sandbox rule");
		expect(denialKind({ source: "output", line: "cat: /Users/u/.ssh/id: Permission denied" })).toBe(
			"Permission denied",
		);
	});

	it("is bounded: counts, at most NOTICE_KINDS kinds, and no path or output", { tags: ["conformance"] }, () => {
		const denials: Denial[] = [
			...["a", "b", "c", "d", "e", "f", "g"].map((op) => ({
				source: "log" as const,
				line: `x(1) deny(1) file-${op} /Users/u/.ssh/secret-${op}\n$(rm -rf ~)`,
			})),
			{ source: "output", line: "cat: /Users/u/.aws/credentials: Permission denied" },
		];
		const notice = denialNotice(denials) ?? "";
		expect(notice).toBe(
			`ikeda: the sandbox recorded 8 refusals in this command (file-a, file-b, file-c, file-d, file-e, and 3 more), 7 in the sandbox's own log.`,
		);
		expect(NOTICE_KINDS).toBe(5);
		expect(notice).not.toMatch(/\/Users|secret|credentials|rm -rf|\n/);
		expect(denialNotice([])).toBeUndefined();
	});
});
