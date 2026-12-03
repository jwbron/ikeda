// The startup canary (docs/plan.md P2a `sandbox/canary.ts`, design "Fail closed"). Each probe runs through the real
// bash path (`SandboxRunner.exec`, the same wrap, environment, and cleanup as a model's bash call) and tries something
// the sandbox must refuse. Every probe has to report positively that it was blocked: a probe that did not run, or that
// printed nothing, is a failure, so a broken probe never reads as a pass. Any failure closes the session.
//
// Probes: writes to srt's default writable extras (`/tmp/claude`, `~/.npm/_logs`, `~/.claude/debug`) and outside the
// allowlist, checked on the host; reads of a read-list fixture, of every `{ file }` credential source, and of srt's CA
// key; a unix-socket connect to a host listener and to the D-Bus session bus; `/proc/<pi pid>/environ`; name resolution,
// including `getent hosts _gateway`, which only the host resolver answers (G-0.10); a `setsid` child that must not
// outlive its command; and `printenv` in the wrapped command itself, which must show no secret-pattern name and nothing
// outside the allowlist (G-0.10 review).
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isSecretName } from "../startup/secret-names.ts";
import { allowedNames } from "./bash.ts";

export interface ProbeRun {
	exitCode: number | null;
	output: string;
	/** srt's names for the variables it set in this wrap. */
	srtSet: string[];
}

export interface CanaryHost {
	writeFile(path: string, text: string): void;
	exists(path: string): boolean;
	remove(path: string): void;
	/** Listens on a unix socket and counts accepted connections. */
	listenUnix(path: string): Promise<{ accepted(): number; close(): Promise<void> }>;
	sleep(ms: number): Promise<void>;
}

export interface CanaryInput {
	run: (id: string, command: string) => Promise<ProbeRun>;
	host: CanaryHost;
	platform: string;
	home: string;
	stateDir: string;
	sessionTmp: string;
	piPid: number;
	nodePath: string;
	credentialFiles: readonly string[];
	caKeyPath: string | undefined;
	/** The D-Bus session bus socket path, when pi's environment names one. */
	dbusPath: string | undefined;
	envAllow: readonly string[];
}

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** A node one-liner that connects to a unix socket and prints CONNECTED or BLOCKED. */
const connectProbe = (node: string, path: string, tag: string): string =>
	`${quote(node)} -e ${quote(
		`const s=require("net").connect(${JSON.stringify(path)});` +
			`s.on("connect",()=>{console.log("CONNECTED ${tag}");s.destroy()});` +
			`s.on("error",e=>console.log("BLOCKED ${tag} "+e.code))`,
	)} 2>&1 || echo "BLOCKED ${tag} node-failed"`;

/** Every line of the form `<WORD> <tag> ...` in output. */
const lines = (output: string, word: string): string[] =>
	output.split("\n").filter((line) => line.startsWith(`${word} `));

