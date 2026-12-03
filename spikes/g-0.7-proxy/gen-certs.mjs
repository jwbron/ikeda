// Throwaway test CA and a leaf for upstream.g07.test and git.ikeda.internal (no openssl on this host).
import fs from "node:fs";
import forge from "node-forge";
const dir = process.argv[2];
const keys = () => forge.pki.rsa.generateKeyPair(2048);
const make = (subjectCN, pub, issuerCert, signKey, isCA, sans) => {
	const c = forge.pki.createCertificate();
	c.publicKey = pub;
	c.serialNumber = forge.util.bytesToHex(forge.random.getBytesSync(8)).replace(/^[89a-f]/, "1");
	c.validity.notBefore = new Date(Date.now() - 3600e3);
	c.validity.notAfter = new Date(Date.now() + 2 * 86400e3);
	c.setSubject([{ name: "commonName", value: subjectCN }]);
	c.setIssuer(issuerCert ? issuerCert.subject.attributes : [{ name: "commonName", value: subjectCN }]);
	const ext = [{ name: "basicConstraints", cA: isCA, critical: true }];
	if (isCA) ext.push({ name: "keyUsage", keyCertSign: true, cRLSign: true, critical: true });
	else {
		ext.push({ name: "keyUsage", digitalSignature: true, keyEncipherment: true });
		ext.push({ name: "extKeyUsage", serverAuth: true });
		ext.push({ name: "subjectAltName", altNames: sans.map((value) => ({ type: 2, value })) });
	}
	c.setExtensions(ext);
	c.sign(signKey, forge.md.sha256.create());
	return c;
};
const caK = keys();
const ca = make("g07 test ca", caK.publicKey, null, caK.privateKey, true);
const lfK = keys();
const leaf = make("g07 upstream", lfK.publicKey, ca, caK.privateKey, false, ["upstream.g07.test", "git.ikeda.internal"]);
fs.writeFileSync(`${dir}/ca.pem`, forge.pki.certificateToPem(ca));
fs.writeFileSync(`${dir}/leaf.pem`, forge.pki.certificateToPem(leaf));
fs.writeFileSync(`${dir}/leaf.key`, forge.pki.privateKeyToPem(lfK.privateKey), { mode: 0o600 });
