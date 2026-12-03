// node:https.get with the default agent. Exits 0 on a 2xx.
import https from "node:https";
https
	.get(process.argv[2], (res) => {
		console.log("status", res.statusCode);
		res.resume();
		res.on("end", () => process.exit(res.statusCode < 300 ? 0 : 1));
	})
	.on("error", (e) => {
		console.error("https.get failed:", e.code ?? e.message);
		process.exit(1);
	});
