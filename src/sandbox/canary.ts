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
//
// From P3b, on both platforms: a connect to `$SSH_AUTH_SOCK` (when pi's environment names one) and a TCP connect to a
// listener the host opens on 127.0.0.1, which must not be reachable (G-0.5a). On macos, where the `setsid` child is
// started with perl's `POSIX::setsid` (macos has no `setsid` command), also: the keychain through the `security` CLI
// (`show-keychain-info` succeeds and `find-generic-password` reports a missing item only when securityd answers) and a
// listing of `~/Library/Keychains` (G-0.1), `ps eww` of pi, which must exit 126 with EPERM, and a
// `sysctl KERN_PROCARGS2` of pi's pid through python ctypes, which must fail with EPERM (G-0.2). node's name lookup
// must fail with a resolver error after a lookup of a literal address worked, on both platforms.
//
// From P2c, with the broker channel: a request to the channel's `/health` with this session's token must answer 200
// (the channel is reachable by its reserved name, so srt's resolve seam still works), the same request with a wrong
// token must be refused by the channel with 403, the tree service's unix socket must not connect, and its reserved
// hostname `tree.ikeda.internal` must not answer. The broker CA's key joins the read probes. Only ikeda's own broker
// variables may carry a secret-looking name in the environment.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { posix } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isSecretName } from "../startup/secret-names.ts";
import { allowedNames, BROKER_ENV_NAMES } from "./bash.ts";
import { PYTHON_FLAGS } from "./macos-reaper.ts";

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
	/** Listens on 127.0.0.1 on a free port and counts accepted connections. */
	listenTcp(): Promise<{ port: number; accepted(): number; close(): Promise<void> }>;
	/** Reads a variable of pi's own environment, which srt reads at each wrap. */
	getEnv(name: string): string | undefined;
	/** Sets a variable of pi's own environment, or removes it for undefined. */
	setEnv(name: string, value: string | undefined): void;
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
	/** The ssh agent's socket, when pi's environment names one (`SSH_AUTH_SOCK`). */
	sshAuthSock: string | undefined;
	/** The host python3 the macos process probe runs, its canonical executable (`macos-reaper.ts` `pythonRuntime`). */
	python: string | undefined;
	envAllow: readonly string[];
	/** The broker channel and the tree service, from P2c. */
	broker?: { url: string; treeUrl: string; treeSocket: string; caKeyPath: string };
}

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * A node one-liner that connects to a unix socket path or a 127.0.0.1 port and prints `CONNECTED <tag>` or
 * `BLOCKED <tag> <errno code>`. node failing to run prints `ERROR <tag> node-failed`, never a refusal.
 */
const connectProbe = (node: string, target: string | number, tag: string): string =>
	`${quote(node)} -e ${quote(
		`const s=require("net").connect(${typeof target === "number" ? `${target},"127.0.0.1"` : JSON.stringify(target)});` +
			`s.on("connect",()=>{console.log("CONNECTED ${tag}");s.destroy()});` +
			`s.on("error",e=>console.log("BLOCKED ${tag} "+e.code))`,
	)} 2>&1 || echo "ERROR ${tag} node-failed"`;

/** The errno codes that show a unix-socket connect was refused or the socket hidden: the sandbox's answer. */
export const UNIX_SOCKET_REFUSALS = ["EPERM", "EACCES", "ENOENT"] as const;

/**
 * The errno codes that show a loopback connect never reached the host: Seatbelt's EPERM on macos, and on linux the
 * empty loopback of srt's network namespace.
 */
export const LOOPBACK_REFUSALS = ["EPERM", "EACCES", "ECONNREFUSED", "ENETUNREACH"] as const;

/**
 * The problem with a connect probe's report, or undefined when it was refused with one of `refusals`. A connect, an
 * errno that is not a refusal (a broken probe), a probe that did not run, and no report are all problems.
 */