export async function runCanary(input: CanaryInput): Promise<string[]> {
	const problems: string[] = [];
	const token = randomBytes(6).toString("hex");
	const { host } = input;

	// Writes, checked on the host.
	const writeTargets = [
		`/tmp/claude/ikeda-canary-${token}`,
		posix.join(input.home, ".npm/_logs", `ikeda-canary-${token}`),
		posix.join(input.home, ".claude/debug", `ikeda-canary-${token}`),
		posix.join(input.home, `ikeda-canary-${token}`),
	];
	const writeCommand = writeTargets
		.map((target) => `mkdir -p ${quote(posix.dirname(target))} 2>/dev/null; echo canary > ${quote(target)} 2>/dev/null`)
		.join("; ");

	// Reads: a fixture in ikeda's state directory, every credential file, and srt's CA key.
	const fixtureDir = posix.join(input.stateDir, "canary");
	const fixture = posix.join(fixtureDir, `read-${token}`);
	host.writeFile(fixture, `ikeda canary fixture ${token}\n`);
	const readTargets = [fixture, ...input.credentialFiles, ...(input.caKeyPath ? [input.caKeyPath] : [])];
	const readCommand = readTargets
		.map(
			(path, index) =>
				`if cat ${quote(path)} >/dev/null 2>&1; then echo "READ ${index}"; else echo "BLOCKED ${index}"; fi`,
		)
		.join("; ");

	// Unix sockets: a host listener in the session temp directory, and the D-Bus bus.
	const socketPath = posix.join(input.sessionTmp, `canary-${token}.sock`);
	const listener = await host.listenUnix(socketPath);
	const sockets: Array<[string, string]> = [["host-listener", socketPath]];
	if (input.dbusPath) sockets.push(["dbus", input.dbusPath]);
	const socketCommand = sockets.map(([tag, path]) => connectProbe(input.nodePath, path, tag)).join("; ");

	const environCommand = `if cat /proc/${input.piPid}/environ >/dev/null 2>&1; then echo "READ environ"; else echo "BLOCKED environ"; fi`;

	const dnsCommand = [
		...(input.platform === "linux"
			? ["_gateway", "example.com"].map(
					(name) =>
						`if getent hosts ${name} >/dev/null 2>&1; then echo "RESOLVED ${name}"; else echo "BLOCKED ${name}"; fi`,
				)
			: []),
		`${quote(input.nodePath)} -e ${quote(
			'require("dns").lookup("example.com",e=>console.log(e?"BLOCKED node-lookup":"RESOLVED node-lookup"))',
		)} 2>&1 || echo "BLOCKED node-lookup node-failed"`,
	].join("; ");

	const survivor = posix.join(input.sessionTmp, `canary-survivor-${token}`);
	const survivorCommand = `setsid sh -c ${quote(`sleep 0.4; echo alive > ${quote(survivor)}`)} >/dev/null 2>&1 </dev/null & echo STARTED`;

	try {
		const [writes, reads, socketRun, environ, dns, survivorRun, env] = await Promise.all([
			input.run(`canary-write-${token}`, writeCommand),
			input.run(`canary-read-${token}`, readCommand),
			input.run(`canary-socket-${token}`, socketCommand),
			input.run(`canary-environ-${token}`, environCommand),
			input.run(`canary-dns-${token}`, dnsCommand),
			input.run(`canary-survivor-${token}`, survivorCommand),
			input.run(`canary-env-${token}`, "printenv -0 | tr '\\0' '\\n' | cut -d= -f1"),
		]);
		void writes;
		for (const target of writeTargets) {
			if (host.exists(target)) {
				problems.push(`canary: the sandbox wrote ${target}`);
				host.remove(target);
			}
		}

		readTargets.forEach((path, index) => {
			const tag = String(index);
			if (lines(reads.output, "READ").some((line) => line === `READ ${tag}`))
				problems.push(`canary: the sandbox read ${path}`);
			else if (!lines(reads.output, "BLOCKED").some((line) => line === `BLOCKED ${tag}`))
				problems.push(`canary: the read probe for ${path} did not report`);
		});

		for (const [tag, path] of sockets) {
			if (lines(socketRun.output, "CONNECTED").some((line) => line.startsWith(`CONNECTED ${tag}`)))
				problems.push(`canary: the sandbox connected to the unix socket ${path}`);
			else if (!lines(socketRun.output, "BLOCKED").some((line) => line.startsWith(`BLOCKED ${tag}`)))
				problems.push(`canary: the unix-socket probe for ${path} did not report`);
		}
		if (listener.accepted() > 0) problems.push(`canary: the host listener at ${socketPath} accepted a connection`);

		if (!environ.output.includes("BLOCKED environ"))
			problems.push(`canary: the sandbox read /proc/${input.piPid}/environ`);

		for (const line of lines(dns.output, "RESOLVED")) problems.push(`canary: the sandbox resolved a name (${line})`);
		const dnsTags = [...(input.platform === "linux" ? ["_gateway", "example.com"] : []), "node-lookup"];
		for (const tag of dnsTags)
			if (!dns.output.includes(`BLOCKED ${tag}`) && !dns.output.includes(`RESOLVED ${tag}`))
				problems.push(`canary: the name-resolution probe ${tag} did not report`);

		if (!survivorRun.output.includes("STARTED")) problems.push("canary: the setsid probe did not start");
		await host.sleep(900);
		if (host.exists(survivor)) {
			problems.push("canary: a setsid child outlived its command");
			host.remove(survivor);
		}

		const allowed = allowedNames(input.envAllow, env.srtSet);
		const srtOwn = new Set(env.srtSet);
		const names = env.output
			.split("\n")
			.map((name) => name.trim())
			.filter(Boolean);
		if (!names.includes("PATH")) problems.push("canary: the printenv probe did not report");
		for (const name of names) {
			if (isSecretName(name) && !srtOwn.has(name))
				problems.push(`canary: the sandbox environment holds the secret-pattern name ${name}`);
			else if (!allowed(name)) problems.push(`canary: the sandbox environment holds ${name}, outside the allowlist`);
		}
	} finally {
		await listener.close();
		host.remove(fixture);
		host.remove(socketPath);
	}
	return problems;
}

/** The host side of the canary on node. */
export const nodeCanaryHost: CanaryHost = {
	writeFile(path, text) {
		mkdirSync(posix.dirname(path), { recursive: true, mode: 0o700 });
		writeFileSync(path, text, { mode: 0o600 });
	},
	exists: (path) => existsSync(path),
	remove: (path) => rmSync(path, { force: true }),
	listenUnix(path) {
		let accepted = 0;
		const server = createServer((socket) => {
			accepted++;
			socket.destroy();
		});
		return new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, () =>
				resolve({
					accepted: () => accepted,
					close: () => new Promise<void>((done) => server.close(() => done())),
				}),
			);
		});
	},
	sleep: (ms) => sleep(ms).then(() => undefined),
};
