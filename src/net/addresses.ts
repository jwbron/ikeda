// The resolved-address check (docs/plan.md P5 `net/addresses.ts`, design "Network", G-0.7). srt's own check refuses
// names that resolve to loopback, link-local, metadata, and this host's own addresses, and `deniedResolvedAddresses`
// adds the private and carrier-grade NAT ranges ikeda refuses too. `isDeniedAddress` is the same check for addresses
// ikeda resolves itself (the foreign-tool gate, `gate/egress.ts`), which runs on the host and outside srt: it refuses
// every address in those ranges and more, and refuses what does not parse, so a resolver answer it cannot read never
// passes. Pure.

/** The ranges ikeda adds to srt's resolved-address check (`network.deniedResolvedAddresses`). */
export const DENIED_RESOLVED_ADDRESSES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7"];

interface Range {
	/** The network address's bytes, 4 for IPv4 and 16 for IPv6. */
	bytes: readonly number[];
	prefix: number;
	what: string;
}

const v4 = (cidr: string, what: string): Range => {
	const [address = "", prefix = "32"] = cidr.split("/");
	return { bytes: parseIPv4(address) ?? [], prefix: Number(prefix), what };
};
const v6 = (cidr: string, what: string): Range => {
	const [address = "", prefix = "128"] = cidr.split("/");
	return { bytes: parseIPv6(address) ?? [], prefix: Number(prefix), what };
};

const IPV4_DENIED: readonly Range[] = [
	v4("0.0.0.0/8", "unspecified"),
	v4("127.0.0.0/8", "loopback"),
	v4("10.0.0.0/8", "private"),
	v4("172.16.0.0/12", "private"),
	v4("192.168.0.0/16", "private"),
	v4("100.64.0.0/10", "carrier-grade NAT"),
	v4("169.254.0.0/16", "link-local and cloud metadata"),
	v4("224.0.0.0/4", "multicast"),
	v4("240.0.0.0/4", "reserved"),
	v4("100.100.100.200/32", "cloud metadata"),
	v4("168.63.129.16/32", "cloud metadata"),
	v4("192.0.0.192/32", "cloud metadata"),
];

const IPV6_DENIED: readonly Range[] = [
	v6("::/128", "unspecified"),
	v6("::1/128", "loopback"),
	v6("::ffff:0:0/96", "IPv4-mapped"),
	v6("::ffff:0:0:0/96", "IPv4-translated"),
	v6("::/96", "IPv4-compatible"),
	v6("64:ff9b::/96", "NAT64"),
	v6("64:ff9b:1::/48", "local NAT64"),
	v6("2002::/16", "6to4"),
	v6("2001::/32", "Teredo"),
	v6("fc00::/7", "unique-local"),
	v6("fe80::/10", "link-local"),
	v6("fec0::/10", "site-local"),
	v6("ff00::/8", "multicast"),
];

/** An IPv4 address in dotted decimal, four parts of 0 to 255 without leading zeros, as bytes. */
function parseIPv4(text: string): number[] | undefined {
	const parts = text.split(".");
	if (parts.length !== 4) return undefined;
	const bytes: number[] = [];
	for (const part of parts) {
		if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
		const value = Number(part);
		if (value > 255) return undefined;
		bytes.push(value);
	}
	return bytes;
}

/** An IPv6 address (`::` compression and a trailing dotted IPv4 part allowed, no zone) as 16 bytes. */
function parseIPv6(text: string): number[] | undefined {
	const halves = text.split("::");
	if (halves.length > 2) return undefined;
	const groupsOf = (half: string): number[] | undefined => {
		if (half.length === 0) return [];
		const groups: number[] = [];
		const parts = half.split(":");
		for (const [index, part] of parts.entries()) {
			if (index === parts.length - 1 && part.includes(".")) {
				const embedded = parseIPv4(part);
				if (!embedded) return undefined;
				groups.push(((embedded[0] ?? 0) << 8) | (embedded[1] ?? 0), ((embedded[2] ?? 0) << 8) | (embedded[3] ?? 0));
				continue;
			}
			if (!/^[0-9a-f]{1,4}$/i.test(part)) return undefined;
			groups.push(Number.parseInt(part, 16));
		}
		return groups;
	};
	const head = groupsOf(halves[0] ?? "");
	const tail = halves.length === 2 ? groupsOf(halves[1] ?? "") : [];
	if (!head || !tail) return undefined;
	// A dotted part may only end the address.
	if (halves.length === 2 && (halves[0] ?? "").includes(".")) return undefined;
	let groups: number[];
	if (halves.length === 2) {
		const missing = 8 - head.length - tail.length;
		if (missing < 1) return undefined;
		groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
	} else groups = head;
	if (groups.length !== 8) return undefined;
	return groups.flatMap((group) => [group >> 8, group & 255]);
}

/**
 * An IPv6 address without its zone (`fe80::1%eth0` is `fe80::1`), as srt drops it from an IP literal entry
 * (`domain-pattern.js` `dropZone`): matching ignores zones. Text without a colon is returned as it is.
 */
export function withoutZone(text: string): string {
	const zone = text.indexOf("%");
	return zone >= 0 && text.includes(":") ? text.slice(0, zone) : text;
}

/** An address's bytes: IPv4 or IPv6, brackets and an IPv6 zone removed. Undefined when it is neither. */
function addressBytes(raw: string): number[] | undefined {
	let text = raw;
	if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
	if (!text.includes(":")) return parseIPv4(text);
	const zone = text.indexOf("%");
	if (zone >= 0 && !/^[A-Za-z0-9._-]+$/.test(text.slice(zone + 1))) return undefined;
	return parseIPv6(withoutZone(text));
}

function inRange(bytes: readonly number[], range: Range): boolean {
	if (bytes.length !== range.bytes.length) return false;
	for (let bit = 0; bit < range.prefix; bit += 8) {
		const index = bit / 8;
		const width = Math.min(8, range.prefix - bit);
		const mask = (0xff << (8 - width)) & 0xff;
		if (((bytes[index] ?? 0) & mask) !== ((range.bytes[index] ?? 0) & mask)) return false;
	}
	return true;
}

const sameBytes = (a: readonly number[], b: readonly number[]): boolean =>
	a.length === b.length && a.every((byte, index) => byte === b[index]);

const IPV4_MAPPED = v6("::ffff:0:0/96", "IPv4-mapped");

/** An address's bytes with an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) as the IPv4 address it maps. */
function unmapped(bytes: readonly number[]): readonly number[] {
	return bytes.length === 16 && inRange(bytes, IPV4_MAPPED) ? bytes.slice(12) : bytes;
}

/**
 * Why `ip` is not an address a host may resolve to, or undefined when it is a public address. The IPv6 forms that
 * carry an IPv4 address (mapped, translated, compatible, NAT64, 6to4, and Teredo) are refused whatever they carry.
 * `extraHostIps` are this host's own interface addresses, refused in any spelling, an IPv4-mapped one matching the
 * IPv4 address it maps. An `ip` that does not parse is refused.
 */
export function isDeniedAddress(ip: string, extraHostIps: readonly string[] = []): string | undefined {
	const bytes = addressBytes(ip);
	if (!bytes) return `${ip} is not an IP address`;
	const ranges = bytes.length === 4 ? IPV4_DENIED : IPV6_DENIED;
	const range = ranges.find((candidate) => inRange(bytes, candidate));
	if (range) return `${ip} is a ${range.what} address`;
	if (extraHostIps.some((own) => sameBytes(unmapped(addressBytes(own) ?? []), bytes)))
		return `${ip} is this host's own address`;
	return undefined;
}
