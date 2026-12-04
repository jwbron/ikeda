// The real launcher script against test/fixtures/fake-pi.sh (docs/plan.md P1 tests). The launch step runs through
// test/srt/launch.sh, which skips only the HOME check, and the HOME check runs through launcher/ikeda-pi.sh itself.
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { piTmpRoot } from "../../src/paths/state.ts";
import { fixture, repoRoot } from "../unit/cli.ts";

const PIN = JSON.parse(readFileSync(join(repoRoot, "pins.json"), "utf8"))["@earendil-works/pi-coding-agent"] as string;
const wrapper = join(repoRoot, "test/srt/launch.sh");
const fakePi = fixture("fake-pi.sh");

let root: string;
let home: string;
let state: string;
let tmpRoot: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "ikeda-launcher-"));
	home = join(root, "home");
	state = join(root, "state");
	tmpRoot = join(root, "pi-tmp-root");
	mkdirSync(join(home, ".config/ikeda"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const baseEnv = (env: Record<string, string>) => ({
	PATH: process.env.PATH ?? "/usr/bin:/bin",
	HOME: home,
	IKEDA_TEST_STATE: state,
	IKEDA_TEST_TMP_ROOT: tmpRoot,
	IKEDA_TEST_PI: fakePi,
	IKEDA_TEST_TIMEOUT: "1",
	FAKE_PI_VERSION: PIN,
	...env,
});

function launch(env: Record<string, string>, args: string[] = []) {
	const started = Date.now();
	const result = spawnSync("sh", [wrapper, ...args], { encoding: "utf8", timeout: 20000, env: baseEnv(env) });
	return { ...result, seconds: (Date.now() - started) / 1000 };
}

/** Launches as a group leader, the way an interactive shell starts a job. */
function launchDetached(env: Record<string, string>): Promise<{ signal: NodeJS.Signals | null; stderr: string }> {
	return new Promise((resolve) => {
		const child = spawn("sh", [wrapper], { detached: true, env: baseEnv(env), stdio: ["ignore", "ignore", "pipe"] });
		let stderr = "";
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.on("close", (_code, signal) => resolve({ signal, stderr }));
	});
}

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** A PATH of one directory linking every command on this PATH except setsid, so the launcher finds no setsid. */
function pathWithoutSetsid(): string {
	const bin = join(root, "bin-without-setsid");
	mkdirSync(bin);
	const linked = new Set(["setsid"]);
	for (const dir of (process.env.PATH ?? "/usr/bin:/bin").split(":")) {
		if (!dir.startsWith("/") || !existsSync(dir)) continue;
		for (const name of readdirSync(dir)) {
			if (linked.has(name)) continue;
			linked.add(name);
			symlinkSync(join(dir, name), join(bin, name));
		}
	}
	return bin;
}

/** Parses an `env` dump. */
const parseEnv = (text: string) =>
	new Map(
		text
			.split("\n")
			.flatMap((line) => (line.includes("=") ? [[line.split("=")[0], line.slice(line.indexOf("=") + 1)]] : [])),
	);

describe("launcher", () => {
	it("kills a pi that never writes the ready file, with the processes it started", () => {
		const childOut = join(root, "child.pid");
		const result = launch({ FAKE_PI_MODE: "never", FAKE_PI_CHILD_OUT: childOut });
		expect(result.signal).toBe("SIGTERM");
		expect(result.stderr).toContain("ikeda did not confirm it loaded within 1 s");
		expect(result.seconds).toBeLessThan(10);
		expect(alive(Number(readFileSync(childOut, "utf8")))).toBe(false);
	});

	it("kills the whole process group when started as a group leader from a shell", async () => {
		const childOut = join(root, "child.pid");
		const result = await launchDetached({ FAKE_PI_MODE: "never", FAKE_PI_CHILD_OUT: childOut });
		expect(result.signal).toBe("SIGTERM");
		expect(alive(Number(readFileSync(childOut, "utf8")))).toBe(false);
	});

	it("keeps pi's pid and stops it when setsid is not on PATH", () => {
		// macos ships no setsid, so /usr/bin/perl makes the group there and the watchdog stops pi with its children. On
		// linux the launcher has no fallback for a missing setsid, so pi has no group of its own and only its pid is
		// stopped. PERL5OPT names a module that does not exist, so a perl that read it would die before starting pi.
		const childOut = join(root, "child.pid");
		const pidOut = join(root, "pi.pid");
		const result = launch({
			PATH: pathWithoutSetsid(),
			FAKE_PI_MODE: "never",
			FAKE_PI_CHILD_OUT: childOut,
			FAKE_PI_PID_OUT: pidOut,
			PERL5OPT: "-Mikeda::no::such::module",
		});
		const child = Number(readFileSync(childOut, "utf8"));
		try {
			expect(result.signal).toBe("SIGTERM");
			expect(result.stderr).toContain("ikeda did not confirm it loaded within 1 s");
			expect(Number(readFileSync(pidOut, "utf8"))).toBe(result.pid);
			if (process.platform === "darwin") expect(alive(child)).toBe(false);
		} finally {
			if (process.platform !== "darwin" && alive(child)) process.kill(child, "SIGKILL");
		}
	});

	it("the watchdog stops the pid when the process group it names was never made", () => {
		// A background job of a shell without job control stays in the shell's group, so no group has its pid.
		const result = spawnSync(
			"sh",
			[
				"-c",
				`IKEDA_LAUNCHER_LIB=1; . "${join(repoRoot, "launcher/ikeda-pi.sh")}"; sleep 30 & pid=$!; ikeda_watchdog "${join(root, "ready")}" nonce "$pid" "$pid" 1; wait "$pid"; echo "STATUS $?"`,
			],
			{ encoding: "utf8", timeout: 20000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } },
		);
		expect(result.stderr).toContain("ikeda did not confirm it loaded within 1 s");
		expect(result.stdout).toContain(`STATUS ${128 + 15}`);
	});

	it("kills a pi whose ready file holds the wrong value", () => {
		const result = launch({ FAKE_PI_MODE: "wrong" });
		expect(result.signal).toBe("SIGTERM");
	});

	it("refuses a missing pinned pi and names the pin", () => {
		const result = launch({ IKEDA_TEST_PI: join(state, "pi", PIN, "bin/pi") });
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(`the pinned pi ${PIN} is missing`);
	});

	it("refuses a pi that reports a different version", () => {
		const result = launch({ FAKE_PI_VERSION: "0.0.1" });
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(`reports version '0.0.1', not the pinned ${PIN}`);
	});

	it("starts pi with a nonce, without secrets or proxies, keeping piEnv names, and lets it run", () => {
		writeFileSync(
			join(home, ".config/ikeda/policy.jsonc"),
			'{ // provider key\n "piEnv": ["OPENROUTER_API_KEY", "GH_TOKEN", "IKEDA_TREE_TOKEN", "IKEDA_BROKER_TOKEN"], }',
		);
		const out = join(root, "env.txt");
		const removed = {
			GITHUB_TOKEN: "t",
			GH_TOKEN: "broker owned, so piEnv cannot keep it",
			IKEDA_TREE_TOKEN: "reserved for ikeda, so piEnv cannot keep it",
			IKEDA_BROKER_TOKEN: "reserved for ikeda as well",
			aws_secret: "s",
			MY_CREDENTIALS: "c",
			PGPASSWORD: "p",
			MYSQL_PWD: "p",
			OPENAI_APIKEY: "k",
			GITLAB_PAT: "p",
			LDAP_PASSWD: "p",
			DATABASE_URL: "postgres://db/app",
			REDIS_URL: "redis://user:hunter2@cache:6379",
			SSH_AUTH_SOCK: "/run/agent.sock",
			HTTPS_PROXY: "http://proxy",
			http_proxy: "http://proxy",
		};
		const result = launch(
			{ FAKE_PI_ENV_OUT: out, OPENROUTER_API_KEY: "k", KEEP_ME: "yes", SITE_URL: "https://example.com", ...removed },
			["--model", "x"],
		);
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("fake-pi args: --model x");
		const env = parseEnv(readFileSync(out, "utf8"));
		for (const gone of Object.keys(removed)) expect(env.has(gone), gone).toBe(false);
		expect(env.get("OPENROUTER_API_KEY")).toBe("k");
		expect(env.get("KEEP_ME")).toBe("yes");
		expect(env.get("SITE_URL")).toBe("https://example.com");
		expect(env.get("IKEDA_LAUNCH_NONCE")).toMatch(/^[0-9a-f]{32}$/);
		expect(existsSync(join(state, "ready"))).toBe(true);
	});

	it("gives pi a private TMPDIR under its per-user temp root, whatever HOME is", () => {
		const out = join(root, "env.txt");
		expect(launch({ FAKE_PI_ENV_OUT: out, TMPDIR: "/tmp" }).status).toBe(0);
		const tmp = parseEnv(readFileSync(out, "utf8")).get("TMPDIR") ?? "";
		expect(dirname(tmp)).toBe(tmpRoot);
		expect(basename(tmp)).toMatch(/^pi\.[A-Za-z0-9]{8}$/);
		expect(statSync(tmp).mode & 0o777).toBe(0o700);
		expect(statSync(tmpRoot).mode & 0o777).toBe(0o700);
	});

	it("computes the same temp root as ikeda, short and outside HOME", () => {
		const result = spawnSync(
			"sh",
			["-c", `IKEDA_LAUNCHER_LIB=1; . "${join(repoRoot, "launcher/ikeda-pi.sh")}"; ikeda_tmp_root`],
			{ encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } },
		);
		const uid = userInfo().uid;
		expect(result.stdout.trim()).toBe(piTmpRoot(process.platform, uid));
	});

	it("refuses a temp root that is a symlink, and starts nothing", () => {
		const elsewhere = join(root, "elsewhere");
		mkdirSync(elsewhere, { mode: 0o700 });
		symlinkSync(elsewhere, tmpRoot);
		const result = launch({});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(`${tmpRoot} is not a directory of its own`);
		expect(readdirSync(elsewhere)).toEqual([]);
	});

	it("refuses a temp root that others can open, and starts nothing", () => {
		mkdirSync(tmpRoot, { mode: 0o755 });
		chmodSync(tmpRoot, 0o755);
		const result = launch({});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(`${tmpRoot} is not mode 0700`);
		expect(readdirSync(tmpRoot)).toEqual([]);
	});

	it("keeps no secret names when the policy does not parse, and still starts pi", () => {
		writeFileSync(join(home, ".config/ikeda/policy.jsonc"), "{ not json");
		const out = join(root, "env.txt");
		const result = launch({ FAKE_PI_ENV_OUT: out, OPENROUTER_API_KEY: "k" });
		expect(result.status).toBe(0);
		expect(result.stderr).toContain("could not read piEnv");
		expect(parseEnv(readFileSync(out, "utf8")).has("OPENROUTER_API_KEY")).toBe(false);
	});

	it("the real launcher refuses a HOME that is not the password-database home", () => {
		const result = spawnSync("sh", [join(repoRoot, "launcher/ikeda-pi.sh")], {
			encoding: "utf8",
			timeout: 20000,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(`HOME (${home}) is not the password-database home`);
	});
});
