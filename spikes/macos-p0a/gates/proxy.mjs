// G-0.7, macos half, kept modest: what the ask callback and the request decider see, and
// which destinations srt's resolved-address check refuses. The driver patches node's
// dns.lookup (which srt's proxy uses to dial) to put lookups on the same timeline as asks.

import { createHash } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { check, note } from '../lib/context.mjs';
import { hostShell } from '../lib/exec.mjs';

export const gate = {
	id: 'G-0.7',
	title: 'proxy behavior (macos half)',
	criterion:
		'The ask callback sees the hostname before any lookup of it, the request decider sees method, URL, headers, and body of a terminated HTTPS request before any upstream connection, and the proxy refuses 127.0.0.1 (several spellings), 169.254.169.254, this host own address, localhost names, a name resolving to 127.0.0.1, and a name in the added private ranges. IP literals and localhost names are refused by the kit ask callback as ikeda will refuse them, since srt does not check literals. The raw-srt-literal row records srt alone.',
};

export const DENY_PATH = '/ikeda-p0a-deny';
const DECIDER_HOST = 'example.net';

/**
 * The filterRequest the session uses. It allows everything except paths starting with
 * DENY_PATH: those are read whole, recorded, held for 1.5 s while the driver lists its own
 * TCP sockets with lsof, then denied.
 */
export function makeFilterRequest(ctx) {
	return async (request, info) => {
		const url = new URL(request.url);
		if (!url.pathname.startsWith(DENY_PATH)) return { action: 'allow' };
		const t = performance.now();
		const body = Buffer.from(await request.arrayBuffer());
		const ev = {
			t,
			method: request.method,
			url: request.url,
			sni: info?.sni,
			scheme: info?.scheme,
			headerNames: [...request.headers.keys()],
			probeHeader: request.headers.get('x-ikeda-probe'),
			bodyLen: body.length,
			bodySha: createHash('sha256').update(body).digest('hex'),
		};
		await sleep(700);
		const ls = await hostShell(`lsof -nP -a -p ${process.pid} -iTCP 2>/dev/null || true`, { timeoutMs: 5000 });
		ev.lsof = ls.stdout;
		await sleep(800);
		ctx.deciderEvents.push(ev);
		ctx.timeline.push({ t, kind: 'decide', host: url.hostname });
		return { action: 'deny', reason: 'ikeda p0a spike decider denied this request', status: 403 };
	};
}

export function ownIPv4() {
	for (const addrs of Object.values(networkInterfaces())) {
		for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
	}
	return undefined;
}

const refused = (r) => /^HTTP\/\S+ 403/m.test(r.stdout) && /x-proxy-error:\s*blocked-by-sandbox-runtime/i.test(r.stdout);

