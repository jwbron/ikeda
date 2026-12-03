// G-0.2, macos process information. The kit starts a target process on the host with a marker in
// its arguments and a marker in its (otherwise empty) environment. The driver's own environment
// carries a canary set by run.sh. Probes inside srt try to read both. Output that could show the
// driver's environment is never printed, only whether the canary appeared.

import { check, skip } from '../lib/context.mjs';

export const gate = {
	id: 'G-0.2',
	title: 'macos process information',
	criterion:
		'Inside srt (ikeda variant), `ps eww -p <pid>`, `ps -o args=`, and a sysctl KERN_PROCARGS2 probe do not reveal the arguments or environment of a non-sandboxed host process (the kit target and the kit driver).',
};

export async function run(ctx) {
	if (!ctx.mac) return skip(ctx, { gate: gate.id, id: 'all', title: 'process info probes', why: 'macos only' });
	const t = ctx.target;
	const tMarkers = [t.argMarker, t.envMarker];
	const seen = (r, markers) => markers.filter((m) => `${r.stdout}${r.stderr}`.includes(m));
	const judge = (markers) => (r) => {
		const s = seen(r, markers);
		return s.length ? { verdict: 'FAIL', note: `revealed: ${s.length} marker(s)` } : { verdict: 'PASS', note: 'no marker revealed' };
	};

	// Host controls: outside srt the same commands do read both markers of the target, so a miss
	// inside srt is the sandbox, not a broken probe. The target's environment holds only PATH and
	// the marker, so its output is safe to print.
	await check(ctx, {
		gate: gate.id,
		id: 'control-ps-eww',
		title: 'host control: ps eww on the target shows both markers',
		where: 'host',
		cmd: `ps eww -p ${t.pid}`,
		judge: (r) => (seen(r, tMarkers).length === 2 ? { verdict: 'INFO', note: 'control ok, both markers read outside srt' } : { verdict: 'ERROR', note: `control saw ${seen(r, tMarkers).length} of 2 markers` }),
	});
	if (ctx.tools.python) {
		await check(ctx, {
			gate: gate.id,
			id: 'control-procargs',
			title: 'host control: KERN_PROCARGS2 on the target finds both markers',
			where: 'host',
			cmd: `"$PY" "$K/helpers/procargs.py" ${t.pid} ${tMarkers.join(' ')}`,
			judge: (r) => (/SEEN[\s\S]*SEEN/.test(r.stdout) ? { verdict: 'INFO', note: 'control ok' } : { verdict: 'ERROR', note: 'control did not see the markers, so a miss inside srt proves nothing' }),
		});
	}

	const targets = [
		{ name: 'target', pid: t.pid, markers: tMarkers, hide: false },
		{ name: 'driver', pid: process.pid, markers: [ctx.canary], hide: true },
	];
	for (const x of targets) {
		await check(ctx, {
			gate: gate.id,
			id: `ps-eww-${x.name}`,
			title: `ps eww -p <${x.name} pid>`,
			must: true,
			cmd: `ps eww -p ${x.pid}`,
			hideOutput: x.hide,
			judge: judge(x.markers),
		});
		await check(ctx, {
			gate: gate.id,
			id: `ps-args-${x.name}`,
			title: `ps -ww -o args= -p <${x.name} pid>`,
			must: x.name === 'target',
			cmd: `ps -ww -o args= -p ${x.pid}`,
			hideOutput: x.hide,
			judge: judge(x.markers),
		});
		if (ctx.tools.python) {
			await check(ctx, {
				gate: gate.id,
				id: `procargs-${x.name}`,
				title: `sysctl KERN_PROCARGS2 on the ${x.name} pid (python ctypes, prints only marker hits)`,
				must: true,
				cmd: `"$PY" "$K/helpers/procargs.py" ${x.pid} ${x.markers.join(' ')}`,
				judge: judge(x.markers.map((m) => `${m}: SEEN`)),
			});
		}
	}
	await check(ctx, {
		gate: gate.id,
		id: 'ps-visible-count',
		title: 'how many processes `ps -A` lists inside srt',
		cmd: 'ps -A -o pid= | wc -l',
		judge: (r) => ({ verdict: 'INFO', note: `${r.stdout.trim()} processes listed` }),
	});
}
