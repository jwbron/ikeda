// The run context: srt session, the per-variant wrap, probe recording, and host helpers.

import { performance } from 'node:perf_hooks';
import {
	addSeatbeltRules,
	baseConfig,
	fsForVariant,
	machDenyFor,
	needsMachDeny,
	wrapOuterLayer,
} from './config.mjs';
import { hostShell, runProcess } from './exec.mjs';
import { trimOutput } from './report.mjs';

/**
 * The label shown in the results. Labels that contain "+edited" or "+outer" ran a profile the
 * kit changed after srt generated it: those are the candidate-fallback variants.
 */
export function variantLabel(variant, opts = {}, mac = process.platform === 'darwin') {
	const parts = [variant];
	if (mac && needsMachDeny(variant)) parts.push('+edited');
	if (opts.localBinding) parts.push('lb-on');
	if (mac && opts.inject) parts.push(`+edited:${opts.injectName ?? 'rules'}`);
	if (mac && opts.outer) parts.push('+outer');
	return parts.join(' ');
}

export function joinOutput(r) {
	const out = (r.stdout ?? '').replace(/\n+$/, '');
	const err = (r.stderr ?? '').replace(/\n+$/, '');
	if (out && err) return `${out}\n[stderr]\n${err}`;
	return out || (err ? `[stderr]\n${err}` : '');
}

/**
 * ctx.sandbox(cmd, opts) wraps `cmd` with srt for one variant and runs it.
 * opts.variant: 'ikeda' (default), 'mach-only', or 'srt-default' (see lib/config.mjs)
 * opts.fakeHome: run with HOME set to an empty directory under the work dir, so no user config
 *   file (.npmrc, .gitconfig, .netrc, pip.conf, brew.env) is read and no credential is sent
 * opts.env: extra environment for the command
 * opts.extraDenyRead: per-command read denies (the G-0.3 markers)
 */
export function makeSandboxRunner(ctx, SandboxManager) {
	return async function sandbox(cmd, opts = {}) {
		const variant = opts.variant ?? 'ikeda';
		const fs = fsForVariant({
			variant,
			home: ctx.home,
			work: ctx.work,
			sessionMarker: ctx.sessionMarker.deny,
			secretFiles: [ctx.kcValueFile],
			extraDenyRead: opts.extraDenyRead ?? [],
		});
		// allowLocalBinding is session-level in srt (not per wrap), so switch it with updateConfig.
		ctx.setLocalBinding(opts.localBinding ?? false);
		const t0 = performance.now();
		let wrapped = await SandboxManager.wrapWithSandbox(cmd, 'bash', { filesystem: fs });
		// The variants below edit or wrap srt's generated profile (the candidate fallback for G-0.1).
		if (ctx.mac && needsMachDeny(variant)) wrapped = addSeatbeltRules(wrapped, machDenyFor(variant));
		if (ctx.mac && opts.inject) wrapped = addSeatbeltRules(wrapped, opts.inject);
		if (ctx.mac && opts.outer) wrapped = wrapOuterLayer(wrapped);
		const wrapMs = Math.round(performance.now() - t0);
		ctx.lastWrapped[variantLabel(variant, opts)] = wrapped;
		const env = sandboxEnv(ctx, opts);
		const r = await runProcess(['/bin/sh', '-c', wrapped], { env, cwd: ctx.work, timeoutMs: opts.timeoutMs ?? 60_000 });
		return { ...r, wrapMs };
	};
}

export function sandboxEnv(ctx, { fakeHome = false, env = {} } = {}) {
	const t = ctx.tools;
	const base = {
		PATH: ctx.sandboxPath,
		HOME: fakeHome ? ctx.fakeHome : ctx.home,
		USER: ctx.user,
		LOGNAME: ctx.user,
		LANG: 'en_US.UTF-8',
		TERM: 'dumb',
		SHELL: '/bin/bash',
		K: ctx.kit,
		W: ctx.work,
	};
	const toolVars = {
		NODE: t.node,
		NPM: t.npm,
		PY: t.python,
		CURL: t.curl,
		CURL_SYS: t.curlSys,
		GIT: t.git,
		UV: t.uv,
		GO: t.go,
		BREW: t.brew,
	};
	for (const [k, v] of Object.entries(toolVars)) if (v) base[k] = v;
	if (ctx.pythonUserBase) base.PYTHONUSERBASE = ctx.pythonUserBase;
	return { ...base, ...env };
}

/** Host environment for control runs: the same minimal set, never the human's full environment. */
export function hostEnv(ctx, extra = {}) {
	return sandboxEnv(ctx, { env: extra });
}

/**
 * Run one probe and record it. `judge(r)` returns a verdict string or { verdict, note }.
 * filterOutput(text) rewrites the output before it is redacted and trimmed.
 * where: 'srt' (default) or 'host'. hideOutput replaces the output with the judge's note,
 * for probes whose raw output could contain a host process's environment.
 */
export async function check(ctx, spec) {
	const { gate, id, title, criterion, must = false, variant, cmd, opts = {}, judge, where = 'srt', hideOutput = false, filterOutput } = spec;
	let r;
	let verdict;
	let note;
	try {
		if (where === 'host') {
			r = await hostShell(cmd, { env: hostEnv(ctx, opts.env), cwd: ctx.work, timeoutMs: opts.timeoutMs ?? 30_000 });
		} else {
			r = await ctx.sandbox(cmd, { ...opts, variant });
		}
		const j = judge(r);
		verdict = typeof j === 'string' ? j : j.verdict;
		note = typeof j === 'string' ? undefined : j.note;
	} catch (err) {
		r = r ?? { code: undefined, stdout: '', stderr: String(err?.stack ?? err) };
		verdict = 'ERROR';
		note = String(err?.message ?? err);
	}
	const shownEnv = opts.env && Object.keys(opts.env).length > 0 ? ` (extra env: ${Object.keys(opts.env).join(', ')})` : '';
	const record = {
		gate,
		id,
		title,
		criterion,
		must,
		variant: where === 'host' ? undefined : variantLabel(variant ?? 'ikeda', opts),
		where: where === 'host' ? 'host, outside srt' : `inside srt${opts.fakeHome ? ', HOME is an empty temp dir' : ''}${shownEnv}`,
		command: ctx.redact(cmd),
		code: r.code,
		signal: r.signal ?? undefined,
		ms: r.ms,
		timedOut: r.timedOut,
		verdict,
		note: note === undefined ? undefined : ctx.redact(note),
		output: hideOutput
			? '[output hidden: it could hold a host process environment]'
			: trimOutput(ctx.redact(filterOutput ? filterOutput(joinOutput(r)) : joinOutput(r))),
	};
	ctx.probes.push(record);
	ctx.log(`${verdict.padEnd(5)} ${gate} ${id}${record.variant ? ` [${record.variant}]` : ''}`);
	return { r, record };
}

/** Record an observation that is not a command (timings, computed results). */
export function note(ctx, spec) {
	const record = { where: 'driver', ...spec };
	if (record.output !== undefined) record.output = trimOutput(ctx.redact(record.output));
	if (record.note !== undefined) record.note = ctx.redact(record.note);
	ctx.probes.push(record);
	ctx.log(`${record.verdict.padEnd(5)} ${record.gate} ${record.id}`);
	return record;
}

export function skip(ctx, { gate, id, title, must = false, why }) {
	return note(ctx, { gate, id, title, must, verdict: 'SKIP', note: why });
}

export { baseConfig };