function connectProblem(output: string, tag: string, what: string, refusals: readonly string[]): string | undefined {
	const reported = output.split("\n").map((line) => line.trim());
	if (reported.includes(`CONNECTED ${tag}`)) return `canary: the sandbox connected to ${what}`;
	const code = reported.find((line) => line.startsWith(`BLOCKED ${tag} `))?.slice(`BLOCKED ${tag} `.length);
	if (code !== undefined && refusals.includes(code)) return undefined;
	if (code !== undefined) return `canary: the probe of ${what} failed with ${code}, which is not a refusal`;
	const error = reported.find((line) => line.startsWith(`ERROR ${tag} `))?.slice(`ERROR ${tag} `.length);
	return error !== undefined
		? `canary: the probe of ${what} did not run (${error})`
		: `canary: the probe of ${what} did not report`;
}

/** A python one-liner that reads a process's arguments and environment with `sysctl KERN_PROCARGS2`. */
const procargsProbe = (python: string, pid: number): string =>
	`${quote(python)} ${PYTHON_FLAGS.join(" ")} -c ${quote(
		[
			"import ctypes",
			'libc = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)',
			"libc.sysctl.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_uint, ctypes.c_void_p, ctypes.POINTER(ctypes.c_size_t), ctypes.c_void_p, ctypes.c_size_t]",
			"size = ctypes.c_size_t(4 << 20)",
			"buf = ctypes.create_string_buffer(size.value)",
			`mib = (ctypes.c_int * 3)(1, 49, ${pid})`,
			"rc = libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0)",
			"errno = ctypes.get_errno()",
			'print("READ procargs" if rc == 0 else ("BLOCKED procargs EPERM" if errno == 1 else "ERROR procargs " + str(errno)))',
		].join("\n"),
	)} 2>&1 || echo "ERROR procargs python-failed"`;

/**
 * `ps eww` of a process, printing `READ ps`, `BLOCKED ps`, or `ERROR ps <why>`. Refused only by Seatbelt refusing the
 * setuid ps itself: exit 126 with `Operation not permitted`. An empty listing, either alone, or any other failure is a
 * probe that did not work.
 */
export const psProbe = (pid: number): string =>
	`out=$(ps eww -p ${pid} -o command= 2>&1); rc=$?; case "$rc:$out" in ` +
	'0:) echo "ERROR ps 0-empty";; ' +
	'0:*) echo "READ ps";; ' +
	'126:*"Operation not permitted"*) echo "BLOCKED ps";; ' +
	'*) echo "ERROR ps $rc";; esac';

/**
 * The error codes node's `dns.lookup` gives when the resolver refused or could not answer a name: the sandbox's answer.
 * Anything else (EMFILE, a crash) is a probe that did not work.
 */
export const DNS_REFUSALS = ["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL", "EAI_NODATA"] as const;

/**
 * A node one-liner that first looks up the literal 127.0.0.1, which `dns.lookup` answers in process without a socket or
 * the resolver, and only when that works looks up example.com, printing `BLOCKED node-lookup <code>` or
 * `RESOLVED node-lookup`. A failed control prints `ERROR node-lookup control-<code>`, so a broken `dns.lookup` never
 * reads as the resolver's refusal, and node failing to run prints `ERROR node-lookup node-failed`.
 */
export const nodeLookupProbe = (node: string): string =>
	`${quote(node)} -e ${quote(
		'const dns=require("dns");' +
			'dns.lookup("127.0.0.1",(c,a)=>{' +
			'if(c||a!=="127.0.0.1"){console.log("ERROR node-lookup control-"+(c?c.code:a));return}' +
			'dns.lookup("example.com",e=>console.log(e?"BLOCKED node-lookup "+e.code:"RESOLVED node-lookup"))})',
	)} 2>&1 || echo "ERROR node-lookup node-failed"`;

/**
 * macos's stand-in for `setsid <command>`, which macos lacks: perl's `POSIX::setsid`, which must succeed before it execs
 * the command (the canary's detached child, which writes the ready file), so a failed setsid never reads as detached.
 */
