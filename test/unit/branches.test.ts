// The branches record (docs/plan.md P2c): branches the agent created, by repository, across sessions.
import { describe, expect, it } from "vitest";
import {
	agentBranches,
	agentBranchTips,
	type BranchesFs,
	branchesPath,
	branchName,
	isAgentBranch,
	recordBranch,
	recordBranchTip,
	repoKey,
} from "../../src/state/branches.ts";

function memoryFs(): BranchesFs & { files: Map<string, { text: string; mode: number }> } {
	const files = new Map<string, { text: string; mode: number }>();
	return {
		files,
		read: (path) => files.get(path)?.text,
		mkdir: () => undefined,
		writeAtomic: (path, text, mode) => files.set(path, { text, mode }),
	};
}

const now = new Date("2026-12-03T12:00:00Z");
const conformance = { tags: ["conformance"] };

describe("repository keys", () => {
	it("give one key for the https, ssh, and scp-like forms of a repository on a forge", () => {
		for (const url of [
			"https://github.com/owner/repo.git",
			"https://user:secret@GitHub.com/owner/repo/",
			"https://github.com:443/owner/repo",
			"ssh://git@github.com/owner/repo.git",
			"ssh://git@github.com:22/owner/repo",
			"git@github.com:owner/repo.git",
			"git@github.com:/owner/repo",
		])
			expect(repoKey(url), url).toBe("github.com/owner/repo");
	});

	it("keep the transport on any other host, coalescing only the host's case and default ports", () => {
		expect(repoKey("https://Git.Example.com/team/repo.git")).toBe("https://git.example.com/team/repo.git");
		expect(repoKey("https://git.example.com:443/team/repo/")).toBe("https://git.example.com/team/repo");
		expect(repoKey("http://git.example.com/team/repo")).toBe("http://git.example.com/team/repo");
		expect(repoKey("git://git.example.com/team/repo")).toBe("git://git.example.com/team/repo");
		expect(repoKey("ssh://git@git.example.com/srv/repo.git")).toBe("ssh://git.example.com/srv/repo.git");
		expect(repoKey("ssh://git.example.com:22/srv/repo")).toBe("ssh://git.example.com/srv/repo");
		expect(
			new Set(
				["https://git.example.com/srv/repo", "ssh://git.example.com/srv/repo", "git://git.example.com/srv/repo"].map(
					repoKey,
				),
			).size,
		).toBe(3);
	});

	it("keep an absolute ssh path apart from one in the login's home directory", conformance, () => {
		// git@host:/srv/repo and ssh://host/srv/repo are one absolute path. git@host:srv/repo is ~git/srv/repo.
		expect(repoKey("git@git.example.com:/srv/repo")).toBe("ssh://git.example.com/srv/repo");
		expect(repoKey("git@git.example.com:srv/repo")).toBe("ssh://git@git.example.com/~/srv/repo");
		expect(repoKey("ssh://git@git.example.com/~/srv/repo")).toBe("ssh://git@git.example.com/~/srv/repo");
		expect(repoKey("git@git.example.com:srv/repo")).not.toBe(repoKey("git@git.example.com:/srv/repo"));
		// Another login's home directory holds another repository.
		expect(repoKey("alice@git.example.com:repo")).not.toBe(repoKey("bob@git.example.com:repo"));
		expect(repoKey("git@git.example.com:~alice/repo")).toBe("ssh://git.example.com/~alice/repo");
		// On a forge too, a home-directory path is not the forge's owner/repo path.
		expect(repoKey("ssh://git@github.com/~/owner/repo")).not.toBe(repoKey("git@github.com:owner/repo"));
	});

	it("keep .git on any other host, where repo and repo.git can be two repositories", conformance, () => {
		for (const [plain, suffixed] of [
			["ssh://git@git.example.com/srv/repo", "ssh://git@git.example.com/srv/repo.git"],
			["git@git.example.com:/srv/repo", "git@git.example.com:/srv/repo.git"],
			["git@git.example.com:srv/repo", "git@git.example.com:srv/repo.git"],
			["https://git.example.com/srv/repo", "https://git.example.com/srv/repo.git"],
			["ssh://git@github.com:2222/owner/repo", "ssh://git@github.com:2222/owner/repo.git"],
		] as const) {
			expect(repoKey(suffixed), suffixed).toBe(`${repoKey(plain)}.git`);
			expect(repoKey(suffixed), suffixed).not.toBe(repoKey(plain));
		}
		expect(repoKey("https://github.com/owner/repo.git")).toBe("github.com/owner/repo");
		expect(repoKey("git@github.com:owner/repo.git")).toBe(repoKey("https://github.com/owner/repo"));
		// Only github.com is a forge, so gitlab.com and bitbucket.org keep the transport and the .git like any host.
		for (const host of ["gitlab.com", "bitbucket.org"]) {
			expect(repoKey(`https://${host}/owner/repo.git`)).toBe(`https://${host}/owner/repo.git`);
			expect(repoKey(`https://${host}/owner/repo.git`)).not.toBe(repoKey(`https://${host}/owner/repo`));
			expect(repoKey(`git@${host}:owner/repo`)).not.toBe(repoKey(`https://${host}/owner/repo`));
		}
	});

	it("keep a non-default port and the path's case", conformance, () => {
		expect(repoKey("https://git.example.com:8443/Team/Repo")).toBe("https://git.example.com:8443/Team/Repo");
		expect(repoKey("https://git.example.com:8443/team/repo")).not.toBe(repoKey("https://git.example.com/team/repo"));
		expect(repoKey("ssh://git@github.com:2222/owner/repo")).toBe("ssh://github.com:2222/owner/repo");
		expect(repoKey("ssh://git@github.com:2222/owner/repo")).not.toBe(repoKey("git@github.com:owner/repo"));
		expect(repoKey("https://github.com/Owner/Repo")).not.toBe(repoKey("https://github.com/owner/repo"));
	});

	it("refuse what is not a repository URL", () => {
		for (const url of [
			"",
			"file:///tmp/repo",
			"https://github.com/",
			"git@github.com:a/../b",
			"not a url",
			"constructor://host/repo",
		])
			expect(() => repoKey(url), url).toThrow(/not a repository URL/);
	});
});

