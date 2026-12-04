import { describe, expect, it } from "vitest";
import { checkBoundaries, checkFile } from "../../scripts/check-boundaries.mjs";
import { fixture, script } from "./cli.ts";

describe("check-boundaries", () => {
	it("passes the good fixture", () => {
		expect(checkBoundaries(fixture("check-boundaries/good"))).toEqual([]);
	});

	it("reports every violation in the bad fixture", () => {
		expect(checkBoundaries(fixture("check-boundaries/bad"))).toEqual([
			"src/judge/create-require.ts: src/judge may import only within src/judge and typebox, not node:module",
			"src/judge/file-package.ts: src/judge may import only within src/judge and typebox, not fast-glob",
			"src/judge/get-builtin.ts: getBuiltinModule is allowed only in src/sandbox, src/fs, and src/scan",
			"src/judge/imports-sandbox.ts: src/judge may import only within src/judge and typebox, not ../sandbox/wrap.ts",
			"src/judge/process-binding.ts: process.binding or its kin is allowed only in src/sandbox, src/fs, and src/scan",
			"src/judge/reads-files.ts: src/judge may import only within src/judge and typebox, not node:fs",
			"src/judge/template-import.ts: import(`node:child_process`); is not a plain string literal import",
			"src/judge/variable-import.ts: import(name); is not a plain string literal import",
			"src/judge/via-state.ts: src/judge may import only within src/judge and typebox, not ../state/reads.ts",
			"src/state/node-script: only src/sandbox, src/fs, and src/scan may import node:child_process",
			"src/state/pi-api.ts: only extensions/ikeda.ts and src/pi may import @earendil-works/pi-coding-agent",
			"src/state/spawns.ts: only src/sandbox, src/fs, and src/scan may import child_process",
			"src/state/uses-sandbox.ts: only extensions/ikeda.ts and src/pi may import the spawn area ../sandbox/wrap.ts",
			"extensions/second.ts: only extensions/ikeda.ts and src/pi may import @earendil-works/pi-coding-agent",
		]);
	});

	it("refuses srt outside the spawn areas", () => {
		expect(checkFile("src/state/x.ts", 'import { SandboxManager } from "@anthropic-ai/sandbox-runtime";')).toEqual([
			"src/state/x.ts: only src/sandbox, src/fs, and src/scan may import @anthropic-ai/sandbox-runtime",
		]);
	});

	it("refuses node:module and createRequire outside the spawn areas", () => {
		expect(checkFile("src/state/x.ts", 'import { createRequire } from "node:module";')).toEqual([
			"src/state/x.ts: only src/sandbox, src/fs, and src/scan may import node:module",
		]);
	});

	it("refuses a non-literal require, eval, and new Function outside the spawn areas", () => {
		expect(checkFile("src/state/x.ts", "require(name)")).toHaveLength(1);
		expect(checkFile("src/state/x.ts", 'eval("1")')).toHaveLength(1);
		expect(checkFile("src/state/x.ts", 'new Function("return 1")')).toHaveLength(1);
	});

	it("allows a type-only import into src/judge but not an inline type import", () => {
		expect(checkFile("src/judge/x.ts", 'import type { Mode } from "../state/modes.ts";')).toEqual([]);
		expect(checkFile("src/judge/x.ts", 'import { type Mode } from "../state/modes.ts";')).toHaveLength(1);
	});

	it("lets a spawn area spawn", () => {
		expect(checkFile("src/sandbox/x.ts", 'const cp = process.getBuiltinModule("node:child_process");')).toEqual([]);
	});

	it("exits non-zero on the bad fixture and zero on the good one", () => {
		expect(script("check-boundaries.mjs", fixture("check-boundaries/bad")).status).toBe(1);
		expect(script("check-boundaries.mjs", fixture("check-boundaries/good")).status).toBe(0);
	});
});
