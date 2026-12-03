// Helper run inside and outside srt. Modes:
//   self <host>              bind <host>:0, connect to it, exchange one line, print the result
//   serve <port> <seconds>   listen on 127.0.0.1:<port>, answer "pong" to each connection, exit after <seconds>
//   connect <port>           connect to 127.0.0.1:<port>, print what comes back or the error
import { connect, createServer } from "node:net";

const [mode, a, b] = process.argv.slice(2);
const done = (s) => {
	console.log(s);
	process.exit(0);
};

if (mode === "self") {
	const srv = createServer((c) => c.end("pong\n"));
	srv.on("error", (e) => done(`self ${a}: bind failed ${e.code}`));
	srv.listen(0, a, () => {
		const port = srv.address().port;
		const c = connect(port, a);
		let got = "";
		c.on("data", (d) => (got += d));
		c.on("end", () => done(`self ${a}: bound port ${port}, connected, got ${JSON.stringify(got.trim())}`));
		c.on("error", (e) => done(`self ${a}: bound port ${port}, connect failed ${e.code}`));
	});
} else if (mode === "serve") {
	const srv = createServer((c) => c.end("pong\n"));
	srv.on("error", (e) => done(`serve: bind failed ${e.code}`));
	srv.listen(Number(a), "127.0.0.1", () => console.log(`serve: listening on 127.0.0.1:${a}`));
	setTimeout(() => done("serve: exiting"), Number(b) * 1000);
} else if (mode === "connect") {
	const c = connect(Number(a), "127.0.0.1");
	let got = "";
	c.setTimeout(3000, () => done(`connect ${a}: timeout`));
	c.on("data", (d) => (got += d));
	c.on("end", () => done(`connect ${a}: reached, got ${JSON.stringify(got.trim())}`));
	c.on("error", (e) => done(`connect ${a}: failed ${e.code}`));
}
