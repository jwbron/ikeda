// G-0.13: with HOME set to a temp directory, do srt's tilde paths, glob
// patterns, and home convenience write paths follow it? Run as
//   node home-check.mjs
// It re-executes itself with HOME pointing at a fresh fake home.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);

if (!process.env.G013_CHILD) {
	const realHome = os.homedir();
	const fake = fs.mkdtempSync(path.join(os.tmpdir(), "ikeda-g013-fakehome-"));
	const realFixture = fs.mkdtempSync(path.join(realHome, "ikeda-g013-realfix-"));
	try {
		fs.mkdirSync(path.join(fake, ".ssh"));
		fs.writeFileSync(path.join(fake, ".ssh", "fixture_key"), "FIXTURE_FAKE_SSH=1\n");
		fs.mkdirSync(path.join(fake, "proj"));
		fs.writeFileSync(path.join(fake, "proj", ".env"), "FIXTURE_FAKE_ENV=1\n");
		fs.mkdirSync(path.join(fake, ".npm", "_logs"), { recursive: true });
		fs.mkdirSync(path.join(fake, ".claude", "debug"), { recursive: true });
		fs.writeFileSync(path.join(realFixture, ".env"), "FIXTURE_REAL_HOME_ENV=1\n");
		const r = spawnSync(process.execPath, [self], {
			env: { ...process.env, HOME: fake, G013_CHILD: "1", G013_FAKE: fake, G013_REALFIX: realFixture },
			encoding: "utf8",
			cwd: path.join(fake, "proj"),
		});
		process.stdout.write(r.stdout + r.stderr);
		console.log(`child exit ${r.status}`);
	} finally {
		fs.rmSync(fake, { recursive: true, force: true });
		fs.rmSync(realFixture, { recursive: true, force: true });
	}
} else {
	const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
	const fake = process.env.G013_FAKE;
	const realFix = process.env.G013_REALFIX;
	console.log(`os.homedir()=${os.homedir()} (HOME=${process.env.HOME})`);
	console.log(`os.userInfo().homedir (getpwuid)=${os.userInfo().homedir}`);
	const t0 = performance.now();
	await SandboxManager.initialize({
		network: { allowedDomains: [], deniedDomains: [] },
		filesystem: { denyRead: ["~/.ssh", "~/**/.env"], allowWrite: [path.join(fake, "proj")], denyWrite: [] },
	});
	const wrapped = await SandboxManager.wrapWithSandbox(
		[
			`echo "HOME inside=$HOME"`,
			`cat ${fake}/.ssh/fixture_key && echo FAKE_SSH_READABLE || echo FAKE_SSH_DENIED`,
			`cat ${fake}/proj/.env && echo FAKE_ENV_READABLE || echo FAKE_ENV_DENIED`,
			`cat ${realFix}/.env && echo REAL_HOME_ENV_READABLE || echo REAL_HOME_ENV_DENIED`,
			`touch ${fake}/.npm/_logs/w && echo FAKE_NPM_LOGS_WRITABLE || echo FAKE_NPM_LOGS_DENIED`,
			`touch ${fake}/.claude/debug/w && echo FAKE_CLAUDE_DEBUG_WRITABLE || echo FAKE_CLAUDE_DEBUG_DENIED`,
		].join("; "),
	);
	console.log(`wrap took ${(performance.now() - t0).toFixed(1)} ms (fake home walk)`);
	const mentions = (p) => wrapped.includes(p);
	console.log(
		`wrapped string names fake home: ${mentions(fake)}, names real home convenience dir: ${mentions(`${os.userInfo().homedir}/.npm/_logs`)}`,
	);
	const r = spawnSync("bash", ["-c", wrapped], { encoding: "utf8" });
	SandboxManager.cleanupAfterCommand();
	console.log((r.stdout + r.stderr).trim());
	await SandboxManager.reset();
}
