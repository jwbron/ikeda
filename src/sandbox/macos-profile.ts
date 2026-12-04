// modeled on spikes/macos-p0a/lib/config.mjs (the macos P0a kit's `addSeatbeltRules` and `ownPortRules`)
//
// The macos profile edit (docs/plan.md P3b `sandbox/apply`, design "Linux and macos parity", G-0.1, G-0.2). srt 0.0.83
// has no configuration for an added Seatbelt deny (F-0.1), so ikeda edits the profile inside the command string
// `SandboxManager.wrapWithSandbox` returns on macos, which is srt's `quote()` of
// `env [-u NAME]... [NAME=VALUE]... /usr/bin/sandbox-exec -p <profile> <shell> -c <command>`
// (srt dist/sandbox/macos-sandbox-utils.js `wrapCommandWithSandboxMacOS`, dist/utils/shell-quote.js `quote`).
//
// After srt's last `mach-lookup` allow go the keychain and credential service denies (G-0.1) and
// `(deny process-info-pidinfo)` with its re-allow for the command's own sandbox, which makes `sysctl KERN_PROCARGS2`
// fail with EPERM so no host process's arguments or environment can be read (G-0.2). Seatbelt applies the last
// matching rule, so a deny after the allows wins. Each inserted deny carries srt's log tag (`(with message ...)` of its
// `(deny default)`), so srt's log monitor files a refusal under the command like its own. With an own port (the
// `background` tool, P3b Unit 2) bind, inbound, and loopback connects on that one port are allowed, since
// `allowLocalBinding` stays off and would open every host loopback port (G-0.15, G-0.5a).
//
// The command string is parsed as srt quotes it and nothing looser: a word srt would not write fails the parse. After
// the edit the result is parsed again, the profile as S-expressions (`parseSbpl`), so a rule's layout over lines or a
// rule naming several operations changes nothing. Every inserted rule must be present, in order, with no later allow
// of `mach-lookup` or `process-info*`, srt's default deny and both inserted denies must carry srt's one log tag, as a
// plain string literal in srt's exact format (`LOG_TAG`), no allow may name a `sysctl*` wildcard, every `sysctl-read`
// allow may name only the sysctls and prefixes srt 0.0.83 writes (`SRT_SYSCTL_NAMES`, `SRT_SYSCTL_PREFIXES`), and
// network allows may name only localhost on srt's proxy ports and the own port. The command, shell, and environment
// must be unchanged. Any failure throws, so an srt upgrade that moves the anchor or changes the layout closes the
// session instead of running a command without the denies.

/** The line in srt's profile the inserted rules follow: srt's last `mach-lookup` allow. */
export const MACH_ANCHOR = '(allow mach-lookup (global-name "com.apple.SecurityServer"))';

