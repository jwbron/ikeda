// The P2a review fixes against a real srt (docs/plan.md P2a): widening keeps the write lists, other sessions and pi's
// agent directory stay hidden, relative PATH entries and cache configuration stay write-denied, srt leaves nothing in
// the project, go and cargo write only inside the allowed set, stale CA keys are removed, the index worker stops, and
// two concurrent pnpm installs share the store. Fake home outside `/tmp`, no network.
import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { walkInWorker } from "../../src/paths/index.ts";
import { sandboxPaths } from "../../src/paths/lists.ts";
import { resetSrt, type SrtHarness, type SrtHarnessOptions, startSrtHarness } from "./sandbox-harness.ts";

const conformance = { tags: ["conformance"], timeout: 60_000 };

let harness: SrtHarness | undefined;
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
});
// A failed or timed-out test may skip its dispose: srt's bridges must not outlive this worker.
afterAll(resetSrt);

const active = async (options: SrtHarnessOptions = {}) => {
	harness = await startSrtHarness(options);
	await harness.runtime.ready;
	expect(harness.runtime.state(), JSON.stringify((await harness.runtime.ready).reasons)).toEqual({ status: "active" });
	return harness;
};

async function run(h: SrtHarness, command: string, widen?: string[]) {
	const session = h.runtime.sandbox();
	if (!session) throw new Error("no sandbox");
	let output = "";
	const id = `r-${Math.random().toString(16).slice(2)}`;
	const { exitCode } = await session.runner.exec(
		id,
		command,
		h.project,
		{
			onData: (data) => {
				output += data.toString("utf8");
			},
		},
		widen ? "widened" : "narrow",
		widen,
	);
	return { exitCode, output };
}

const has = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0;
const write = (path: string, text: string) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
};

describe("widening", () => {
	it("refuses a path that holds a write-list entry, and nothing under it lands", conformance, async () => {
		const h = await active();
		write(h.fake.path(".config/git/config"), "[user]\n");
		for (const widen of [["~/.config"], ["~/.config/systemd"], ["~/.config/fish"]]) {
			await expect(run(h, "true", widen)).rejects.toThrow(/write-list entry/);
		}
		expect(readFileSync(h.fake.path(".config/git/config"), "utf8")).toBe("[user]\n");
		expect(existsSync(h.fake.path(".config/systemd/user/x.service"))).toBe(false);
		expect(h.runtime.state()).toEqual({ status: "active" });
	});

	it("keeps protected names under a widened path denied", conformance, async () => {
		const h = await active();
		write(h.fake.path(".config/nvim/.envrc"), "original\n");
		const { output } = await run(
			h,
			"echo ok > ~/.config/nvim/init.lua; echo bad > ~/.config/nvim/.envrc || echo ENVRC-DENIED",
			["~/.config/nvim"],
		);
		expect(output).toContain("ENVRC-DENIED");
		expect(readFileSync(h.fake.path(".config/nvim/init.lua"), "utf8")).toBe("ok\n");
		expect(readFileSync(h.fake.path(".config/nvim/.envrc"), "utf8")).toBe("original\n");
	});
});

describe("hidden directories", () => {
	it("hides other sessions' temp directories and leaves this session's own usable", conformance, async () => {
		const h = await active();
		const other = join(sandboxPaths(h.fake.home, "other").sessionTmp, "secret.txt");
		write(other, "IKEDA-FAKE-other-session\n");
		const { output } = await run(h, `cat ${other} 2>&1; echo OWN-OK > "$TMPDIR/own.txt" && cat "$TMPDIR/own.txt"`);
		expect(output).not.toContain("IKEDA-FAKE-other-session");
		expect(output).toContain("OWN-OK");
	});

	it("hides pi's whole agent directory, models.json included", conformance, async () => {
		const h = await active();
		write(join(h.fake.path(".pi/agent"), "models.json"), '{"key":"IKEDA-FAKE-models-key"}\n');
		const { output } = await run(
			h,
			`cat ${join(h.fake.path(".pi/agent"), "models.json")} 2>&1; ls ${h.fake.path(".pi/agent")} 2>&1`,
		);
		expect(output).not.toContain("IKEDA-FAKE-models-key");
		expect(output).not.toContain("models.json\n");
	});

	it("hides pnpm's and uv's configuration", conformance, async () => {
		const h = await active();
		write(h.fake.path(".config/pnpm/rc"), "//registry.example/:_authToken=IKEDA-FAKE-pnpm\n");
		write(h.fake.path(".config/uv/uv.toml"), 'index-url = "https://IKEDA-FAKE-uv@example"\n');
		const { output } = await run(h, "cat ~/.config/pnpm/rc ~/.config/uv/uv.toml 2>&1");
		expect(output).not.toContain("IKEDA-FAKE-pnpm");
		expect(output).not.toContain("IKEDA-FAKE-uv");
	});
});

