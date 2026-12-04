// The resolved-address check (docs/plan.md P5 `net/addresses.ts`, design "Network", G-0.7): srt's
// `deniedResolvedAddresses` ranges, and `isDeniedAddress`, which refuses every address a name may not resolve to
// (loopback, unspecified, private, carrier-grade NAT, link-local and metadata, multicast and reserved, IPv6 local and
// mapped forms, and this host's own addresses), and refuses what does not parse.
import { describe, expect, it } from "vitest";
import { DENIED_RESOLVED_ADDRESSES, isDeniedAddress } from "../../src/net/addresses.ts";

const conformance = { tags: ["conformance"] };

describe("DENIED_RESOLVED_ADDRESSES", () => {
	it("adds the private and carrier-grade NAT ranges to srt's own check", () => {
		expect(DENIED_RESOLVED_ADDRESSES).toEqual([
			"10.0.0.0/8",
			"172.16.0.0/12",
			"192.168.0.0/16",
			"100.64.0.0/10",
			"fc00::/7",
		]);
	});

	it("names only ranges isDeniedAddress refuses too", () => {
		expect(isDeniedAddress("10.255.255.255")).toBeDefined();
		expect(isDeniedAddress("172.31.0.1")).toBeDefined();
		expect(isDeniedAddress("192.168.1.1")).toBeDefined();
		expect(isDeniedAddress("100.127.255.255")).toBeDefined();
		expect(isDeniedAddress("fdff::1")).toBeDefined();
	});
});

describe("isDeniedAddress", () => {
	it("lets public addresses through", conformance, () => {
		for (const ip of ["93.184.216.34", "8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.1", "100.63.255.255"])
			expect(isDeniedAddress(ip), ip).toBeUndefined();
		for (const ip of ["2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001:80b::200e"])
			expect(isDeniedAddress(ip), ip).toBeUndefined();
	});

	it("refuses IPv4 loopback, unspecified, private, and carrier-grade NAT addresses", conformance, () => {
		for (const ip of [
			"127.0.0.1",
			"127.255.255.254",
			"0.0.0.0",
			"0.1.2.3",
			"10.0.0.1",
			"172.16.0.1",
			"172.31.255.255",
			"192.168.0.1",
			"100.64.0.1",
			"100.127.0.1",
		])
			expect(isDeniedAddress(ip), ip).toBeDefined();
	});

	it("refuses link-local, metadata, multicast, and reserved IPv4 addresses", conformance, () => {
		for (const ip of [
			"169.254.169.254",
			"169.254.0.1",
			"100.100.100.200",
			"168.63.129.16",
			"192.0.0.192",
			"224.0.0.1",
			"239.255.255.255",
			"240.0.0.1",
			"255.255.255.255",
		])
			expect(isDeniedAddress(ip), ip).toBeDefined();
	});

	it("refuses IPv6 loopback, unspecified, unique-local, link-local, and multicast addresses", conformance, () => {
		for (const ip of [
			"::1",
			"0:0:0:0:0:0:0:1",
			"::",
			"fc00::1",
			"fd12:3456::1",
			"fe80::1",
			"febf::1",
			"fe80::1%eth0",
			"ff02::1",
			"ff0e::1",
		])
			expect(isDeniedAddress(ip), ip).toBeDefined();
	});

	it("refuses IPv4-mapped, IPv4-compatible, and NAT64 IPv6 addresses whatever they embed", conformance, () => {
		for (const ip of [
			"::ffff:127.0.0.1",
			"::ffff:7f00:1",
			"::ffff:8.8.8.8",
			"::ffff:808:808",
			"::127.0.0.1",
			"::8.8.8.8",
			"64:ff9b::7f00:1",
			"64:ff9b::8.8.8.8",
			"[::ffff:a9fe:a9fe]",
		])
			expect(isDeniedAddress(ip), ip).toBeDefined();
	});

	it("refuses 6to4, Teredo, and IPv4-translated IPv6 addresses whatever they carry", conformance, () => {
		for (const ip of [
			"2002::1",
			"2002:7f00:1::1",
			"2002:0808:0808::1",
			"2001::1",
			"2001:0:4136:e378:8000:63bf:3fff:fdd2",
			"::ffff:0:7f00:1",
			"::ffff:0:808:808",
			"0:0:0:0:ffff:0:a9fe:a9fe",
		])
			expect(isDeniedAddress(ip), ip).toBeDefined();
		expect(isDeniedAddress("2002::1")).toMatch(/6to4/);
		expect(isDeniedAddress("2001::1")).toMatch(/Teredo/);
		expect(isDeniedAddress("::ffff:0:808:808")).toMatch(/IPv4-translated/);
		expect(isDeniedAddress("2001:1::1")).toBeUndefined();
	});

	it("matches an IPv4-mapped own address against the IPv4 answer it maps", conformance, () => {
		expect(isDeniedAddress("203.0.113.5", ["::ffff:203.0.113.5"])).toMatch(/own address/);
		expect(isDeniedAddress("203.0.113.5", ["::ffff:cb00:7105"])).toMatch(/own address/);
		expect(isDeniedAddress("203.0.113.6", ["::ffff:203.0.113.5"])).toBeUndefined();
	});

	it("refuses this host's own addresses, in any spelling", conformance, () => {
		const own = ["203.0.113.7", "2001:db8::7"];
		expect(isDeniedAddress("203.0.113.7", own)).toBeDefined();
		expect(isDeniedAddress("2001:0db8:0000::0007", own)).toBeDefined();
		expect(isDeniedAddress("203.0.113.8", own)).toBeUndefined();
	});

	it("refuses what does not parse as an IP address", conformance, () => {
		for (const ip of [
			"",
			"example.com",
			"1.2.3",
			"1.2.3.4.5",
			"256.1.1.1",
			"01.2.3.4",
			"0x7f.0.0.1",
			"1:2:3:4:5:6:7:8:9",
			"1::2::3",
			"g::1",
			"12345::1",
			" 8.8.8.8",
		])
			expect(isDeniedAddress(ip), ip).toBeDefined();
	});

	it("says why it refused", () => {
		expect(isDeniedAddress("127.0.0.1")).toMatch(/loopback/);
		expect(isDeniedAddress("169.254.169.254")).toMatch(/link-local/);
		expect(isDeniedAddress("nope")).toMatch(/not an IP address/);
	});
});
