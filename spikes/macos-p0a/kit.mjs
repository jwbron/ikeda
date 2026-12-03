// ikeda P0a macos spike driver. Started by run.sh, which owns the work dir, the throwaway
// keychain item, and the last-resort cleanup. This file starts srt (library API), runs the
// gates in gates/, cleans up every process it started, and writes the results file.
//
//   node kit.mjs                 normal run (macos, from run.sh)
//   node kit.mjs --only G-0.4    run some gates only (comma-separated ids)
//   node kit.mjs --smoke --out F linux plumbing check: generic probes only, no keychain

import dns from 'node:dns';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

// Put every dns.lookup the proxy makes on the G-0.7 timeline. srt imports lookup from node:dns,
// and syncBuiltinESMExports makes that import see the patched function.
const timeline = [];
const origLookup = dns.lookup;
dns.lookup = function patchedLookup(host, ...rest) {
	timeline.push({ t: performance.now(), kind: 'dns', host });
	return origLookup.call(this, host, ...rest);
};
syncBuiltinESMExports();

const { SandboxManager } = await import('@anthropic-ai/sandbox-runtime');
const { askRefusal, baseConfig, extractProfile, fsForVariant, printableConfig, KEYCHAIN_MACH_DENY, OUTER_PROFILE, TWO_SERVICE_MACH_DENY } =
	await import('./lib/config.mjs');
const { makeSandboxRunner, note } = await import('./lib/context.mjs');
const { groupExists, hostShell, killAllGroups, killGroup } = await import('./lib/exec.mjs');
const { makeRedactor, renderResults } = await import('./lib/report.mjs');
const { jxaReaper, startReaper } = await import('./lib/reaper-client.mjs');
const { makeFilterRequest, ownIPv4 } = await import('./gates/proxy.mjs');

const GATES = [
	await import('./gates/proxy.mjs'), // first, so the decider host has no pooled upstream socket yet
	await import('./gates/keychain.mjs'),
	await import('./gates/procinfo.mjs'),
	await import('./gates/tls.mjs'),
	await import('./gates/dns.mjs'),
	await import('./gates/ipc.mjs'),
	await import('./gates/loopback.mjs'),
	await import('./gates/cleanup.mjs'),
];

const KIT = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const smoke = args.includes('--smoke');
const onlyArg = args.includes('--only') ? args[args.indexOf('--only') + 1] : undefined;
const only = onlyArg ? new Set(onlyArg.split(',')) : undefined;
const mac = process.platform === 'darwin';
if (!mac && !smoke) {
	console.error('kit.mjs runs on macos (use --smoke on linux for a plumbing check)');
	process.exit(2);
}

const log = (s) => process.stderr.write(`${s}\n`);

// The results never carry the machine name: a fixed label names the file and the title.
const LABEL = 'workmac';

// Ctrl-C, kill, or a closed terminal: kill what this run started, then exit 130. run.sh's
// trap then deletes the keychain item, pkills the run tag, and removes the work dir.
const emergency = { cleanup: () => {} };
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
	process.on(sig, async () => {
		log(`${sig}: cleaning up`);
		const hard = setTimeout(() => {
			killAllGroups();
			process.exit(130);
		}, 5000);
		try {
			await emergency.cleanup();
		} catch {
			// best effort, the hard timer still exits
		}
		killAllGroups();
		clearTimeout(hard);
		process.exit(130);
	});
}

async function sh(cmd, env) {
	const r = await hostShell(cmd, { env: env ?? process.env, timeoutMs: 20_000 });
	return r.code === 0 ? r.stdout.trim() : '';
}

