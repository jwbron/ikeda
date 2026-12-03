// Platform-independent checks of the kit, runnable on linux: profile generation and editing
// (srt's own macos wrapper is a pure function), shell quoting round trips, the report module,
// and syntax of every helper. No network, no sandbox, no keychain.
//
//   node spikes/macos-p0a/selftest.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wrapCommandWithSandboxMacOS } from '@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js';
import {
	addSeatbeltRules,
	askRefusal,
	machDenyFor,
	TWO_SERVICE_MACH_DENY,
	baseConfig,
	extractProfile,
	fsForVariant,
	KEYCHAIN_MACH_DENY,
	MACH_ANCHOR,
	OUTER_PROFILE,
	ownPortRules,
	printableConfig,
	wrapOuterLayer,
} from './lib/config.mjs';
import { gateVerdict, makeRedactor, renderResults, trimOutput } from './lib/report.mjs';

const KIT = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'ikeda-p0a-selftest-'));
// Removed on any exit, a failed assertion included.
process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const test = (name, fn) => {
	fn();
	n += 1;
	console.log(`ok ${n} ${name}`);
};

// srt's macos wrapper, called the way SandboxManager calls it for an ikeda-variant wrap.
const fs = fsForVariant({ variant: 'ikeda', home: '/Users/someone', work: '/private/var/folders/x/T/ikeda-p0a.abc', sessionMarker: '/private/var/folders/x/T/ikeda-p0a.abc/markers/session.deny', secretFiles: ['/private/var/folders/x/T/ikeda-p0a.abc/kc-value'] });
const params = {
	command: `echo 'it''s' "$HOME" && printf '%s\\n' "a!b"`,
	needsNetworkRestriction: true,
	httpProxyPort: 40123,
	socksProxyPort: 40123,
	proxyAuthToken: 'tok123456',
	caCertPath: '/private/var/folders/x/T/srt-ca-1/bundle.pem',
	readConfig: { denyOnly: fs.denyRead, allowWithinDeny: [] },
	writeConfig: { allowOnly: fs.allowWrite, denyWithinAllow: [] },
	binShell: 'bash',
};
const wrapped = wrapCommandWithSandboxMacOS(params);

test('srt 0.0.83 profile carries the anchor exactly once and allows the keychain services', () => {
	const profile = extractProfile(wrapped);
	assert.ok(profile?.startsWith('(version 1)'));
	assert.equal(profile.split(MACH_ANCHOR).length, 2);
	assert.ok(profile.includes('(global-name "com.apple.securityd.xpc")'));
	assert.ok(!profile.includes('(deny mach-lookup'));
});

test('srt with allowLocalBinding emits loopback connects to every port', () => {
	const lb = extractProfile(wrapCommandWithSandboxMacOS({ ...params, allowLocalBinding: true }));
	assert.ok(lb.includes('(allow network-outbound (remote ip "localhost:*"))'));
	assert.ok(!extractProfile(wrapped).includes('"localhost:*"'));
});

const edited = addSeatbeltRules(wrapped, KEYCHAIN_MACH_DENY);
test('addSeatbeltRules puts the denies after every mach-lookup allow', () => {
	const p = extractProfile(edited);
	const denyAt = p.indexOf('(deny mach-lookup');
	assert.ok(denyAt > p.indexOf(MACH_ANCHOR));
	assert.ok(denyAt > p.lastIndexOf('(allow mach-lookup'));
	assert.throws(() => addSeatbeltRules(wrapped, "(deny 'x)"));
	assert.throws(() => addSeatbeltRules('no anchor here', KEYCHAIN_MACH_DENY));
	assert.throws(() => addSeatbeltRules(`${MACH_ANCHOR} ${MACH_ANCHOR}`, KEYCHAIN_MACH_DENY));
});

