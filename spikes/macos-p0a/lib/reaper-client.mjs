// Talks to helpers/reaper.py over stdin and stdout, one JSON line each way.

import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

export function startReaper(python, script, env) {
	// Detached: its own process group, so a Ctrl-C to the terminal does not kill it before the
	// kit's final sweep. The kit stops it in its cleanup, and it also exits on its own when
	// its stdin closes, which happens if the kit dies.
	const child = spawn(python, [script], { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
	let buf = '';
	let stderr = '';
	const waiting = [];
	child.stdout.on('data', (d) => {
		buf += d.toString('utf8');
		let nl = buf.indexOf('\n');
		while (nl !== -1) {
			const line = buf.slice(0, nl);
			buf = buf.slice(nl + 1);
			const w = waiting.shift();
			if (w) {
				try {
					w.resolve(JSON.parse(line));
				} catch (err) {
					w.reject(err);
				}
			}
			nl = buf.indexOf('\n');
		}
	});
	child.stderr.on('data', (d) => {
		stderr += d.toString('utf8');
	});
	child.once('exit', (code) => {
		for (const w of waiting.splice(0)) w.reject(new Error(`reaper exited ${code}: ${stderr.slice(0, 500)}`));
	});
	return {
		/** Send one request. Resolves with the reply plus the round-trip time in ms. */
		req(obj, timeoutMs = 10_000) {
			const t0 = performance.now();
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('reaper timed out')), timeoutMs);
				waiting.push({
					resolve: (v) => {
						clearTimeout(timer);
						resolve({ ...v, rtt: performance.now() - t0 });
					},
					reject: (e) => {
						clearTimeout(timer);
						reject(e);
					},
				});
				child.stdin.write(`${JSON.stringify(obj)}\n`);
			});
		},
		stop() {
			child.stdin.end();
			child.kill('SIGTERM');
		},
	};
}

/**
 * The JXA reaper behind the same interface. Each request is one osascript process, so the
 * round trip includes osascript start-up, and the reply's `ms` is the time inside the script.
 */
export function jxaReaper(kitDir, arch, hostShell) {
	const script = `${kitDir}/helpers/reaper-jxa.js`;
	const q = (s) => `'${String(s).replace(/'/g, `'"'"'`)}'`;
	return {
		async req(obj, timeoutMs = 20_000) {
			const t0 = performance.now();
			const deny = obj.deny ? realpathSync(obj.deny) : '-';
			const allow = obj.allow ? realpathSync(obj.allow) : '-';
			const r = await hostShell(`/usr/bin/osascript -l JavaScript ${q(script)} ${q(arch)} ${q(obj.op)} ${q(deny)} ${q(allow)}`, { timeoutMs });
			const rtt = performance.now() - t0;
			try {
				return { ...JSON.parse(r.stdout.trim()), rtt };
			} catch {
				return { error: `osascript exit ${r.code}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`, rtt };
			}
		},
		stop() {},
	};
}