async function discoverTools(home) {
	const t = {};
	let brewBin;
	for (const b of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) if (existsSync(b)) brewBin ??= b;
	brewBin ??= (await sh('command -v brew')) || undefined;
	const prefix = brewBin ? await sh(`"${brewBin}" --prefix`) : '';
	const clt = mac ? (await hostShell('xcode-select -p', { timeoutMs: 5000 })).code === 0 : true;
	const nodeDir = dirname(process.execPath);
	const path = [prefix && `${prefix}/bin`, nodeDir, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].filter(Boolean).join(':');
	const find = async (name) => (await sh(`command -v ${name}`, { PATH: path, HOME: home })) || undefined;
	t.brew = brewBin;
	t.node = process.execPath;
	t.npm = existsSync(join(nodeDir, 'npm')) ? join(nodeDir, 'npm') : await find('npm');
	// Prefer Homebrew curl (keg-only, so not on PATH), and say so when only another curl exists.
	t.curlIsBrew = Boolean(prefix && existsSync(`${prefix}/opt/curl/bin/curl`));
	t.curl = t.curlIsBrew ? `${prefix}/opt/curl/bin/curl` : await find('curl');
	t.curlSys = existsSync('/usr/bin/curl') ? '/usr/bin/curl' : undefined;
	// /usr/bin/git and /usr/bin/python3 are Xcode stubs that open an install dialog when the
	// command line tools are missing, so they are used only when the tools are installed.
	const notStub = (p) => (p && (clt || !p.startsWith('/usr/bin/')) ? p : undefined);
	t.git = notStub(prefix && existsSync(`${prefix}/bin/git`) ? `${prefix}/bin/git` : await find('git'));
	t.python = notStub(prefix && existsSync(`${prefix}/bin/python3`) ? `${prefix}/bin/python3` : await find('python3'));
	t.uv = await find('uv');
	t.go = await find('go');
	t.gpgconf = await find('gpgconf');
	return { tools: t, path, prefix, clt };
}

function freePort() {
	return new Promise((resolve) => {
		const s = net.createServer();
		s.listen(0, '127.0.0.1', () => {
			const { port } = s.address();
			s.close(() => resolve(port));
		});
	});
}

function startListener() {
	const state = { hits: 0, port: 0 };
	const server = net.createServer((sock) => {
		sock.on('error', () => {});
		state.hits += 1;
		sock.end('HTTP/1.1 200 OK\r\ncontent-length: 13\r\nconnection: close\r\n\r\nhost-listener');
	});
	return new Promise((resolve) => {
		server.listen(0, '127.0.0.1', () => {
			state.port = server.address().port;
			state.close = () => server.close();
			resolve(state);
		});
	});
}

