// Process helpers. Every child is started in its own process group so a timeout can kill
// the whole group, and the caller records the group so the final cleanup can kill it again.

import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const CAP = 256 * 1024;

/** Process groups started by this module that may still be alive. */
export const liveGroups = new Set();

/**
 * Run argv[0] with argv.slice(1). Resolves on exit (not on stream close, because a background
 * child can hold the pipes open), waiting at most 300 ms more for buffered output.
 */
export function runProcess(argv, { env, cwd, timeoutMs = 60_000, input } = {}) {
	return new Promise((resolve) => {
		const started = performance.now();
		let stdout = '';
		let stderr = '';
		let timedOut = false;
		let settled = false;
		let child;
		try {
			child = spawn(argv[0], argv.slice(1), {
				env,
				cwd,
				detached: true,
				stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
			});
		} catch (err) {
			resolve({ code: 127, signal: null, stdout: '', stderr: String(err), ms: 0, timedOut: false });
			return;
		}
		if (child.pid) liveGroups.add(child.pid);
		const add = (which) => (buf) => {
			if (which === 'out' && stdout.length < CAP) stdout += buf.toString('utf8');
			if (which === 'err' && stderr.length < CAP) stderr += buf.toString('utf8');
		};
		child.stdout.on('data', add('out'));
		child.stderr.on('data', add('err'));
		if (input !== undefined) child.stdin.end(input);
		const timer = setTimeout(() => {
			timedOut = true;
			if (liveGroups.has(child.pid)) killGroup(child.pid, 'SIGKILL');
		}, timeoutMs);
		const finish = (code, signal) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			const ms = Math.round(performance.now() - started);
			const done = () => {
				child.stdout.destroy();
				child.stderr.destroy();
				resolve({ code, signal, stdout, stderr, ms, timedOut });
			};
			let closed = false;
			child.once('close', () => {
				closed = true;
				done();
			});
			setTimeout(() => {
				if (!closed) done();
			}, 300);
		};
		child.once('error', (err) => {
			stderr += String(err);
			finish(127, null);
		});
		child.once('exit', (code, signal) => {
			// Forget the group once its leader is gone, so a later cleanup never signals a
			// recycled pid. Orphans left in the group are found by the session reaper sweep
			// and by run.sh's pkill on the run tag.
			liveGroups.delete(child.pid);
			finish(code, signal);
		});
	});
}

export function killGroup(pgid, signal = 'SIGKILL') {
	if (!pgid) return;
	try {
		process.kill(-pgid, signal);
	} catch {
		// the group is gone
	}
}

/** Kill every process group this module started. Used in the final cleanup. */
export function killAllGroups() {
	for (const pgid of liveGroups) {
		// Drop a group that no longer exists before signalling anything.
		if (groupExists(pgid)) killGroup(pgid, 'SIGKILL');
	}
	liveGroups.clear();
}

export function groupExists(pgid) {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Run a shell command line on the host (outside srt). */
export function hostShell(cmd, opts = {}) {
	return runProcess(['/bin/sh', '-c', cmd], opts);
}