/** srt's macos sandbox launcher, which the wrapped command execs through `env`. */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** The keychain and credential services denied to every sandboxed command (G-0.1, the human's list of 2026-12-03). */
export const KEYCHAIN_SERVICES = [
	"com.apple.SecurityServer",
	"com.apple.securityd",
	"com.apple.securityd.xpc",
	"com.apple.secd",
	"com.apple.trustd",
	"com.apple.trustd.agent",
	"com.apple.authd",
	"com.apple.CoreAuthentication.daemon",
	"com.apple.CoreAuthentication.agent",
] as const;

/** Service name prefixes denied the same way. */
export const KEYCHAIN_SERVICE_PREFIXES = ["com.apple.security.", "com.apple.securityd.", "com.apple.ctkd."] as const;

/**
 * srt's log tag exactly as srt 0.0.83 writes it (dist/sandbox/macos-sandbox-utils.js `generateLogTag` and
 * `sessionSuffix`): `CMD64_`, the base64 of the first 100 characters of the command's attribution key (its commandId,
 * or the command), `_END_`, then the session suffix: `_`, up to 9 base-36 digits of `Math.random()`, and `_SBX`.
 * Anything else is refused before it is copied or accepted.
 */
export const LOG_TAG = /^CMD64_(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?_END__[0-9a-z]{1,9}_SBX$/;

const withMessage = (tag: string | undefined): string[] => {
	if (tag === undefined) return [];
	if (!LOG_TAG.test(tag)) throw new Error("srt's macos profile has a log tag ikeda does not copy");
	return [`  (with message "${tag}")`];
};

/** The `mach-lookup` deny for the keychain and credential services (G-0.1), with srt's log tag when it has one. */
export function keychainMachDeny(tag?: string): string {
	const lines = [
		"(deny mach-lookup",
		...KEYCHAIN_SERVICES.map((name) => `  (global-name "${name}")`),
		...KEYCHAIN_SERVICE_PREFIXES.map((prefix) => `  (global-name-prefix "${prefix}")`),
		...withMessage(tag),
	];
	return ["; ikeda: keychain and credential services (G-0.1)", `${lines.join("\n")})`].join("\n");
}

/** The keychain deny without a log tag. */
export const KEYCHAIN_MACH_DENY = keychainMachDeny();

/** The re-allow of `process-info-pidinfo` for the command's own sandbox. An allow, so it carries no log tag. */
const PROCESS_INFO_REALLOW = "(allow process-info-pidinfo (target same-sandbox))";

/**
 * The deny that keeps `sysctl KERN_PROCARGS2` from reading the arguments and environment of any process outside the
 * command's own sandbox (G-0.2), and the re-allow for the command's own processes. The deny alone crashes `/bin/bash`
 * started with a near-empty environment (`env -i bash`, exit 133, SIGTRAP), measured on the work Mac in P3b, so the
 * command keeps reading its own processes, which srt's `(allow process-info* (target same-sandbox))` intends too (the
 * orchestrator's decision of P3b Unit 1). Host processes and other commands' still answer EPERM.
 */
export function processInfoDeny(tag?: string): string {
	const message = withMessage(tag)
		.map((line) => ` ${line.trim()}`)
		.join("");
	return [
		"; ikeda: no process arguments or environment outside this command (G-0.2)",
		`(deny process-info-pidinfo${message})`,
		PROCESS_INFO_REALLOW,
	].join("\n");
}

/** The process-info deny without a log tag. */
export const PROCESS_INFO_DENY = processInfoDeny();

/** srt's rule for `allowLocalBinding`, which opens every host loopback port and must never be in a profile. */
export const ALL_LOOPBACK_ALLOW = '(allow network-outbound (remote ip "localhost:*"))';

/**
 * Bind, inbound, and loopback connects on one host-assigned port only. Seatbelt's ip filter takes `host:port` with host
 * `localhost` or `*`, so the port has to be known before the wrap. `localhost` does not match an IPv4-mapped IPv6
 * address (srt's comment in dist/sandbox/macos-sandbox-utils.js), so a dual-stack server has to bind with AF_INET.
 */
export function ownPortRules(port: number): string {
	if (!isPort(port)) throw new Error(`not a TCP port: ${port}`);
	return [
		`; ikeda: the background tool's own port ${port} (G-0.15)`,
		`(allow network-bind (local ip "localhost:${port}"))`,
		`(allow network-inbound (local ip "localhost:${port}"))`,
		`(allow network-outbound (remote ip "localhost:${port}"))`,
	].join("\n");
}

const isPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65535;

export interface MacosEditOptions {
	/** The `background` tool's host-assigned port, opened for bind, inbound, and loopback connects. */
	ownPort?: number;
	/** srt's proxy ports (`SandboxManager.getProxyPort`, `getSocksProxyPort`), the only other ports a profile may open. */
	proxyPorts?: readonly number[];
}

/** A word srt writes bare, without quotes (srt's `quote()`). */
const BARE = /^[A-Za-z0-9_./:@+,-][A-Za-z0-9_./:=@+,-]*$/;
const BARE_CHAR = /[A-Za-z0-9_./:=@+,-]/;

/**
 * The words of a string srt's `quote()` wrote: words joined by single spaces, each either bare or single-quoted, with a
 * single quote inside written as `'"'"'`. Throws on anything else.
 */
export function parseQuotedWords(text: string): string[] {
	const words: string[] = [];
	let i = 0;
	while (i < text.length) {
		let word = "";
		let quoted = false;
		while (i < text.length && text[i] !== " ") {
			const char = text[i] as string;
			if (char === "'") {
				const close = text.indexOf("'", i + 1);
				if (close === -1) throw new Error(`srt's wrapped command has an unclosed quote at ${i}`);
				word += text.slice(i + 1, close);
				quoted = true;
				i = close + 1;
			} else if (text.startsWith(`"'"`, i)) {
				word += "'";
				quoted = true;
				i += 3;
			} else if (BARE_CHAR.test(char)) {
				word += char;
				i++;
			} else throw new Error(`srt's wrapped command has ${JSON.stringify(char)} outside quotes at ${i}`);
		}
		if (!quoted && !BARE.test(word)) throw new Error(`srt's wrapped command has an unexpected word at ${i}`);
		words.push(word);
		if (i < text.length) {
			i++;
			if (i === text.length || text[i] === " ") throw new Error(`srt's wrapped command has an empty word at ${i}`);
		}
	}
	return words;
}

/** The words as srt's `quote()` writes them. */
export function quoteWords(words: readonly string[]): string {
	return words
		.map((word) => {
			if (word === "") return "''";
			if (BARE.test(word)) return word;
			return `'${word.replaceAll("'", `'"'"'`)}'`;
		})
		.join(" ");
}

export interface MacosWrap {
	/** `env`'s arguments before the sandbox launcher: `-u NAME` pairs and `NAME=VALUE` assignments, as srt wrote them. */
	envArgs: string[];
	/** The names srt sets in the command's environment, in order. */
	setNames: string[];
	profile: string;
	shell: string;
	command: string;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parses srt's macos wrap. Throws unless it is exactly the layout srt 0.0.83 writes. */
export function parseMacosWrap(wrapped: string): MacosWrap {
	const words = parseQuotedWords(wrapped);
	if (words[0] !== "env") throw new Error("srt's macos wrap does not start with env");
	const envArgs: string[] = [];
	const setNames: string[] = [];
	let i = 1;
	for (; i < words.length && words[i] !== SANDBOX_EXEC; i++) {
		const word = words[i] as string;
		if (word === "-u") {
			const name = words[i + 1];
			if (name === undefined || !ENV_NAME.test(name)) throw new Error("srt's macos wrap has a malformed env -u");
			envArgs.push(word, name);
			i++;
			continue;
		}
		const equals = word.indexOf("=");
		const name = word.slice(0, equals);
		if (equals < 1 || !ENV_NAME.test(name)) throw new Error(`srt's macos wrap has an unexpected env argument ${word}`);
		envArgs.push(word);
		setNames.push(name);
	}
	const rest = words.slice(i);
	if (rest.length !== 6 || rest[0] !== SANDBOX_EXEC || rest[1] !== "-p" || rest[4] !== "-c")
		throw new Error(`srt's macos wrap is not ${SANDBOX_EXEC} -p <profile> <shell> -c <command>`);
	return {
		envArgs,
		setNames: [...new Set(setNames)],
		profile: rest[2] as string,
		shell: rest[3] as string,
		command: rest[5] as string,
	};
}

/** One SBPL value: an atom, a string or regex literal (its text between the quotes, unescaped as written), or a list. */
export type Sexp = string | { quoted: string; regex: boolean } | Sexp[];

const ATOM = /[^\s();"]+/y;

/**
 * The top-level forms of an SBPL profile, each a list, whatever the layout. Throws on an unbalanced or unclosed form, a
 * block comment, or an atom outside a form, so nothing the check cannot see reaches Seatbelt.
 */
export function parseSbpl(text: string): Sexp[][] {
	const stack: Sexp[][] = [[]];
	const top = () => stack[stack.length - 1] as Sexp[];
	let i = 0;
	while (i < text.length) {
		const char = text[i] as string;
		if (char === ";") {
			const newline = text.indexOf("\n", i);
			i = newline === -1 ? text.length : newline + 1;
		} else if (/\s/.test(char)) i++;
		else if (char === "(") {
			stack.push([]);
			i++;
		} else if (char === ")") {
			const list = stack.pop() as Sexp[];
			if (stack.length === 0) throw new Error(`the macos profile closes a form it never opened at ${i}`);
			top().push(list);
			i++;
		} else if (char === '"' || text.startsWith('#"', i)) {
			const regex = char === "#";
			let end = i + (regex ? 2 : 1);
			while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
			if (end >= text.length) throw new Error(`the macos profile has an unclosed string at ${i}`);
			top().push({ quoted: text.slice(i + (regex ? 2 : 1), end), regex });
			i = end + 1;
		} else if (text.startsWith("#|", i)) throw new Error(`the macos profile has a block comment at ${i}`);
		else {
			ATOM.lastIndex = i;
			const atom = (ATOM.exec(text) as RegExpExecArray)[0];
			top().push(atom);
			i += atom.length;
		}
	}
	if (stack.length !== 1) throw new Error("the macos profile leaves a form open");
	const forms = stack[0] as Sexp[];
	if (forms.some((form) => !Array.isArray(form))) throw new Error("the macos profile has a value outside a form");
	return forms as Sexp[][];
}

/** A value written back in one canonical layout, for comparing rules whatever their line breaks. */
export function renderSexp(value: Sexp): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return `(${value.map(renderSexp).join(" ")})`;
	return `${value.regex ? "#" : ""}"${value.quoted}"`;
}

/** One `allow` or `deny` form: its operations, its filters, and its `(with message "...")` string literal's text. */
interface Rule {
	index: number;
	action: "allow" | "deny";
	operations: string[];
	filters: Sexp[];
	message: string | undefined;
	/** The form without its `with` modifiers, rendered. */
	bare: string;
}

const isWith = (value: Sexp): value is Sexp[] => Array.isArray(value) && value[0] === "with";

function toRule(form: Sexp[], index: number): Rule | undefined {
	const [action, ...rest] = form;
	if (action !== "allow" && action !== "deny") return undefined;
	const firstFilter = rest.findIndex((value) => typeof value !== "string");
	const operations = (firstFilter === -1 ? rest : rest.slice(0, firstFilter)) as string[];
	const after = firstFilter === -1 ? [] : rest.slice(firstFilter);
	const message = after.filter(isWith).find((value) => value[1] === "message")?.[2];
	return {
		index,
		action,
		operations,
		filters: after.filter((value) => !isWith(value)),
		// A plain string literal only: a regex literal (`#"..."`) or any other value is no log tag.
		message: typeof message === "object" && !Array.isArray(message) && !message.regex ? message.quoted : undefined,
		bare: renderSexp(form.filter((value) => !isWith(value))),
	};
}

/** Whether an operation names `target`: the same name, or a wildcard (`process-info*`) or `default` covering it. */
const covers = (operation: string, target: string): boolean =>
	operation === target ||
	operation === "default" ||
	(operation.endsWith("*") && target.startsWith(operation.slice(0, -1)));

/** The rules of a profile, every form checked to be `version`, `allow`, or `deny`. */
function rulesOf(profile: string): { rules: Rule[]; problems: string[] } {
	const forms = parseSbpl(profile);
	const rules = forms.flatMap((form, index) => toRule(form, index) ?? []);
	// Anything but `version`, `allow`, and `deny`, and an operation written after a filter, which the reading above
	// would not count as an operation.
	const problems = [
		...forms.filter((form) => !["version", "allow", "deny"].includes(form[0] as string)),
		...rules
			.filter((rule) => rule.filters.some((value) => typeof value === "string"))
			.map((rule) => forms[rule.index] as Sexp[]),
	].map((form) => `srt's macos profile has an unexpected form ${renderSexp(form).slice(0, 80)}`);
	return { rules, problems };
}

/** srt's log tag: the message of its `(deny default)`, or undefined when it has none. */
export const srtLogTag = (profile: string): string | undefined => logTagOf(rulesOf(profile).rules);

const logTagOf = (rules: readonly Rule[]): string | undefined =>
	rules.find((rule) => rule.action === "deny" && rule.operations.join(" ") === "default")?.message;

const bare = (rules: string): string[] => parseSbpl(rules).map((form) => renderSexp(form.filter((v) => !isWith(v))));

const NETWORK_FILTER: Record<string, string> = {
	"network-bind": "local",
	"network-inbound": "local",
	"network-outbound": "remote",
};

/** Whether a network allow is one srt's proxy or the own port needs: one operation on localhost at an allowed port. */
function allowedNetworkRule(rule: Rule, ports: ReadonlySet<number>): boolean {
	const [operation] = rule.operations;
	const [filter] = rule.filters;
	if (rule.operations.length !== 1 || rule.filters.length !== 1 || operation === undefined) return false;
	const side = NETWORK_FILTER[operation];
	if (side === undefined || !Array.isArray(filter) || filter.length !== 3) return false;
	const [where, kind, address] = filter;
	if (where !== side || kind !== "ip" || typeof address !== "object" || Array.isArray(address) || address.regex)
		return false;
	const port = /^localhost:([0-9]{1,5})$/.exec(address.quoted)?.[1];
	return port !== undefined && ports.has(Number(port));
}

/**
 * The sysctls srt 0.0.83's profile lets a command read, by exact name (srt dist/sandbox/macos-sandbox-utils.js
 * `generateSandboxProfile`, "sysctl - specific sysctls only"). None of them is `kern.procargs2` or another process's
 * arguments or environment.
 */
export const SRT_SYSCTL_NAMES = [
	"hw.activecpu",
	"hw.busfrequency_compat",
	"hw.byteorder",
	"hw.cacheconfig",
	"hw.cachelinesize_compat",
	"hw.cpufamily",
	"hw.cpufrequency",
	"hw.cpufrequency_compat",
	"hw.cputype",
	"hw.l1dcachesize_compat",
	"hw.l1icachesize_compat",
	"hw.l2cachesize_compat",
	"hw.l3cachesize_compat",
	"hw.logicalcpu",
	"hw.logicalcpu_max",
	"hw.machine",
	"hw.memsize",
	"hw.ncpu",
	"hw.nperflevels",
	"hw.packages",
	"hw.pagesize_compat",
	"hw.pagesize",
	"hw.physicalcpu",
	"hw.physicalcpu_max",
	"hw.tbfrequency_compat",
	"hw.vectorunit",
	"kern.argmax",
	"kern.bootargs",
	"kern.hostname",
	"kern.maxfiles",
	"kern.maxfilesperproc",
	"kern.maxproc",
	"kern.ngroups",
	"kern.osproductversion",
	"kern.osrelease",
	"kern.ostype",
	"kern.osvariant_status",
	"kern.osversion",
	"kern.secure_kernel",
	"kern.tcsm_available",
	"kern.tcsm_enable",
	"kern.usrstack64",
	"kern.version",
	"kern.willshutdown",
	"machdep.cpu.brand_string",
	"machdep.ptrauth_enabled",
	"security.mac.lockdown_mode_state",
	"sysctl.proc_cputype",
	"vm.loadavg",
] as const;

/** The sysctl name prefixes srt 0.0.83's profile lets a command read, from the same list. */
export const SRT_SYSCTL_PREFIXES = [
	"hw.optional.arm",
	"hw.optional.arm.",
	"hw.optional.armv8_",
	"hw.perflevel",
	"kern.proc.all",
	"kern.proc.pgrp.",
	"kern.proc.pid.",
	"machdep.cpu.",
	"net.routetable.",
] as const;

const sysctlNames = new Set<string>(SRT_SYSCTL_NAMES);
const sysctlPrefixes = new Set<string>(SRT_SYSCTL_PREFIXES);

/**
 * Whether a `sysctl-read` allow names each sysctl it opens, every one a pinned exact name (`SRT_SYSCTL_NAMES`) or a
 * pinned non-empty prefix (`SRT_SYSCTL_PREFIXES`): an empty prefix, `kern.procargs`, or any other name srt does not
 * write would open more than srt meant.
 */
const namedSysctls = (rule: Rule): boolean =>
	rule.filters.length > 0 &&
	rule.filters.every((filter) => {
		if (!Array.isArray(filter) || filter.length !== 2) return false;
		const [kind, value] = filter;
		if (typeof value !== "object" || Array.isArray(value) || value.regex || value.quoted === "") return false;
		if (kind === "sysctl-name") return sysctlNames.has(value.quoted);
		return kind === "sysctl-name-prefix" && sysctlPrefixes.has(value.quoted);
	});

/** Whether an operation is a wildcard (`sysctl*`, `sys*`) that covers a sysctl operation. */
const sysctlWildcard = (operation: string): boolean =>
	operation.endsWith("*") && ["sysctl-read", "sysctl-write"].some((target) => covers(operation, target));

/** Inserts ikeda's rules after srt's last `mach-lookup` allow. Throws unless the anchor is there exactly once. */
export function insertMacosRules(profile: string, options: MacosEditOptions = {}): string {
	const lines = profile.split("\n");
	const at = lines.indexOf(MACH_ANCHOR);
	if (at === -1 || lines.lastIndexOf(MACH_ANCHOR) !== at || profile.split(MACH_ANCHOR).length !== 2)
		throw new Error(`srt's macos profile does not hold its keychain allow exactly once (${MACH_ANCHOR})`);
	const tag = srtLogTag(profile);
	const rules = [
		keychainMachDeny(tag),
		processInfoDeny(tag),
		...(options.ownPort !== undefined ? [ownPortRules(options.ownPort)] : []),
	];
	return [...lines.slice(0, at + 1), ...rules, ...lines.slice(at + 1)].join("\n");
}

/**
 * What is wrong with an edited profile, read as S-expressions. Each of these is a problem: an inserted rule missing,
 * out of order, without srt's log tag, or overridden by a later allow, a default deny without a log tag in srt's format
 * written as a plain string literal, an allow by default, an allow of a `sysctl*` wildcard, a `sysctl-read` allow
 * naming anything but srt's pinned sysctls and prefixes, and a network allow beyond localhost on srt's proxy ports and
 * the own port.
 */
export function macosProfileProblems(profile: string, options: MacosEditOptions = {}): string[] {
	let parsed: ReturnType<typeof rulesOf>;
	try {
		parsed = rulesOf(profile);
	} catch (error) {
		return [`srt's macos profile does not parse: ${error instanceof Error ? error.message : String(error)}`];
	}
	const { rules } = parsed;
	const problems = [...parsed.problems];
	const tag = logTagOf(rules);
	// srt's log monitor files a refusal under its command by this tag, so a profile without one in srt's format is not
	// srt's.
	if (tag === undefined || tag === "") problems.push("srt's macos profile has no log tag on its default deny");
	else if (!LOG_TAG.test(tag))
		problems.push("srt's macos profile has a log tag on its default deny not in srt's format");
	const find = (text: string, action: Rule["action"]) =>
		rules.filter((rule) => rule.action === action && rule.bare === text);
	const [keychainText] = bare(KEYCHAIN_MACH_DENY);
	const [processText, reallowText] = bare(PROCESS_INFO_DENY);
	const keychain = find(keychainText as string, "deny");
	const processInfo = find(processText as string, "deny");
	const reallow = find(reallowText as string, "allow");
	if (keychain.length !== 1) problems.push("srt's macos profile lacks exactly one keychain mach-lookup deny (G-0.1)");
	if (processInfo.length !== 1)
		problems.push("srt's macos profile lacks exactly one process-info-pidinfo deny (G-0.2)");
	if (reallow.length !== 1)
		problems.push("srt's macos profile lacks exactly one same-sandbox process-info-pidinfo re-allow (G-0.2)");
	for (const rule of [...keychain, ...processInfo])
		if (rule.message !== tag)
			problems.push(`srt's macos profile has ikeda's deny ${rule.bare.slice(0, 40)} without srt's log tag`);
	const [k, p, r] = [keychain[0]?.index ?? -1, processInfo[0]?.index ?? -1, reallow[0]?.index ?? -1];
	const ports = new Set([...(options.proxyPorts ?? []), ...(options.ownPort === undefined ? [] : [options.ownPort])]);
	if (k >= 0 && p >= 0 && r >= 0 && !(k < p && p < r))
		problems.push("srt's macos profile has ikeda's denies out of order (keychain, process-info, its re-allow)");
	for (const rule of rules) {
		if (rule.action !== "allow") continue;
		const ops = rule.operations;
		if (ops.includes("default")) problems.push("srt's macos profile allows by default");
		if (k >= 0 && rule.index > k && ops.some((op) => covers(op, "mach-lookup")))
			problems.push(
				`srt's macos profile allows mach-lookup again after the keychain denies: ${rule.bare.slice(0, 80)}`,
			);
		if (
			p >= 0 &&
			rule.index > p &&
			rule.index !== r &&
			ops.some((op) => op.startsWith("process-info") || covers(op, "process-info-pidinfo"))
		)
			problems.push(`srt's macos profile allows process-info again after its deny: ${rule.bare.slice(0, 80)}`);
		if (ops.some(sysctlWildcard))
			problems.push(`srt's macos profile allows every sysctl operation: ${rule.bare.slice(0, 80)}`);
		else if (ops.some((op) => covers(op, "sysctl-read")) && !namedSysctls(rule))
			problems.push(`srt's macos profile allows sysctl-read without naming each sysctl: ${rule.bare.slice(0, 80)}`);
		if (
			ops.some((op) => Object.keys(NETWORK_FILTER).some((target) => covers(op, target))) &&
			!allowedNetworkRule(rule, ports)
		)
			problems.push(
				`srt's macos profile allows network beyond srt's proxy and the own port: ${rule.bare.slice(0, 80)}`,
			);
	}
	if (options.ownPort !== undefined) {
		const own = bare(ownPortRules(options.ownPort));
		if (!own.every((text) => find(text, "allow").length === 1))
			problems.push(`srt's macos profile lacks exactly the own port ${options.ownPort}`);
	}
	return problems;
}

/**
 * Edits srt's macos wrap: ikeda's rules go into the profile, and nothing else changes. Throws when the wrap is not in
 * srt's layout, when the anchor is missing, or when the result fails the check (`assertMacosWrap`).
 */
export function editMacosWrap(wrapped: string, options: MacosEditOptions = {}): string {
	const parsed = parseMacosWrap(wrapped);
	const profile = insertMacosRules(parsed.profile, options);
	const edited = quoteWords([
		"env",
		...parsed.envArgs,
		SANDBOX_EXEC,
		"-p",
		profile,
		parsed.shell,
		"-c",
		parsed.command,
	]);
	assertMacosWrap(edited, parsed, options);
	return edited;
}

/**
 * Throws unless a wrap carries every inserted rule in place and runs `expected`'s command, shell, and environment
 * arguments unchanged. Run at every wrap.
 */
export function assertMacosWrap(
	wrapped: string,
	expected: Pick<MacosWrap, "envArgs" | "shell" | "command">,
	options: MacosEditOptions = {},
): void {
	const parsed = parseMacosWrap(wrapped);
	const problems = macosProfileProblems(parsed.profile, options);
	if (parsed.command !== expected.command) problems.push("the edited macos wrap runs a different command");
	if (parsed.shell !== expected.shell) problems.push("the edited macos wrap runs a different shell");
	if (JSON.stringify(parsed.envArgs) !== JSON.stringify(expected.envArgs))
		problems.push("the edited macos wrap has different environment arguments");
	if (problems.length > 0) throw new Error(problems.join("; "));
}
