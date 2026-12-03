// The broker channel's pure parts (docs/plan.md P2c `broker/channel.ts`): the CA and leaf certificates, the per-install
// CA store, the trust step, the channel's routing and token check, and the resolve seam and decider srt is given.
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	CA_DAYS,
	type CaFs,
	caCertPath,
	caDir,
	caFileProblem,
	caKeyPath,
	caProblem,
	loadOrCreateCa,
} from "../../src/broker/ca.ts";
import { bearerToken, brokerHost, hostOf, route, sameToken } from "../../src/broker/channel.ts";
import { type TrustStore, trustCa } from "../../src/broker/trust.ts";
import { makeBrokerCa, makeLeaf } from "../../src/broker/x509.ts";
import {
	BrokerAccess,
	brokerDomains,
	brokerResolve,
	decideRequest,
	isLoopbackAddress,
	type Lookup,
	type LookupAddress,
} from "../../src/sandbox/network.ts";
import { startDomains } from "../../src/sandbox/srt.ts";

const conformance = { tags: ["conformance"] };
const now = new Date("2026-12-03T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const UID = 501;
/** CAs made by openssl, valid for 100 years: one without name constraints, one with ikeda's DNS constraint only. */
const fixture = (name: string): string => readFileSync(join(import.meta.dirname, "../fixtures/broker", name), "utf8");

interface MemoryFile {
	text: string;
	mode: number;
	uid?: number;
	symlink?: boolean;
}

interface MemoryDir {
	mode: number;
	uid?: number;
	symlink?: boolean;
}

function memoryFs(): CaFs & { files: Map<string, MemoryFile>; dirs: Map<string, MemoryDir> } {
	const files = new Map<string, MemoryFile>();
	const dirs = new Map<string, MemoryDir>();
	return {
		files,
		dirs,
		read: (path) => files.get(path)?.text,
		lstat: (path) => {
			const file = files.get(path);
			return file && { file: !file.symlink, uid: file.uid ?? UID, mode: file.symlink ? 0o777 : file.mode };
		},
		privateDir: (path) => {
			const dir = dirs.get(path);
			if (!dir) dirs.set(path, { mode: 0o700 });
			else if (dir.symlink || (dir.uid ?? UID) !== UID || dir.mode !== 0o700)
				throw new Error(`${path} is not a mode 0700 directory of this user's, so it was not used`);
		},
		writeAtomic: (path, text, mode) => files.set(path, { text, mode }),
	};
}

describe("broker certificates", () => {
	const ca = makeBrokerCa({ now, days: 30 });
	const caCert = new X509Certificate(ca.certPem);

	it("make a self-signed CA", () => {
		expect(caCert.ca).toBe(true);
		expect(caCert.verify(caCert.publicKey)).toBe(true);
		expect(caCert.subject).toBe("CN=ikeda broker CA");
		expect(new Date(caCert.validTo).getTime()).toBe(Math.floor((now.getTime() + 30 * DAY) / 1000) * 1000);
	});

	it("constrain the CA to ikeda.internal and exclude every IP address", conformance, () => {
		// node shows no parsed name constraints, so the DER carries the extension's OID, the permitted name, and the
		// excluded subtrees: [1] with an iPAddress of 8 zero bytes (0.0.0.0/0) and one of 32 (::/0).
		const der = caCert.raw;
		expect(der.includes(Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x1e]))).toBe(true);
		expect(der.includes(Buffer.from("ikeda.internal"))).toBe(true);
		const v4 = Buffer.concat([Buffer.from([0x30, 0x0a, 0x87, 0x08]), Buffer.alloc(8)]);
		const v6 = Buffer.concat([Buffer.from([0x30, 0x22, 0x87, 0x20]), Buffer.alloc(32)]);
		expect(der.includes(Buffer.concat([Buffer.from([0xa1, 0x30]), v4, v6]))).toBe(true);
	});

	it("put an IPv4 literal in a leaf as an iPAddress SAN", () => {
		const leaf = new X509Certificate(makeLeaf(ca, ["channel.ikeda.internal", "127.0.0.1"], { now, days: 1 }).certPem);
		expect(leaf.subjectAltName).toBe("DNS:channel.ikeda.internal, IP Address:127.0.0.1");
	});

	it("sign a leaf for *.ikeda.internal that the CA issued", () => {
		const leaf = new X509Certificate(makeLeaf(ca, ["*.ikeda.internal"], { now, days: 10 }).certPem);
		expect(leaf.ca).toBe(false);
		expect(leaf.subjectAltName).toBe("DNS:*.ikeda.internal");
		expect(leaf.checkIssued(caCert)).toBe(true);
		expect(leaf.verify(caCert.publicKey)).toBe(true);
		expect(leaf.checkHost("channel.ikeda.internal")).toBe("*.ikeda.internal");
		expect(leaf.checkHost("example.com")).toBeUndefined();
	});

	it("end a leaf no later than its CA", () => {
		const caNotAfter = new Date(now.getTime() + 5 * DAY);
		const leaf = new X509Certificate(makeLeaf(ca, ["*.ikeda.internal"], { now, days: 30, caNotAfter }).certPem);
		expect(new Date(leaf.validTo).getTime()).toBe(caNotAfter.getTime());
	});
});

