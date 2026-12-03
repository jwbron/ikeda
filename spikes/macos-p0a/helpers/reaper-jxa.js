// Host-side finder and killer for G-0.3, as JavaScript for Automation run by /usr/bin/osascript.
// The same mechanism as reaper.py (a per-command read-deny marker checked with sandbox_check),
// but with no Homebrew python: osascript ships with macos. Runs on the host, never inside srt.
//
//   osascript -l JavaScript reaper-jxa.js <arch> <info|scan|reap> <deny-path> <allow-path>
//
// Prints one JSON line. The paths must already be canonical (the driver passes realpaths).
//
// sandbox_check is variadic: int sandbox_check(pid_t, const char *op, int type, ...).
// The ObjC bridge cannot declare a variadic function. On x86_64 a variadic argument travels like
// a fixed one, so a plain four-argument binding is right. On arm64 Apple passes variadic arguments
// on the stack, so the binding declares five unused 64-bit arguments to fill x3..x7, which puts
// the path in the first stack slot, where sandbox_check reads its first variadic argument.

ObjC.import('Foundation');

const SANDBOX_FILTER_PATH = 1;
const SANDBOX_CHECK_NO_REPORT = 0x40000000;
const SIGKILL = 9;
const SIGSTOP = 17;

function now() {
	return $.NSProcessInfo.processInfo.systemUptime * 1000;
}

function run(argv) {
	const [arch, op, deny, allow] = argv;
	const t0 = now();
	const arm = arch === 'arm64';
	ObjC.bindFunction(
		'sandbox_check',
		arm
			? ['int', ['int', 'char *', 'int', 'long', 'long', 'long', 'long', 'long', 'char *']]
			: ['int', ['int', 'char *', 'int', 'char *']],
	);
	ObjC.bindFunction('kill', ['int', ['int', 'int']]);
	ObjC.bindFunction('getpid', ['int', []]);
	const type = SANDBOX_FILTER_PATH | SANDBOX_CHECK_NO_REPORT;
	const denied = (pid, path) =>
		(arm ? $.sandbox_check(pid, 'file-read-data', type, 0, 0, 0, 0, 0, path) : $.sandbox_check(pid, 'file-read-data', type, path)) === 1;
	const me = $.getpid();
	const app = Application.currentApplication();
	app.includeStandardAdditions = true;
	const pids = () =>
		app
			.doShellScript('/bin/ps -axo pid=')
			.split(/\s+/)
			.map(Number)
			.filter((p) => p > 0 && p !== me);
	// An unsandboxed process, or another srt command, allows both files. A restrictive app or
	// daemon sandbox denies both. Only a process under this command's profile denies one.
	const scan = () => pids().filter((p) => denied(p, deny) && !denied(p, allow));

	if (op === 'info') return JSON.stringify({ arch, binding: arm ? 'arm64 stack-slot binding' : 'plain binding', pid_count: pids().length, ms: now() - t0 });
	if (op === 'scan') {
		const found = scan();
		return JSON.stringify({ pids: found, ms: now() - t0 });
	}
	if (op === 'reap') {
		const stopped = new Set();
		let rounds = 0;
		while (rounds < 50) {
			rounds += 1;
			const fresh = scan().filter((p) => !stopped.has(p));
			if (fresh.length === 0) break;
			for (const p of fresh) {
				$.kill(p, SIGSTOP);
				stopped.add(p);
			}
		}
		for (const p of stopped) $.kill(p, SIGKILL);
		return JSON.stringify({ killed: [...stopped], rounds, ms: now() - t0 });
	}
	return JSON.stringify({ error: `unknown op ${op}` });
}
