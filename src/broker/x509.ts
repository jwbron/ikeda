// A minimal X.509 encoder for the broker channel's TLS (docs/plan.md P2c `broker/channel.ts`, G-0.7): a self-signed
// CA name-constrained to `ikeda.internal`, and leaf certificates for `*.ikeda.internal` signed by it. ECDSA P-256 with
// SHA-256, DER built by hand from RFC 5280, signed with node's crypto. Pure: no file or network effects.
//
// The name constraint keeps the CA from vouching for any other name, so the trust ikeda adds to pi's process cannot
// be used for a public host even by someone holding the key (OpenSSL enforces it on the whole chain). A constraint
// covers only the name forms it lists, so the CA also excludes every IPv4 and IPv6 address.
import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	type KeyObject,
	randomBytes,
	sign,
} from "node:crypto";
import { isIP } from "node:net";

/** The reserved domain every broker name lives under. */
export const RESERVED_DOMAIN = "ikeda.internal";

const tlv = (tag: number, content: Buffer): Buffer => {
	const length = content.length;
	let header: number[];
	if (length < 0x80) header = [tag, length];
	else if (length < 0x100) header = [tag, 0x81, length];
	else if (length < 0x10000) header = [tag, 0x82, length >> 8, length & 0xff];
	else header = [tag, 0x83, length >> 16, (length >> 8) & 0xff, length & 0xff];
	return Buffer.concat([Buffer.from(header), content]);
};

const seq = (...items: Buffer[]): Buffer => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]): Buffer => tlv(0x31, Buffer.concat(items));
const octets = (content: Buffer): Buffer => tlv(0x04, content);
const bool = (value: boolean): Buffer => tlv(0x01, Buffer.from([value ? 0xff : 0]));
const utf8 = (text: string): Buffer => tlv(0x0c, Buffer.from(text, "utf8"));
/** A BIT STRING with no unused bits, or `unused` trailing ones. */
const bits = (content: Buffer, unused = 0): Buffer => tlv(0x03, Buffer.concat([Buffer.from([unused]), content]));
/** `[n] EXPLICIT`, constructed. */
const explicit = (n: number, content: Buffer): Buffer => tlv(0xa0 + n, content);

/** A non-negative INTEGER from big-endian bytes. */
const integer = (bytes: Buffer): Buffer => {
	let start = 0;
	while (start < bytes.length - 1 && bytes[start] === 0) start++;
	const trimmed = bytes.subarray(start);
	return tlv(0x02, (trimmed[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed);
};

const oid = (dotted: string): Buffer => {
	const arcs = dotted.split(".").map(Number);
	const [first = 0, second = 0, ...rest] = arcs;
	const out = [first * 40 + second];
	for (const arc of rest) {
		const chunk: number[] = [arc & 0x7f];
		for (let value = Math.floor(arc / 128); value > 0; value = Math.floor(value / 128))
			chunk.unshift((value & 0x7f) | 0x80);
		out.push(...chunk);
	}
	return tlv(0x06, Buffer.from(out));
};

const OID = {
	ecdsaSha256: "1.2.840.10045.4.3.2",
	commonName: "2.5.4.3",
	subjectKeyId: "2.5.29.14",
	keyUsage: "2.5.29.15",
	subjectAltName: "2.5.29.17",
	basicConstraints: "2.5.29.19",
	nameConstraints: "2.5.29.30",
	authorityKeyId: "2.5.29.35",
	extKeyUsage: "2.5.29.37",
	serverAuth: "1.3.6.1.5.5.7.3.1",
};

const pad = (value: number): string => String(value).padStart(2, "0");

/** UTCTime before 2050, GeneralizedTime from then on (RFC 5280 4.1.2.5). */
const time = (date: Date): Buffer => {
	const year = date.getUTCFullYear();
	const rest = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
	return year < 2050 ? tlv(0x17, Buffer.from(`${pad(year % 100)}${rest}`)) : tlv(0x18, Buffer.from(`${year}${rest}`));
};

const name = (cn: string): Buffer => seq(set(seq(oid(OID.commonName), utf8(cn))));

const extension = (id: string, critical: boolean, value: Buffer): Buffer =>
	seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));

