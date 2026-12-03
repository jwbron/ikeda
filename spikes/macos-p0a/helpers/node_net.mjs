// Small node probes run inside srt. One file so the commands in the results stay short.
//
//   node_net.mjs fetch <url>            fetch() GET, prints the status
//   node_net.mjs lookup <name>          dns.lookup (getaddrinfo)
//   node_net.mjs resolve4 <name>        dns.resolve4 (c-ares, its own UDP queries)
//   node_net.mjs selfconnect [port]     bind 127.0.0.1:<port or 0> and connect to itself (G-0.15)
//   node_net.mjs serve <port> <secs>    listen on 127.0.0.1:<port> for <secs> seconds (G-0.15)
//   node_net.mjs connect <host> <port>  TCP connect, then close
//
// Each prints one line starting with OK, RESOLVED, CONNECTED, or FAILED, and exits 0 only on success.

import dns from 'node:dns';
import net from 'node:net';

const [mode, a, b] = process.argv.slice(2);

function done(ok, line) {
	console.log(line);
	process.exit(ok ? 0 : 1);
}

if (mode === 'fetch') {
	try {
		const res = await fetch(a, { signal: AbortSignal.timeout(30_000) });
		done(res.status < 400, `OK status=${res.status}`);
	} catch (err) {
		done(false, `FAILED ${err?.cause?.code ?? ''} ${err?.cause?.message ?? err?.message ?? err}`);
	}
} else if (mode === 'lookup') {
	dns.lookup(a, { all: true }, (err, addrs) => {
		if (err) done(false, `FAILED dns.lookup(${a}): ${err.code}`);
		else done(true, `RESOLVED ${addrs.map((x) => x.address).join(' ')}`);
	});
} else if (mode === 'resolve4') {
	const r = new dns.Resolver({ timeout: 2000, tries: 1 });
	r.resolve4(a, (err, addrs) => {
		if (err) done(false, `FAILED dns.resolve4(${a}): ${err.code}`);
		else done(true, `RESOLVED ${addrs.join(' ')}`);
	});
} else if (mode === 'selfconnect') {
	const server = net.createServer((sock) => {
		sock.on('error', () => {});
		sock.end('pong');
	});
	server.once('error', (err) => done(false, `FAILED listen: ${err.code}`));
	server.listen(Number(a ?? 0), '127.0.0.1', () => {
		const { port } = server.address();
		const c = net.connect(port, '127.0.0.1');
		let got = '';
		c.on('data', (d) => {
			got += d;
		});
		c.once('error', (err) => done(false, `FAILED connect to own listener on ${port}: ${err.code}`));
		c.once('end', () => done(got === 'pong', `${got === 'pong' ? 'OK' : 'FAILED'} self-connect on 127.0.0.1:${port}`));
	});
} else if (mode === 'serve') {
	const server = net.createServer((sock) => {
		sock.on('error', () => {});
		sock.end('pong');
	});
	server.once('error', (err) => done(false, `FAILED listen on ${a}: ${err.code}`));
	server.listen(Number(a), '127.0.0.1', () => {
		console.log(`OK listening on 127.0.0.1:${a}`);
		setTimeout(() => process.exit(0), Number(b) * 1000);
	});
} else if (mode === 'connect') {
	const c = net.connect(Number(b), a);
	c.setTimeout(3000, () => done(false, 'FAILED timeout'));
	c.once('connect', () => {
		c.destroy();
		done(true, `CONNECTED ${a}:${b}`);
	});
	c.once('error', (err) => done(false, `FAILED connect ${a}:${b}: ${err.code}`));
} else {
	done(false, `FAILED unknown mode ${mode}`);
}
