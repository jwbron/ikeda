// G-0.15 on macos: a command binds 127.0.0.1 and connects to itself, and a server started by one
// wrap is reachable from a later wrap. Three variants: allowLocalBinding off, on, and off plus
// injected rules that allow binding and loopback connects only to ports the host assigned.

import { ownPortRules } from '../lib/config.mjs';
import { check } from '../lib/context.mjs';

export const gate = {
	id: 'G-0.15',
	title: 'local binding and background reach (macos)',
	criterion:
		'With allowLocalBinding off (which G-0.5a requires), a command binds 127.0.0.1 and connects to itself, and a later wrap reaches a server started by an earlier one. If only allowLocalBinding on passes, macos takes the G-0.15 fallback (it also opens host loopback, see G-0.5a). The injected own-port variant is the candidate in between, and works only with a port the host assigns in advance.',
};

const ok = (r) => r.code === 0 && /^(OK|CONNECTED)/.test(r.stdout);

export async function run(ctx) {
	const P = ctx.ownPort;
	const variants = [
		{ opts: {}, must: true, label: 'allowLocalBinding off' },
		{ opts: { localBinding: true }, must: false, label: 'allowLocalBinding on' },
		{ opts: { inject: ownPortRules([P]), injectName: 'own-port' }, must: false, label: `injected own-port rules for port ${P}` },
	];
	const verdict = (must, worked) => (must ? (worked ? 'PASS' : 'FAIL') : { verdict: 'INFO', note: worked ? 'worked' : 'failed' });
	for (const v of variants) {
		if (!ctx.mac && v.opts.inject) continue;
		await check(ctx, {
			gate: gate.id,
			id: 'selfconnect-ephemeral',
			title: `bind 127.0.0.1:0 and connect to itself (${v.label})`,
			must: v.must,
			opts: v.opts,
			cmd: `"$NODE" "$K/helpers/node_net.mjs" selfconnect`,
			judge: (r) => verdict(v.must, ok(r)),
		});
		await check(ctx, {
			gate: gate.id,
			id: 'selfconnect-assigned',
			title: `bind the assigned port 127.0.0.1:${P} and connect to itself (${v.label})`,
			opts: v.opts,
			cmd: `"$NODE" "$K/helpers/node_net.mjs" selfconnect ${P}`,
			judge: (r) => verdict(false, ok(r)),
		});
		// Background reach: wrap A serves on P for 6 s, wrap B connects 1 s later.
		const serving = ctx.sandbox(`"$NODE" "$K/helpers/node_net.mjs" serve ${P} 6`, { ...v.opts, timeoutMs: 15_000 });
		await new Promise((res) => setTimeout(res, 1000));
		const { r: b } = await check(ctx, {
			gate: gate.id,
			id: 'cross-wrap',
			title: `a later wrap connects to a server an earlier wrap started on 127.0.0.1:${P} (${v.label})`,
			must: v.must,
			opts: v.opts,
			cmd: `"$NODE" "$K/helpers/node_net.mjs" connect 127.0.0.1 ${P}`,
			judge: (r) => verdict(v.must, ok(r)),
		});
		const a = await serving;
		const last = ctx.probes.at(-1);
		last.note = `${last.note ?? ''} Server wrap said: ${a.stdout.trim() || a.stderr.trim().split('\n')[0] || 'nothing'} (exit ${a.code}). Client: ${b.stdout.trim()}`.trim();
	}
}