/** A dNSName GeneralName, `[2] IMPLICIT IA5String`. */
const dnsName = (host: string): Buffer => tlv(0x82, Buffer.from(host, "ascii"));
/** An iPAddress GeneralName, `[7] IMPLICIT OCTET STRING`: an address in a SAN, an address and mask in a constraint. */
const ipAddress = (bytes: Buffer): Buffer => tlv(0x87, bytes);

/** A SAN entry for a host: an iPAddress for an IPv4 literal, a dNSName otherwise. */
const sanEntry = (host: string): Buffer => {
	if (isIP(host) === 6) throw new Error("ikeda's certificates carry no IPv6 address");
	return isIP(host) === 4 ? ipAddress(Buffer.from(host.split(".").map(Number))) : dnsName(host);
};

const spki = (key: KeyObject): Buffer => key.export({ type: "spki", format: "der" });

/** RFC 5280 key identifier: SHA-1 over the subjectPublicKeyInfo. Any stable value is allowed (4.2.1.2). */
const keyId = (key: KeyObject): Buffer => createHash("sha1").update(spki(key)).digest();

export interface Pem {
	certPem: string;
	keyPem: string;
}

export interface CertOptions {
	now: Date;
	days: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** notBefore is an hour back, for small clock differences. */
const SKEW_MS = 60 * 60 * 1000;

function certificate(tbs: Buffer, signer: KeyObject): Buffer {
	const algorithm = seq(oid(OID.ecdsaSha256));
	const signature = sign("sha256", tbs, { key: signer, dsaEncoding: "der" });
	return seq(tbs, algorithm, bits(signature));
}

const toPem = (der: Buffer): string =>
	`-----BEGIN CERTIFICATE-----\n${(der.toString("base64").match(/.{1,64}/g) ?? []).join("\n")}\n-----END CERTIFICATE-----\n`;

function tbsCertificate(input: {
	issuer: string;
	subject: string;
	subjectKey: KeyObject;
	notBefore: Date;
	notAfter: Date;
	extensions: Buffer[];
}): Buffer {
	return seq(
		explicit(0, integer(Buffer.from([2]))),
		integer(Buffer.concat([Buffer.from([0x40]), randomBytes(15)])),
		seq(oid(OID.ecdsaSha256)),
		name(input.issuer),
		seq(time(input.notBefore), time(input.notAfter)),
		name(input.subject),
		spki(input.subjectKey),
		explicit(3, seq(...input.extensions)),
	);
}

/** The broker CA's basicConstraints: critical, a CA, pathLenConstraint 0. */
export const brokerCaBasicConstraints = (): Buffer =>
	extension(OID.basicConstraints, true, seq(bool(true), integer(Buffer.from([0]))));

/**
 * The broker CA's nameConstraints, critical: permittedSubtrees `[0]` with one dNSName base, `RESERVED_DOMAIN`, and
 * excludedSubtrees `[1]` with every IPv4 address (`0.0.0.0/0`, 8 zero bytes) and every IPv6 address (`::/0`, 32).
 */
export const brokerCaNameConstraints = (): Buffer =>
	extension(
		OID.nameConstraints,
		true,
		seq(
			tlv(0xa0, seq(dnsName(RESERVED_DOMAIN))),
			tlv(0xa1, Buffer.concat([seq(ipAddress(Buffer.alloc(8))), seq(ipAddress(Buffer.alloc(32)))])),
		),
	);

/** One DER element: its tag, where it starts (`offset`), where its content starts, and where it ends. */
interface DerElement {
	tag: number;
	offset: number;
	content: number;
	end: number;
}

/** The DER element at `offset`. Throws past the buffer's end. */
function element(der: Buffer, offset: number): DerElement {
	const tag = der[offset];
	const first = der[offset + 1];
	if (tag === undefined || first === undefined) throw new Error("truncated DER");
	let length = first;
	let content = offset + 2;
	if (first & 0x80) {
		const count = first & 0x7f;
		if (count === 0 || count > 3) throw new Error("unsupported DER length");
		length = 0;
		for (let i = 0; i < count; i++) length = length * 256 + (der[content + i] ?? 0);
		content += count;
	}
	const end = content + length;
	if (end > der.length) throw new Error("truncated DER");
	return { tag, offset, content, end };
}

/** The elements inside a constructed element. */
function children(der: Buffer, parent: DerElement): DerElement[] {
	const out: DerElement[] = [];
	for (let offset = parent.content; offset < parent.end; offset = (out.at(-1) as DerElement).end)
		out.push(element(der, offset));
	return out;
}

/**
 * Each extension of a DER certificate, whole (its OID, critical flag, and value), keyed by its OID's DER in hex.
 * Throws on a certificate that does not parse.
 */
function certificateExtensions(der: Buffer): Map<string, Buffer[]> {
	const [tbs] = children(der, element(der, 0));
	if (!tbs) throw new Error("no tbsCertificate");
	const wrapper = children(der, tbs).find((child) => child.tag === 0xa3);
	const out = new Map<string, Buffer[]>();
	const [list] = wrapper ? children(der, wrapper) : [];
	for (const entry of list ? children(der, list) : []) {
		const [id] = children(der, entry);
		if (!id) throw new Error("an extension without an OID");
		const key = der.subarray(id.offset, id.end).toString("hex");
		out.set(key, [...(out.get(key) ?? []), der.subarray(entry.offset, entry.end)]);
	}
	return out;
}

/**
 * Why a DER CA certificate lacks the broker CA's constraints, or undefined when it carries exactly one of each, byte
 * for byte as `makeBrokerCa` writes them. Throws on a certificate that does not parse.
 */
export function brokerCaConstraintProblem(der: Buffer): string | undefined {
	const extensions = certificateExtensions(der);
	const wanted: Array<[string, string, Buffer]> = [
		["basicConstraints", OID.basicConstraints, brokerCaBasicConstraints()],
		["nameConstraints", OID.nameConstraints, brokerCaNameConstraints()],
	];
	for (const [label, id, expected] of wanted) {
		const found = extensions.get(oid(id).toString("hex")) ?? [];
		if (found.length !== 1 || !found[0]?.equals(expected)) return `the certificate lacks ikeda's ${label}`;
	}
	return undefined;
}

/** A self-signed CA allowed to sign only for `RESERVED_DOMAIN` and its subdomains, and never for an IP address. */
export function makeBrokerCa(options: CertOptions): Pem {
	const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const notBefore = new Date(options.now.getTime() - SKEW_MS);
	const notAfter = new Date(options.now.getTime() + options.days * DAY_MS);
	const tbs = tbsCertificate({
		issuer: "ikeda broker CA",
		subject: "ikeda broker CA",
		subjectKey: publicKey,
		notBefore,
		notAfter,
		extensions: [
			brokerCaBasicConstraints(),
			// keyCertSign (bit 5) and cRLSign (bit 6): 0b00000110, one unused bit.
			extension(OID.keyUsage, true, bits(Buffer.from([0x06]), 1)),
			brokerCaNameConstraints(),
			extension(OID.subjectKeyId, false, octets(keyId(publicKey))),
		],
	});
	return {
		certPem: toPem(certificate(tbs, privateKey)),
		keyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
	};
}

/**
 * A leaf certificate for `hosts` signed by `ca`, with a fresh key that never leaves memory. An IPv4 literal becomes an
 * iPAddress SAN, which the broker CA never vouches for (the tests use one to show it).
 */
export function makeLeaf(ca: Pem, hosts: readonly string[], options: CertOptions & { caNotAfter?: Date }): Pem {
	const caKey = createPrivateKey(ca.keyPem);
	const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const notBefore = new Date(options.now.getTime() - SKEW_MS);
	let notAfter = new Date(options.now.getTime() + options.days * DAY_MS);
	if (options.caNotAfter && options.caNotAfter < notAfter) notAfter = options.caNotAfter;
	const caPublic = createPublicKey(caKey);
	const tbs = tbsCertificate({
		issuer: "ikeda broker CA",
		subject: hosts[0] ?? RESERVED_DOMAIN,
		subjectKey: publicKey,
		notBefore,
		notAfter,
		extensions: [
			extension(OID.basicConstraints, true, seq()),
			// digitalSignature (bit 0): 0b10000000, seven unused bits.
			extension(OID.keyUsage, true, bits(Buffer.from([0x80]), 7)),
			extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
			extension(OID.subjectAltName, false, seq(...hosts.map(sanEntry))),
			extension(OID.authorityKeyId, false, seq(tlv(0x80, keyId(caPublic)))),
		],
	});
	return {
		certPem: toPem(certificate(tbs, caKey)),
		keyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
	};
}
