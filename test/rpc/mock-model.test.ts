// Self-test of the mock model outside pi: it listens on loopback only, answers in script order (tool calls with
// finish_reason tool_calls), records requests, and counts requests past the script.
import { describe, expect, it } from "vitest";
import { MOCK_MODEL, startMockModel } from "../fixtures/mock-model.ts";

const post = (url: string, body: unknown) =>
	fetch(`${url}/chat/completions`, { method: "POST", body: JSON.stringify(body) }).then(
		async (res) =>
			(await res.json()) as { choices: Array<{ finish_reason: string; message: Record<string, unknown> }> },
	);

describe("mock-model", () => {
	it("replays turns in order, records requests, and counts overruns", async () => {
		const model = await startMockModel([
			{ toolCalls: [{ name: "bash", arguments: { command: "ls" }, id: "call_1" }] },
			{ text: "done" },
		]);
		try {
			expect(new URL(model.url).hostname).toBe("127.0.0.1");
			const request = { model: MOCK_MODEL, messages: [{ role: "user", content: "hi" }], tools: [] };
			const first = (await post(model.url, request)).choices[0];
			expect(first?.finish_reason).toBe("tool_calls");
			expect(first?.message.tool_calls).toEqual([
				{ index: 0, id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } },
			]);
			expect((await post(model.url, request)).choices[0]?.message.content).toBe("done");
			expect(model.overruns).toBe(0);
			expect((await post(model.url, request)).choices[0]?.message.content).toContain("script exhausted");
			expect(model.overruns).toBe(1);
			expect(model.requests).toHaveLength(3);
			expect(model.requests[0]?.messages).toEqual([{ role: "user", content: "hi" }]);
		} finally {
			await model.close();
		}
	});
});
