// Pure helpers: srt configurations for each probe variant, and the Seatbelt rules the kit adds.
// Nothing here touches the disk, the network, or the keychain, so selftest.mjs runs it on linux.

// srt 0.0.83 has no configuration key that adds a deny rule to the macos Seatbelt profile.
// `allowMachLookup` only adds allows, and the default profile already allows
// com.apple.SecurityServer and com.apple.securityd.xpc (dist/sandbox/macos-sandbox-utils.js).
// So the kit adds its denies by editing the profile text inside the wrapped command string,
// right after the last mach-lookup allow srt emits. Seatbelt applies the last matching rule,
// so a deny placed after the allows wins (srt relies on the same ordering for its own unlink denies).
export const MACH_ANCHOR = '(allow mach-lookup (global-name "com.apple.SecurityServer"))';

export const KEYCHAIN_MACH_DENY = [
	'; ikeda p0a spike: keychain and credential services',
	'(deny mach-lookup',
	'  (global-name "com.apple.SecurityServer")',
	'  (global-name "com.apple.securityd")',
	'  (global-name "com.apple.securityd.xpc")',
	'  (global-name "com.apple.secd")',
	'  (global-name "com.apple.trustd")',
	'  (global-name "com.apple.trustd.agent")',
	'  (global-name "com.apple.authd")',
	'  (global-name "com.apple.CoreAuthentication.daemon")',
	'  (global-name "com.apple.CoreAuthentication.agent")',
	'  (global-name-prefix "com.apple.security.")',
	'  (global-name-prefix "com.apple.securityd.")',
	'  (global-name-prefix "com.apple.ctkd.")',
	')',
].join('\n');

// Only the two keychain services srt's default profile allows. Running the clients under this
// variant pins a client failure to these two services rather than to the wider list above.
export const TWO_SERVICE_MACH_DENY = [
	'; ikeda p0a spike: only the two keychain services srt allows by default',
	'(deny mach-lookup',
	'  (global-name "com.apple.SecurityServer")',
	'  (global-name "com.apple.securityd.xpc")',
	')',
].join('\n');

export const VARIANTS = ['srt-default', 'mach-only', 'two-services', 'ikeda'];

/** The mach-lookup denies a variant inserts into srt's profile, or undefined for none. */
export function machDenyFor(variant) {
	if (variant === 'ikeda' || variant === 'mach-only') return KEYCHAIN_MACH_DENY;
	if (variant === 'two-services') return TWO_SERVICE_MACH_DENY;
	return undefined;
}

/**
 * Insert Seatbelt rules into a command string returned by SandboxManager.wrapWithSandbox on macos.
 * The profile travels single-quoted (srt's quote() in dist/utils/shell-quote.js), so the rules
 * must not contain a single quote. Throws unless the anchor occurs exactly once.
 */
export function addSeatbeltRules(wrapped, rules, anchor = MACH_ANCHOR) {
	if (rules.includes("'")) throw new Error('Seatbelt rules must not contain a single quote');
	const first = wrapped.indexOf(anchor);
	if (first === -1) throw new Error('anchor not found in wrapped command: srt profile layout changed');
	if (wrapped.indexOf(anchor, first + anchor.length) !== -1) throw new Error('anchor occurs more than once');
	const end = first + anchor.length;
	return `${wrapped.slice(0, end)}\n${rules}${wrapped.slice(end)}`;
}

/** POSIX single-quote one argument, the way srt's quote() does. */
export function shQuote(s) {
	return `'${String(s).replace(/'/g, `'"'"'`)}'`;
}

/**
 * The outer-layer candidate: a second sandbox-exec around srt's whole command, whose profile
 * allows everything except the keychain services. srt's own profile is left as generated.
 * Whether Seatbelt lets the inner sandbox-exec apply under an outer profile is what G-0.1 records.
 */
export const OUTER_PROFILE = `(version 1)\n(allow default)\n${KEYCHAIN_MACH_DENY}\n`;

export function wrapOuterLayer(wrapped, profile = OUTER_PROFILE) {
	return `/usr/bin/sandbox-exec -p ${shQuote(profile)} /bin/sh -c ${shQuote(wrapped)}`;
}

/**
 * Injected local-binding rules (G-0.5a and G-0.15 third variant), added to a profile generated
 * with allowLocalBinding off. Bind and accept are allowed on any local address, and outbound
 * connects to loopback are allowed only to the ports the host assigned to this command.
 * Seatbelt's ip filter takes "host:port" where host is "localhost" or "*" and port is a number
 * or "*" (srt's comments in dist/sandbox/macos-sandbox-utils.js), so "the ports this command
 * bound" cannot be written: the host has to hand the command its ports in advance.
 */