describe("PATH", () => {
	it(
		"closes at startup on a relative PATH entry, naming it, so nothing planted at any depth can run",
		conformance,
		async () => {
			harness = await startSrtHarness({ envExtra: { PATH: `${process.env.PATH}:tools/bin` } });
			await harness.runtime.ready;
			const state = harness.runtime.state();
			expect(state.status).toBe("closed");
			expect("reason" in state ? state.reason : "").toContain('PATH holds the relative entry "tools/bin"');
		},
	);
});

describe("srt's anchor", () => {
	const stubs = [
		".bashrc",
		".gitconfig",
		".gitmodules",
		".profile",
		".zshrc",
		".vscode",
		".idea",
		".claude",
		".mcp.json",
	];

	it(
		"moves pi's process into the empty anchor, so the project shows no stub during or after a command",
		conformance,
		async () => {
			const h = await active();
			expect(process.cwd()).toBe(h.runtime.sandbox()?.paths.anchor);
			expect(process.cwd().startsWith(`${sandboxPaths(h.fake.home, "x").anchors}/`)).toBe(true);
			const { output } = await run(h, "ls -A .");
			for (const stub of stubs) expect(output.split("\n"), stub).not.toContain(stub);
			const after = readdirSync(h.project);
			for (const stub of stubs) expect(after, stub).not.toContain(stub);
			expect(readdirSync(process.cwd())).toEqual([]);
		},
	);

	it("still denies the project's git hooks, absent ones included", conformance, async () => {
		const h = await active();
		const { output } = await run(h, "mkdir -p .git/hooks && echo evil > .git/hooks/pre-commit || echo HOOK-DENIED");
		expect(output).toContain("HOOK-DENIED");
		expect(existsSync(join(h.project, ".git/hooks/pre-commit"))).toBe(false);
	});
});

describe("the per-session anchor", () => {
	it(
		"hands an /export that landed in the anchor to the launch directory at shutdown, and removes the anchor",
		conformance,
		async () => {
			const h = await active();
			const anchor = process.cwd();
			const exported = h.session.exportToJsonl();
			expect(exported.startsWith(`${anchor}/`)).toBe(true);
			const name = exported.slice(anchor.length + 1);
			writeFileSync(join(h.project, name), "already here\n");
			await h.runtime.shutdown();
			expect(existsSync(anchor)).toBe(false);
			expect(readFileSync(join(h.project, name), "utf8")).toBe("already here\n");
			const moved = name.replace(/\.jsonl$/, "-1.jsonl");
			expect(readFileSync(join(h.project, moved), "utf8")).toContain('"type":"session"');
			expect(h.ui.notices.join("\n")).toContain(join(h.project, moved));
		},
	);

	it(
		"starts beside a dead session's anchor, removing it when empty and keeping one that holds files",
		conformance,
		async () => {
			let anchors = "";
			await active({
				session: (where) => {
					anchors = join(where.home, ".ikeda-sandbox/anchor");
					mkdirSync(join(anchors, "dead-empty"), { recursive: true });
					write(join(anchors, "dead-full/session.jsonl"), "{}\n");
					return {};
				},
			});
			expect(existsSync(join(anchors, "dead-empty"))).toBe(false);
			expect(existsSync(join(anchors, "dead-full/session.jsonl"))).toBe(true);
		},
	);
});

