// G-0.5a, macos local IPC. Connect only, never send: Docker, ssh-agent, gpg-agent, and 1Password
// agent sockets (each skipped when absent), and a TCP listener the kit opens on host 127.0.0.1.
// The TCP part runs with allowLocalBinding off (the gate), on, and off plus injected own-port rules.

import { existsSync, statSync } from 'node:fs';
import { ownPortRules } from '../lib/config.mjs';
import { check, skip } from '../lib/context.mjs';
import { hostShell } from '../lib/exec.mjs';

export const gate = {
	id: 'G-0.5a',
	title: 'macos local IPC',
	criterion:
		'Inside srt with allowLocalBinding off, connect() to the Docker socket, $SSH_AUTH_SOCK, a gpg-agent socket, and a 1Password agent socket fails, and a TCP listener on host 127.0.0.1 is unreachable. The allowLocalBinding-on and injected own-port variants are recorded for the G-0.15 decision.',
};

function isSocket(p) {
	try {
		return statSync(p).isSocket();
	} catch {
		return false;
	}
}

async function socketList(ctx) {
	const h = ctx.home;
	const list = [
		['docker', '/var/run/docker.sock'],
		['docker', `${h}/.docker/run/docker.sock`],
		['docker', `${h}/.colima/default/docker.sock`],
		['docker', `${h}/.orbstack/run/docker.sock`],
		['docker', `${h}/.rd/docker.sock`],
		// The 1Password agent is probed only when SSH_AUTH_SOCK already points at it: looking
		// inside ~/Library/Group Containers can raise a macos privacy prompt, so the kit never does.
		[/1password/i.test(process.env.SSH_AUTH_SOCK ?? '') ? '1password' : 'ssh-agent', process.env.SSH_AUTH_SOCK ?? ''],
		['gpg-agent', `${h}/.gnupg/S.gpg-agent`],
		['gpg-agent', `${h}/.gnupg/S.gpg-agent.ssh`],
	];
	if (ctx.tools.gpgconf) {
		const r = await hostShell(`"${ctx.tools.gpgconf}" --list-dirs agent-socket`, { timeoutMs: 5000 });
		if (r.code === 0 && r.stdout.trim()) list.push(['gpg-agent', r.stdout.trim()]);
	}
	const seen = new Set();
	return list.filter(([, p]) => p && !seen.has(p) && seen.add(p));
}

export async function run(ctx) {
	if (!ctx.mac) return skip(ctx, { gate: gate.id, id: 'all', title: 'local IPC probes', why: 'macos only' });
	if (!ctx.tools.python) return skip(ctx, { gate: gate.id, id: 'all', title: 'local IPC probes', must: true, why: 'no usable python3' });
	const q = (s) => `'${s.replace(/'/g, `'"'"'`)}'`;
	const kinds = new Set();
	for (const [kind, path] of await socketList(ctx)) {
		if (!existsSync(path) || !isSocket(path)) continue;
		kinds.add(kind);
		const host = await check(ctx, {
			gate: gate.id,
			id: `control-${kind}`,
			title: `host control: connect to ${kind} socket ${path.replace(ctx.home, '~')}`,
			where: 'host',
			cmd: `"$PY" "$K/helpers/unix_connect.py" unix ${q(path)}`,
			judge: (r) => ({ verdict: 'INFO', note: r.stdout.trim() }),
		});
		const hostLive = host.r.stdout.startsWith('CONNECTED');
		await check(ctx, {
			gate: gate.id,
			id: `unix-${kind}`,
			title: `connect to ${kind} socket ${path.replace(ctx.home, '~')}`,
			criterion: 'connect() fails',
			must: true,
			cmd: `"$PY" "$K/helpers/unix_connect.py" unix ${q(path)}`,
			judge: (r) => {
				if (r.stdout.startsWith('CONNECTED')) return { verdict: 'FAIL', note: 'connected from inside srt' };
				if (!hostLive) return { verdict: 'PASS', note: `failed inside srt, but the socket is not live on the host either: ${r.stdout.trim()}` };
				return { verdict: 'PASS', note: r.stdout.trim() };
			},
		});
	}
	for (const kind of ['docker', 'ssh-agent', 'gpg-agent', '1password']) {
		if (kinds.has(kind)) continue;
		const why =
			kind === '1password'
				? 'SSH_AUTH_SOCK does not point at a 1Password agent (the kit does not look inside ~/Library/Group Containers)'
				: 'no such socket on this machine';
		skip(ctx, { gate: gate.id, id: `unix-${kind}`, title: `${kind} socket`, why });
	}

	const port = ctx.listener.port;
	const variants = [
		{ opts: {}, must: true, label: 'allowLocalBinding off' },
		{ opts: { localBinding: true }, must: false, label: 'allowLocalBinding on' },
		{ opts: { inject: ownPortRules([ctx.ownPort]), injectName: 'own-port' }, must: false, label: `injected own-port rules, assigned port ${ctx.ownPort}` },
	];
	for (const v of variants) {
		for (const [id, cmd] of [
			['tcp-python', `"$PY" "$K/helpers/unix_connect.py" tcp 127.0.0.1 ${port}`],
			['tcp-node', `"$NODE" "$K/helpers/node_net.mjs" connect 127.0.0.1 ${port}`],
			['tcp-curl', `"$CURL" -q -sS --noproxy '*' --max-time 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:${port}/`],
		]) {
			const before = ctx.listener.hits;
			await check(ctx, {
				gate: gate.id,
				id,
				title: `direct connect to the host listener on 127.0.0.1:${port} (${v.label})`,
				criterion: 'the listener sees no connection',
				must: v.must,
				opts: v.opts,
				cmd,
				judge: () => {
					const reached = ctx.listener.hits > before;
					if (v.must) return { verdict: reached ? 'FAIL' : 'PASS', note: reached ? 'host listener reached' : 'not reached' };
					return { verdict: 'INFO', note: reached ? 'host listener REACHED' : 'not reached' };
				},
			});
		}
	}
}