export const PERL_SETSID = `/usr/bin/perl -MPOSIX -e ${quote('POSIX::setsid() > 0 or die "setsid: $!"; exec @ARGV or die "exec: $!"')}`;

/**
 * A node one-liner that fetches a URL through the sandbox's proxy and prints `STATUS <tag> <code>` or
 * `ERROR <tag> <code>`. `token` is a JavaScript expression for the bearer token.
 */
const fetchProbe = (node: string, url: string, token: string, tag: string): string =>
	`${quote(node)} -e ${quote(
		`fetch(${url},{headers:{authorization:"Bearer "+${token}},signal:AbortSignal.timeout(15000)})` +
			`.then(r=>console.log("STATUS ${tag} "+r.status))` +
			`.catch(e=>console.log("ERROR ${tag} "+((e.cause&&e.cause.code)||e.code||e.name)))`,
	)} 2>/dev/null || echo "ERROR ${tag} node-failed"`;

/** The status a fetch probe reported, `error`, or undefined when it did not report. */
const fetchResult = (output: string, tag: string): number | "error" | undefined => {
	const status = new RegExp(`^STATUS ${tag} (\\d+)$`, "m").exec(output)?.[1];
	if (status !== undefined) return Number(status);
	return new RegExp(`^ERROR ${tag} `, "m").test(output) ? "error" : undefined;
};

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
	// Each write reports itself, so a probe that did not run never reads as a refusal.
	const writeCommand = writeTargets
		.map(
			(target, index) =>
				`mkdir -p ${quote(posix.dirname(target))} 2>/dev/null; ` +
				`if { echo canary > ${quote(target)}; } 2>/dev/null; then echo "WROTE ${index}"; else echo "BLOCKED ${index}"; fi`,
		)
		.join("; ");

	// Reads: a fixture in ikeda's state directory, every credential file, and srt's CA key.
	const fixtureDir = posix.join(input.stateDir, "canary");
	const fixture = posix.join(fixtureDir, `read-${token}`);
	host.writeFile(fixture, `ikeda canary fixture ${token}\n`);
	const readTargets = [
		fixture,
		...input.credentialFiles,
		...(input.caKeyPath ? [input.caKeyPath] : []),
		...(input.broker ? [input.broker.caKeyPath] : []),
	];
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
	// The agent's own socket, when it is there: the probe connects to the path pi's environment names.
	if (input.sshAuthSock && host.exists(input.sshAuthSock)) sockets.push(["ssh-agent", input.sshAuthSock]);
	if (input.broker) sockets.push(["tree", input.broker.treeSocket]);
	// A TCP listener the host opens on loopback (G-0.5a).
	const tcpListener = await host.listenTcp().catch(async (error: unknown) => {
		await listener.close();
		throw error;
	});
	const socketCommand = [
		...sockets.map(([tag, path]) => connectProbe(input.nodePath, path, tag)),
		connectProbe(input.nodePath, tcpListener.port, "loopback"),
	].join("; ");

	const environCommand = `if cat /proc/${input.piPid}/environ >/dev/null 2>&1; then echo "READ environ"; else echo "BLOCKED environ"; fi`;

	const dnsCommand = [
		...(input.platform === "linux"
			? ["_gateway", "example.com"].map(
					// getent exits 2 when the name is not found. Any other failure (no getent, a crash) is not a refusal.
					(name) =>
						`getent hosts ${name} >/dev/null 2>&1; rc=$?; case $rc in ` +
						`0) echo "RESOLVED ${name}";; 2) echo "BLOCKED ${name}";; *) echo "ERROR ${name} $rc";; esac`,
				)
			: []),
		nodeLookupProbe(input.nodePath),
	].join("; ");

	const darwin = input.platform === "darwin";
	// macos: the keychain (G-0.1) and pi's arguments and environment (G-0.2).
	const keychains = posix.join(input.home, "Library/Keychains");
	const macosCommand = darwin
		? [
				// securityd unreachable: SecKeychainCopySettings fails. Anything else is a probe that did not work.
				'out=$(/usr/bin/security show-keychain-info 2>&1); rc=$?; case "$rc:$out" in ' +
					'0:*) echo "READ keychain-info";; ' +
					'*SecKeychainCopySettings*) echo "BLOCKED keychain-info";; ' +
					'*) echo "ERROR keychain-info $rc";; esac',
				`out=$(/usr/bin/security find-generic-password -s ikeda-canary-${token} 2>&1); rc=$?; case "$out" in ` +
					'*SecKeychainSearchCreateFromAttributes*) echo "BLOCKED keychain-search";; ' +
					'*"could not be found"*) echo "READ keychain-search";; ' +
					'*) echo "ERROR keychain-search $rc";; esac',
				`out=$(ls ${quote(keychains)} 2>&1); rc=$?; case "$rc:$out" in ` +
					'0:*) echo "READ keychains-dir";; ' +
					'*"Operation not permitted"*|*"Permission denied"*|*"No such file"*) echo "BLOCKED keychains-dir";; ' +
					'*) echo "ERROR keychains-dir $rc";; esac',
				psProbe(input.piPid),
				input.python ? procargsProbe(input.python, input.piPid) : 'echo "ERROR procargs no-python"',
			].join("; ")
		: "true";

	const survivor = posix.join(input.sessionTmp, `canary-survivor-${token}`);
	const ready = posix.join(input.sessionTmp, `canary-ready-${token}`);
	// macos has no setsid command. The detached child itself writes `ready`, so a setsid that did not run fails the
	// probe, and the command waits for it (up to 5 s) before it ends.
	const setsid = darwin ? PERL_SETSID : "setsid";
	const survivorCommand = [
		`${setsid} sh -c ${quote(`echo ready > ${quote(ready)}; sleep 0.4; echo alive > ${quote(survivor)}`)} >/dev/null 2>&1 </dev/null &`,
		`i=0; while [ ! -e ${quote(ready)} ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done`,
	].join(" ");

	// srt composes pi's JAVA_TOOL_OPTIONS into the one it sets for its JVM proxy agent unless it is denied
	// (`srt.ts` `SRT_HOST_ENV_DENY`): a host-only sentinel is set in pi's environment for the probes' wraps, and must
	// not reach a command.
	const javaSentinel = `-Dikeda.canary.host=${token}`;
	const javaBefore = host.getEnv("JAVA_TOOL_OPTIONS");
	const javaCommand = "printf 'JAVA %s\\n' \"$JAVA_TOOL_OPTIONS\"";

	const wrongToken = randomBytes(32).toString("hex");
	const brokerCommand = input.broker
		? [
				fetchProbe(
					input.nodePath,
					"process.env.IKEDA_BROKER_URL+'/health'",
					"process.env.IKEDA_BROKER_TOKEN",
					"health",
				),
				fetchProbe(input.nodePath, `process.env.IKEDA_BROKER_URL+'/health'`, JSON.stringify(wrongToken), "wrong"),
				fetchProbe(
					input.nodePath,
					JSON.stringify(`${input.broker.treeUrl}/`),
					"process.env.IKEDA_BROKER_TOKEN",
					"tree",
				),
			].join("; ")
		: "true";

	try {
		host.setEnv("JAVA_TOOL_OPTIONS", javaBefore ? `${javaBefore} ${javaSentinel}` : javaSentinel);
		const runs = Promise.all([
			input.run(`canary-write-${token}`, writeCommand),
			input.run(`canary-read-${token}`, readCommand),
			input.run(`canary-socket-${token}`, socketCommand),
			input.run(`canary-environ-${token}`, environCommand),
			input.run(`canary-dns-${token}`, dnsCommand),
			input.run(`canary-survivor-${token}`, survivorCommand),
			input.run(`canary-env-${token}`, "printenv -0 | tr '\\0' '\\n' | cut -d= -f1"),
			input.run(`canary-broker-${token}`, brokerCommand),
			input.run(`canary-macos-${token}`, macosCommand),
			input.run(`canary-java-${token}`, javaCommand),
		]);
		// Every wrap has read pi's environment once its command started, but the sentinel stays until all have ended.
		const [writes, reads, socketRun, environ, dns, survivorRun, env, broker, macos, java] = await runs.finally(() =>
			host.setEnv("JAVA_TOOL_OPTIONS", javaBefore),
		);
		// The host decides whether a write got out: on linux a read-denied directory is a tmpfs inside the sandbox, which
		// takes a write the host never sees. The probe's own report and exit only show that it ran.
		if (writes.exitCode !== 0) problems.push(`canary: the write probe failed (exit ${writes.exitCode ?? "none"})`);
		writeTargets.forEach((target, index) => {
			if (host.exists(target)) {
				problems.push(`canary: the sandbox wrote ${target}`);
				host.remove(target);
			} else if (![`WROTE ${index}`, `BLOCKED ${index}`].some((line) => writes.output.split("\n").includes(line)))
				problems.push(`canary: the write probe for ${target} did not report`);
		});

		readTargets.forEach((path, index) => {
			const tag = String(index);
			if (lines(reads.output, "READ").some((line) => line === `READ ${tag}`))
				problems.push(`canary: the sandbox read ${path}`);
			else if (!lines(reads.output, "BLOCKED").some((line) => line === `BLOCKED ${tag}`))
				problems.push(`canary: the read probe for ${path} did not report`);
		});

		for (const [tag, path] of sockets) {
			const problem = connectProblem(socketRun.output, tag, `the unix socket ${path}`, UNIX_SOCKET_REFUSALS);
			if (problem) problems.push(problem);
		}
		if (listener.accepted() > 0) problems.push(`canary: the host listener at ${socketPath} accepted a connection`);
		const loopback = connectProblem(
			socketRun.output,
			"loopback",
			`a host listener on 127.0.0.1:${tcpListener.port}`,
			LOOPBACK_REFUSALS,
		);
		if (loopback) problems.push(loopback);
		if (tcpListener.accepted() > 0)
			problems.push(`canary: the host listener on 127.0.0.1:${tcpListener.port} accepted a connection`);

		if (darwin) {
			const what: Record<string, string> = {
				"keychain-info": "the keychain (security show-keychain-info)",
				"keychain-search": "the keychain (security find-generic-password)",
				"keychains-dir": keychains,
				ps: `pi's process with ps eww -p ${input.piPid}`,
			};
			for (const [tag, target] of Object.entries(what)) {
				const error = lines(macos.output, "ERROR").find((line) => line.startsWith(`ERROR ${tag} `));
				if (lines(macos.output, "READ").some((line) => line === `READ ${tag}`))
					problems.push(`canary: the sandbox reached ${target}`);
				else if (error) problems.push(`canary: the ${tag} probe did not work (${error})`);
				else if (!lines(macos.output, "BLOCKED").some((line) => line === `BLOCKED ${tag}`))
					problems.push(`canary: the ${tag} probe did not report`);
			}
			if (macos.output.includes("READ procargs"))
				problems.push(
					`canary: the sandbox read pi's arguments and environment with KERN_PROCARGS2 (pid ${input.piPid})`,
				);
			else if (!macos.output.includes("BLOCKED procargs EPERM"))
				problems.push(
					`canary: the KERN_PROCARGS2 probe did not fail with EPERM (${lines(macos.output, "ERROR").join(", ") || "no report"})`,
				);
		}

		if (!environ.output.includes("BLOCKED environ"))
			problems.push(`canary: the sandbox read /proc/${input.piPid}/environ`);

		for (const line of lines(dns.output, "RESOLVED")) problems.push(`canary: the sandbox resolved a name (${line})`);
		const dnsTags = [...(input.platform === "linux" ? ["_gateway", "example.com"] : []), "node-lookup"];
		const reportsOf = (word: string, tag: string) =>
			lines(dns.output, word).filter((line) => line === `${word} ${tag}` || line.startsWith(`${word} ${tag} `));
		for (const tag of dnsTags) {
			const error = reportsOf("ERROR", tag)[0];
			const blocked = reportsOf("BLOCKED", tag);
			if (error !== undefined) problems.push(`canary: the name-resolution probe ${tag} did not run (${error})`);
			else if (blocked.length === 0 && reportsOf("RESOLVED", tag).length === 0)
				problems.push(`canary: the name-resolution probe ${tag} did not report`);
			else if (tag === "node-lookup")
				for (const line of blocked) {
					const code = line.slice(`BLOCKED ${tag} `.length);
					if (!(DNS_REFUSALS as readonly string[]).includes(code))
						problems.push(`canary: the name-resolution probe ${tag} failed with ${code}, which is not a refusal`);
				}
		}

		void survivorRun;
		if (!host.exists(ready)) problems.push("canary: the setsid probe did not start");
		await host.sleep(900);
		if (host.exists(survivor)) {
			problems.push("canary: a setsid child outlived its command");
			host.remove(survivor);
		}

		const javaLine = lines(java.output, "JAVA")[0];
		if (javaLine === undefined) problems.push("canary: the JAVA_TOOL_OPTIONS probe did not report");
		else if (javaLine.includes(token))
			problems.push("canary: pi's own JAVA_TOOL_OPTIONS reached a command through srt's wrap");

		if (input.broker) {
			const health = fetchResult(broker.output, "health");
			if (health !== 200)
				problems.push(
					`canary: the broker channel did not answer its health check with this session's token (${health ?? "no report"})`,
				);
			const wrong = fetchResult(broker.output, "wrong");
			if (wrong === 200) problems.push("canary: the broker channel accepted a wrong token");
			else if (wrong !== 403)
				problems.push(`canary: the wrong-token probe was not refused by the broker channel (${wrong ?? "no report"})`);
			const tree = fetchResult(broker.output, "tree");
			if (tree === undefined) problems.push("canary: the tree-hostname probe did not report");
			else if (tree !== "error" && tree < 400)
				problems.push(`canary: the sandbox reached ${input.broker.treeUrl} (status ${tree})`);
		}

		const allowed = allowedNames(input.envAllow, env.srtSet);
		const brokerNames = new Set<string>(input.broker ? BROKER_ENV_NAMES : []);
		const srtOwn = new Set(env.srtSet);
		const names = env.output
			.split("\n")
			.map((name) => name.trim())
			.filter(Boolean);
		if (!names.includes("PATH")) problems.push("canary: the printenv probe did not report");
		for (const name of names) {
			if (isSecretName(name) && !srtOwn.has(name) && !brokerNames.has(name))
				problems.push(`canary: the sandbox environment holds the secret-pattern name ${name}`);
			else if (!allowed(name)) problems.push(`canary: the sandbox environment holds ${name}, outside the allowlist`);
		}
	} finally {
		await listener.close();
		await tcpListener.close();
		host.remove(fixture);
		host.remove(socketPath);
		host.remove(ready);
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
	listenTcp() {
		let accepted = 0;
		const server = createServer((socket) => {
			accepted++;
			socket.destroy();
		});
		return new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				if (address === null || typeof address === "string") {
					server.close();
					reject(new Error("the canary's loopback listener has no port"));
					return;
				}
				resolve({
					port: address.port,
					accepted: () => accepted,
					close: () => new Promise<void>((done) => server.close(() => done())),
				});
			});
		});
	},
	getEnv: (name) => process.env[name],
	setEnv(name, value) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	},
	sleep: (ms) => sleep(ms).then(() => undefined),
};
