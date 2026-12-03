import { describe, expect, it } from "vitest";
import { checkPins, checkPinsAt } from "../../scripts/check-pins.mjs";
import { fixture, script } from "./cli.ts";

const piManifest = fixture("check-pins/pi-package.json");
const pinsOf = (dir: string) => checkPinsAt(fixture(dir), piManifest);

describe("check-pins", () => {
	it("passes the good fixture", () => {
		expect(pinsOf("check-pins/good")).toEqual([]);
	});

	it("fails on a range", () => {
		expect(pinsOf("check-pins/range")).toEqual([
			'package.json devDependencies.typescript is "^7.0.2", not an exact version',
		]);
	});

	it("fails on a mismatch with pins.json", () => {
		expect(pinsOf("check-pins/mismatch")).toEqual([
			'package.json peerDependencies.@earendil-works/pi-coding-agent is "1.6.0", pins.json says 1.7.0',
		]);
	});

	it("fails on a pin package.json does not declare", () => {
		expect(pinsOf("check-pins/unpinned")).toEqual([
			"pins.json pins @anthropic-ai/sandbox-runtime, which package.json does not declare",
		]);
	});

	it("fails on a lifecycle script and on a pre hook of another script", () => {
		expect(pinsOf("check-pins/lifecycle")).toEqual([
			"package.json has the lifecycle script postinstall",
			"package.json has precheck, which npm runs automatically around check",
		]);
	});

	it("fails when typebox drifts from the version pi depends on", () => {
		expect(pinsOf("check-pins/typebox-drift")).toEqual([
			"pins.json pins typebox at 1.3.26, pi 1.7.0 depends on 1.3.27",
		]);
	});

	it("fails when the installed pi is not the pinned one", () => {
		const pkg = { devDependencies: { "@earendil-works/pi-coding-agent": "1.7.0" } };
		const pins = { "@earendil-works/pi-coding-agent": "1.7.0" };
		expect(checkPins(pkg, pins, { version: "1.6.0" })).toEqual([
			'installed @earendil-works/pi-coding-agent is "1.6.0", pins.json says 1.7.0',
		]);
	});

	it("fails when pi is not installed", () => {
		expect(checkPinsAt(fixture("check-pins/good"), fixture("check-pins/absent.json"))).toEqual([
			"@earendil-works/pi-coding-agent is not installed, run npm run setup",
		]);
	});

	it("exits non-zero on a bad fixture and zero on the good one", () => {
		expect(script("check-pins.mjs", fixture("check-pins/range"), piManifest).status).toBe(1);
		expect(script("check-pins.mjs", fixture("check-pins/good"), piManifest).status).toBe(0);
	});
});
