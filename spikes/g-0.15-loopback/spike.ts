// G-0.15 spike (linux): local binding inside srt, and whether a server from one wrap is reachable from a later wrap.
// Run from /home/jwies/repos/ikeda/spikes: PI_OFFLINE=1 node g-0.15-loopback/spike.ts
// LOCAL_BINDING=1 sets network.allowLocalBinding (F-0.1 says linux ignores it).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as net from "node:net";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";

const here = dirname(fileURLToPath(import.meta.url));
const helper = join(here, "net.mjs");
const LB = process.env.LOCAL_BINDING === "1";
const ops = createLocalBashOperations();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sandboxed(cmd: string, signal?: AbortSignal): Promise<string> {
	const wrapped = await SandboxManager.wrapWithSandbox(cmd);
	let out = "";
	try {
		await ops.exec(wrapped, here, { onData: (d: Buffer) => (out += d.toString()), signal, env: { ...process.env } });
	} catch (e) {
		out += `[exec: ${(e as Error).message}]`;
	} finally {
		SandboxManager.cleanupAfterCommand();
	}
	return out.trim();
}

async function main() {
	const config = {
		network: { allowedDomains: [], deniedDomains: [], ...(LB ? { allowLocalBinding: true } : {}) },
		filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
	} as unknown as SandboxRuntimeConfig;
	await SandboxManager.initialize(config);
	console.log(`allowLocalBinding=${LB}`);
	const port = 40000 + (process.pid % 20000);
	const hostPort = port + 1;

	console.log("A, one wrap binds and connects to itself:");
	console.log(`  ${await sandboxed(`node ${helper} self 127.0.0.1; node ${helper} self ::1; python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));s.listen();c=socket.create_connection(s.getsockname());a,_=s.accept();c.send(b"hi");print("python self:",a.recv(2))'`)}`.replace(/\n/g, "\n  "));

	console.log("B, a server in wrap 1 (kept running) and a client in a later wrap 2:");
	const serverOut = sandboxed(`echo netns $(readlink /proc/self/ns/net); node ${helper} serve ${port} 6`);
	await sleep(1500);
	console.log(`  wrap 2: ${(await sandboxed(`echo netns $(readlink /proc/self/ns/net); node ${helper} connect ${port}`)).replace(/\n/g, " | ")}`);
	console.log(`  host:   ${await hostConnect(port)}`);
	console.log(`  wrap 1 output: ${(await serverOut).replace(/\n/g, " | ")}`);

	console.log("C, a host listener on 127.0.0.1 is unreachable from a wrap:");
	const hostSrv = net.createServer((c) => c.end("pong\n"));
	await new Promise<void>((r) => hostSrv.listen(hostPort, "127.0.0.1", r));
	console.log(`  host control: ${await hostConnect(hostPort)}`);
	console.log(`  wrap: ${await sandboxed(`node ${helper} connect ${hostPort}`)}`);
	hostSrv.close();

	console.log("D, fallback: server and client in one wrap:");
	console.log(`  ${await sandboxed(`node ${helper} serve ${port} 3 & sleep 0.5; node ${helper} connect ${port}; node ${helper} connect ${port}; wait`)}`.replace(/\n/g, "\n  "));

	await SandboxManager.reset();
}

function hostConnect(p: number): Promise<string> {
	return new Promise((r) => {
		const c = net.connect(p, "127.0.0.1");
		let got = "";
		c.on("data", (d) => (got += d));
		c.on("end", () => r(`reached, got ${JSON.stringify(got.trim())}`));
		c.on("error", (e: NodeJS.ErrnoException) => r(`failed ${e.code}`));
	});
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
