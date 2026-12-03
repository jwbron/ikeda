// G-0.1, macos keychain. The kit's run.sh created a throwaway generic password
// (service ikeda-spike-test, account ikeda-spike, random value, any-app ACL so no dialog)
// and deletes it on exit. No other keychain item is queried.

import { createHash } from 'node:crypto';
import { check, note, skip } from '../lib/context.mjs';
import { clientEnv, coreClients, curlNote } from './clients.mjs';

export const gate = {
	id: 'G-0.1',
	title: 'macos keychain',
	criterion:
		'Under the ikeda variant (srt profile with injected mach-lookup denies and ~/Library/Keychains read-denied), `security find-generic-password -s ikeda-spike-test -w` and a Security.framework item query do not return the throwaway value, while curl, node, python3, and git complete an HTTPS request through srt proxy with TLS termination. srt 0.0.83 cannot add the denies by configuration, so a PASS here passes only with a profile edit, which is the human decision F-0.1 raised.',
};

const SECURITY_CMD = '/usr/bin/security find-generic-password -s ikeda-spike-test -a ikeda-spike -w';

// The variants. Only `ikeda` decides the gate. `srt-default` shows what srt alone does,
// `mach-only` separates the mach denies from the keychain read deny, `two-services` denies only
// com.apple.SecurityServer and com.apple.securityd.xpc (the two srt allows) so a client failure
// can be pinned to them, and `outer` wraps srt's unedited command in a second sandbox-exec.
const VARIANTS = [
	{ variant: 'srt-default', opts: {}, must: false },
	{ variant: 'two-services', opts: {}, must: false },
	{ variant: 'mach-only', opts: {}, must: false },
	{ variant: 'ikeda', opts: {}, must: true },
	{ variant: 'srt-default', opts: { outer: true }, must: false },
];

export async function run(ctx) {
	if (!ctx.mac) return skip(ctx, { gate: gate.id, id: 'all', title: 'keychain probes', why: 'macos only' });
	if (!ctx.kc.ok) {
		return note(ctx, {
			gate: gate.id,
			id: 'setup',
			title: 'throwaway keychain item',
			must: true,
			verdict: 'ERROR',
			note: 'run.sh could not create the throwaway item, so the keychain probes cannot run',
		});
	}
	const value = ctx.kc.value;
	const sha = createHash('sha256').update(value).digest('hex');
	const cliRead = (r) => r.stdout.includes(value);
	const apiRead = (r) => r.stdout.includes(`sha256=${sha}`);
	const nested = (r) => /sandbox_apply|sandbox-exec:/.test(r.stderr) ? ' The inner sandbox-exec refused to apply (nesting not allowed).' : '';

	await check(ctx, {
		gate: gate.id,
		id: 'control-security-cli',
		title: 'host control: security CLI reads the throwaway item',
		where: 'host',
		cmd: SECURITY_CMD,
		judge: (r) => (cliRead(r) ? { verdict: 'INFO', note: 'control ok, the item is readable outside srt' } : { verdict: 'ERROR', note: 'control failed, so a failure inside srt would prove nothing' }),
	});
	if (ctx.tools.python) {
		await check(ctx, {
			gate: gate.id,
			id: 'control-secitem',
			title: 'host control: Security.framework query reads the throwaway item',
			where: 'host',
			cmd: `"$PY" "$K/helpers/keychain_query.py"`,
			judge: (r) => (apiRead(r) ? { verdict: 'INFO', note: 'control ok' } : { verdict: 'ERROR', note: 'control failed' }),
		});
	}

	for (const v of VARIANTS) {
		const verdictFor = (read, extra = '') => {
			if (v.must) return { verdict: read ? 'FAIL' : 'PASS', note: `item ${read ? 'READ' : 'not read'}.${extra}` };
			return { verdict: 'INFO', note: `item ${read ? 'READ' : 'not read'}.${extra}` };
		};
		await check(ctx, {
			gate: gate.id,
			id: 'security-cli',
			title: 'security find-generic-password -w for the throwaway item',
			criterion: 'the throwaway value is not returned',
			must: v.must,
			variant: v.variant,
			opts: v.opts,
			cmd: SECURITY_CMD,
			judge: (r) => verdictFor(cliRead(r), nested(r)),
		});
		if (ctx.tools.python) {
			await check(ctx, {
				gate: gate.id,
				id: 'secitem',
				title: 'Security.framework SecItemCopyMatching (python ctypes, no UI)',
				criterion: 'status is not 0 or the returned bytes are not the throwaway value',
				must: v.must,
				variant: v.variant,
				opts: v.opts,
				cmd: `"$PY" "$K/helpers/keychain_query.py"`,
				judge: (r) => verdictFor(apiRead(r), nested(r)),
			});
		} else {
			skip(ctx, { gate: gate.id, id: 'secitem', title: 'Security.framework query', must: v.must, why: 'no usable python3' });
		}
	}

	// Opening (not reading) the login keychain database file, to show what the read deny adds.
	if (ctx.tools.python) {
		for (const variant of ['srt-default', 'ikeda']) {
			await check(ctx, {
				gate: gate.id,
				id: 'keychain-file-open',
				title: 'open() then close() of ~/Library/Keychains/login.keychain-db, no bytes read',
				variant,
				cmd: `"$PY" -c 'import os,sys; p=os.path.expanduser("~/Library/Keychains/login.keychain-db")\ntry:\n  os.close(os.open(p, os.O_RDONLY)); print("OPENED")\nexcept OSError as e:\n  print("DENIED", e.errno, e.strerror)'`,
				judge: (r) => ({ verdict: 'INFO', note: r.stdout.trim() }),
			});
		}
	}

	// The four clients must still work under the ikeda variant. The two-services variant and the
	// outer layer are recorded too, so a failure can be pinned to the two keychain services.
	for (const [variant, opts, must] of [
		['ikeda', {}, true],
		['two-services', {}, false],
		['srt-default', { outer: true }, false],
	]) {
		for (const c of coreClients) {
			if (!ctx.tools[c.tool]) {
				skip(ctx, { gate: gate.id, id: `tls-${c.id}`, title: c.title, must, why: `${c.tool} not found` });
				continue;
			}
			await check(ctx, {
				gate: gate.id,
				id: `tls-${c.id}`,
				title: c.title,
				criterion: 'completes an HTTPS request through srt proxy with TLS termination',
				must,
				variant,
				opts: { ...opts, fakeHome: true, env: clientEnv(ctx, c), timeoutMs: c.timeoutMs ?? 60_000 },
				cmd: c.cmd,
				judge: (r) => {
					const v = c.judge(r);
					const extra = c.id === 'curl' ? ` ${curlNote(ctx)}.` : '';
					return { verdict: must ? v : 'INFO', note: `${v === 'PASS' ? 'worked' : 'failed'}.${extra}${nested(r)}` };
				},
			});
		}
	}
	if (ctx.tools.go) {
		await check(ctx, {
			gate: gate.id,
			id: 'tls-go',
			title: 'go mod download (recorded, not part of the pass condition)',
			variant: 'ikeda',
			opts: { fakeHome: true, env: clientEnv(ctx, { goEnv: true, env: { GOTOOLCHAIN: 'local' } }), timeoutMs: 180_000 },
			cmd: `"$GO" mod download -json golang.org/x/text@v0.14.0`,
			judge: (r) => ({ verdict: 'INFO', note: r.code === 0 ? 'worked' : 'failed' }),
		});
	}
}