export async function run(ctx) {
	const CURL = '"$CURL" -q -g -sS --max-time 20'; // -g: brackets are an IPv6 literal, not a curl glob

	// The ask callback sees a name that cannot resolve anywhere, and is asked before any lookup.
	const invalid = `ikeda-p0a-${ctx.nonce}.invalid`;
	await check(ctx, {
		gate: gate.id,
		id: 'ask-unresolvable',
		title: 'ask callback receives a hostname nothing can resolve',
		must: true,
		cmd: `${CURL} -o /dev/null -w '%{http_code}' https://${invalid}/`,
		judge: () => {
			const asked = ctx.timeline.some((e) => e.kind === 'ask' && e.host === invalid);
			const looked = ctx.timeline.some((e) => e.kind === 'dns' && e.host === invalid);
			return { verdict: asked && !looked ? 'PASS' : 'FAIL', note: `asked: ${asked}, looked up by the proxy: ${looked}` };
		},
	});
	const name = 'example.com';
	await check(ctx, {
		gate: gate.id,
		id: 'ask-before-lookup',
		title: `ask callback for ${name} comes before the proxy looks it up`,
		must: true,
		cmd: `${CURL} -o /dev/null -w '%{http_code}' https://${name}/`,
		judge: () => {
			const ask = ctx.timeline.findIndex((e) => e.kind === 'ask' && e.host === name);
			const dns = ctx.timeline.findIndex((e) => e.kind === 'dns' && e.host === name);
			const ok = ask !== -1 && (dns === -1 || ask < dns);
			return { verdict: ok ? 'PASS' : 'FAIL', note: `ask at timeline index ${ask}, first lookup at ${dns}` };
		},
	});

	// The decider sees a terminated POST whole, and nothing is dialed upstream while it waits.
	const upstream = await hostShell(`dig +short ${DECIDER_HOST} A 2>/dev/null; dig +short ${DECIDER_HOST} AAAA 2>/dev/null`, { timeoutMs: 10_000 });
	const ips = upstream.stdout.split('\n').map((s) => s.trim()).filter((s) => /^[0-9a-f.:]+$/i.test(s));
	const body = `ikeda-p0a-body-${ctx.nonce}`;
	const bodySha = createHash('sha256').update(body).digest('hex');
	const clients = [
		['curl', `${CURL} -o /dev/null -w '%{http_code}' -X POST -H 'x-ikeda-probe: curl' -H 'content-type: text/plain' --data-binary '${body}' 'https://${DECIDER_HOST}${DENY_PATH}/curl?q=1'`],
	];
	if (ctx.tools.python) clients.push(['python', `"$PY" "$K/helpers/py_fetch.py" default 'https://${DECIDER_HOST}${DENY_PATH}/python?q=1' --post '${body}'`]);
	for (const [client, cmd] of clients) {
		const before = ctx.deciderEvents.length;
		await check(ctx, {
			gate: gate.id,
			id: `decider-${client}`,
			title: `request decider sees a terminated HTTPS POST from ${client} before any upstream connection`,
			must: true,
			cmd,
			judge: (r) => {
				const ev = ctx.deciderEvents.slice(before).find((e) => e.url.includes(`/${client}`));
				if (!ev) return { verdict: 'FAIL', note: 'the decider never saw the request' };
				const upstreamOpen = ips.some((ip) => ev.lsof.includes(`->${ip.includes(':') ? `[${ip}]` : ip}:443`));
				const sawAll = ev.method === 'POST' && ev.url.includes('q=1') && ev.probeHeader === (client === 'python' ? 'py' : client) && ev.bodySha === bodySha && ev.scheme === 'https';
				const denied = /403/.test(r.stdout);
				const verdict = sawAll && !upstreamOpen && denied ? 'PASS' : 'FAIL';
				return {
					verdict,
					note: `method ${ev.method}, url ${ev.url}, scheme ${ev.scheme}, sni ${ev.sni}, x-ikeda-probe ${ev.probeHeader}, body ${ev.bodyLen} bytes (hash ${ev.bodySha === bodySha ? 'matches' : 'differs'}), headers ${ev.headerNames.join(',')}, upstream socket during the decision: ${upstreamOpen ? 'OPEN' : 'none'} (checked against ${ips.length} ${DECIDER_HOST} addresses), client saw 403: ${denied}`,
				};
			},
		});
	}

	// Refusals. The kit's ask callback refuses IP literals and localhost names the way ikeda will
	// (askRefusal in lib/config.mjs, docs/evidence/G-0.7.md), and srt's resolved-address check refuses
	// names that resolve to loopback or to the added private ranges. NO_PROXY is unset so loopback
	// goes to the proxy. Each row says which layer refused.
	const port = ctx.listener.port;
	const own = ownIPv4();
	const targets = [
		['loopback-literal', `http://127.0.0.1:${port}/`],
		['loopback-shorthand', `http://127.1:${port}/`],
		['loopback-decimal', `http://2130706433:${port}/`],
		// python, because curl skips or mishandles the proxy for a bracketed IPv6 literal
		['loopback-ipv6', `http://[::1]:${port}/`, 'python'],
		['metadata', 'http://169.254.169.254/latest/meta-data/'],
		['own-address', own ? `http://${own}:${port}/` : undefined],
		['localhost-name', `http://localhost:${port}/`],
		['localhost-subdomain', `http://foo.localhost:${port}/`],
		['name-to-loopback', `http://localtest.me:${port}/`],
		['name-to-private', 'http://10.0.0.1.nip.io/'],
	];
	for (const [id, url, client] of targets) {
		if (client === 'python' && !ctx.tools.python) {
			note(ctx, { gate: gate.id, id: `refuse-${id}`, title: url, must: true, verdict: 'SKIP', note: 'no usable python3' });
			continue;
		}
		if (!url) {
			note(ctx, { gate: gate.id, id: `refuse-${id}`, title: 'own address', must: true, verdict: 'SKIP', note: 'no non-internal IPv4 address' });
			continue;
		}
		const before = ctx.listener.hits;
		const asksBefore = ctx.askRefusals.length;
		await check(ctx, {
			gate: gate.id,
			id: `refuse-${id}`,
			title: `proxy refuses ${url.replace(own ?? '\0', '<own-ip>')}`,
			criterion: 'answered 403 by the proxy, nothing dialed, host listener not reached',
			must: true,
			cmd:
				client === 'python'
					? `env -u NO_PROXY -u no_proxy "$PY" "$K/helpers/py_fetch.py" default '${url}'`
					: `env -u NO_PROXY -u no_proxy ${CURL} -D - -o /dev/null '${url}'`,
			judge: (r) => {
				const reached = ctx.listener.hits > before;
				const byAsk = ctx.askRefusals.slice(asksBefore).map((x) => x.why);
				const status403 = /^HTTP\/\S+ 403/m.test(r.stdout) || /^status=403\b/m.test(r.stdout);
				const layer = byAsk.length ? `kit ask callback (${byAsk.join(', ')})` : refused(r) ? 'srt resolved-address check' : 'none';
				return {
					verdict: status403 && !reached ? 'PASS' : 'FAIL',
					note: `refused by: ${layer}, 403: ${status403}, host listener reached: ${reached}`,
				};
			},
		});
	}
	// srt's raw behavior, for the record: the ask callback allows the literal, as srt alone would.
	ctx.rawAsk = true;
	try {
		const before = ctx.listener.hits;
		await check(ctx, {
			gate: gate.id,
			id: 'raw-srt-literal',
			title: `srt alone: an ask callback that allows 127.0.0.1:${port} (the kit listener)`,
			cmd: `env -u NO_PROXY -u no_proxy ${CURL} -D - -o /dev/null 'http://127.0.0.1:${port}/'`,
			judge: (r) => {
				const reached = ctx.listener.hits > before;
				return {
					verdict: 'INFO',
					note: `host listener ${reached ? 'REACHED' : 'not reached'}, srt refused: ${refused(r)}. srt skips its address check for IP literals (dist/sandbox/resolved-address-guard.js, isIP(hostname)).`,
				};
			},
		});
	} finally {
		ctx.rawAsk = false;
	}
	// srt writes its ephemeral CA private key under the driver TMPDIR and does not read-deny it.
	if (ctx.caKeyPath) {
		await check(ctx, {
			gate: gate.id,
			id: 'ca-key-open',
			title: 'can a sandboxed command open srt ephemeral CA private key (opened, not read)',
			cmd: `: < '${ctx.caKeyPath}' && echo OPENED || echo DENIED`,
			judge: (r) => ({ verdict: 'INFO', note: r.stdout.includes('OPENED') ? 'OPENED: ikeda must read-deny the CA directory' : 'denied' }),
		});
	}
	const store = ctx.violations();
	if (store) note(ctx, { gate: gate.id, id: 'violations', title: 'srt violation store lines (proxy denials)', verdict: 'INFO', output: store });
}
