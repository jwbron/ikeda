// Pure helpers: redaction, trimming, gate verdicts, and the markdown results file.
// selftest.mjs exercises all of it on linux.

export const VERDICTS = ['PASS', 'FAIL', 'INFO', 'SKIP', 'ERROR'];

/**
 * Build a redactor. `secrets` are literal strings replaced by a label (the proxy token, the
 * throwaway keychain value). `home` becomes `~`. Proxy URL userinfo is always masked.
 */
export function makeRedactor({ secrets = [], home, words = [] } = {}) {
	const pairs = secrets.filter((s) => s.value && s.value.length >= 6);
	// Short identifiers (the login name) are replaced only as whole words, so they do not
	// eat parts of unrelated text.
	const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const wordRes = words
		.filter((w) => w.value && w.value.length >= 2)
		.map(({ value, label }) => [new RegExp(`(?<![A-Za-z0-9_.-])${esc(value)}(?![A-Za-z0-9_-])`, 'g'), `<${label}>`]);
	return (text) => {
		let out = String(text ?? '');
		for (const { value, label } of pairs) out = out.split(value).join(`<${label}>`);
		out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1<userinfo>@');
		if (home && home.length > 1) out = out.split(home).join('~');
		for (const [re, label] of wordRes) out = out.replace(re, label);
		return out;
	};
}

/** Keep the first and last lines of long output, cap total size. */
export function trimOutput(text, { maxLines = 24, maxChars = 2400 } = {}) {
	let s = String(text ?? '').replace(/\r/g, '');
	s = s.replace(/\n+$/, '');
	const lines = s.split('\n');
	if (lines.length > maxLines) {
		const head = lines.slice(0, Math.ceil(maxLines * 0.6));
		const tail = lines.slice(lines.length - Math.floor(maxLines * 0.4));
		s = [...head, `[... ${lines.length - head.length - tail.length} lines trimmed ...]`, ...tail].join('\n');
	}
	if (s.length > maxChars) {
		const half = Math.floor(maxChars / 2);
		s = `${s.slice(0, half)}\n[... ${s.length - maxChars} chars trimmed ...]\n${s.slice(s.length - half)}`;
	}
	return s;
}

/**
 * A gate passes when every must-pass probe passes. Any must-pass FAIL fails it, an ERROR or a
 * SKIP on a must-pass probe leaves it INCOMPLETE, and a gate with no must-pass probes is INFO.
 */
export function gateVerdict(probes) {
	const must = probes.filter((p) => p.must);
	if (must.length === 0) return 'INFO';
	if (must.some((p) => p.verdict === 'FAIL')) return 'FAIL';
	if (must.some((p) => p.verdict === 'ERROR' || p.verdict === 'SKIP')) return 'INCOMPLETE';
	return must.every((p) => p.verdict === 'PASS') ? 'PASS' : 'INCOMPLETE';
}

function fence(text) {
	const body = String(text ?? '').replace(/```/g, '` ` `');
	return `\`\`\`\n${body}\n\`\`\``;
}

function oneLine(text) {
	return String(text ?? '').replace(/\s*\n\s*/g, ' ').trim();
}

/**
 * Render the results file.
 * gates: [{ id, title, criterion, note }], probes: [probe records], env: [[key, value]],
 * appendix: [{ title, body }].
 */
export function renderResults({ title, startedAt, finishedAt, gates, probes, env, notes = [], appendix = [] }) {
	const out = [];
	out.push(`# ${title}`, '');
	out.push(`Started ${startedAt}, finished ${finishedAt}.`, '');
	out.push(
		'Each probe lists its command (as run inside srt unless it says host), exit code, time, trimmed and redacted output, and a verdict against the criterion. Must-pass probes decide the gate. INFO probes are recorded observations.',
		'',
	);
	out.push('## Summary', '');
	out.push('| gate | verdict | must-pass probes | note |', '| --- | --- | --- | --- |');
	for (const g of gates) {
		const ps = probes.filter((p) => p.gate === g.id);
		const must = ps.filter((p) => p.must);
		const counts = VERDICTS.map((v) => [v, must.filter((p) => p.verdict === v).length])
			.filter(([, n]) => n > 0)
			.map(([v, n]) => `${n} ${v}`)
			.join(', ');
		out.push(`| ${g.id} | ${gateVerdict(ps)} | ${counts || 'none'} | ${oneLine(g.note ?? '').replace(/\|/g, '/')} |`);
	}
	out.push('');
	if (notes.length > 0) {
		out.push('## Notes', '');
		for (const n of notes) out.push(n, '');
	}
	out.push('## Environment', '');
	for (const [k, v] of env) out.push(`- ${k}: ${oneLine(v)}`);
	out.push('');
	for (const g of gates) {
		const ps = probes.filter((p) => p.gate === g.id);
		out.push(`## ${g.id}: ${g.title}`, '');
		out.push(`Gate verdict: ${gateVerdict(ps)}.`, '');
		if (g.criterion) out.push(`Criterion: ${g.criterion}`, '');
		if (g.note) out.push(`Note: ${g.note}`, '');
		for (const p of ps) {
			const variant = p.variant ? ` [${p.variant}]` : '';
			out.push(`### ${p.id}${variant}: ${p.title}`, '');
			out.push(`- verdict: ${p.verdict}${p.must ? ' (must-pass)' : ''}`);
			if (p.criterion) out.push(`- criterion: ${oneLine(p.criterion)}`);
			if (p.where) out.push(`- where: ${p.where}`);
			if (p.code !== undefined || p.signal) {
				const sig = p.signal ? `, signal ${p.signal}` : '';
				const to = p.timedOut ? ', timed out' : '';
				out.push(`- exit: ${p.code ?? 'none'}${sig}${to}, ${p.ms ?? '?'} ms`);
			}
			if (p.note) out.push(`- note: ${oneLine(p.note)}`);
			out.push('');
			if (p.command) out.push('Command:', '', fence(p.command), '');
			if (p.output !== undefined && p.output !== '') out.push('Output:', '', fence(p.output), '');
		}
	}
	for (const a of appendix) {
		out.push(`## Appendix: ${a.title}`, '', fence(a.body), '');
	}
	return `${out.join('\n').replace(/\n{3,}/g, '\n\n')}\n`;
}
