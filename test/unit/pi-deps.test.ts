// The project MCP config read (src/pi/deps.ts `readProjectMcpConfig`): the file is opened relative to the held
// descriptor of its `.pi` directory (`readProjectFileIn`), so a `.pi` replaced after its open, by another directory or
// by a symlink, cannot redirect the read.
import {
	closeSync,
	constants,
	mkdirSync,
	mkdtempSync,
	openSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readProjectFileIn, readProjectMcpConfig } from "../../src/pi/deps.ts";

const conformance = { tags: ["conformance"] };

const temps: string[] = [];
afterEach(() => {
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ORIGINAL = '{"mcpServers":{"original":{"url":"https://original.example"}}}';
const SWAPPED = '{"mcpServers":{"swapped":{"url":"https://swapped.example"}}}';

/** A project whose `.pi/mcp.json` holds `ORIGINAL`, and a directory elsewhere whose `mcp.json` holds `SWAPPED`. */
function project(): { dir: string; dotPi: string; elsewhere: string } {
	const dir = mkdtempSync(join(tmpdir(), "ikeda-pi-deps-"));
	const elsewhere = mkdtempSync(join(tmpdir(), "ikeda-pi-deps-elsewhere-"));
	temps.push(dir, elsewhere);
	const dotPi = join(dir, ".pi");
	mkdirSync(dotPi);
	writeFileSync(join(dotPi, "mcp.json"), ORIGINAL);
	writeFileSync(join(elsewhere, "mcp.json"), SWAPPED);
	return { dir, dotPi, elsewhere };
}

describe("readProjectMcpConfig", () => {
	it("reads .pi/mcp.json, and is undefined when there is none", conformance, () => {
		const { dir } = project();
		expect(readProjectMcpConfig(dir, ".pi/mcp.json")).toBe(ORIGINAL);
		expect(readProjectMcpConfig(dir, ".mcp.json")).toBeUndefined();
		rmSync(join(dir, ".pi", "mcp.json"));
		expect(readProjectMcpConfig(dir, ".pi/mcp.json")).toBeUndefined();
		rmSync(join(dir, ".pi"), { recursive: true });
		expect(readProjectMcpConfig(dir, ".pi/mcp.json")).toBeUndefined();
	});

	const swaps: [string, (dotPi: string, elsewhere: string) => void][] = [
		[
			"another directory",
			(dotPi, elsewhere) => {
				renameSync(dotPi, `${dotPi}.old`);
				renameSync(elsewhere, dotPi);
			},
		],
		[
			"a symlink",
			(dotPi, elsewhere) => {
				renameSync(dotPi, `${dotPi}.old`);
				symlinkSync(elsewhere, dotPi);
			},
		],
	];
	for (const [what, swap] of swaps) {
		it(`reads mcp.json from the .pi it opened, after .pi is replaced by ${what}`, conformance, () => {
			const { dotPi, elsewhere } = project();
			const dirFd = openSync(dotPi, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
			try {
				swap(dotPi, elsewhere);
				expect(readProjectFileIn(dirFd, join(dotPi, "mcp.json"), "mcp.json")).toBe(ORIGINAL);
			} finally {
				closeSync(dirFd);
			}
		});
	}
});
