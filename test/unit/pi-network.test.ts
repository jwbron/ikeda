// The network plane's judge in pi (src/pi/network.ts `networkJudge`): in `sandbox-only` the policy's registries pass
// their first contact without the judge, and a child whose mode cannot be read from the root (P8) denies every verdict
// as unavailable, that first contact included, never deciding it in `sandbox-only`.
import { describe, expect, it } from "vitest";
import { type NetworkJudgeDeps, networkJudge } from "../../src/pi/network.ts";

const conformance = { tags: ["conformance"] };

const UNAVAILABLE = "the root's mode could not be read (tree: no answer), so this subagent's mode is unavailable";

const deps = (over: Partial<NetworkJudgeDeps> = {}): NetworkJudgeDeps => ({
	gate: () => undefined,
	ctx: () => undefined,
	mode: () => "sandbox-only",
	timeoutMs: () => 1000,
	readHosts: () => ["registry.npmjs.org"],
	...over,
});

const firstContact = { kind: "firstContact", host: "registry.npmjs.org", origin: { command: "npm install" } } as const;

describe("networkJudge", () => {
	it("passes a listed registry's first contact in sandbox-only mode, without the judge", async () => {
		expect(await networkJudge(deps())(firstContact)).toEqual({
			decision: "allow",
			reason: "a registry or git host the policy lists",
			source: "policy",
		});
	});

	it(
		"denies a listed registry's first contact as unavailable when a child's mode cannot be read",
		conformance,
		async () => {
			let reads = 0;
			const judge = networkJudge(
				deps({
					refreshMode: async () => {
						reads++;
						return UNAVAILABLE;
					},
				}),
			);
			expect(await judge(firstContact)).toEqual({
				decision: "deny",
				reason: `ikeda refused registry.npmjs.org: ${UNAVAILABLE}`,
				source: "unavailable",
			});
			expect(reads).toBe(1);
		},
	);

	it("denies as unavailable, asking no gate, once the session closed", conformance, async () => {
		const session = new AbortController();
		let gates = 0;
		const judge = networkJudge(
			deps({
				mode: () => "auto",
				gate: () => {
					gates++;
					return undefined;
				},
				sessionSignal: session.signal,
				refreshMode: async () => {
					// The session closed while the root's mode was being read.
					session.abort();
					return undefined;
				},
			}),
		);
		expect(await judge(firstContact)).toEqual({
			decision: "deny",
			reason: "ikeda refused registry.npmjs.org: the session is closed",
			source: "unavailable",
		});
		expect(gates).toBe(0);
	});

	it("decides in the mode a child read when the read succeeds", async () => {
		expect(await networkJudge(deps({ refreshMode: async () => undefined }))(firstContact)).toMatchObject({
			decision: "allow",
			source: "policy",
		});
	});
});