describe("the per-install broker CA", () => {
	it("is created under the state directory, the key mode 0600 in a mode 0700 directory", () => {
		const fs = memoryFs();
		const ca = loadOrCreateCa("/state", fs, now, UID);
		expect(fs.files.get(caKeyPath("/state"))).toEqual({ text: ca.keyPem, mode: 0o600 });
		expect(fs.files.get(caCertPath("/state"))).toEqual({ text: ca.certPem, mode: 0o600 });
		expect(fs.dirs.get("/state/broker-ca")).toEqual({ mode: 0o700 });
		expect(ca.replaced).toBeUndefined();
		expect(ca.notAfter.getTime()).toBe(Math.floor((now.getTime() + CA_DAYS * DAY) / 1000) * 1000);
	});

	it("is reused once made", () => {
		const fs = memoryFs();
		const first = loadOrCreateCa("/state", fs, now, UID);
		const second = loadOrCreateCa("/state", fs, new Date(now.getTime() + DAY), UID);
		expect(second.certPem).toBe(first.certPem);
		expect(second.keyPem).toBe(first.keyPem);
	});

	it("is replaced when the key does not match, half is missing, or it nears its end", () => {
		const other = makeBrokerCa({ now, days: 30 });
		const fs = memoryFs();
		const first = loadOrCreateCa("/state", fs, now, UID);
		fs.files.set(caKeyPath("/state"), { text: other.keyPem, mode: 0o600 });
		const mismatched = loadOrCreateCa("/state", fs, now, UID);
		expect(mismatched.replaced).toBe("the key does not match the certificate");
		expect(mismatched.certPem).not.toBe(first.certPem);
		fs.files.delete(caKeyPath("/state"));
		expect(loadOrCreateCa("/state", fs, now, UID).replaced).toBe("half of the pair is missing");
		const late = new Date(now.getTime() + (CA_DAYS - 10) * DAY);
		expect(loadOrCreateCa("/state", fs, late, UID).replaced).toBe("the certificate expires within 30 days");
	});

	it("is replaced, unread, when a file is a symlink, another user's, or open to group or others", conformance, () => {
		const cases: Array<[string, Partial<MemoryFile>, string]> = [
			[caKeyPath("/state"), { mode: 0o640 }, "the CA key is open to group or others"],
			[caKeyPath("/state"), { mode: 0o604 }, "the CA key is open to group or others"],
			[caKeyPath("/state"), { uid: UID + 1 }, "the CA key is not this user's"],
			[caKeyPath("/state"), { symlink: true }, "the CA key is not a regular file"],
			[caCertPath("/state"), { mode: 0o644 }, "the CA certificate is open to group or others"],
			[caCertPath("/state"), { symlink: true }, "the CA certificate is not a regular file"],
		];
		for (const [path, change, reason] of cases) {
			const fs = memoryFs();
			const first = loadOrCreateCa("/state", fs, now, UID);
			const stored = fs.files.get(path);
			if (!stored) throw new Error(`no ${path}`);
			fs.files.set(path, { ...stored, ...change });
			const reads: string[] = [];
			const read = fs.read;
			const tracked: CaFs = {
				...fs,
				read: (p) => {
					reads.push(p);
					return read(p);
				},
			};
			const second = loadOrCreateCa("/state", tracked, now, UID);
			expect(second.replaced, reason).toBe(reason);
			expect(second.keyPem).not.toBe(first.keyPem);
			expect(reads).toEqual([]);
			expect(fs.files.get(caKeyPath("/state"))).toEqual({ text: second.keyPem, mode: 0o600 });
		}
		expect(caFileProblem("CA key", { file: true, uid: UID, mode: 0o400 }, UID)).toBeUndefined();
	});

	it(
		"is refused, unread and unwritten, when its directory is a symlink, another user's, or open to others",
		conformance,
		() => {
			for (const dir of [
				{ mode: 0o700, symlink: true },
				{ mode: 0o770 },
				{ mode: 0o707 },
				{ mode: 0o700, uid: UID + 1 },
			]) {
				const fs = memoryFs();
				const first = loadOrCreateCa("/state", fs, now, UID);
				fs.dirs.set(caDir("/state"), dir);
				const touched: string[] = [];
				const tracked: CaFs = {
					...fs,
					read: (path) => {
						touched.push(`read ${path}`);
						return fs.read(path);
					},
					lstat: (path) => {
						touched.push(`lstat ${path}`);
						return fs.lstat(path);
					},
					writeAtomic: (path, text, mode) => {
						touched.push(`write ${path}`);
						fs.writeAtomic(path, text, mode);
					},
				};
				expect(() => loadOrCreateCa("/state", tracked, now, UID), JSON.stringify(dir)).toThrow(
					/broker-ca is not a mode 0700 directory of this user's/,
				);
				expect(touched, JSON.stringify(dir)).toEqual([]);
				expect(fs.files.get(caKeyPath("/state"))?.text).toBe(first.keyPem);
			}
		},
	);

	it("is replaced when the stored certificate lacks ikeda's constraints", conformance, () => {
		const ours = makeBrokerCa({ now, days: 60 });
		// A CA with no name constraints, and an ikeda CA from before the IP exclusion: both CAs that parse.
		expect(caProblem({ certPem: fixture("unconstrained-ca.pem"), keyPem: ours.keyPem }, now)).toBe(
			"the certificate lacks ikeda's nameConstraints",
		);
		expect(caProblem({ certPem: fixture("dns-only-ca.pem"), keyPem: ours.keyPem }, now)).toBe(
			"the certificate lacks ikeda's nameConstraints",
		);
		const fs = memoryFs();
		fs.files.set(caCertPath("/state"), { text: fixture("unconstrained-ca.pem"), mode: 0o600 });
		fs.files.set(caKeyPath("/state"), { text: ours.keyPem, mode: 0o600 });
		const loaded = loadOrCreateCa("/state", fs, now, UID);
		expect(loaded.replaced).toBe("the certificate lacks ikeda's nameConstraints");
		expect(caProblem(loaded, now)).toBeUndefined();
	});

	it("finds a certificate that does not parse or is not a CA unusable", () => {
		const ca = makeBrokerCa({ now, days: 60 });
		expect(caProblem({ certPem: "junk", keyPem: ca.keyPem }, now)).toBe("the certificate does not parse");
		const leaf = makeLeaf(ca, ["*.ikeda.internal"], { now, days: 60 });
		expect(caProblem(leaf, now)).toBe("the certificate is not a CA");
		expect(caProblem(ca, new Date(now.getTime() - 2 * DAY))).toBe("the certificate is not valid yet");
		expect(caProblem(ca, now)).toBeUndefined();
	});
});

