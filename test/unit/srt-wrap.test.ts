// SrtBackend.wrap hands srt the profile's denied hosts on every wrap (src/sandbox/srt.ts), never an empty list, so the
// policy's `network.deniedDomains` holds also for a host the allow list names. srt is replaced by spies: nothing
// starts.
import { SandboxManager, type SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Profile } from "../../src/sandbox/profiles.ts";
import { SrtBackend } from "../../src/sandbox/srt.ts";

afterEach(() => {
	vi.restoreAllMocks();
});

const profile = (kind: Profile["kind"]): Profile => ({
	kind,
	allowWrite: ["/p"],
	denyWrite: [],
	denyRead: [],
	allowRead: [],
	allowedDomains: ["registry.npmjs.org", "pypi.org"],
	deniedDomains: ["registry.npmjs.org"],
});

describe("srt's per-wrap network settings", () => {
	it("carry the policy's denied hosts on every wrap, also a host the allow list names", {
		tags: ["conformance"],
	}, async () => {
		vi.spyOn(SandboxManager, "checkDependencies").mockReturnValue({ errors: [], warnings: [] });
		vi.spyOn(SandboxManager, "initialize").mockResolvedValue(undefined);
		vi.spyOn(SandboxManager, "reset").mockResolvedValue(undefined);
		vi.spyOn(SandboxManager, "isSandboxingEnabled").mockReturnValue(true);
		vi.spyOn(SandboxManager, "getProxyPort").mockReturnValue(3128);
		const wrap = vi.spyOn(SandboxManager, "wrapWithSandbox").mockResolvedValue("wrapped");
		const backend = new SrtBackend({ platform: "linux" });
		await backend.start({ allowedDomains: ["registry.npmjs.org", "pypi.org"], deniedDomains: ["registry.npmjs.org"] });
		for (const kind of ["narrow", "background", "widened"] as const)
			await backend.wrap("true", profile(kind), undefined, `c-${kind}`);
		expect(wrap).toHaveBeenCalledTimes(3);
		for (const call of wrap.mock.calls) {
			const custom = call[2] as Partial<SandboxRuntimeConfig>;
			expect(custom.network?.deniedDomains).toEqual(["registry.npmjs.org"]);
			expect(custom.network?.allowedDomains).toContain("registry.npmjs.org");
		}
		await backend.stop();
	});
});
