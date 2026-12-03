// usage: node node_req.mjs <method> <url> [bodyBytes]
const [method, url, n] = process.argv.slice(2);
const body = n ? 'n'.repeat(Number(n)) : undefined;
try {
	const r = await fetch(url, { method, body, signal: AbortSignal.timeout(20000) });
	const t = await r.text();
	console.log(`node status=${r.status} len=${t.length} head=${JSON.stringify(t.slice(0, 80))}`);
} catch (e) {
	console.log(`node error=${e.cause?.code ?? ''} ${e.cause?.message ?? e.message}`);
	process.exitCode = 1;
}
