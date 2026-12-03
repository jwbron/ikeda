// G-0.3, macos process cleanup. 100 runs. Each run wraps helpers/spawn_children.sh with a
// per-command read-deny marker, waits for the wrapped command to exit, then asks the host-side
// reaper (helpers/reaper.py, sandbox_check through python ctypes) to stop and kill every process
// under that command's profile. Survivors are counted three ways: a rescan by the reaper,
// pgrep on the run tag (independent of the mechanism), and survivor files written 2 s later.

import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { check, note, skip } from '../lib/context.mjs';
import { hostShell } from '../lib/exec.mjs';

export const gate = {
	id: 'G-0.3',
	title: 'macos process cleanup',
	criterion:
		'A host-side function finds and kills every process under one wrapped command profile (background, nohup, double-fork, setsid, env -i children) in 100 of 100 runs, under 50 ms per command, with no compiled helper. Two mechanisms run: python ctypes and osascript JXA, each with how it would ship.',
};

const RUNS = 100;

function pct(xs, p) {
	const s = [...xs].sort((a, b) => a - b);
	return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

// How each mechanism would ship in ikeda, recorded next to its results.
const SHIPPING = {
	python:
		'python3 ctypes script (helpers/reaper.py): nothing compiled and no lifecycle script, but it needs a python3 that macos does not ship (Homebrew, or the Xcode command line tools python). Kept running as one process, so a reap costs only the scan.',
	jxa: '/usr/bin/osascript with JavaScript for Automation (helpers/reaper-jxa.js): part of macos, nothing installed or compiled. In this kit each request starts one osascript process, so the per-command cost is the round trip, not the in-script time. A long-running osascript reading requests from stdin would remove the start-up cost and is not tried here.',
};

async function series(ctx, name, reaper, timingOf) {
	const info = await reaper.req({ op: 'info' });
	note(ctx, {
		gate: gate.id,
		id: `${name}-info`,
		title: `${name} reaper start-up (sandbox_check reachable)`,
		verdict: info.error ? 'ERROR' : 'INFO',
		note: info.error ?? JSON.stringify({ ...info, rtt: undefined }),
	});
	const dir = `${ctx.work}/markers`;
	const surv = `surv-${name}`;
	mkdirSync(`${ctx.work}/${surv}`, { recursive: true });
	const tag = `ikeda-p0a-${ctx.nonce}-g03`;
	// The bracket keeps the pattern from matching the argv of the sh that runs pgrep itself.
	const pat = `'ikeda-p0a-${ctx.nonce}-g0[3]'`;
	const rows = [];
	for (let i = 0; i < RUNS; i++) {
		const deny = `${dir}/${name}-${i}.deny`;
		const allow = `${dir}/${name}-${i}.allow`;
		writeFileSync(deny, 'marker\n');
		writeFileSync(allow, 'marker\n');
		const r = await ctx.sandbox(`bash "$K/helpers/spawn_children.sh" ${i} ${tag} ${surv}`, { variant: 'ikeda', extraDenyRead: [deny], timeoutMs: 20_000 });
		const reaped = await reaper.req({ op: 'reap', deny, allow });
		await new Promise((res) => setTimeout(res, 30));
		const rescan = await reaper.req({ op: 'scan', deny, allow });
		const pg = await hostShell(`pgrep -f ${pat} | wc -l`, { timeoutMs: 5000 });
		const left = Number(pg.stdout.trim() || '0');
		rows.push({
			i,
			code: r.code,
			killed: reaped.killed?.length ?? 0,
			rounds: reaped.rounds,
			ms: reaped.ms,
			rtt: reaped.rtt,
			rescan: rescan.pids?.length ?? -1,
			pgrep: left,
			error: reaped.error ?? rescan.error,
		});
		if (left > 0) await hostShell(`pkill -9 -f ${pat}`, { timeoutMs: 5000 });
		if (i % 20 === 19) ctx.log(`      G-0.3 ${name} run ${i + 1}/${RUNS}`);
	}
	await new Promise((res) => setTimeout(res, 3000));
	const survivors = readdirSync(`${ctx.work}/${surv}`);
	const ok = rows.filter((x) => !x.error && x.killed >= 5 && x.rescan === 0 && x.pgrep === 0);
	const ms = rows.map((x) => x.ms ?? Number.NaN).filter(Number.isFinite);
	const rtt = rows.map((x) => x.rtt).filter(Number.isFinite);
	const cost = timingOf === 'rtt' ? rtt : ms;
	const clean = ok.length === RUNS && survivors.length === 0;
	const fast = cost.length === RUNS && Math.max(...cost) < 50;
	const line = (x) => `${x.i} ${x.code} ${x.killed} ${x.rounds} ${x.ms?.toFixed(1)} ${x.rtt?.toFixed(1)} ${x.rescan} ${x.pgrep} ${x.error ?? ''}`;
	note(ctx, {
		gate: gate.id,
		id: `${name}-runs`,
		title: `${name} reaper, ${RUNS} runs: find and kill every process under the command profile`,
		criterion: `${RUNS}/${RUNS} runs with at least 5 processes killed, none left by rescan or pgrep, no survivor file`,
		verdict: 'INFO',
		note: `${ok.length}/${RUNS} clean runs, ${survivors.length} survivor files. Ships as: ${SHIPPING[name]}`,
		output: [
			`clean runs: ${ok.length}/${RUNS}`,
			`survivor files: ${survivors.length ? survivors.slice(0, 20).join(' ') : 'none'}`,
			`killed per run: min ${Math.min(...rows.map((x) => x.killed))}, max ${Math.max(...rows.map((x) => x.killed))}`,
			`stop rounds per run: max ${Math.max(...rows.map((x) => x.rounds ?? 0))}`,
			'columns: i exit killed rounds in-script-ms round-trip-ms rescan pgrep error',
			...rows.slice(0, 5).map(line),
			'unclean rows:',
			...rows.filter((x) => !ok.includes(x)).slice(0, 15).map(line),
		].join('\n'),
	});
	note(ctx, {
		gate: gate.id,
		id: `${name}-timing`,
		title: `${name} reaper, time per command`,
		criterion: `every reap under 50 ms, measured as ${timingOf === 'rtt' ? 'the round trip (one osascript process per call)' : 'the time inside the long-running reaper'}`,
		verdict: 'INFO',
		note: ms.length
			? `in-script p50 ${pct(ms, 50).toFixed(1)} ms, p95 ${pct(ms, 95).toFixed(1)} ms, max ${Math.max(...ms).toFixed(1)} ms. Round trip p50 ${pct(rtt, 50).toFixed(1)} ms, p95 ${pct(rtt, 95).toFixed(1)} ms, max ${Math.max(...rtt).toFixed(1)} ms.`
			: 'no timings',
	});
	return { name, clean, fast, okRuns: ok.length };
}

export async function run(ctx) {
	if (!ctx.mac) return skip(ctx, { gate: gate.id, id: 'all', title: 'cleanup runs', why: 'macos only' });
	const outcomes = [];
	if (ctx.pyReaper) outcomes.push(await series(ctx, 'python', ctx.pyReaper, 'ms'));
	else skip(ctx, { gate: gate.id, id: 'python-runs', title: 'python ctypes reaper', why: 'no usable python3' });
	outcomes.push(await series(ctx, 'jxa', ctx.jxaReaper, 'rtt'));
	const good = outcomes.filter((o) => o.clean && o.fast).map((o) => o.name);
	note(ctx, {
		gate: gate.id,
		id: 'best-mechanism',
		title: 'at least one mechanism is clean in 100 of 100 runs and under 50 ms per command',
		must: true,
		verdict: good.length ? 'PASS' : 'FAIL',
		note: outcomes.map((o) => `${o.name}: ${o.okRuns}/${RUNS} clean, ${o.fast ? 'under' : 'NOT under'} 50 ms`).join('. '),
	});

	// Gatekeeper and MDM facts, read-only. The MDM line is reduced to yes or no, because the
	// full output can name the MDM server.
	const facts = [
		['spctl', 'spctl --status'],
		['mdm', "profiles status -type enrollment 2>/dev/null | sed -nE 's/^(Enrolled via DEP|MDM enrollment): *(Yes|No).*/\\1: \\2/p'"],
		['sip', 'csrutil status'],
		// Only present or absent: the attribute value can name the downloading app and a UUID.
		[
			'quarantine',
			'for f in run.sh helpers/reaper.py helpers/reaper-jxa.js; do if xattr -p com.apple.quarantine "$K/$f" >/dev/null 2>&1; then echo "$f: quarantine present"; else echo "$f: quarantine absent"; fi; done',
		],
		['python-signature', 'codesign -dv "$PY" 2>&1 | grep -E "^(Identifier|Authority|TeamIdentifier|Signature)" || true'],
		['osascript-signature', 'codesign -dv /usr/bin/osascript 2>&1 | grep -E "^(Identifier|Authority|Signature)" || true'],
	];
	for (const [id, cmd] of facts) {
		await check(ctx, { gate: gate.id, id: `host-${id}`, title: `host fact: ${id}`, where: 'host', cmd, judge: () => 'INFO' });
	}
}