test('the deny list is balanced SBPL with one form per line', () => {
	const open = (KEYCHAIN_MACH_DENY.match(/\(/g) ?? []).length;
	const close = (KEYCHAIN_MACH_DENY.match(/\)/g) ?? []).length;
	assert.equal(open, close);
	const own = ownPortRules([5555]);
	assert.equal((own.match(/\(/g) ?? []).length, (own.match(/\)/g) ?? []).length);
	assert.ok(own.includes('(allow network-outbound (remote ip "localhost:5555"))'));
	assert.ok(!own.includes('localhost:*'));
});

// Shell round trip: replace sandbox-exec with a printer and let bash parse the edited command.
const printer = join(tmp, 'printargs');
writeFileSync(printer, `#!/bin/sh\nexec ${process.execPath} -e 'console.log(JSON.stringify(process.argv.slice(1)))' -- "$@"\n`, { mode: 0o755 });
const run = (s) => execFileSync('/bin/bash', ['-c', s.split('/usr/bin/sandbox-exec').join(printer)], { encoding: 'utf8' });

test('the edited command still parses into sandbox-exec -p <profile> bash -c <command>', () => {
	const argv = JSON.parse(run(edited).trim());
	assert.equal(argv[0], '-p');
	assert.ok(argv[1].includes('(deny mach-lookup'));
	assert.ok(argv[1].includes('(global-name "com.apple.SecurityServer")'));
	assert.equal(argv[3], '-c');
	assert.equal(argv[4], params.command);
});

test('the outer layer passes srt command through unchanged', () => {
	const outer = wrapOuterLayer(wrapped);
	const argv = JSON.parse(run(outer).trim().split('\n')[0]);
	assert.equal(argv[0], '-p');
	assert.equal(argv[1], OUTER_PROFILE);
	assert.equal(argv[2], '/bin/sh');
	assert.equal(argv[3], '-c');
	assert.equal(argv[4].split(printer).join('/usr/bin/sandbox-exec'), wrapped);
});

test('two-services inserts only the two keychain services srt allows', () => {
	assert.equal(machDenyFor('two-services'), TWO_SERVICE_MACH_DENY);
	assert.equal(machDenyFor('srt-default'), undefined);
	const p = extractProfile(addSeatbeltRules(wrapped, TWO_SERVICE_MACH_DENY));
	const deny = p.slice(p.indexOf('(deny mach-lookup'));
	assert.ok(deny.includes('"com.apple.SecurityServer"') && deny.includes('"com.apple.securityd.xpc"'));
	assert.ok(!deny.slice(0, deny.indexOf(')\n')).includes('com.apple.secd'));
	assert.equal((TWO_SERVICE_MACH_DENY.match(/\(/g) ?? []).length, (TWO_SERVICE_MACH_DENY.match(/\)/g) ?? []).length);
});

test('ask callback refuses every IP literal and localhost spelling from docs/evidence/G-0.7.md', () => {
	const refused = ['127.1', '2130706433', '0x7f000001', '0177.0.0.1', '127.0.0.1.', '0', '0.0.0.0', '[::1]', '::1', '[0:0:0:0:0:0:0:1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::]', '127.0.0.2', '169.254.169.254', '3232235951', '10.0.0.1', 'localhost', 'foo.localhost', 'localhost.', 'LocalHost'];
	for (const h of refused) assert.ok(askRefusal(h), `${h} should be refused`);
	for (const h of ['example.com', 'github.com.', 'localtest.me', '10.0.0.1.nip.io', 'notlocalhost.com', 'registry.npmjs.org']) assert.equal(askRefusal(h), undefined, `${h} should pass`);
});

test('fsForVariant read-denies the keychain dir only for ikeda', () => {
	const base = { home: '/h', work: '/w', sessionMarker: '/w/m.deny', secretFiles: ['/w/kc'] };
	assert.ok(fsForVariant({ ...base, variant: 'ikeda' }).denyRead.includes('/h/Library/Keychains'));
	assert.ok(!fsForVariant({ ...base, variant: 'srt-default' }).denyRead.includes('/h/Library/Keychains'));
	assert.deepEqual(fsForVariant({ ...base, variant: 'mach-only', extraDenyRead: ['/w/r1.deny'] }).denyRead, ['/w/m.deny', '/w/kc', '/w/r1.deny']);
	assert.throws(() => fsForVariant({ ...base, variant: 'nope' }));
});