async function main() {
	const startedAt = new Date().toISOString();
	const home = process.env.HOME;
	const nonce = process.env.IKEDA_P0A_NONCE ?? randomBytes(8).toString('hex');
	const work = process.env.IKEDA_P0A_WORK ?? mkdtempSync(join(tmpdir(), 'ikeda-p0a-smoke-'));
	const ownWork = !process.env.IKEDA_P0A_WORK;
	const outPath = args.includes('--out')
		? args[args.indexOf('--out') + 1]
		: (process.env.IKEDA_P0A_RESULTS ?? join(KIT, `results-${LABEL}-${startedAt.slice(0, 10)}.md`));
	for (const d of ['tmp', 'home', 'markers', 'surv', 'host-tmp']) mkdirSync(join(work, d), { recursive: true });
	writeFileSync(join(work, 'empty-npmrc-user'), '');
	writeFileSync(join(work, 'empty-npmrc-global'), '');
	process.env.CLAUDE_CODE_TMPDIR = join(work, 'tmp');

	const kcFile = process.env.IKEDA_P0A_KC_FILE ?? join(work, 'kc-value-absent');
	let kcValue = '';
	try {
		kcValue = readFileSync(kcFile, 'utf8').trim();
	} catch {
		// no keychain item (smoke mode, or run.sh could not create it)
	}

	const { tools, path, prefix, clt } = await discoverTools(home);
	const ctx = {
		mac,
		smoke,
		kit: KIT,
		work,
		nonce,
		home,
		user: process.env.USER ?? '',
		fakeHome: join(work, 'home'),
		tools,
		sandboxPath: path,
		kcValueFile: kcFile,
		kc: { ok: process.env.IKEDA_P0A_KC_OK === '1' && kcValue.length > 0, value: kcValue },
		canary: process.env.IKEDA_SPIKE_CANARY ?? `ikeda-p0a-canary-absent-${nonce}`,
		sessionMarker: { deny: join(work, 'markers', 'session.deny'), allow: join(work, 'markers', 'session.allow') },
		probes: [],
		timeline,
		deciderEvents: [],
		lastWrapped: {},
		log,
		which: (p) => existsSync(p),
		redact: (s) => s,
	};
	writeFileSync(ctx.sessionMarker.deny, 'marker\n');
	writeFileSync(ctx.sessionMarker.allow, 'marker\n');
	if (tools.python) {
		ctx.pythonUserBase = await sh(`"${tools.python}" -c 'import site; print(site.getuserbase())'`, { PATH: path, HOME: home });
	}

	// srt session. allowedDomains is empty, so every host goes to the ask callback.
	const filterRequest = makeFilterRequest(ctx);
	const sessionFs = fsForVariant({ variant: 'ikeda', home, work, sessionMarker: ctx.sessionMarker.deny, secretFiles: [kcFile] });
	let localBinding = false;
	const configFor = (lb) => baseConfig({ filterRequest, allowLocalBinding: lb, fs: sessionFs });
	// The kit's ask callback refuses IP literals and localhost names the way ikeda will
	// (askRefusal in lib/config.mjs). ctx.rawAsk turns that off for the one G-0.7 probe that
	// records srt's own behavior.
	ctx.rawAsk = false;
	ctx.askRefusals = [];
	const ask = async ({ host, port }) => {
		timeline.push({ t: performance.now(), kind: 'ask', host, port });
		if (host.endsWith('.invalid')) return { allow: false, reason: 'ikeda p0a spike denies .invalid names' };
		const why = ctx.rawAsk ? undefined : askRefusal(host);
		if (why) {
			ctx.askRefusals.push({ host, port, why });
			return { allow: false, reason: `ikeda ask callback refused ${why}` };
		}
		return true;
	};
	await SandboxManager.initialize(configFor(false), ask);
	ctx.setLocalBinding = (lb) => {
		if (lb === localBinding) return;
		SandboxManager.updateConfig(configFor(lb));
		localBinding = lb;
	};
	ctx.sandbox = makeSandboxRunner(ctx, SandboxManager);
	ctx.violations = () => {
		const store = SandboxManager.getSandboxViolationStore();
		const v = store.getViolations?.(60) ?? [];
		return v.map((x) => x.line).join('\n');
	};
	const proxyToken = SandboxManager.getProxyAuthToken() ?? '';
	ctx.caKeyPath = SandboxManager.getMitmCA()?.keyPath;
	ctx.redact = makeRedactor({
		secrets: [
			{ value: kcValue, label: 'throwaway-value' },
			{ value: proxyToken, label: 'proxy-token' },
			{ value: ownIPv4() ?? '', label: 'own-ip' },
		],
		home,
		words: [
			{ value: ctx.user, label: 'user' },
			{ value: hostname().split('.')[0], label: 'host' },
		],
	});

	ctx.listener = await startListener();
	ctx.ownPort = await freePort();
	const argMarker = `ikeda-p0a-${nonce}-argmarker`;
	const envMarker = `ikeda-p0a-${nonce}-envmarker`;
	const target = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 600000)', argMarker], {
		env: { IKEDA_P0A_MARKER: envMarker, PATH: '/usr/bin:/bin' },
		detached: true,
		stdio: 'ignore',
	});
	let targetAlive = true;
	target.once('exit', () => {
		targetAlive = false;
	});
	ctx.target = { pid: target.pid, argMarker, envMarker };
	const killTarget = () => {
		if (targetAlive && groupExists(target.pid)) killGroup(target.pid);
	};
	emergency.cleanup = async () => {
		killTarget();
		if (ctx.reaper) {
			await ctx.reaper.req({ op: 'reap', ...ctx.sessionMarker }, 3000).catch(() => {});
			ctx.reaper.stop();
		}
		await SandboxManager.reset().catch(() => {});
	};
	// G-0.3 mechanisms. The python one, when available, also does the final session sweep,
	// otherwise the JXA one does.
	if (mac && tools.python) ctx.pyReaper = startReaper(tools.python, join(KIT, 'helpers', 'reaper.py'), { PATH: path, HOME: home });
	if (mac) ctx.jxaReaper = jxaReaper(KIT, await sh('uname -m'), hostShell);
	ctx.reaper = ctx.pyReaper ?? ctx.jxaReaper;
	await new Promise((res) => setTimeout(res, 300));

	const gates = [];
	try {
		for (const g of GATES) {
			if (only && !only.has(g.gate.id)) continue;
			gates.push({ ...g.gate });
			log(`== ${g.gate.id} ${g.gate.title}`);
			try {
				await g.run(ctx);
			} catch (err) {
				note(ctx, { gate: g.gate.id, id: 'crash', title: 'gate crashed', must: true, verdict: 'ERROR', note: String(err?.message ?? err), output: String(err?.stack ?? err) });
			}
		}
	} finally {
		// Cleanup: every process under any profile this run generated, the target, the
		// process groups we started, the listener, and srt itself.
		if (ctx.reaper) {
			try {
				const r = await ctx.reaper.req({ op: 'reap', ...ctx.sessionMarker });
				log(`cleanup: reaped ${r.killed?.length ?? 0} leftover sandboxed processes`);
			} catch (err) {
				log(`cleanup: reaper failed: ${err.message}`);
			}
			ctx.reaper.stop();
		}
		killTarget();
		killAllGroups();
		ctx.listener.close();
		await SandboxManager.reset();
	}

	const env = [
		['kit', `ikeda spikes/macos-p0a, srt ${JSON.parse(readFileSync(join(KIT, '..', 'node_modules', '@anthropic-ai', 'sandbox-runtime', 'package.json'), 'utf8')).version}`],
		['macos', mac ? (await sh('sw_vers -productVersion')) + ` (${await sh('sw_vers -buildVersion')})` : 'not macos (smoke run)'],
		['arch', await sh('uname -m')],
		['node', `${process.version} at ${tools.node}`],
		['xcode command line tools', clt ? 'installed' : 'not installed'],
		['homebrew prefix', prefix || 'none'],
		...Object.entries(tools).map(([k, v]) => [`tool ${k}`, v ?? 'not found']),
		['python3 version', tools.python ? await sh(`"${tools.python}" --version`) : 'n/a'],
		['curl version', tools.curl ? (await sh(`"${tools.curl}" --version`)).split('\n')[0] : 'n/a'],
		['git version', tools.git ? await sh(`"${tools.git}" --version`) : 'n/a'],
		['uv version', tools.uv ? await sh(`"${tools.uv}" --version`) : 'n/a'],
		['go version', tools.go ? await sh(`"${tools.go}" version`) : 'n/a'],
		['brew version', tools.brew ? (await sh(`"${tools.brew}" --version`)).split('\n')[0] : 'n/a'],
		['system proxy flags (scutil --proxy, Enable lines only)', mac ? (await sh("scutil --proxy | grep -E 'Enable' | tr -s ' '")) || 'none' : 'n/a'],
		['proxy variables in the shell that ran the kit (names only)', Object.keys(process.env).filter((k) => /_proxy$/i.test(k)).join(', ') || 'none'],
	];
	const appendix = [{ title: 'srt session configuration', body: JSON.stringify(printableConfig(configFor(false)), null, 2) }];
	const edited = ctx.lastWrapped['ikeda +edited'];
	if (edited) appendix.push({ title: 'Seatbelt profile of the last ikeda-variant wrap (srt output plus the injected denies)', body: extractProfile(edited) ?? 'could not extract' });
	if (mac) {
		appendix.push({ title: 'injected keychain denies (ikeda and mach-only variants)', body: KEYCHAIN_MACH_DENY });
		appendix.push({ title: 'injected denies of the two-services variant', body: TWO_SERVICE_MACH_DENY });
		appendix.push({ title: 'outer-layer profile', body: OUTER_PROFILE });
	}
	const notes = [
		'Variants: srt-default is srt 0.0.83 as generated. mach-only and ikeda insert the full keychain deny list, two-services only com.apple.SecurityServer and com.apple.securityd.xpc. Any label with +edited ran srt profile text that the kit changed after wrapWithSandbox returned it (rules inserted after srt last mach-lookup allow), and +outer ran srt unedited command inside a second sandbox-exec. Both are the candidate fallback for G-0.1, since srt has no configuration for added Seatbelt rules. lb-on is allowLocalBinding set through srt configuration. +edited:own-port adds bind and inbound allows plus loopback connects to one host-assigned port.',
		'The kit ask callback refuses IP literals and localhost names the way ikeda will (docs/evidence/G-0.7.md), since srt skips its resolved-address check for IP literals. One G-0.7 INFO probe turns that off to record srt raw behavior.',
		'From srt 0.0.83 source (F-0.1): the default macos profile allows mach-lookup to com.apple.SecurityServer and com.apple.securityd.xpc, allowLocalBinding opens connects to every host loopback port, srt does not set NODE_USE_ENV_PROXY on macos, and the ephemeral TLS-termination CA key is written under the driver TMPDIR (here the work dir) with no read deny from srt.',
	];
	const text = renderResults({
		title: `ikeda P0a macos spike results: ${LABEL}`,
		startedAt,
		finishedAt: new Date().toISOString(),
		gates,
		probes: ctx.probes,
		env: env.map(([k, v]) => [k, ctx.redact(v)]),
		notes,
		appendix: appendix.map((a) => ({ ...a, body: ctx.redact(a.body) })),
	});
	writeFileSync(outPath, text);
	if (ownWork) rmSync(work, { recursive: true, force: true });
	log(`results written to ${outPath}`);
}

main().then(
	() => process.exit(0),
	(err) => {
		log(String(err?.stack ?? err));
		killAllGroups();
		process.exit(1);
	},
);