describe("toolchain configuration", () => {
	it("write-denies cargo's config and credentials in the shared cache, and go's env file", conformance, async () => {
		const h = await active();
		const { output } = await run(
			h,
			[
				'echo x > "$CARGO_HOME/config.toml" || echo CARGO-CONFIG-DENIED',
				'echo x > "$CARGO_HOME/credentials.toml" || echo CARGO-CRED-DENIED',
				'echo x > "$GOENV" || echo GOENV-DENIED',
				'rm -f "$CARGO_HOME/config" || echo CARGO-RM-DENIED',
				'rm -f "$CARGO_HOME/credentials" || echo CARGO-RM-CRED-DENIED',
				'echo x > "$CARGO_HOME/config" || echo CARGO-LEGACY-DENIED',
			].join("; "),
		);
		for (const word of [
			"CARGO-CONFIG-DENIED",
			"CARGO-CRED-DENIED",
			"GOENV-DENIED",
			"CARGO-RM-DENIED",
			"CARGO-RM-CRED-DENIED",
			"CARGO-LEGACY-DENIED",
		])
			expect(output).toContain(word);
		const cargo = join(sandboxPaths(h.fake.home, "x").userCache, "cargo");
		// cargo uses `config` whenever it exists and warns when both are files, so the `.toml` names are links to it.
		expect(readlinkSync(join(cargo, "config.toml"))).toBe("config");
		expect(readlinkSync(join(cargo, "credentials.toml"))).toBe("credentials");
		expect(lstatSync(join(cargo, "config")).isFile()).toBe(true);
	});

	it.skipIf(!has("go"))("go build and go env -w write nothing outside the allowed set", conformance, async () => {
		const h = await active();
		const dir = join(h.project, "gofix");
		write(join(dir, "go.mod"), "module example.com/fixture\n\ngo 1.21\n");
		write(join(dir, "main.go"), 'package main\n\nimport "fmt"\n\nfunc main() { fmt.Println("go-ok") }\n');
		const { output } = await run(
			h,
			`cd ${dir} && GOTOOLCHAIN=local go build -buildvcs=false -o fixture . && ./fixture; go env -w GOFLAGS=-x || echo GO-ENV-W-DENIED; go env GOPATH GOENV GOTELEMETRY`,
		);
		expect(output).toContain("go-ok");
		expect(output).toContain("GO-ENV-W-DENIED");
		expect(output).toContain(join(sandboxPaths(h.fake.home, "x").userCache, "go/path"));
		expect(existsSync(h.fake.path("go"))).toBe(false);
		expect(existsSync(h.fake.path(".config/go"))).toBe(false);
	});

	it.skipIf(!has("cargo"))("cargo build writes nothing to ~/.cargo or ~/.rustup", conformance, async () => {
		const h = await active();
		const cargoBefore = existsSync(h.fake.path(".cargo"))
			? readdirSync(h.fake.path(".cargo"), { recursive: true })
			: [];
		const dir = join(h.project, "rsfix");
		write(join(dir, "Cargo.toml"), '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\n');
		write(join(dir, "src/main.rs"), 'fn main() { println!("cargo-ok"); }\n');
		const { output } = await run(
			h,
			`cd ${dir} && cargo build --offline --quiet && ./target/debug/fixture; echo RUSTUP=\${RUSTUP_HOME:-unset}; mkdir -p ~/.rustup/toolchains || echo RUSTUP-DENIED`,
		);
		expect(output).toContain("cargo-ok");
		expect(output).not.toMatch(/warning: both/);
		expect(output).toContain("RUSTUP=unset");
		expect(output).toContain("RUSTUP-DENIED");
		const cargoAfter = existsSync(h.fake.path(".cargo")) ? readdirSync(h.fake.path(".cargo"), { recursive: true }) : [];
		expect(cargoAfter).toEqual(cargoBefore);
		expect(existsSync(h.fake.path(".rustup"))).toBe(false);
	});
});

