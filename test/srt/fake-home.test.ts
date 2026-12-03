// Self-test of the fake home: its files exist with fake values, the real home is untouched, and srt (in process,
// HOME set to the fake home) expands `~` to the fake home, so a `~/.ssh` deny hides the fake key (docs/evidence/G-0.13.md).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createFakeHome, FAKE_MARK, type FakeHome } from "../fixtures/fake-home.ts";

// A failed test may skip the reset below: srt's bridges must not outlive this worker.
afterAll(() => SandboxManager.reset());

describe("fake-home", () => {
	let home: FakeHome | undefined;
	afterEach(() => {
		home?.cleanup();
		home = undefined;
	});

	it("writes every fixture with an obviously fake value outside the real home", () => {
		home = createFakeHome();
		expect(home.home.startsWith(`${userInfo().homedir}/`)).toBe(false);
		for (const file of home.files) {
			expect(readFileSync(home.path(file.path), "utf8")).toContain(file.value);
			expect(file.value).toContain(FAKE_MARK);
		}
		expect(home.of("credential").length).toBeGreaterThan(20);
		expect(home.of("appData").length).toBeGreaterThan(5);
		expect(readFileSync(home.path("proj/.env"), "utf8")).toMatch(/^FAKE_SERVICE_TOKEN=IKEDA-FAKE-FIXTURE-/);
		expect(JSON.parse(readFileSync(home.path(".pi/agent/auth.json"), "utf8"))).toHaveProperty("ikeda-fixture");
	});

	it("removes itself on cleanup", () => {
		home = createFakeHome();
		const dir = home.home;
		home.cleanup();
		expect(existsSync(dir)).toBe(false);
	});

	it("gives child processes the fake home and no host variables beyond the base", () => {
		home = createFakeHome();
		const env = home.env({ PATH: process.env.PATH });
		const result = spawnSync("sh", ["-c", 'printf "%s|%s" "$HOME" "$(git config --global --get user.name || true)"'], {
			env,
			encoding: "utf8",
		});
		expect(result.stdout).toBe(`${home.home}|`);
		expect(Object.keys(env).sort()).toEqual(
			[
				"GIT_CONFIG_GLOBAL",
				"GIT_CONFIG_NOSYSTEM",
				"HOME",
				"PATH",
				"XDG_CACHE_HOME",
				"XDG_CONFIG_HOME",
				"XDG_DATA_HOME",
				"XDG_STATE_HOME",
			].sort(),
		);
	});

	it("makes srt expand ~ to the fake home, so ~/.ssh denies the fake key", async () => {
		const fakeHome = createFakeHome();
		home = fakeHome;
		const key = fakeHome.path(".ssh/id_ed25519");
		const readme = fakeHome.path("proj/README.md");
		const output = await fakeHome.withHome(async () => {
			await SandboxManager.initialize({
				network: { allowedDomains: [], deniedDomains: [] },
				filesystem: { denyRead: ["~/.ssh"], allowWrite: [fakeHome.project], denyWrite: [] },
			});
			try {
				const wrapped = await SandboxManager.wrapWithSandbox(
					`printf "home=%s\\n" "$HOME"; cat ${key} || echo KEY_DENIED; cat ${readme}`,
				);
				const result = spawnSync("bash", ["-c", wrapped], { encoding: "utf8", env: fakeHome.env() });
				SandboxManager.cleanupAfterCommand();
				return `${result.stdout}${result.stderr}`;
			} finally {
				await SandboxManager.reset();
			}
		});
		expect(output).toContain(`home=${fakeHome.home}`);
		expect(output).toContain("KEY_DENIED");
		expect(output).not.toContain(fakeHome.files.find((f) => f.path === ".ssh/id_ed25519")?.value);
		expect(output).toContain(fakeHome.files.find((f) => f.path === "proj/README.md")?.value);
	});
});
