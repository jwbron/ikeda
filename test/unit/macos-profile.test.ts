// The macos profile edit (src/sandbox/macos-profile.ts, G-0.1, G-0.2): ikeda's denies go into the profile srt 0.0.83's
// own macos wrapper writes (pure but for a `which bash`, called here as SandboxManager calls it, on any platform), the
// edited command still parses into the same command, shell, and environment, and every way the result could lack a
// deny throws. Also srt's own environment names on macos (`srtSetNames`).
import { wrapCommandWithSandboxMacOS } from "@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js";
import { describe, expect, it } from "vitest";
import {
	ALL_LOOPBACK_ALLOW,
	assertMacosWrap,
	editMacosWrap,
	insertMacosRules,
	KEYCHAIN_MACH_DENY,
	KEYCHAIN_SERVICE_PREFIXES,
	KEYCHAIN_SERVICES,
	keychainMachDeny,
	LOG_TAG,
	MACH_ANCHOR,
	macosProfileProblems,
	ownPortRules,
	parseMacosWrap,
	parseQuotedWords,
	parseSbpl,
	processInfoDeny,
	quoteWords,
	renderSexp,
	srtLogTag,
} from "../../src/sandbox/macos-profile.ts";
import { srtSetNames } from "../../src/sandbox/srt.ts";

const command = `echo 'it'"'"'s' "$HOME" && printf '%s\\n' "a!b" && env FOO=bar /usr/bin/sandbox-exec -p x sh -c y`;

/** srt's proxy port in the wraps below, its HTTP and SOCKS listeners on one port. */
const PROXY_PORTS = [40123];

const srtWrap = (over: { allowLocalBinding?: boolean; command?: string } = {}): string =>
	wrapCommandWithSandboxMacOS({
		command: over.command ?? command,
		commandId: "call-1",
		needsNetworkRestriction: true,
		httpProxyPort: 40123,
		socksProxyPort: 40123,
		proxyAuthToken: "tok123456",
		caCertPath: "/private/var/folders/x/T/srt-ca-1/bundle.pem",
		allowLocalBinding: over.allowLocalBinding ?? false,
		readConfig: { denyOnly: ["/Users/someone/.ssh", "/Users/someone/it's here"], allowWithinDeny: [] },
		writeConfig: { allowOnly: ["/Users/someone/project"], denyWithinAllow: ["/Users/someone/project/AGENTS.md"] },
		binShell: "bash",
	});

describe("srt's macos wrap", () => {
	it("parses into env assignments, the profile, the shell, and the command", () => {
		const parsed = parseMacosWrap(srtWrap());
		expect(parsed.command).toBe(command);
		expect(parsed.shell).toMatch(/\/bash$/);
		expect(parsed.profile.startsWith("(version 1)")).toBe(true);
		expect(parsed.profile.split(`\n${MACH_ANCHOR}\n`)).toHaveLength(2);
		expect(parsed.setNames).toEqual(expect.arrayContaining(["HTTP_PROXY", "HTTPS_PROXY", "NODE_EXTRA_CA_CERTS"]));
	});

	it("round-trips srt's quoting word for word", () => {
		const wrapped = srtWrap();
		expect(quoteWords(parseQuotedWords(wrapped))).toBe(wrapped);
	});

	it.each([
		["a double quote outside quotes", `env A=1 "x"`],
		["a dollar sign outside quotes", "env A=$HOME /usr/bin/sandbox-exec"],
		["an unclosed quote", "env 'A=1"],
		["two spaces", "env  A=1"],
		["a backslash", "env A=\\x"],
	])("refuses %s", (_what, text) => expect(() => parseQuotedWords(text)).toThrow());

	it.each([
		["no env", "sandbox-exec -p x bash -c y"],
		["a stray env argument", "env -i /usr/bin/sandbox-exec -p x bash -c y"],
		["extra words", "env A=1 /usr/bin/sandbox-exec -p x bash -c y z"],
		["no -p", "env A=1 /usr/bin/sandbox-exec -f x bash -c y"],
	])("refuses a wrap with %s", (_what, text) => expect(() => parseMacosWrap(text)).toThrow());
});

