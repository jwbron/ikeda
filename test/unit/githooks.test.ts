import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkCommitMessage } from "../../scripts/check-commit-msg.mjs";
import { fixture, repoRoot, run } from "./cli.ts";

const message = (name: string) => readFileSync(fixture(`commit-msg/${name}`), "utf8");

describe("commit-msg rules", () => {
	it("accepts a good message and ignores comment lines", () => {
		expect(checkCommitMessage(message("good.txt"))).toEqual([]);
	});

	it("ignores everything below the scissors line", () => {
		expect(checkCommitMessage(message("scissors.txt"))).toEqual([]);
	});

	it("refuses a subject over 72 characters", () => {
		expect(checkCommitMessage(message("long-subject.txt"))).toEqual(["the subject is 79 characters, the limit is 72"]);
	});

	it("accepts a subject of exactly 72 characters", () => {
		expect(checkCommitMessage(`${"x".repeat(72)}\n\nBody.\n`)).toEqual([]);
	});

	it("refuses an attribution trailer", () => {
		expect(checkCommitMessage(message("trailer.txt"))).toHaveLength(1);
	});

	it("refuses a Generated with line", () => {
		expect(checkCommitMessage(message("generated.txt"))).toHaveLength(1);
	});

	it("refuses an em dash", () => {
		expect(checkCommitMessage(message("em-dash.txt"))).toHaveLength(1);
	});

	it("refuses an empty message", () => {
		expect(checkCommitMessage("# only a comment\n\n")).toEqual(["the message is empty"]);
	});
});

describe(".githooks/commit-msg", () => {
	it("exits non-zero on a bad message and zero on a good one", () => {
		expect(run("sh", [".githooks/commit-msg", fixture("commit-msg/trailer.txt")]).status).toBe(1);
		expect(run("sh", [".githooks/commit-msg", fixture("commit-msg/good.txt")]).status).toBe(0);
	});
});

describe(".githooks/pre-commit", () => {
	// A stand-in npm on PATH records its arguments and exits with the code the test chooses, so the hook is tested
	// without running the real gate (which runs these tests).
	const withFakeNpm = (exitCode: number) => {
		const dir = mkdtempSync(join(tmpdir(), "ikeda-hook-"));
		const log = join(dir, "args");
		writeFileSync(join(dir, "npm"), `#!/bin/sh\nprintf '%s\\n' "$*" > '${log}'\nexit ${exitCode}\n`);
		chmodSync(join(dir, "npm"), 0o755);
		const result = run("sh", [`${repoRoot}.githooks/pre-commit`], {
			...process.env,
			PATH: `${dir}:${process.env.PATH}`,
		});
		return { status: result.status, args: readFileSync(log, "utf8").trim() };
	};

	it("runs npm run check", () => {
		expect(withFakeNpm(0)).toEqual({ status: 0, args: "run check" });
	});

	it("fails the commit when the check fails", () => {
		expect(withFakeNpm(1).status).toBe(1);
	});
});