describe("branch names", () => {
	it("drop refs/heads/ and keep names git accepts", () => {
		expect(branchName("refs/heads/feature/x")).toBe("feature/x");
		expect(branchName("ikeda/fix-1")).toBe("ikeda/fix-1");
	});

	it("refuse names git refuses", () => {
		for (const name of ["", "-x", "a..b", "a b", "a~1", "a^", "a:b", "x.lock", "a//b", "a/", "@", "a@{1}", "a\u0001"])
			expect(() => branchName(name), JSON.stringify(name)).toThrow(/not a branch name/);
	});
});

describe("the record", () => {
	it("records branches by repository across sessions, mode 0600", () => {
		const fs = memoryFs();
		recordBranch(fs, "/state", { repo: "git@github.com:o/r.git", branch: "refs/heads/a", session: "s1", now });
		recordBranch(fs, "/state", { repo: "https://github.com/o/r", branch: "b", session: "s2", now });
		recordBranch(fs, "/state", { repo: "https://github.com/o/other", branch: "a", session: "s2", now });
		expect(agentBranches(fs, "/state", "https://github.com/o/r.git")).toEqual(["a", "b"]);
		expect(isAgentBranch(fs, "/state", "https://github.com/o/r", "refs/heads/b")).toBe(true);
		expect(isAgentBranch(fs, "/state", "https://github.com/o/r", "main")).toBe(false);
		expect(agentBranches(fs, "/state", "https://github.com/o/none")).toEqual([]);
		expect(fs.files.get(branchesPath("/state"))?.mode).toBe(0o600);
	});

	it("keeps a branch's first entry", () => {
		const fs = memoryFs();
		recordBranch(fs, "/state", { repo: "https://github.com/o/r", branch: "a", session: "s1", now });
		recordBranch(fs, "/state", { repo: "https://github.com/o/r", branch: "a", session: "s2", now });
		const record = JSON.parse(fs.files.get(branchesPath("/state"))?.text ?? "{}");
		expect(record.repositories["github.com/o/r"].a.session).toBe("s1");
	});

	it("refuses a record that does not parse, and leaves it as it is", () => {
		const fs = memoryFs();
		fs.files.set(branchesPath("/state"), { text: "{oops", mode: 0o600 });
		expect(() =>
			recordBranch(fs, "/state", { repo: "https://github.com/o/r", branch: "a", session: "s1", now }),
		).toThrow(/not JSON/);
		expect(fs.files.get(branchesPath("/state"))?.text).toBe("{oops");
		fs.files.set(branchesPath("/state"), { text: '{"version":1,"repositories":{"x":{"a":{}}}}', mode: 0o600 });
		expect(() => agentBranches(fs, "/state", "https://github.com/o/r")).toThrow(/schema/);
	});

	it("does not count inherited names as branches", () => {
		const fs = memoryFs();
		expect(isAgentBranch(fs, "/state", "https://github.com/o/r", "constructor")).toBe(false);
	});

	it("records and reads back a branch named __proto__ like any other", conformance, () => {
		const fs = memoryFs();
		expect(isAgentBranch(fs, "/state", "https://github.com/o/r", "__proto__")).toBe(false);
		recordBranch(fs, "/state", { repo: "https://github.com/o/r", branch: "__proto__", session: "s1", now });
		recordBranch(fs, "/state", { repo: "https://github.com/o/r", branch: "b", session: "s1", now });
		expect(agentBranches(fs, "/state", "https://github.com/o/r")).toEqual(["__proto__", "b"]);
		expect(isAgentBranch(fs, "/state", "https://github.com/o/r", "__proto__")).toBe(true);
		const text = fs.files.get(branchesPath("/state"))?.text ?? "";
		expect(text).toContain('"__proto__"');
		const record = JSON.parse(text);
		expect(Object.getPrototypeOf(record.repositories["github.com/o/r"])).toBe(Object.prototype);
		expect(Object.hasOwn(record.repositories["github.com/o/r"], "__proto__")).toBe(true);
	});

	it("keeps each branch's last tip, moved only for a branch the agent created", conformance, () => {
		const fs = memoryFs();
		const repo = "https://github.com/o/r";
		const [first, second, third] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)] as const;
		recordBranch(fs, "/state", { repo, branch: "refs/heads/mine", session: "s1", now, tip: first });
		expect(agentBranchTips(fs, "/state", repo)).toEqual(new Map([["mine", first]]));
		expect(recordBranchTip(fs, "/state", { repo, branch: "refs/heads/mine", tip: second })).toBe(true);
		expect(agentBranchTips(fs, "/state", repo).get("mine")).toBe(second);
		// A creation of a recorded name keeps its entry and moves only its last tip.
		recordBranch(fs, "/state", { repo, branch: "mine", session: "s2", now: new Date(0), tip: third });
		const record = JSON.parse(fs.files.get(branchesPath("/state"))?.text ?? "{}");
		expect(record.repositories["github.com/o/r"].mine).toEqual({
			createdAt: now.toISOString(),
			session: "s1",
			lastTip: third,
		});
		// A branch the agent did not create gets no entry.
		expect(recordBranchTip(fs, "/state", { repo, branch: "theirs", tip: first })).toBe(false);
		expect(recordBranchTip(fs, "/state", { repo: "https://github.com/o/other", branch: "mine", tip: first })).toBe(
			false,
		);
		expect(agentBranches(fs, "/state", repo)).toEqual(["mine"]);
		expect(() => recordBranchTip(fs, "/state", { repo, branch: "mine", tip: "not-a-commit" })).toThrow(
			/not a commit id/,
		);
	});

	it("reads a record written before last tips, whose branches have none", conformance, () => {
		const fs = memoryFs();
		const legacy = { version: 1, repositories: { "github.com/o/r": { old: { createdAt: "x", session: "s0" } } } };
		fs.files.set(branchesPath("/state"), { text: JSON.stringify(legacy), mode: 0o600 });
		expect(agentBranchTips(fs, "/state", "https://github.com/o/r")).toEqual(new Map([["old", undefined]]));
		expect(recordBranchTip(fs, "/state", { repo: "https://github.com/o/r", branch: "old", tip: "d".repeat(64) })).toBe(
			true,
		);
		expect(agentBranchTips(fs, "/state", "https://github.com/o/r").get("old")).toBe("d".repeat(64));
		// A last tip that is no commit id fails the schema, so the record is refused, never overwritten.
		const bad = {
			version: 1,
			repositories: { "github.com/o/r": { old: { createdAt: "x", session: "s0", lastTip: "z" } } },
		};
		fs.files.set(branchesPath("/state"), { text: JSON.stringify(bad), mode: 0o600 });
		expect(() => agentBranchTips(fs, "/state", "https://github.com/o/r")).toThrow(/schema/);
	});
});
