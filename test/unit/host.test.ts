// Host names as srt dials them (`net/host.ts`): the DNS-name shape the network plane accepts, and `deniedDomains`
// matching (the entry and every name under it, `*.` and `:<port>` spellings included).
import { describe, expect, it } from "vitest";
import {
	canonicalHost,
	hostKeyName,
	isDnsName,
	isReservedName,
	matchesDeniedAddress,
	matchesDeniedDomain,
} from "../../src/net/host.ts";

describe("isDnsName", () => {
	it("accepts DNS names and refuses anything else", () => {
		for (const name of ["example.com", "a-b.example", "_dmarc.example.com", "x", "xn--bcher-kva.example"])
			expect(isDnsName(name), name).toBe(true);
		for (const name of ["", "-a.example", "a-.example", "a..example", "a!b.example", `${"a".repeat(64)}.example`])
			expect(isDnsName(name), name).toBe(false);
	});
});

describe("matchesDeniedDomain", () => {
	it("matches the entry and every name under it, in srt's spellings", () => {
		const entries = ["evil.example", "*.blocked.example", "Port.Example:8443"];
		expect(matchesDeniedDomain("evil.example", 443, entries)).toBe(true);
		expect(matchesDeniedDomain("a.b.evil.example", 443, entries)).toBe(true);
		expect(matchesDeniedDomain("notevil.example", 443, entries)).toBe(false);
		expect(matchesDeniedDomain("x.blocked.example", 443, entries)).toBe(true);
		expect(matchesDeniedDomain("port.example", 8443, entries)).toBe(true);
		expect(matchesDeniedDomain("port.example", 443, entries)).toBe(false);
		expect(matchesDeniedDomain("port.example", undefined, entries)).toBe(true);
	});
});

describe("matchesDeniedDomain deny-all entries", () => {
	it("matches every host for `*`, and every host on one port for `*:<port>`", () => {
		expect(matchesDeniedDomain("example.com", 443, ["*"])).toBe(true);
		expect(matchesDeniedDomain("example.com", undefined, ["*"])).toBe(true);
		expect(matchesDeniedDomain("example.com", 443, ["*:443"])).toBe(true);
		expect(matchesDeniedDomain("example.com", 80, ["*:443"])).toBe(false);
		expect(matchesDeniedDomain("example.com", undefined, ["*:443"])).toBe(true);
	});

	it("never splits an unbracketed IPv6 literal at its last colon", () => {
		expect(matchesDeniedDomain("db8", 1, ["2001:db8::1"])).toBe(false);
	});
});

describe("matchesDeniedAddress", () => {
	it("matches an IP literal entry in any spelling, on its port when it has one", () => {
		const entries = ["203.0.113.9", "[2001:db8::1]:443", "2001:db8::2", "198.51.100.4:8443", "example.com"];
		expect(matchesDeniedAddress("203.0.113.9", 80, entries)).toBe(true);
		expect(matchesDeniedAddress("::ffff:203.0.113.9", 80, entries)).toBe(true);
		expect(matchesDeniedAddress("2001:0db8:0::1", 443, entries)).toBe(true);
		expect(matchesDeniedAddress("2001:db8::1", 80, entries)).toBe(false);
		expect(matchesDeniedAddress("2001:db8:0:0::2", 80, entries)).toBe(true);
		expect(matchesDeniedAddress("198.51.100.4", 8443, entries)).toBe(true);
		expect(matchesDeniedAddress("198.51.100.4", 443, entries)).toBe(false);
		expect(matchesDeniedAddress("198.51.100.4", undefined, entries)).toBe(true);
		expect(matchesDeniedAddress("93.184.216.34", 443, entries)).toBe(false);
		expect(matchesDeniedAddress("93.184.216.34", 443, ["*"])).toBe(true);
		expect(matchesDeniedAddress("not an address", 443, ["*"])).toBe(false);
	});

	it("ignores an IPv6 zone on an entry and on the address, as srt drops it", () => {
		const entries = ["[2001:db8::1%eth0]", "[2001:db8::2%en0]:443", "2001:db8::3%lo"];
		expect(matchesDeniedAddress("2001:db8::1", 443, entries)).toBe(true);
		expect(matchesDeniedAddress("2001:db8::2", 443, entries)).toBe(true);
		expect(matchesDeniedAddress("2001:db8::2", 80, entries)).toBe(false);
		expect(matchesDeniedAddress("2001:db8::3", 80, entries)).toBe(true);
		expect(matchesDeniedAddress("2001:db8::1%eth1", 80, entries)).toBe(true);
		expect(matchesDeniedAddress("2001:db8::4", 443, entries)).toBe(false);
	});
});

describe("hostKeyName", () => {
	it("keeps a short host and hashes a long one or one starting with an underscore", () => {
		expect(hostKeyName("example.com")).toBe("example.com");
		expect(hostKeyName(`${"a".repeat(200)}`)).toBe("a".repeat(200));
		expect(hostKeyName(`${"a".repeat(201)}`)).toMatch(/^sha256:[0-9a-f]{32}$/);
		expect(hostKeyName("_dmarc.example.com")).toMatch(/^sha256:[0-9a-f]{32}$/);
		expect(hostKeyName("_a.example")).not.toBe(hostKeyName("_b.example"));
	});
});

describe("the re-exported host helpers", () => {
	it("keep sandbox/network.ts's behavior", () => {
		expect(canonicalHost("Example.COM.")).toBe("example.com");
		expect(isReservedName("git.ikeda.internal")).toBe(true);
		expect(isReservedName("ikeda.internal.example")).toBe(false);
	});
});
