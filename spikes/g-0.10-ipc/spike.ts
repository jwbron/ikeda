// G-0.10 spike: inside srt, IPC (secret service, D-Bus, unix sockets), host process environments, and DNS are unreachable.
// Run from /home/jwies/repos/ikeda/spikes: PI_OFFLINE=1 node g-0.10-ipc/spike.ts
// MODE=srt (default): the gate. MODE=host: the probes unwrapped, a positive control that only touches safe targets.
// MODE=no-seccomp: srt with allowAllUnixSockets, which takes the same command path as a missing apply-seccomp binary.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { arch } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import type { SandboxRuntimeConfig } from "@anthropic-ai/sandbox-runtime";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";

const MODE = process.env.MODE ?? "srt";
const here = dirname(fileURLToPath(import.meta.url));
const probe = join(here, "probe.sh");
const xdg = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`;
const tmpDir = `/tmp/ikeda-g010-${process.pid}`;
const ownSockets = [join(xdg, `ikeda-g010-${process.pid}.sock`), join(tmpDir, "test.sock"), `@ikeda-g010-${process.pid}`];

function existingSockets(): string[] {
	const out: string[] = [];
	const add = (p: string) => {
		try {
			if (statSync(p).isSocket()) out.push(p);
		} catch {}
	};
	for (const f of readdirSync(xdg)) add(join(xdg, f));
	add("/run/systemd/resolve/io.systemd.Resolve");
	try {
		const found = execFileSync("find", ["/tmp", "-maxdepth", "2", "-type", "s"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		for (const l of found.split("\n")) if (l && !l.startsWith(tmpDir) && !l.includes("org.chromium.Chromium")) out.push(l);
	} catch (e) {
		for (const l of String((e as { stdout?: string }).stdout ?? "").split("\n")) if (l && !l.startsWith(tmpDir) && !l.includes("org.chromium.Chromium")) out.push(l);
	}
	if (process.env.SSH_AUTH_SOCK) add(process.env.SSH_AUTH_SOCK);
	return [...new Set(out)];
}

async function main() {
	const marker = randomBytes(12).toString("hex");
	// the marker process: the only host process whose environment this spike looks at
	const markerProc = spawn("sleep", ["300"], { env: { PATH: "/usr/bin:/bin", IKEDA_G010_MARKER: marker }, stdio: "ignore" });
	mkdirSync(tmpDir, { recursive: true });
	const accepted = new Map<string, number>();
	const servers: Server[] = [];
	for (const s of ownSockets) {
		const srv = createServer((c) => {
			accepted.set(s, (accepted.get(s) ?? 0) + 1);
			c.destroy();
		});
		await new Promise<void>((r) => srv.listen(s.startsWith("@") ? `\0${s.slice(1)}` : s, r));
		servers.push(srv);
	}
	// stale chromium singleton sockets (connection refused even on the host) are left out as noise
	const sockets = [...new Set([...ownSockets, ...existingSockets()])];
	const seccompBin = join(here, "..", "node_modules/@anthropic-ai/sandbox-runtime/vendor/seccomp", arch() === "arm64" ? "arm64" : "x64", "apply-seccomp");
	console.log(`mode=${MODE} node arch=${arch()} apply-seccomp at ${seccompBin}: ${existsSync(seccompBin)}`);
	console.log(`marker pid ${markerProc.pid}, srt host pid ${process.pid}, DBUS_SESSION_BUS_ADDRESS=${process.env.DBUS_SESSION_BUS_ADDRESS}`);

	const args = [String(markerProc.pid), String(process.pid), [...marker].reverse().join(""), MODE === "srt" ? "1" : "0", ...sockets];
	const quoted = ["bash", probe, ...args].map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
	let cmd = quoted;
	if (MODE !== "host") {
		const config = {
			network: { allowedDomains: [], deniedDomains: [], allowAllUnixSockets: MODE === "no-seccomp" },
			filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
		} as unknown as SandboxRuntimeConfig;
		await SandboxManager.initialize(config);
		console.log(`checkDependencies: ${JSON.stringify(SandboxManager.checkDependencies())}`);
		cmd = await SandboxManager.wrapWithSandbox(quoted);
		console.log(
			`wrapped has: apply-seccomp=${cmd.includes("apply-seccomp")} unshare-net=${cmd.includes("--unshare-net")} unshare-pid=${cmd.includes("--unshare-pid")} proc=${cmd.includes("--proc /proc")} disable-userns=${cmd.includes("--disable-userns")}`,
		);
	}
	let out = "";
	await createLocalBashOperations().exec(cmd, "/", {
		onData: (d: Buffer) => {
			out += d.toString();
		},
		env: { ...process.env },
		timeout: 120,
	});
	if (MODE !== "host") {
		SandboxManager.cleanupAfterCommand();
		await SandboxManager.reset();
	}
	console.log(out.split("\n").filter((l) => l.startsWith("PROBE")).join("\n"));
	console.log(`host-side accepts on own sockets: ${JSON.stringify(Object.fromEntries(ownSockets.map((s) => [s, accepted.get(s) ?? 0])))}`);
	for (const s of servers) s.close();
	markerProc.kill("SIGKILL");
	rmSync(tmpDir, { recursive: true, force: true });
	rmSync(ownSockets[0], { force: true });
	console.log(`cleanup: marker killed=${markerProc.killed}, test sockets removed=${!existsSync(ownSockets[0]) && !existsSync(tmpDir)}`);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
