// G-0.4, macos TLS clients through srt's proxy with TLS termination on, under the ikeda variant.

import { check, note, skip } from '../lib/context.mjs';
import { clientEnv, coreClients, curlNote, moreClients } from './clients.mjs';

export const gate = {
	id: 'G-0.4',
	title: 'macos TLS clients under termination',
	criterion:
		"Homebrew curl, git, node, npm, python with certifi (requests, honoring REQUESTS_CA_BUNDLE or SSL_CERT_FILE set to srt CA, a client passing certifi.where() directly as cafile is recorded as unsupported under TLS termination), pip, uv, and brew each fetch over HTTPS through srt proxy, with srt trust variables or a documented extra variable (NODE_USE_ENV_PROXY=1 for node, HOMEBREW_CURLRC for brew). Clients outside the set are recorded.",
};

export async function run(ctx) {
	const all = [...coreClients.map((c) => ({ ...c, must: true })), ...moreClients];
	const results = {};
	for (const c of all) {
		if (!ctx.tools[c.tool]) {
			skip(ctx, { gate: gate.id, id: c.id, title: c.title, must: c.must && c.tool !== 'brew', why: `${c.tool} not found on this machine` });
			continue;
		}
		const { record } = await check(ctx, {
			gate: gate.id,
			id: c.id,
			title: c.title,
			must: c.must && c.tool !== 'brew',
			variant: 'ikeda',
			opts: { fakeHome: true, env: clientEnv(ctx, c), timeoutMs: c.timeoutMs ?? 60_000 },
			cmd: c.cmd,
			judge: (r) => {
				const v = c.judge(r);
				const extra = c.id === 'curl' ? `. ${curlNote(ctx)}` : '';
				if (c.must) return { verdict: v, note: `${v === 'PASS' ? 'worked' : v === 'SKIP' ? 'not installed' : 'failed'}${extra}` };
				return { verdict: v === 'SKIP' ? 'SKIP' : 'INFO', note: `${v === 'PASS' ? 'worked' : v === 'SKIP' ? 'not installed' : (c.failNote ?? 'failed')}${extra}` };
			},
		});
		results[c.id] = record.verdict === 'PASS' || String(record.note).startsWith('worked');
	}
	if (ctx.tools.brew) {
		const either = results.brew || results['brew-curlrc'];
		note(ctx, {
			gate: gate.id,
			id: 'brew-either',
			title: 'brew works plain or with HOMEBREW_CURLRC',
			must: true,
			verdict: either ? 'PASS' : 'FAIL',
			note: `plain: ${results.brew ? 'worked' : 'failed'}, with HOMEBREW_CURLRC: ${results['brew-curlrc'] ? 'worked' : 'failed'}`,
		});
	} else {
		skip(ctx, { gate: gate.id, id: 'brew-either', title: 'brew', must: true, why: 'brew not found' });
	}
	if (ctx.tools.python) {
		await check(ctx, {
			gate: gate.id,
			id: 'certifi-present',
			title: 'is certifi importable by this python3 (the plan names python with certifi)',
			where: 'host',
			cmd: `"$PY" -c 'import certifi; print("certifi", certifi.__version__)' 2>&1 || true`,
			judge: () => 'INFO',
		});
	}
}