describe("the SBPL reader", () => {
	it("reads forms whatever their layout, skipping comments, with quotes and parens inside strings", () => {
		const forms = parseSbpl(
			'(version 1)\n; (allow default)\n(allow\n  file-read*\n  (literal "/a \\"(b)\\"")\n  (regex #"^/c;d"))',
		);
		expect(forms.map(renderSexp)).toEqual([
			"(version 1)",
			'(allow file-read* (literal "/a \\"(b)\\"") (regex #"^/c;d"))',
		]);
	});

	it.each([
		["an unclosed form", "(allow default"],
		["a stray close", "(version 1))"],
		["an unclosed string", '(allow file-read* (literal "/a))'],
		["a block comment", "#| (allow default) |#"],
		["an atom outside a form", "allow (version 1)"],
	])("refuses %s", (_what, text) => expect(() => parseSbpl(text)).toThrow());
});

describe("the macos profile edit", () => {
	const edited = editMacosWrap(srtWrap(), { proxyPorts: PROXY_PORTS });
	const profile = parseMacosWrap(edited).profile;
	const tag = srtLogTag(parseMacosWrap(srtWrap()).profile);
	const keychain = keychainMachDeny(tag);
	const processInfo = processInfoDeny(tag);
	const problems = (text: string, options: { ownPort?: number } = {}) =>
		macosProfileProblems(text, { proxyPorts: PROXY_PORTS, ...options });

	it("reads srt's log tag from its default deny, in srt's exact format", () => {
		expect(tag).toMatch(LOG_TAG);
		// srt encodes the command's attribution key, its commandId here.
		const [, encoded] = /^CMD64_(.*)_END__[0-9a-z]+_SBX$/.exec(tag ?? "") ?? [];
		expect(Buffer.from(encoded ?? "", "base64").toString("utf8")).toBe("call-1");
		expect(profile).toContain(`(deny default (with message "${tag}"))`);
	});

	it("refuses a log tag not in srt's format, on its default deny and in what it copies", {
		tags: ["conformance"],
	}, () => {
		expect(() => keychainMachDeny("not-a-log-tag")).toThrow(/log tag/);
		expect(() => processInfoDeny("not-a-log-tag")).toThrow(/log tag/);
		const srtProfile = parseMacosWrap(srtWrap()).profile;
		expect(() => insertMacosRules(srtProfile.replaceAll(tag as string, "not-a-log-tag"))).toThrow(/log tag/);
		expect(problems(profile.replaceAll(tag as string, "not-a-log-tag"))).toEqual([
			"srt's macos profile has a log tag on its default deny not in srt's format",
		]);
		for (const near of ["CMD64_ZWNobw==_END_abc_SBX", "CMD64_ZWNobw=_END__abc_SBX", "CMD64_ZWNobw==_END__ABC_SBX"])
			expect(near).not.toMatch(LOG_TAG);
	});

	it("refuses srt's log tag written as a regex literal, on its default deny or an inserted deny", {
		tags: ["conformance"],
	}, () => {
		expect(problems(profile.replaceAll(`(with message "${tag}")`, `(with message #"${tag}")`))).toEqual(
			expect.arrayContaining(["srt's macos profile has no log tag on its default deny"]),
		);
		const inserted = profile.replace(
			`(deny process-info-pidinfo (with message "${tag}"))`,
			`(deny process-info-pidinfo (with message #"${tag}"))`,
		);
		expect(problems(inserted)).toEqual([
			"srt's macos profile has ikeda's deny (deny process-info-pidinfo) without srt's log tag",
		]);
	});

	it("denies every keychain service and prefix after srt's last mach-lookup allow, under srt's log tag", {
		tags: ["conformance"],
	}, () => {
		for (const name of KEYCHAIN_SERVICES) expect(keychain).toContain(`(global-name "${name}")`);
		for (const prefix of KEYCHAIN_SERVICE_PREFIXES) expect(keychain).toContain(`(global-name-prefix "${prefix}")`);
		expect(keychain).toContain(`(with message "${tag}")`);
		const deny = profile.indexOf(keychain);
		expect(deny).toBeGreaterThan(profile.lastIndexOf("(allow mach-lookup"));
		expect(profile.indexOf(MACH_ANCHOR)).toBeLessThan(deny);
	});

	it("denies process-info-pidinfo after srt's process-info allow, re-allowing the command's own sandbox only", {
		tags: ["conformance"],
	}, () => {
		expect(processInfo).toContain(`(deny process-info-pidinfo (with message "${tag}"))`);
		expect(profile.indexOf(processInfo)).toBeGreaterThan(
			profile.indexOf("(allow process-info* (target same-sandbox))"),
		);
		const reallows = profile.split("\n").filter((line) => line.startsWith("(allow process-info-pidinfo"));
		expect(reallows).toEqual(["(allow process-info-pidinfo (target same-sandbox))"]);
	});

	it("refuses a log tag it would have to escape", () => {
		expect(() => keychainMachDeny('a") (allow default')).toThrow(/log tag/);
		expect(() => processInfoDeny("a b")).toThrow(/log tag/);
	});

	it("changes nothing but the profile", () => {
		const before = parseMacosWrap(srtWrap());
		const after = parseMacosWrap(edited);
		expect(after.command).toBe(before.command);
		expect(after.shell).toBe(before.shell);
		expect(after.envArgs).toEqual(before.envArgs);
		expect(after.profile.replace(`${keychain}\n${processInfo}\n`, "")).toBe(before.profile);
	});

	it("passes its own check", () => {
		expect(problems(profile)).toEqual([]);
	});

	it("is needed: srt's own profile fails the check", () => {
		expect(problems(parseMacosWrap(srtWrap()).profile)).toEqual(
			expect.arrayContaining([expect.stringMatching(/keychain/), expect.stringMatching(/process-info-pidinfo/)]),
		);
	});

	it("is balanced SBPL", () => {
		for (const rules of [keychain, processInfo, ownPortRules(5555)]) expect(parseSbpl(rules).length).toBeGreaterThan(0);
	});

	it("throws when srt's anchor is gone, so an srt upgrade fails closed", { tags: ["conformance"] }, () => {
		const wrapped = srtWrap();
		const moved = quoteWords(
			parseQuotedWords(wrapped).map((word) =>
				word.includes(MACH_ANCHOR) ? word.replace(MACH_ANCHOR, '(allow mach-lookup (global-name "x"))') : word,
			),
		);
		expect(() => editMacosWrap(moved, { proxyPorts: PROXY_PORTS })).toThrow(/keychain allow exactly once/);
	});

	it("throws when the anchor is there twice", () => {
		expect(() => insertMacosRules(`(version 1)\n${MACH_ANCHOR}\n${MACH_ANCHOR}\n`)).toThrow(/exactly once/);
	});

	it.each([
		["a later mach-lookup allow", (p: string) => `${p}\n(allow mach-lookup (global-name "com.apple.secd"))`],
		[
			"a later mach-lookup allow over several lines",
			(p: string) => `${p}\n(allow\n  mach-lookup\n  (global-name\n    "com.apple.secd"))`,
		],
		[
			"a later allow naming mach-lookup with another operation",
			(p: string) => `${p}\n(allow file-read* mach-lookup (global-name "com.apple.secd"))`,
		],
		["a later mach* allow", (p: string) => `${p}\n(allow mach* (global-name "com.apple.secd"))`],
		["a later process-info allow", (p: string) => `${p}\n(allow process-info* (target others))`],
		["a later process-info allow with another operation", (p: string) => `${p}\n(allow signal process-info-pidinfo)`],
		["a later process* allow", (p: string) => `${p}\n(allow process*)`],
		[
			"a wider re-allow",
			(p: string) =>
				p.replace("(allow process-info-pidinfo (target same-sandbox))", "(allow process-info-pidinfo (target others))"),
		],
		["a missing keychain deny", (p: string) => p.replace(keychain, "")],
		["a keychain deny left only in a comment", (p: string) => p.replace(keychain, keychain.replace(/^/gm, "; "))],
		["a missing process-info deny", (p: string) => p.replace(processInfo, "")],
		["an untagged keychain deny", (p: string) => p.replace(keychain, KEYCHAIN_MACH_DENY)],
		["the denies out of order", (p: string) => p.replace(`${keychain}\n${processInfo}`, `${processInfo}\n${keychain}`)],
		["an allow by default", (p: string) => `${p}\n(allow default)`],
		["a bare sysctl-read allow", (p: string) => `${p}\n(allow sysctl-read)`],
		[
			"a bare sysctl-read allow before the denies",
			(p: string) => p.replace("(version 1)", "(version 1)\n(allow sysctl-read)"),
		],
		["a sysctl* allow", (p: string) => `${p}\n(allow sysctl*)`],
		[
			"a sysctl-read allow with a path",
			(p: string) => `${p}\n(allow sysctl-read (sysctl-name "kern.ostype") (literal "/x"))`,
		],
		["every host loopback port", (p: string) => `${p}\n${ALL_LOOPBACK_ALLOW}`],
		["an own port not asked for", (p: string) => `${p}\n${ownPortRules(7000)}`],
		["an extra loopback port", (p: string) => `${p}\n(allow network-outbound (remote ip "localhost:9999"))`],
		["every network operation", (p: string) => `${p}\n(allow network*)`],
		["any host", (p: string) => `${p}\n(allow network-outbound (remote ip "*:443"))`],
		["a proxy port on the wrong side", (p: string) => `${p}\n(allow network-outbound (local ip "localhost:40123"))`],
		[
			"a proxy port allow with two operations",
			(p: string) => `${p}\n(allow network-bind network-outbound (remote ip "localhost:40123"))`,
		],
		["a unix socket", (p: string) => `${p}\n(allow network-outbound (remote unix-socket (path-regex #"^/")))`],
		["an import", (p: string) => `${p}\n(import "bsd.sb")`],
		["an operation after a filter", (p: string) => `${p}\n(allow file-read* (literal "/x") mach-lookup)`],
		["an unbalanced form", (p: string) => `${p}\n(allow file-read*`],
	])("finds %s in an edited profile", { tags: ["conformance"] }, (_what, spoil) =>
		expect(problems(spoil(profile)).length).toBeGreaterThan(0),
	);

	it.each([
		["an empty sysctl prefix", '(allow sysctl-read (sysctl-name-prefix ""))', /sysctl-read without naming/],
		["an empty sysctl name", '(allow sysctl-read (sysctl-name ""))', /sysctl-read without naming/],
		["a sysctl* allow naming a pinned sysctl", '(allow sysctl* (sysctl-name "kern.ostype"))', /every sysctl operation/],
		["a sys* allow", '(allow sys* (sysctl-name "kern.ostype"))', /every sysctl operation/],
		[
			"an unpinned sysctl prefix",
			'(allow sysctl-read (sysctl-name-prefix "kern.procargs"))',
			/sysctl-read without naming/,
		],
		[
			"an unknown broad sysctl prefix",
			'(allow sysctl-read (sysctl-name-prefix "kern."))',
			/sysctl-read without naming/,
		],
		["an unpinned sysctl name", '(allow sysctl-read (sysctl-name "kern.procargs2"))', /sysctl-read without naming/],
		[
			"a pinned sysctl next to an unpinned one",
			'(allow sysctl-read (sysctl-name "kern.ostype") (sysctl-name-prefix "kern.proc"))',
			/sysctl-read without naming/,
		],
	])("names %s in an edited profile", { tags: ["conformance"] }, (_what, rule, problem) =>
		expect(problems(`${profile}\n${rule}`)).toEqual([expect.stringMatching(problem)]),
	);

	it("accepts srt's own sysctl-read allow, every name and prefix pinned", () => {
		expect(profile).toContain('(sysctl-name-prefix "kern.proc.pid.")');
		expect(problems(profile).filter((problem) => problem.includes("sysctl"))).toEqual([]);
	});

	it("refuses a profile srt left untagged, its default deny and both inserted denies included", {
		tags: ["conformance"],
	}, () => {
		const untagged = parseMacosWrap(srtWrap())
			.profile.replaceAll(` (with message "${tag}")`, "")
			.replaceAll(`\n  (with message "${tag}")`, "");
		expect(untagged).not.toContain("with message");
		const inserted = insertMacosRules(untagged);
		expect(inserted).toContain(KEYCHAIN_MACH_DENY);
		expect(macosProfileProblems(inserted, { proxyPorts: PROXY_PORTS })).toEqual([
			"srt's macos profile has no log tag on its default deny",
		]);
		const emptied = profile.replace(`(deny default (with message "${tag}"))`, '(deny default (with message ""))');
		expect(problems(emptied)).toEqual(
			expect.arrayContaining([
				"srt's macos profile has no log tag on its default deny",
				expect.stringMatching(/ikeda's deny \(deny mach-lookup .* without srt's log tag/),
				expect.stringMatching(/ikeda's deny \(deny process-info-pidinfo\) without srt's log tag/),
			]),
		);
	});

	it("refuses a wrap whose command, shell, or environment changed", () => {
		const parsed = parseMacosWrap(edited);
		const options = { proxyPorts: PROXY_PORTS };
		expect(() => assertMacosWrap(edited, { ...parsed, command: "true" }, options)).toThrow(/different command/);
		expect(() => assertMacosWrap(edited, { ...parsed, shell: "/bin/zsh" }, options)).toThrow(/different shell/);
		expect(() => assertMacosWrap(edited, { ...parsed, envArgs: [] }, options)).toThrow(/environment arguments/);
	});

	it("names allowLocalBinding's rules as a problem", () => {
		const open = editMacosWrap.bind(undefined, srtWrap({ allowLocalBinding: true }), { proxyPorts: PROXY_PORTS });
		expect(open).toThrow(/network beyond srt's proxy/);
	});

	it("refuses srt's proxy ports when it is not told them", () => {
		expect(() => editMacosWrap(srtWrap())).toThrow(/network beyond srt's proxy/);
	});
});

describe("the own-port edit", () => {
	it("opens bind, inbound, and loopback connects on the one port", () => {
		const profile = parseMacosWrap(editMacosWrap(srtWrap(), { ownPort: 41234, proxyPorts: PROXY_PORTS })).profile;
		expect(profile).toContain('(allow network-bind (local ip "localhost:41234"))');
		expect(profile).toContain('(allow network-inbound (local ip "localhost:41234"))');
		expect(profile).toContain('(allow network-outbound (remote ip "localhost:41234"))');
		expect(profile).not.toContain('"localhost:*"');
		expect(profile).not.toContain('"*:*"');
		expect(macosProfileProblems(profile, { ownPort: 41234, proxyPorts: PROXY_PORTS })).toEqual([]);
		expect(macosProfileProblems(profile, { proxyPorts: PROXY_PORTS })).toEqual([
			expect.stringMatching(/network beyond .*localhost:41234/),
			expect.stringMatching(/network beyond .*localhost:41234/),
			expect.stringMatching(/network beyond .*localhost:41234/),
		]);
		expect(macosProfileProblems(profile, { ownPort: 41235, proxyPorts: PROXY_PORTS })).toEqual(
			expect.arrayContaining([expect.stringMatching(/own port 41235/)]),
		);
	});

	it.each([0, 65536, 1.5, Number.NaN])("refuses the port %s", (port) =>
		expect(() => ownPortRules(port)).toThrow(/not a TCP port/),
	);
});

describe("srt's own environment names", () => {
	it("are read from the env arguments on macos, and nothing in the command counts", { tags: ["conformance"] }, () => {
		const names = srtSetNames(editMacosWrap(srtWrap(), { proxyPorts: PROXY_PORTS }), "darwin");
		expect(names).toEqual(
			expect.arrayContaining(["SANDBOX_RUNTIME", "HTTP_PROXY", "HTTPS_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"]),
		);
		expect(names).not.toContain("FOO");
	});

	it("are none for a macos wrap that does not parse", () => {
		expect(srtSetNames("env A=1 $(evil)", "darwin")).toEqual([]);
	});

	it("are still bwrap's --setenv names on linux", () => {
		expect(srtSetNames("bwrap --setenv HTTP_PROXY 'x' --bind a b", "linux")).toEqual(["HTTP_PROXY"]);
	});
});