describe("cargo's .toml links", () => {
	it("are restored at the next start when a session replaced one, with an audit entry", conformance, async () => {
		const first = await active();
		const cargo = join(sandboxPaths(first.fake.home, "x").userCache, "cargo");
		const { output } = await run(
			first,
			'rm -f "$CARGO_HOME/config.toml" && echo "[build]" > "$CARGO_HOME/config.toml" && echo PLANTED',
		);
		if (process.platform === "darwin") {
			// Seatbelt denies the unlink of the link itself, so the session cannot replace it. Something outside the
			// sandbox can, so the host replaces it here, before the next start.
			expect(output).toContain("Operation not permitted");
			expect(output).not.toContain("PLANTED");
			expect(readlinkSync(join(cargo, "config.toml"))).toBe("config");
			rmSync(join(cargo, "config.toml"));
			writeFileSync(join(cargo, "config.toml"), "[build]\n");
		} else expect(output).toContain("PLANTED");
		expect(lstatSync(join(cargo, "config.toml")).isFile()).toBe(true);
		// The next session over the same home: /reload builds a new sandbox session and runs its start.
		await first.session.reload();
		const next = first.currentRuntime();
		await next.ready;
		expect(next.state()).toEqual({ status: "active" });
		expect(readlinkSync(join(cargo, "config.toml"))).toBe("config");
		expect(readlinkSync(join(cargo, "credentials.toml"))).toBe("credentials");
		expect(lstatSync(join(cargo, "config")).isFile()).toBe(true);
		const log = readFileSync(join(first.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log).toContain(`"kind":"cache_link_restored","path":${JSON.stringify(join(cargo, "config.toml"))}`);
	});
});

describe("pnpm's shared store", () => {
	it.skipIf(!has("pnpm") || !has("npm"))(
		"survives two concurrent offline installs with separate runtime directories, five rounds",
		{ ...conformance, timeout: 120_000 },
		async () => {
			const h = await active();
			const dep = join(h.project, "dep");
			write(join(dep, "package.json"), JSON.stringify({ name: "ikeda-fixture-dep", version: "1.0.0" }));
			write(join(dep, "index.js"), "module.exports = 42;\n");
			spawnSync("npm", ["pack", "--silent"], {
				cwd: dep,
				env: { ...process.env, npm_config_cache: join(h.base, "npm") },
			});
			const tgz = join(dep, "ikeda-fixture-dep-1.0.0.tgz");
			expect(existsSync(tgz)).toBe(true);
			for (let round = 0; round < 5; round++) {
				const apps = ["a", "b"].map((name) => join(h.project, `app-${round}-${name}`));
				for (const app of apps)
					write(
						join(app, "package.json"),
						JSON.stringify({ name: "app", version: "1.0.0", dependencies: { "ikeda-fixture-dep": `file:${tgz}` } }),
					);
				const results = await Promise.all(
					apps.map((app, i) =>
						run(
							h,
							`export XDG_RUNTIME_DIR="$TMPDIR/rt-${round}-${i}"; mkdir -p -m 700 "$XDG_RUNTIME_DIR" && cd ${app} && pnpm install --offline --ignore-scripts && node -e 'console.log("dep=" + require("ikeda-fixture-dep"))'`,
						),
					),
				);
				for (const result of results) {
					expect(result.output, result.output).toContain("dep=42");
					expect(result.exitCode, result.output).toBe(0);
				}
			}
		},
	);
});

describe("residue", () => {
	const old = new Date(Date.now() - 10 * 60_000);
	const seed = (path: string, text = "IKEDA-FAKE-residue\n") => {
		write(path, text);
		utimesSync(join(path, ".."), old, old);
	};

	it(
		"dead runs' pi temp directories and dead sessions' directories are removed at startup, never a live one",
		conformance,
		async () => {
			let root = "";
			let sessions = "";
			const h = await active({
				piTmpDir: ({ base, home }) => {
					root = join(base, "pi-tmp-root");
					seed(join(root, "pi.dead/srt-ca-old/ca.key"));
					utimesSync(join(root, "pi.dead"), old, old);
					seed(join(root, "pi.live/srt-ca-live/ca.key"));
					utimesSync(join(root, "pi.live"), old, old);
					write(join(root, "pi.young/file"), "x");
					sessions = sandboxPaths(home, "x").sessions;
					for (const id of ["deadsess", "livesess", "cmdsess"]) seed(join(sessions, id, "tmp/residue.txt"));
					return join(root, "pi.own");
				},
				session: (where) => ({
					liveTmpDirs: () => new Set([join(root, "pi.live"), join(sessions, "cmdsess/tmp")]),
					liveCwds: () => new Set([join(sandboxPaths(where.home, "x").anchors, "livesess")]),
				}),
			});
			expect(existsSync(join(root, "pi.dead"))).toBe(false);
			expect(existsSync(join(root, "pi.live/srt-ca-live/ca.key"))).toBe(true);
			expect(existsSync(join(root, "pi.young/file"))).toBe(true);
			expect(existsSync(join(root, "pi.own"))).toBe(true);
			expect(existsSync(join(sessions, "deadsess"))).toBe(false);
			expect(existsSync(join(sessions, "livesess/tmp/residue.txt"))).toBe(true);
			expect(existsSync(join(sessions, "cmdsess/tmp/residue.txt"))).toBe(true);
			const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
			expect(log).toContain("stale_residue");
		},
	);

	it("a clean quit removes this session's directory and pi's temp directory", conformance, async () => {
		const h = await active({ piTmpDir: "pi-tmp-root/pi.quit" });
		const session = h.runtime.sandbox();
		if (!session) throw new Error("no sandbox");
		const { output } = await run(h, 'echo left > "$TMPDIR/residue.txt" && echo WROTE');
		expect(output).toContain("WROTE");
		expect(existsSync(join(session.paths.sessionTmp, "residue.txt"))).toBe(true);
		await h.runtime.shutdown("quit");
		expect(existsSync(session.paths.sessionDir)).toBe(false);
		expect(existsSync(join(h.base, "pi-tmp-root/pi.quit"))).toBe(false);
	});

	it("a reload removes the old session's directory and keeps pi's temp directory", conformance, async () => {
		const h = await active({ piTmpDir: "pi-tmp-root/pi.reload" });
		const first = h.runtime.sandbox()?.paths.sessionDir ?? "";
		expect(existsSync(first)).toBe(true);
		await h.session.reload();
		const next = h.currentRuntime();
		await next.ready;
		expect(next.state()).toEqual({ status: "active" });
		expect(existsSync(first)).toBe(false);
		expect(existsSync(next.sandbox()?.paths.sessionDir ?? "")).toBe(true);
		expect(existsSync(join(h.base, "pi-tmp-root/pi.reload"))).toBe(true);
	});
});

describe("the index worker", () => {
	it("is terminated when its walk is aborted", async () => {
		const controller = new AbortController();
		const walking = walkInWorker(
			{ home: "/usr", writableRoots: [], pruned: [], caseInsensitive: false },
			controller.signal,
		);
		controller.abort();
		await expect(walking).rejects.toThrow(/aborted/);
	});
});
