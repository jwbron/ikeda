// Side check: does srt 0.0.83 honor an undocumented network.resolve (read by
// createResolvedAddressGuard, resolved-address-guard.js:133) without patching node:dns?
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
const SRT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../node_modules/@anthropic-ai/sandbox-runtime/dist");
const { SandboxManager } = await import(`${SRT}/index.js`);
const seen = [];
const broker = http.createServer((req, res) => res.end(`broker ok ${req.method} ${req.url}\n`));
await new Promise((r) => broker.listen(0, "127.0.0.1", r));
const port = broker.address().port;
const resolve = (hostname, options, cb) => {
	seen.push(hostname);
	if (hostname.endsWith(".ikeda.internal")) return cb(null, [{ address: "127.0.0.1", family: 4 }]);
	return cb(Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: "ENOTFOUND" }), []);
};
await SandboxManager.initialize(
	{
		network: { allowedDomains: ["git.ikeda.internal", `127.0.0.1:${port}`], deniedDomains: [], tlsTerminate: {}, filterRequest: async () => ({ action: "allow" }), resolve },
		filesystem: { denyRead: ["~/.ssh", "~/.config/gh"], allowWrite: [], denyWrite: [] },
	},
);
const wrapped = await SandboxManager.wrapWithSandbox(`curl -sS --max-time 10 http://git.ikeda.internal:${port}/health; curl -sS --max-time 10 -o /dev/null -w 'other=%{http_code}\\n' http://git.ikeda.internal:${port + 1}/`);
const out = await new Promise((res) => {
	let o = "";
	const c = spawn(wrapped, { shell: true });
	c.stdout.on("data", (d) => (o += d));
	c.stderr.on("data", (d) => (o += d));
	c.on("exit", () => res(o));
});
console.log(out.trim());
console.log("resolver saw:", seen);
await SandboxManager.reset();
broker.close();
process.exit(0);
