import { describe, expect, it } from "vitest";
import { checkProse, checkProseAt, stripCodeSpans } from "../../scripts/check-prose.mjs";
import { fixture, script } from "./cli.ts";

describe("check-prose", () => {
	it("passes the good fixture", () => {
		expect(checkProseAt(fixture("check-prose/good"))).toEqual([]);
	});

	it("reports every rule broken in the bad fixture, by file and line", () => {
		expect(checkProseAt(fixture("check-prose/bad"))).toEqual([
			"docs/doc.md:3: semicolon outside code",
			"docs/doc.md:5: bold",
			"docs/doc.md:7: numbered list",
			"docs/doc.md:9: semicolon outside code",
			"docs/doc.md:15: numbered list",
			"docs/doc.md:17: bold",
			"docs/doc.md:19: bold",
			"docs/unclosed.md:3: unclosed code fence",
			"AGENTS.md:3: em dash",
		]);
	});

	it("blanks code spans opened and closed by runs of the same length", () => {
		expect(stripCodeSpans("a ``x`; y`` b")).toBe(`a ${" ".repeat(9)} b`);
		expect(stripCodeSpans("an unclosed ` tick; stays")).toBe("an unclosed ` tick; stays");
	});

	it("counts an em dash inside a code span", () => {
		expect(checkProse("`a — b`")).toEqual(["1: em dash"]);
	});

	it("still checks the lines before an unclosed fence", () => {
		expect(checkProse("a; b\n```\nc; d\n")).toEqual(["1: semicolon outside code", "2: unclosed code fence"]);
	});

	it("treats a fence indented inside a list item as code", () => {
		expect(checkProse("- item\n\n    ```\n    a; b\n    ```\n")).toEqual([]);
	});

	it("exits non-zero on the bad fixture and zero on the good one", () => {
		expect(script("check-prose.mjs", fixture("check-prose/bad")).status).toBe(1);
		expect(script("check-prose.mjs", fixture("check-prose/good")).status).toBe(0);
	});
});
