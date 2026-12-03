// SrtBackend.start removes the SIGTERM and SIGINT listener srt's initialize adds, also when initialize throws after
// adding it (src/sandbox/srt.ts `detachSrtSignals`). srt is replaced by spies: nothing starts.
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SrtBackend } from "../../src/sandbox/srt.ts";

const network = { allowedDomains: ["registry.npmjs.org"], deniedDomains: [] };
const leftovers: Array<() => void> = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const remove of leftovers.splice(0)) remove();
});

/** An initialize that registers srt's cleanup as srt does (one function, `once`, on both signals), then `then`. */
function fakeInitialize(then: () => Promise<void>) {
	const cleanup = () => undefined;
	leftovers.push(() => {
		process.off("SIGTERM", cleanup);
		process.off("SIGINT", cleanup);
	});
	vi.spyOn(SandboxManager, "checkDependencies").mockReturnValue({ errors: [], warnings: [] });
	vi.spyOn(SandboxManager, "initialize").mockImplementation(async () => {
		await Promise.resolve();
		process.once("SIGINT", cleanup);
		process.once("SIGTERM", cleanup);
		await then();
	});
	return cleanup;
}

describe("srt's signal listeners", () => {
	it("are removed after initialize resolves, and a listener someone else added meanwhile stays", async () => {
		const other = () => undefined;
		leftovers.push(() => process.off("SIGTERM", other));
		const cleanup = fakeInitialize(async () => {
			process.on("SIGTERM", other);
		});
		vi.spyOn(SandboxManager, "reset").mockResolvedValue(undefined);
		await new SrtBackend({ platform: "linux" }).start(network);
		expect(process.listeners("SIGTERM")).not.toContain(cleanup);
		expect(process.listeners("SIGINT")).not.toContain(cleanup);
		expect(process.listeners("SIGTERM")).toContain(other);
	});

	it("are removed when initialize throws after adding them", async () => {
		const cleanup = fakeInitialize(async () => {
			throw new Error("Failed to create bridge sockets");
		});
		vi.spyOn(SandboxManager, "reset").mockResolvedValue(undefined);
		await expect(new SrtBackend({ platform: "linux" }).start(network)).rejects.toThrow(/bridge sockets/);
		expect(process.listeners("SIGTERM")).not.toContain(cleanup);
		expect(process.listeners("SIGINT")).not.toContain(cleanup);
	});
});
