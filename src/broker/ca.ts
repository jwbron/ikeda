// The broker channel's per-install CA (docs/plan.md P2c `broker/channel.ts`): `<state>/broker-ca/ca.pem` and `ca.key`,
// mode 0600 in a mode 0700 directory. The state directory is on every profile's read list, so the sandbox cannot read
// the key, and the startup canary checks that it cannot. A `broker-ca` that is not a real mode 0700 directory of this
// user's is refused, nothing read through it or written into it, and the channel does not start. A pair is reused only
// when both files are regular files of this user's that no group or other can access, and the certificate is a CA
// carrying exactly the constraints ikeda writes (`x509.ts`), so an older or planted CA is never trusted. A missing,
// unparseable, mismatched, unconstrained, or nearly expired pair, or one in a file like that, is replaced. Two sessions
// starting at once may each write one: the last rename wins on disk, and each session trusts and signs with the pair it
// holds in memory, so neither breaks. File effects are injected.
import { createPrivateKey, createPublicKey, X509Certificate } from "node:crypto";
import { posix } from "node:path";
import { brokerCaConstraintProblem, makeBrokerCa, type Pem } from "./x509.ts";

export const CA_DAYS = 825;
/** A CA closer than this to its end is replaced. */
export const CA_RENEW_MS = 30 * 24 * 60 * 60 * 1000;

/** A file's type, owner, and mode bits, as `lstat` gives them. */
export interface FileFacts {
	file: boolean;
	uid: number;
	mode: number;
}

export interface CaFs {
	/** A file's text, or undefined when it does not exist. */
	read(path: string): string | undefined;
	/** A file's facts without following a symlink, or undefined when it does not exist. */
	lstat(path: string): FileFacts | undefined;
	/** Makes a mode 0700 directory, or throws unless the one there is a real mode 0700 directory of this user's. */
	privateDir(path: string): void;
	/** Writes a file with `mode` atomically (a temp file renamed over the name). */
	writeAtomic(path: string, text: string, mode: number): void;
}

export const caDir = (stateDir: string): string => posix.join(stateDir, "broker-ca");
export const caCertPath = (stateDir: string): string => posix.join(caDir(stateDir), "ca.pem");
export const caKeyPath = (stateDir: string): string => posix.join(caDir(stateDir), "ca.key");

/** Why a stored pair cannot be used, or undefined when it can. */
export function caProblem(pair: Pem, now: Date): string | undefined {
	let cert: X509Certificate;
	try {
		cert = new X509Certificate(pair.certPem);
	} catch {
		return "the certificate does not parse";
	}
	if (!cert.ca) return "the certificate is not a CA";
	const constraints = brokerCaConstraintProblem(cert.raw);
	if (constraints !== undefined) return constraints;
	try {
		const fromKey = createPublicKey(createPrivateKey(pair.keyPem)).export({ type: "spki", format: "der" });
		const fromCert = cert.publicKey.export({ type: "spki", format: "der" });
		if (!fromKey.equals(fromCert)) return "the key does not match the certificate";
	} catch {
		return "the key does not parse";
	}
	if (new Date(cert.validFrom) > now) return "the certificate is not valid yet";
	if (new Date(cert.validTo).getTime() - now.getTime() < CA_RENEW_MS) return "the certificate expires within 30 days";
	return undefined;
}

export interface LoadedCa extends Pem {
	/** When the certificate stops being valid, for the leaves it signs. */
	notAfter: Date;
	/** Why a stored pair was replaced, when it was. */
	replaced?: string;
}

/** Why a stored file cannot be used, or undefined when it is a regular file of `uid`'s with no group or other access. */
export function caFileProblem(label: string, facts: FileFacts, uid: number): string | undefined {
	if (!facts.file) return `the ${label} is not a regular file`;
	if (facts.uid !== uid) return `the ${label} is not this user's`;
	if ((facts.mode & 0o077) !== 0) return `the ${label} is open to group or others`;
	return undefined;
}

/** The stored CA, or a new one written in its place when there is none or it cannot be used. */
export function loadOrCreateCa(stateDir: string, fs: CaFs, now: Date, uid: number): LoadedCa {
	const files: Array<[string, string]> = [
		["CA certificate", caCertPath(stateDir)],
		["CA key", caKeyPath(stateDir)],
	];
	// A directory that is a symlink, another user's, or open to group or others throws here, before any read or write.
	fs.privateDir(caDir(stateDir));
	let replaced: string | undefined;
	for (const [label, path] of files) {
		const facts = fs.lstat(path);
		replaced ??= facts ? caFileProblem(label, facts, uid) : undefined;
	}
	// A file found unusable is not read: it is replaced.
	const certPem = replaced ? undefined : fs.read(caCertPath(stateDir));
	const keyPem = replaced ? undefined : fs.read(caKeyPath(stateDir));
	if (replaced === undefined && certPem !== undefined && keyPem !== undefined) {
		const problem = caProblem({ certPem, keyPem }, now);
		if (problem === undefined) return { certPem, keyPem, notAfter: new Date(new X509Certificate(certPem).validTo) };
		replaced = problem;
	} else if (replaced === undefined && (certPem !== undefined || keyPem !== undefined))
		replaced = "half of the pair is missing";
	const fresh = makeBrokerCa({ now, days: CA_DAYS });
	// The key first: a reader that finds the new certificate finds its key.
	fs.writeAtomic(caKeyPath(stateDir), fresh.keyPem, 0o600);
	fs.writeAtomic(caCertPath(stateDir), fresh.certPem, 0o600);
	return {
		...fresh,
		notAfter: new Date(new X509Certificate(fresh.certPem).validTo),
		...(replaced ? { replaced } : {}),
	};
}