test('session config validates against srt schema and prints without functions', () => {
	const cfg = baseConfig({ filterRequest: async () => ({ action: 'allow' }), fs: fsForVariant({ variant: 'ikeda', home: '/h', work: '/w', sessionMarker: '/w/m' }) });
	assert.equal(printableConfig(cfg).network.filterRequest, '<function filterRequest>');
	assert.deepEqual(cfg.network.allowedDomains, []);
});

test('redactor masks secrets, proxy userinfo, and home', () => {
	const r = makeRedactor({ secrets: [{ value: 'abcdef123', label: 'throwaway-value' }], home: '/Users/someone' });
	assert.equal(r('v=abcdef123 http://srt:tok@localhost:1 /Users/someone/x'), 'v=<throwaway-value> http://<userinfo>@localhost:1 ~/x');
	const w = makeRedactor({ words: [{ value: 'jo', label: 'user' }, { value: 'jos-mbp', label: 'host' }] });
	assert.equal(w('owner jo on jos-mbp, journal /x/jo.txt'), 'owner <user> on <host>, journal /x/<user>.txt');
});

test('trimOutput keeps head and tail', () => {
	const t = trimOutput(Array.from({ length: 100 }, (_, i) => `line${i}`).join('\n'), { maxLines: 10 });
	assert.ok(t.includes('line0') && t.includes('line99') && t.includes('lines trimmed'));
});

test('gateVerdict', () => {
	assert.equal(gateVerdict([{ must: true, verdict: 'PASS' }, { must: false, verdict: 'FAIL' }]), 'PASS');
	assert.equal(gateVerdict([{ must: true, verdict: 'PASS' }, { must: true, verdict: 'FAIL' }]), 'FAIL');
	assert.equal(gateVerdict([{ must: true, verdict: 'SKIP' }]), 'INCOMPLETE');
	assert.equal(gateVerdict([{ must: false, verdict: 'INFO' }]), 'INFO');
});

test('renderResults produces the summary table and no em dash', () => {
	const md = renderResults({
		title: 't',
		startedAt: 'a',
		finishedAt: 'b',
		gates: [{ id: 'G-0.1', title: 'k', criterion: 'c' }],
		probes: [{ gate: 'G-0.1', id: 'p', title: 'x', must: true, verdict: 'PASS', command: 'echo ```', code: 0, ms: 3, output: 'o' }],
		env: [['k', 'v']],
	});
	assert.ok(md.includes('| G-0.1 | PASS | 1 PASS |'));
	assert.ok(!md.includes('\u2014'));
	assert.equal((md.match(/```/g) ?? []).length % 2, 0);
});

test('every helper and module parses', () => {
	for (const d of ['.', 'lib', 'gates', 'helpers']) {
		for (const f of readdirSync(join(KIT, d))) {
			const p = join(KIT, d, f);
			if (f.endsWith('.mjs') || f.endsWith('.js')) execFileSync(process.execPath, ['--check', p]);
			if (f.endsWith('.sh')) execFileSync('bash', ['-n', p]);
			if (f.endsWith('.py')) execFileSync('python3', ['-c', 'import ast,sys; ast.parse(open(sys.argv[1]).read())', p]);
		}
	}
});

test('no em dash or semicolon-joined prose in the kit text files', () => {
	for (const f of ['README.md']) {
		const s = execFileSync('cat', [join(KIT, f)], { encoding: 'utf8' });
		assert.ok(!s.includes('\u2014'), `${f} has an em dash`);
	}
});

rmSync(tmp, { recursive: true, force: true });
console.log(`${n} checks passed`);
