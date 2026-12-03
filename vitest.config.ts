import { defineConfig } from "vitest/config";

const layers = ["unit", "plugin", "rpc", "srt"];
if (process.env.IKEDA_MODEL_API_KEY) layers.push("model");

export default defineConfig({
	test: {
		passWithNoTests: true,
		tags: [{ name: "conformance", description: "security outcomes that must match on linux and macos" }],
		projects: layers.map((name) => ({
			extends: true,
			test: { name, include: [`test/${name}/**/*.test.ts`] },
		})),
	},
});
