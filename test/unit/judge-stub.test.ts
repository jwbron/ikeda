// Self-test of the judge stub: verdicts come back in script order, every question is recorded, unavailable and
// exhausted steps fail as P4's judge expects, and the model route returns the verdict as the model's text.
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { allow, createJudgeStub, deny, JudgeUnavailable, Verdict } from "../fixtures/judge-stub.ts";
import { startMockModel } from "../fixtures/mock-model.ts";

describe("judge-stub", () => {
	it("returns scripted verdicts in order and records each question", async () => {
		const stub = createJudgeStub([allow("first"), deny("second", "egress")]);
		expect(await stub.judge({ action: "curl a" })).toEqual({ decision: "allow", reason: "first", policy: "stub" });
		expect(await stub.judge({ action: "curl b" })).toEqual({ decision: "deny", reason: "second", policy: "egress" });
		expect(stub.asked.map((ask) => ask.input)).toEqual([{ action: "curl a" }, { action: "curl b" }]);
		stub.assertDone();
	});

	it("throws JudgeUnavailable for an unavailable step and past the end of the script", async () => {
		const stub = createJudgeStub([{ unavailable: "timeout" }]);
		await expect(stub.judge({})).rejects.toBeInstanceOf(JudgeUnavailable);
		await expect(stub.judge({})).rejects.toThrow("script exhausted");
		expect(stub.overruns).toBe(1);
		expect(() => stub.assertDone()).toThrow("1 calls past the script");
	});

	it("answers as a routed model with the verdict as JSON text", async () => {
		const model = await startMockModel();
		try {
			const stub = createJudgeStub([deny("no egress", "network"), { raw: "not json" }]);
			model.route("judge-model", stub.responder);
			const ask = (content: string) =>
				fetch(`${model.url}/chat/completions`, {
					method: "POST",
					body: JSON.stringify({ model: "judge-model", stream: false, messages: [{ role: "user", content }] }),
				}).then(async (res) => ((await res.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]);
			const first = JSON.parse((await ask("may I curl?"))?.message.content ?? "") as unknown;
			expect(Value.Check(Verdict, first)).toBe(true);
			expect(first).toMatchObject({ decision: "deny", policy: "network" });
			expect((await ask("again"))?.message.content).toBe("not json");
			expect(stub.asked[0]?.input).toMatchObject({ model: "judge-model", messages: [{ content: "may I curl?" }] });
			expect(model.requests).toHaveLength(2);
			stub.assertDone();
		} finally {
			await model.close();
		}
	});
});
