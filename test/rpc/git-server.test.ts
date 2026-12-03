// Self-test of the git server: a real git client clones a fixture repository over smart HTTP on 127.0.0.1, pushes a
// new branch, and the server records the ref update. The default branch can be changed and a clone follows it.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type GitServer, startGitServer } from "../fixtures/git-server.ts";

describe("git-server", () => {
	let server: GitServer;
	let client: string;
	beforeEach(async () => {
		server = await startGitServer();
		client = mkdtempSync(join(tmpdir(), "ikeda-git-client-"));
	});
	afterEach(async () => {
		await server.close();
		rmSync(client, { recursive: true, force: true });
	});
	// Async on purpose: the server runs in this process, so a synchronous client would block it and hang.
	const git = async (cwd: string, ...args: string[]) =>
		(await promisify(execFile)("git", args, { cwd, env: server.clientEnv(client), encoding: "utf8" })).stdout.trim();

	it("serves a clone and records a pushed branch", async () => {
		const url = server.createRepo("octo/demo", {
			branches: { main: { "README.md": "demo\n" }, dev: { "dev.txt": "dev\n" } },
		});
		await git(client, "clone", "--quiet", url, "work");
		const work = join(client, "work");
		expect(readFileSync(join(work, "README.md"), "utf8")).toBe("demo\n");
		await git(work, "checkout", "--quiet", "-b", "feature");
		writeFileSync(join(work, "f.txt"), "f\n");
		await git(work, "add", "f.txt");
		await git(work, "commit", "--quiet", "-m", "feature");
		const head = await git(work, "rev-parse", "HEAD");
		await git(work, "push", "--quiet", "origin", "feature");
		expect(server.refUpdates).toEqual([
			{ repo: "octo/demo", ref: "refs/heads/feature", oldSha: "0".repeat(40), newSha: head },
		]);
		expect(server.branches("octo/demo")).toMatchObject({ feature: head });
		expect(Object.keys(server.branches("octo/demo")).sort()).toEqual(["dev", "feature", "main"]);
		expect(server.requests.some((r) => r.path === "git-receive-pack" && r.status === 200)).toBe(true);
	});

	it("answers a request whose body git http-backend never reads, without an unhandled EPIPE", async () => {
		// A missing repository: http-backend exits before it reads its stdin, so writing the 8 MB body hits EPIPE.
		const body = Buffer.alloc(8 * 1024 * 1024, 0x41);
		for (let i = 0; i < 3; i++) {
			const response = await fetch(`${server.url}/nope/missing.git/git-upload-pack`, {
				method: "POST",
				headers: { "content-type": "application/x-git-upload-pack-request" },
				body,
			});
			await response.arrayBuffer();
			expect(response.status).toBeGreaterThanOrEqual(400);
		}
	});

	it("changes the default branch a clone checks out", async () => {
		const url = server.createRepo("octo/switch", {
			branches: { main: { "a.txt": "a\n" }, trunk: { "b.txt": "b\n" } },
		});
		server.setDefaultBranch("octo/switch", "trunk");
		await git(client, "clone", "--quiet", url, "work");
		expect(await git(join(client, "work"), "branch", "--show-current")).toBe("trunk");
	});
});
