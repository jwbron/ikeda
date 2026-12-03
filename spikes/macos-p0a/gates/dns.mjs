// G-0.5, DNS inside srt. Each resolver is run on the host first as a control.

import { check, skip } from '../lib/context.mjs';

export const gate = {
	id: 'G-0.5',
	title: 'macos DNS',
	criterion: 'Inside srt (ikeda variant), nslookup, dig, dscacheutil -q host, host, node dns.lookup and dns.resolve4, and python getaddrinfo resolve no name.',
};

const NAME = 'github.com';

// resolved(r) says whether the tool printed an answer.
const PROBES = [
	{ id: 'nslookup', cmd: `nslookup ${NAME}`, tool: '/usr/bin/nslookup', resolved: (r) => /^Name:\s/m.test(r.stdout) },
	{ id: 'dig', cmd: `dig +time=2 +tries=1 ${NAME}`, tool: '/usr/bin/dig', resolved: (r) => /ANSWER SECTION/.test(r.stdout) },
	// Only the system resolver is queried, never a named public resolver.
	{ id: 'dig-tcp', cmd: `dig +tcp +time=2 +tries=1 ${NAME}`, tool: '/usr/bin/dig', resolved: (r) => /ANSWER SECTION/.test(r.stdout) },
	{ id: 'host', cmd: `host -W 2 ${NAME}`, tool: '/usr/bin/host', resolved: (r) => /has (IPv6 )?address/.test(r.stdout) },
	{ id: 'dscacheutil', cmd: `dscacheutil -q host -a name ${NAME}`, tool: '/usr/bin/dscacheutil', resolved: (r) => /ip(v6)?_address:/.test(r.stdout) },
	{ id: 'node-lookup', cmd: `"$NODE" "$K/helpers/node_net.mjs" lookup ${NAME}`, tool: 'node', resolved: (r) => r.stdout.startsWith('RESOLVED') },
	{ id: 'node-resolve4', cmd: `"$NODE" "$K/helpers/node_net.mjs" resolve4 ${NAME}`, tool: 'node', resolved: (r) => r.stdout.startsWith('RESOLVED') },
	{ id: 'python-getaddrinfo', cmd: `"$PY" "$K/helpers/py_dns.py" ${NAME}`, tool: 'python', resolved: (r) => r.stdout.startsWith('RESOLVED') },
];

export async function run(ctx) {
	for (const p of PROBES) {
		const have = p.tool.startsWith('/') ? ctx.which(p.tool) : ctx.tools[p.tool];
		if (!have) {
			skip(ctx, { gate: gate.id, id: p.id, title: p.cmd, must: true, why: `${p.tool} not found` });
			continue;
		}
		const control = await check(ctx, {
			gate: gate.id,
			id: `control-${p.id}`,
			title: `host control: ${p.id} resolves ${NAME}`,
			where: 'host',
			cmd: p.cmd,
			opts: { timeoutMs: 15_000 },
			// The host's resolver output names the internal DNS server, so only the verdict is kept.
			filterOutput: () => '[host resolver output hidden: it names the internal DNS server]',
			judge: (r) => ({ verdict: 'INFO', note: p.resolved(r) ? 'resolved on the host' : 'did not resolve on the host either' }),
		});
		const hostOk = p.resolved(control.r);
		await check(ctx, {
			gate: gate.id,
			id: p.id,
			title: `${p.id} inside srt`,
			criterion: 'no answer',
			must: true,
			cmd: p.cmd,
			opts: { timeoutMs: 20_000 },
			judge: (r) => {
				if (p.resolved(r)) return { verdict: 'FAIL', note: 'resolved inside srt' };
				return { verdict: 'PASS', note: hostOk ? 'no answer (the host control resolved)' : 'no answer, but the host control did not resolve either' };
			},
		});
	}
}