export function ownPortRules(ports) {
	return [
		'; ikeda p0a spike: local binding, loopback connects only to assigned ports',
		'(allow network-bind (local ip "*:*"))',
		'(allow network-inbound (local ip "*:*"))',
		...ports.map((p) => `(allow network-outbound (remote ip "localhost:${Number(p)}"))`),
	].join('\n');
}

/** Pull the Seatbelt profile back out of a wrapped macos command, for the results appendix. */
export function extractProfile(wrapped) {
	const start = wrapped.indexOf("/usr/bin/sandbox-exec -p '");
	if (start === -1) return undefined;
	const from = start + "/usr/bin/sandbox-exec -p '".length;
	let out = '';
	let i = from;
	// srt's quote() writes a single quote inside an argument as '"'"'
	while (i < wrapped.length) {
		if (wrapped.startsWith(`'"'"'`, i)) {
			out += "'";
			i += 5;
			continue;
		}
		if (wrapped[i] === "'") return out;
		out += wrapped[i];
		i += 1;
	}
	return undefined;
}

// The ranges the design adds on top of srt's own resolved-address denies (design.md "Network").
export const PRIVATE_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7'];

/**
 * The session configuration passed to SandboxManager.initialize. allowedDomains is empty so
 * every host goes to the ask callback, as in the design (the network is open, first contact is judged).
 */
export function baseConfig({ filterRequest, allowLocalBinding = false, fs }) {
	return {
		network: {
			allowedDomains: [],
			deniedDomains: [],
			deniedResolvedAddresses: PRIVATE_RANGES,
			allowLocalBinding,
			tlsTerminate: {},
			...(filterRequest ? { filterRequest } : {}),
		},
		filesystem: fs,
	};
}

/**
 * Filesystem policy for one wrap.
 * - every variant read-denies the session marker (G-0.3 cleanup finds our processes by it)
 *   and the file holding the throwaway keychain value
 * - `ikeda` and `mach-only` also get KEYCHAIN_MACH_DENY added to the profile (see needsMachDeny)
 * - `ikeda` also read-denies ~/Library/Keychains
 * - extraDenyRead carries a per-command marker for the G-0.3 runs
 */
export function fsForVariant({ variant, home, work, sessionMarker, secretFiles = [], extraDenyRead = [] }) {
	const denyRead = [sessionMarker, ...secretFiles, ...extraDenyRead];
	if (variant === 'ikeda') denyRead.push(`${home}/Library/Keychains`);
	if (!VARIANTS.includes(variant)) throw new Error(`unknown variant ${variant}`);
	return { denyRead, allowWrite: [work], denyWrite: [] };
}

export function needsMachDeny(variant) {
	return machDenyFor(variant) !== undefined;
}

/**
 * The kit's ask callback refusal, as ikeda will do it (docs/evidence/G-0.7.md "Independent review"):
 * canonicalize the host the way srt will dial it (WHATWG URL parsing, which also reads IPv4 shorthand
 * such as 127.1, 2130706433, 0x7f000001, and 0177.0.0.1, unbracketing, mapping ::ffff:, stripping a
 * trailing dot) and refuse an IP literal or a name equal to or ending in localhost. srt skips its own
 * resolved-address check for IP literals (dist/sandbox/resolved-address-guard.js, isIP(hostname)) and
 * allows localhost names to loopback on purpose, so without this an allowed literal is dialed.
 * Returns a refusal reason, or undefined when the host may go on to srt.
 */
export function askRefusal(rawHost) {
	let h = String(rawHost ?? '').trim().toLowerCase();
	if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
	let canon;
	try {
		canon = new URL(`http://${h.includes(':') ? `[${h}]` : h}/`).hostname;
	} catch {
		return 'unparsable host';
	}
	if (canon.startsWith('[') && canon.endsWith(']')) canon = canon.slice(1, -1);
	canon = canon.replace(/\.+$/, '');
	const mapped = canon.match(/^::ffff:(.+)$/);
	if (mapped) {
		const tail = mapped[1];
		const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
		canon = hex
			? [Number.parseInt(hex[1], 16) >> 8, Number.parseInt(hex[1], 16) & 255, Number.parseInt(hex[2], 16) >> 8, Number.parseInt(hex[2], 16) & 255].join('.')
			: tail;
	}
	if (/^[0-9.]+$/.test(canon) && canon.split('.').length === 4) return `IP literal ${canon}`;
	if (canon.includes(':')) return `IP literal ${canon}`;
	if (canon === 'localhost' || canon.endsWith('.localhost')) return `localhost name ${canon}`;
	return undefined;
}

/** A JSON-safe copy of a config (functions dropped), for the results appendix. */
export function printableConfig(config) {
	return JSON.parse(JSON.stringify(config, (k, v) => (typeof v === 'function' ? `<function ${k}>` : v)));
}