describe("trusting the broker CA in pi's process", () => {
	const store = (initial: string[]): TrustStore & { sets: number } => {
		let certs = [...initial];
		const s = {
			sets: 0,
			current: () => [...certs],
			set: (next: string[]) => {
				s.sets++;
				certs = [...next];
			},
		};
		return s;
	};

	it("adds the CA once and keeps the rest of the set", () => {
		const existing = makeBrokerCa({ now, days: 30 }).certPem;
		const ca = makeBrokerCa({ now, days: 30 }).certPem;
		const s = store([existing]);
		expect(trustCa(ca, s)).toBe(true);
		expect(s.current()).toEqual([existing, ca]);
		expect(trustCa(ca, s)).toBe(false);
		expect(s.sets).toBe(1);
	});

	it("throws when the set did not take the CA", () => {
		const ca = makeBrokerCa({ now, days: 30 }).certPem;
		expect(() => trustCa(ca, { current: () => [], set: () => undefined })).toThrow(/could not be added/);
		expect(() => trustCa("junk", { current: () => [], set: () => undefined })).toThrow(/does not parse/);
	});
});

describe("the channel's routing", () => {
	const token = "a".repeat(64);
	const hosts = new Set([brokerHost("channel")]);
	const req = (over: Partial<Parameters<typeof route>[0]> = {}) =>
		route(
			{
				method: "GET",
				path: "/health",
				host: "channel.ikeda.internal",
				authorization: `Bearer ${token}`,
				...over,
			},
			{ token, hosts },
		);

	it("answers /health with this session's token", () => {
		expect(req()).toEqual({ status: 200, body: "ok\n" });
		expect(req({ method: "HEAD" }).status).toBe(200);
		expect(req({ path: "/health?x=1" }).status).toBe(200);
	});

	it("refuses a wrong token, a missing one, and another scheme with 403", conformance, () => {
		expect(req({ authorization: `Bearer ${"b".repeat(64)}` })).toMatchObject({ status: 403, reason: "wrong token" });
		expect(req({ authorization: `Bearer ${token.slice(1)}` }).status).toBe(403);
		expect(req({ authorization: undefined }).status).toBe(403);
		expect(req({ authorization: `Basic ${token}` }).status).toBe(403);
		expect(req({ authorization: `Bearer ${token} extra` }).status).toBe(403);
	});

	it("refuses a name that is not the channel's before looking at the token", conformance, () => {
		expect(req({ host: "tree.ikeda.internal" })).toMatchObject({ status: 421, reason: "unknown name" });
		expect(req({ host: undefined }).status).toBe(421);
		expect(req({ host: "127.0.0.1" }).status).toBe(421);
	});

	it("serves nothing but /health in P2c", () => {
		expect(req({ path: "/" })).toMatchObject({ status: 404, reason: "not found" });
		expect(req({ method: "POST" }).status).toBe(404);
		expect(req({ path: "/health/../x" }).status).toBe(404);
	});

	it("parses tokens and hosts strictly", () => {
		expect(bearerToken("Bearer abc")).toBe("abc");
		expect(bearerToken("bearer abc")).toBeUndefined();
		expect(bearerToken(undefined)).toBeUndefined();
		expect(sameToken("abc", "abc")).toBe(true);
		expect(sameToken("abd", "abc")).toBe(false);
		expect(sameToken(undefined, "abc")).toBe(false);
		expect(hostOf("Channel.IKEDA.internal:4443")).toBe("channel.ikeda.internal");
		expect(hostOf("bad host")).toBeUndefined();
	});
});

