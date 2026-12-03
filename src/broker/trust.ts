// Adds the broker CA to pi's process trust (docs/plan.md P2c `broker/channel.ts`, G-0.7). srt's upstream leg verifies a
// TLS listener with node's default CA set and gives it no `ca` of its own (srt dist/sandbox/tls-terminate-proxy.js:670),
// so the channel's certificate must chain to a CA in that set. ikeda adds its CA in the running process with
// `tls.setDefaultCACertificates` (node 22.19 and later, pi's own minimum) rather than through NODE_EXTRA_CA_CERTS from
// the launcher, which node reads only at its start and which would miss the first run and every pi started without the
// launcher. The CA is name-constrained to `ikeda.internal` (`x509.ts`), so the added trust covers no other name.
import { X509Certificate } from "node:crypto";
import { getCACertificates, setDefaultCACertificates } from "node:tls";

const fingerprint = (pem: string): string | undefined => {
	try {
		return new X509Certificate(pem).fingerprint256;
	} catch {
		return undefined;
	}
};

export interface TrustStore {
	current(): string[];
	set(certs: string[]): void;
}

export const nodeTrustStore: TrustStore = {
	current: () => getCACertificates("default"),
	set: (certs) => setDefaultCACertificates(certs),
};

/** Adds `certPem` to the default CA set unless it is there. Returns whether it changed the set. */
export function trustCa(certPem: string, store: TrustStore = nodeTrustStore): boolean {
	const wanted = fingerprint(certPem);
	if (wanted === undefined) throw new Error("the broker CA certificate does not parse");
	const current = store.current();
	if (current.some((pem) => fingerprint(pem) === wanted)) return false;
	store.set([...current, certPem]);
	if (!store.current().some((pem) => fingerprint(pem) === wanted))
		throw new Error("the broker CA could not be added to pi's trusted CA set");
	return true;
}
