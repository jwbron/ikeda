import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkAudit, checkAuditAt } from "../../scripts/check-audit.mjs";
import { fixture, script } from "./cli.ts";

const PI = "@earendil-works/pi-coding-agent";
const SRT = "@anthropic-ai/sandbox-runtime";
const pins = { [PI]: "1.7.0", [SRT]: "0.0.83" };

/** A minimal npm audit report naming each advisory under its package, plus one dependent reported via a string. */
function audit(...advisories: [name: string, ghsa: string][]) {
	const vulnerabilities: Record<string, { via: unknown[] }> = { [PI]: { via: advisories.map(([name]) => name) } };
	for (const [name, ghsa] of advisories) {
		vulnerabilities[name] ??= { via: [] };
		vulnerabilities[name].via.push({ source: 1, name, url: `https://github.com/advisories/${ghsa}` });
	}
	return { auditReportVersion: 2, vulnerabilities, metadata: {} };
}

const entry = (pkg: string, advisory: string, expires: Record<string, string> = { [PI]: "1.7.0" }) => ({
	package: pkg,
	advisory,
	reason: "Does not reach ikeda.",
	expires,
});

describe("check-audit", () => {
	it("passes when every reported advisory has an unexpired exception", () => {
		const exceptions = { exceptions: [entry("zod", "GHSA-mrhx-c7xc-m3w5", { [PI]: "1.7.0", [SRT]: "0.0.83" })] };
		expect(checkAudit(audit(["zod", "GHSA-mrhx-c7xc-m3w5"]), exceptions, pins)).toEqual([]);
	});

	it("fails on an advisory the list does not name", () => {
		const exceptions = { exceptions: [entry("zod", "GHSA-mrhx-c7xc-m3w5")] };
		const report = audit(["zod", "GHSA-mrhx-c7xc-m3w5"], ["tar", "GHSA-aaaa-bbbb-cccc"]);
		expect(checkAudit(report, exceptions, pins)).toEqual([
			"advisory tar GHSA-aaaa-bbbb-cccc is not in audit-exceptions.json; fix it or get an exception approved",
		]);
	});

	it("fails on an entry whose pins no longer match pins.json", () => {
		const exceptions = { exceptions: [entry("zod", "GHSA-mrhx-c7xc-m3w5", { [PI]: "1.6.0" })] };
		expect(checkAudit(audit(["zod", "GHSA-mrhx-c7xc-m3w5"]), exceptions, pins)).toEqual([
			`exception zod GHSA-mrhx-c7xc-m3w5 expired: it was approved for ${PI} 1.6.0, pins.json says 1.7.0; recheck the advisory and update the entry`,
		]);
	});

	it("fails on an entry npm audit no longer reports", () => {
		const exceptions = { exceptions: [entry("zod", "GHSA-mrhx-c7xc-m3w5"), entry("minimatch", "GHSA-cf2h-pxjq-68xw")] };
		expect(checkAudit(audit(["zod", "GHSA-mrhx-c7xc-m3w5"]), exceptions, pins)).toEqual([
			"exception minimatch GHSA-cf2h-pxjq-68xw is stale: npm audit no longer reports it; delete the entry",
		]);
	});

	it("fails loudly when npm audit reports an error instead of a report", () => {
		const offline = { error: { code: "ENOTFOUND", summary: "request to https://registry.npmjs.org failed" } };
		expect(() => checkAudit(offline, { exceptions: [] }, pins)).toThrow(
			"npm audit failed: request to https://registry.npmjs.org failed",
		);
	});

	it("passes the repo's exceptions list against a recorded audit of the pinned trees", () => {
		expect(checkAuditAt(fixture("check-audit/pass"), fixture("check-audit/pass/audit.json"))).toEqual([]);
	});

	it("keeps the fixture exceptions list identical to the root one", () => {
		const read = (path: string) => readFileSync(path, "utf8");
		expect(read(fixture("check-audit/pass/audit-exceptions.json"))).toBe(read(fixture("../../audit-exceptions.json")));
	});

	it("exits non-zero on unreadable audit output and zero on the recorded audit", () => {
		const root = fixture("check-audit/pass");
		expect(script("check-audit.mjs", root, fixture("check-audit/pass/pins.json")).status).toBe(1);
		expect(script("check-audit.mjs", root, fixture("check-audit/pass/audit.json")).status).toBe(0);
	});
});