describe("srt's resolve seam and decider for the channel", () => {
	const calls: string[] = [];
	const lookup: Lookup = (hostname, _options, callback) => {
		calls.push(hostname);
		callback(null, [{ address: "93.184.215.14", family: 4 }]);
	};
	const access = new BrokerAccess(["channel.ikeda.internal"], 4443);
	const resolve = brokerResolve(() => access.hosts(), lookup);
	const answer = (hostname: string, all = true) =>
		new Promise<{ error: NodeJS.ErrnoException | null; address: string | LookupAddress[] }>((done) =>
			resolve(hostname, { all }, (error, address) => done({ error, address })),
		);

	it("maps the channel's names to host loopback without asking the host resolver", conformance, async () => {
		calls.length = 0;
		expect(await answer("channel.ikeda.internal")).toEqual({
			error: null,
			address: [{ address: "127.0.0.1", family: 4 }],
		});
		expect(await answer("CHANNEL.ikeda.internal.", false)).toEqual({ error: null, address: "127.0.0.1" });
		expect(calls).toEqual([]);
	});

	it("resolves no other name under ikeda.internal, and never asks the host resolver for one", conformance, async () => {
		calls.length = 0;
		for (const name of ["tree.ikeda.internal", "ikeda.internal", "x.channel.ikeda.internal"]) {
			const { error } = await answer(name);
			expect(error?.code, name).toBe("ENOTFOUND");
		}
		expect(calls).toEqual([]);
	});

	it("passes every other name to the host resolver", async () => {
		calls.length = 0;
		expect(await answer("example.com")).toEqual({ error: null, address: [{ address: "93.184.215.14", family: 4 }] });
		expect(calls).toEqual(["example.com"]);
	});

	it("refuses any other name the host resolver answers with a loopback address", conformance, async () => {
		const answers: LookupAddress[][] = [
			[{ address: "127.0.0.1", family: 4 }],
			[{ address: "127.0.0.2", family: 4 }],
			[{ address: "::1", family: 6 }],
			[{ address: "0:0:0:0:0:0:0:1", family: 6 }],
			[{ address: "::ffff:127.0.0.1", family: 6 }],
			[{ address: "::ffff:7f00:1", family: 6 }],
			[
				{ address: "93.184.215.14", family: 4 },
				{ address: "127.0.0.1", family: 4 },
			],
			[
				{ address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 },
				{ address: "::1", family: 6 },
			],
		];
		for (const addresses of answers) {
			// Each answer lists its loopback address last, the one a single-address lookup gives.
			const last = addresses.at(-1);
			if (!last) throw new Error("no address");
			const planted: Lookup = (_hostname, options, callback) => {
				if (options.all) callback(null, addresses);
				else callback(null, last.address, last.family);
			};
			const resolvePlanted = brokerResolve(() => access.hosts(), planted);
			for (const all of [true, false]) {
				const result = await new Promise<{ error: NodeJS.ErrnoException | null; address: string | LookupAddress[] }>(
					(done) => resolvePlanted("evil.example", { all }, (error, address) => done({ error, address })),
				);
				const label = `${JSON.stringify(addresses)} all=${all}`;
				expect(result.error?.code, label).toBe("ENOTFOUND");
				expect(result.address, label).toEqual(all ? [] : "");
			}
			// The channel's own name still resolves to host loopback.
			const channel = await new Promise<string | LookupAddress[]>((done) =>
				resolvePlanted("channel.ikeda.internal", { all: false }, (_error, address) => done(address)),
			);
			expect(channel).toBe("127.0.0.1");
		}
	});

	it("passes the host resolver's errors through", async () => {
		const failing: Lookup = (hostname, _options, callback) => {
			const error: NodeJS.ErrnoException = new Error(`getaddrinfo EAI_AGAIN ${hostname}`);
			error.code = "EAI_AGAIN";
			callback(error, []);
		};
		const error = await new Promise<NodeJS.ErrnoException | null>((done) =>
			brokerResolve(() => [], failing)("example.com", { all: true }, (e) => done(e)),
		);
		expect(error?.code).toBe("EAI_AGAIN");
	});

	it("finds loopback addresses in every spelling and nothing else", () => {
		for (const address of ["127.0.0.1", "127.255.255.254", "::1", "[::1]", "::ffff:127.0.0.1", "::ffff:7fff:ffff"])
			expect(isLoopbackAddress(address), address).toBe(true);
		for (const address of ["93.184.215.14", "128.0.0.1", "::", "::2", "::ffff:8000:1", "0.0.0.0", "not an address"])
			expect(isLoopbackAddress(address), address).toBe(false);
	});

	it("lets the channel's requests through the decider whatever their method", () => {
		const listeners = brokerDomains(["channel.ikeda.internal"], 4443);
		expect(decideRequest("POST", "https://channel.ikeda.internal:4443/health", listeners)).toEqual({ action: "allow" });
		expect(decideRequest("POST", "https://Channel.IKEDA.internal:4443/health", listeners)).toEqual({ action: "allow" });
		expect(decideRequest("POST", "https://registry.npmjs.org/x", listeners).action).toBe("deny");
		expect(decideRequest("GET", "https://registry.npmjs.org/x", listeners).action).toBe("allow");
		expect(decideRequest("POST", "https://tree.ikeda.internal:4443/", listeners).action).toBe("deny");
	});

	it("refuses a channel name on any other port or over plain http, whatever the method", conformance, () => {
		const listeners = brokerDomains(["channel.ikeda.internal"], 4443);
		expect(decideRequest("GET", "https://channel.ikeda.internal:4443/health", listeners)).toEqual({ action: "allow" });
		for (const url of [
			"http://channel.ikeda.internal:4443/health",
			"https://channel.ikeda.internal:9999/health",
			"https://channel.ikeda.internal/health",
			"http://channel.ikeda.internal/health",
			"https://channel.ikeda.internal.:4443/health",
		])
			for (const method of ["GET", "POST"]) {
				const decision = decideRequest(method, url, listeners);
				expect(decision.action, `${method} ${url}`).toBe("deny");
				expect(decision.reason, `${method} ${url}`).toMatch(/not a live broker listener/);
			}
	});

	it("refuses every IP literal, the channel's loopback port included", conformance, () => {
		const listeners = [...brokerDomains(["channel.ikeda.internal"], 4443), "127.0.0.1:4443"];
		for (const url of [
			"https://127.0.0.1:4443/health",
			"http://127.0.0.1:4443/health",
			"https://[::1]:4443/health",
			"https://[::ffff:127.0.0.1]:4443/health",
			"http://2130706433:4443/health",
			"https://93.184.215.14/",
		])
			for (const method of ["GET", "HEAD", "POST"]) {
				const decision = decideRequest(method, url, listeners);
				expect(decision.action, `${method} ${url}`).toBe("deny");
				expect(decision.reason, `${method} ${url}`).toMatch(/IP addresses are not reachable/);
			}
	});

	it("refuses the channel by name and stops resolving it once revoked", conformance, async () => {
		const revoked = new BrokerAccess(["channel.ikeda.internal"], 4443);
		const lookupRevoked = brokerResolve(() => revoked.hosts(), lookup);
		const url = "https://channel.ikeda.internal:4443/health";
		expect(decideRequest("GET", url, revoked.listeners())).toEqual({ action: "allow" });
		revoked.revoke();
		expect(revoked.listeners()).toEqual([]);
		for (const method of ["GET", "POST"]) expect(decideRequest(method, url, revoked.listeners()).action).toBe("deny");
		calls.length = 0;
		const error = await new Promise<NodeJS.ErrnoException | null>((done) =>
			lookupRevoked("channel.ikeda.internal", { all: true }, (e) => done(e)),
		);
		expect(error?.code).toBe("ENOTFOUND");
		expect(calls).toEqual([]);
	});

	it("starts srt with the channel's names and its loopback port allowed", () => {
		expect(
			startDomains({
				allowedDomains: ["registry.npmjs.org"],
				deniedDomains: [],
				brokers: { hosts: ["channel.ikeda.internal"], port: 4443 },
			}),
		).toEqual(["registry.npmjs.org", "channel.ikeda.internal:4443", "127.0.0.1:4443"]);
		expect(startDomains({ allowedDomains: ["a.example"], deniedDomains: [] })).toEqual(["a.example"]);
	});
});
