// node's global fetch (undici). Exits 0 on a 2xx.
const r = await fetch(process.argv[2]).catch((e) => {
	console.error("fetch failed:", e.cause?.code ?? e.cause?.message ?? e.message);
	process.exit(1);
});
console.log("status", r.status);
process.exit(r.ok ? 0 : 1);
