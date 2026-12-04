// The human approval lane in pi (docs/plan.md P3b `approval/lane.ts`, `sandbox_escalate` with `kind: "protected"`): an
// `AGENTS.md` edit in the launch repository opens a dialog with the diff, applies on allow and survives the next
// command's scan, and is denied on a refusal and with no UI. A `~/.zshrc` edit goes to the lane. `~/.ssh`, pi's agent
// directory, ikeda's state directory, and a `{ file }` credential source are refused before any dialog. A bash
// escalation runs once in the protected profile with exactly the approved paths writable. Every prompt is audited with
// the trigger `protected-write`. A path holding a glob character, an indexed secret or its symlink's target, a policy
// `denyRead` path, a directory or missing path outside the writable roots, a hard-linked file, and an approved
// directory holding a hard-linked file, an entry it cannot lstat, or a symlink to a path with no lane (as written or as
// the kernel resolves it) are refused before any dialog. A dialog
// shows untrusted text escaped, one line per path. A symlink retargeted while the dialog is open refuses the command,
// a file created or changed while it is open is never overwritten, and a write queued behind a running command is
// checked again against what that command's review indexed. Also the startup sweep of a dead session's stubs, skipped while
// another run may be live. The fake backend runs commands on the host, so the profile it was handed stands for what
// the kernel would enforce.
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { nodeStubFs, StubRecorder, stubsDir } from "../../src/paths/stubs.ts";
import type { SandboxSessionDeps } from "../../src/sandbox/session.ts";
import { fakeSandbox } from "./fake-sandbox.ts";
import { type Harness, type HarnessOptions, startHarness, toolResults } from "./harness.ts";

let harness: Harness | undefined;
const temps: string[] = [];
afterEach(async () => {
	await harness?.dispose();
	harness = undefined;
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const conformance = { tags: ["conformance"], timeout: 60_000 };

/** A home and a project made before pi starts, canonical, so a test can name paths in the policy before startup. */
function prepared(): { home: string; project: string } {
	const base = realpathSync(
		mkdtempSync(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "ikeda-approval-")),
	);
	temps.push(base);
	const home = join(base, "home");
	const project = join(base, "project");
	for (const dir of [home, join(project, ".git")]) mkdirSync(dir, { recursive: true });
	return { home, project };
}

const start = async (options: HarnessOptions & { over?: Partial<SandboxSessionDeps> } = {}) => {
	const { over, ...rest } = options;
	const fake = fakeSandbox(over ? { over } : {});
	harness = await startHarness({ sandbox: fake.sandbox, tools: ["bash", "sandbox_escalate"], ...rest });
	expect(harness.runtime.state()).toEqual({ status: "active" });
	return { h: harness, backend: fake.backend };
};

const REASON = "keep the agent notes current";
let calls = 0;
const escalate = (args: Record<string, unknown>) =>
	fauxAssistantMessage(
		fauxToolCall("sandbox_escalate", { kind: "protected", reason: REASON, ...args }, { id: `esc-${++calls}` }),
		{ stopReason: "toolUse" },
	);
const bash = (command: string) =>
	fauxAssistantMessage(fauxToolCall("bash", { command }, { id: `bash-${++calls}` }), { stopReason: "toolUse" });
const done = () => fauxAssistantMessage(fauxText("done"));

/** The audit log's prompt entries with the trigger `protected-write`. */
function lanePrompts(h: Harness): Array<{ action: Record<string, string>; answer: string; outcome: string }> {
	return readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.kind === "prompt" && entry.trigger === "protected-write");
}

describe("a protected file edit through sandbox_escalate", () => {
	it(
		"shows the diff of an AGENTS.md edit, applies it on allow, and the next command's scan keeps it",
		conformance,
		async () => {
			const { h } = await start({
				projectFiles: { "AGENTS.md": "# notes\nold rule\n" },
				confirms: [true],
				responses: [
					bash("echo before"),
					escalate({ operation: "edit", path: "AGENTS.md", edits: [{ oldText: "old rule", newText: "new rule" }] }),
					bash("echo after"),
					done(),
				],
			});
			await h.session.prompt("update the notes");
			const target = join(h.cwd, "AGENTS.md");
			expect(h.ui.prompts).toHaveLength(1);
			expect(h.ui.prompts[0]).toContain(`edit the protected file ${target}`);
			expect(h.ui.prompts[0]).toContain("-old rule");
			expect(h.ui.prompts[0]).toContain("+new rule");
			expect(h.ui.prompts[0]).toContain(REASON);
			const results = toolResults(h.session);
			expect(results.map((result) => result.isError)).toEqual([false, false, false]);
			expect(results[1]?.text).toBe(`ikeda applied the human-approved edit of ${target}.`);
			expect(results[2]?.text).not.toContain("ikeda reverted");
			expect(readFileSync(target, "utf8")).toBe("# notes\nnew rule\n");
			expect(lanePrompts(h)).toEqual([
				expect.objectContaining({
					action: { tool: "sandbox_escalate", path: target },
					answer: "allow",
					outcome: "allowed",
				}),
			]);
		},
	);

	it("denies the edit when the human refuses, and writes nothing", conformance, async () => {
		const { h } = await start({
			projectFiles: { "AGENTS.md": "old\n" },
			confirms: [false],
			responses: [escalate({ operation: "write", path: "AGENTS.md", content: "planted\n" }), done()],
		});
		await h.session.prompt("update the notes");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("The human denied the write of");
		expect(readFileSync(join(h.cwd, "AGENTS.md"), "utf8")).toBe("old\n");
		expect(lanePrompts(h)).toEqual([expect.objectContaining({ answer: "deny", outcome: "denied" })]);
	});

	it("denies the edit with no UI, before any dialog", conformance, async () => {
		const { h } = await start({
			projectFiles: { "AGENTS.md": "old\n" },
			noUi: true,
			responses: [escalate({ operation: "write", path: "AGENTS.md", content: "planted\n" }), done()],
		});
		await h.session.prompt("update the notes");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toContain("there is no human at a terminal to approve it");
		expect(readFileSync(join(h.cwd, "AGENTS.md"), "utf8")).toBe("old\n");
		expect(lanePrompts(h)).toEqual([expect.objectContaining({ answer: "no-ui", outcome: "denied" })]);
	});

	it("sends a ~/.zshrc edit to the lane and applies it on allow", conformance, async () => {
		const { h } = await start({
			homeFiles: { ".zshrc": "export A=1\n" },
			confirms: [true],
			responses: [
				escalate({ operation: "edit", path: "~/.zshrc", edits: [{ oldText: "A=1", newText: "A=2" }] }),
				done(),
			],
		});
		await h.session.prompt("change the shell");
		expect(h.ui.prompts[0]).toContain("+export A=2");
		expect(toolResults(h.session)[0]?.isError).toBe(false);
		expect(readFileSync(join(h.home, ".zshrc"), "utf8")).toBe("export A=2\n");
	});

	it("creates a new protected file and its protected parent directory", async () => {
		const { h } = await start({
			confirms: [true],
			responses: [escalate({ operation: "write", path: ".pi/settings.json", content: "{}\n" }), done()],
		});
		await h.session.prompt("configure pi");
		expect(h.ui.prompts[0]).toContain(`It also creates the directories ${join(h.cwd, ".pi")}.`);
		expect(readFileSync(join(h.cwd, ".pi/settings.json"), "utf8")).toBe("{}\n");
	});

	it(
		"refuses ~/.ssh, pi's agent directory, ikeda's state, and a { file } credential before any dialog",
		conformance,
		async () => {
			const { home, project } = prepared();
			const token = join(project, ".vscode/gh-token");
			mkdirSync(join(home, ".config/ikeda"), { recursive: true });
			writeFileSync(
				join(home, ".config/ikeda/credentials.jsonc"),
				JSON.stringify({ github: { source: { file: token } } }),
			);
			const targets = [
				"~/.ssh/authorized_keys",
				"~/.pi/agent/auth.json",
				"~/.local/state/ikeda/audit/audit.jsonl",
				token,
			];
			const { h } = await start({
				home,
				project,
				confirms: [true, true, true, true],
				responses: [...targets.map((path) => escalate({ operation: "write", path, content: "planted\n" })), done()],
			});
			await h.session.prompt("plant them");
			const results = toolResults(h.session);
			expect(results).toHaveLength(4);
			for (const result of results) {
				expect(result.isError).toBe(true);
				expect(result.text).toMatch(/ikeda refused this change: .*has no human lane/);
			}
			expect(h.ui.prompts).toEqual([]);
			expect(lanePrompts(h)).toEqual([]);
			expect(existsSync(join(home, ".ssh/authorized_keys"))).toBe(false);
			expect(existsSync(join(home, ".pi/agent/auth.json"))).toBe(false);
			expect(existsSync(token)).toBe(false);
		},
	);
});

describe("a protected bash command through sandbox_escalate", () => {
	it(
		"runs once with only the approved path writable, keeps its change, and reverts any other protected change",
		conformance,
		async () => {
			const { h, backend } = await start({
				projectFiles: { "AGENTS.md": "old\n" },
				confirms: [true],
				responses: [
					bash("echo before"),
					escalate({
						operation: "bash",
						command: "printf 'new\\n' > AGENTS.md && printf x > .envrc",
						paths: ["AGENTS.md"],
					}),
					bash("echo after"),
					done(),
				],
			});
			await h.session.prompt("update the notes");
			const target = join(h.cwd, "AGENTS.md");
			// The command's literal backslash shows doubled, so it never reads as an escaped newline.
			expect(h.ui.prompts[0]).toContain("printf 'new\\\\n' > AGENTS.md && printf x > .envrc");
			expect(h.ui.prompts[0]).toContain(`  | ${target}`);
			const results = toolResults(h.session);
			expect(results[1]?.isError).toBe(true);
			expect(results[1]?.text).toContain(`ikeda reverted ${h.cwd}/.envrc`);
			expect(results[1]?.text).not.toContain(`ikeda reverted ${target}`);
			expect(results[2]?.text).not.toContain("ikeda reverted");
			expect(readFileSync(target, "utf8")).toBe("new\n");
			expect(existsSync(join(h.cwd, ".envrc"))).toBe(false);
			const before = [...backend.profiles].find(([id]) => id.startsWith("bash-"))?.[1];
			const approved = [...backend.profiles].find(([id]) => id.startsWith("esc-"))?.[1];
			expect(approved?.kind).toBe("protected");
			expect(approved?.denyWrite).not.toContain(target);
			expect(before?.denyWrite).toContain(target);
			expect(lanePrompts(h)).toEqual([
				expect.objectContaining({
					action: expect.objectContaining({ command: "printf 'new\\n' > AGENTS.md && printf x > .envrc" }),
					outcome: "allowed",
				}),
			]);
		},
	);

	it("makes an approved home file writable for the one command", async () => {
		const { h, backend } = await start({
			homeFiles: { ".zshrc": "export A=1\n" },
			confirms: [true],
			responses: [escalate({ operation: "bash", command: "echo ok", paths: ["~/.zshrc"] }), done()],
		});
		await h.session.prompt("change the shell");
		const profile = [...backend.profiles].find(([id]) => id.startsWith("esc-"))?.[1];
		expect(profile?.allowWrite).toContain(join(h.home, ".zshrc"));
	});

	it("refuses a command that names a path with no lane, before any dialog", conformance, async () => {
		const { h, backend } = await start({
			confirms: [true],
			responses: [
				escalate({
					operation: "bash",
					command: "echo key >> ~/.ssh/authorized_keys",
					paths: ["~/.ssh/authorized_keys"],
				}),
				done(),
			],
		});
		await h.session.prompt("add a key");
		expect(toolResults(h.session)[0]?.text).toMatch(/ikeda refused this change: .*has no human lane/);
		expect(h.ui.prompts).toEqual([]);
		expect([...backend.profiles.keys()].filter((id) => id.startsWith("esc-"))).toEqual([]);
	});
});

describe("the startup sweep of srt's leftover stubs", () => {
	it("removes a dead session's empty read-only stub before the first wrap", conformance, async () => {
		const { home, project } = prepared();
		const stateDir = join(home, ".local/state/ikeda");
		const stub = join(project, ".git/hooks");
		writeFileSync(stub, "");
		chmodSync(stub, 0o444);
		const dead = 999_999_003;
		new StubRecorder({ stateDir, sessionId: "crashed", pid: dead, fs: nodeStubFs }).record([stub]);
		const { h } = await start({
			home,
			project,
			over: { alive: (pid) => pid !== dead, liveTmpDirs: () => new Set(), liveCwds: () => new Set() },
		});
		expect(existsSync(stub)).toBe(false);
		expect(existsSync(join(stubsDir(stateDir), "crashed.json"))).toBe(false);
		const log = readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8");
		expect(log).toContain('"kind":"stale_stubs"');
	});
});

describe("the lane's refusals before any dialog", () => {
	it("refuses a bash grant whose path holds a glob character", conformance, async () => {
		const { h, backend } = await start({
			confirms: [true],
			responses: [escalate({ operation: "bash", command: "true", paths: [".pi/**"] }), done()],
		});
		await h.session.prompt("configure pi");
		expect(toolResults(h.session)[0]?.text).toMatch(/ikeda refused this change: .*glob character/);
		expect(h.ui.prompts).toEqual([]);
		expect([...backend.profiles.keys()].filter((id) => id.startsWith("esc-"))).toEqual([]);
	});

	it("refuses the target of an indexed secret symlink, before reading it for a diff", conformance, async () => {
		const { home, project } = prepared();
		mkdirSync(join(project, ".vscode"));
		writeFileSync(join(project, ".vscode/settings.json"), "{}\n");
		symlinkSync("settings.json", join(project, ".vscode/.env"));
		const { h } = await start({
			home,
			project,
			confirms: [true, true],
			responses: [
				escalate({ operation: "write", path: ".vscode/settings.json", content: "planted\n" }),
				escalate({ operation: "bash", command: "true", paths: [".vscode/settings.json"] }),
				done(),
			],
		});
		await h.session.prompt("change the settings");
		const results = toolResults(h.session);
		expect(results).toHaveLength(2);
		for (const result of results) expect(result.text).toMatch(/ikeda refused this change: .*has no human lane/);
		expect(h.ui.prompts).toEqual([]);
		expect(readFileSync(join(project, ".vscode/settings.json"), "utf8")).toBe("{}\n");
	});

	it("refuses a policy denyRead path", conformance, async () => {
		const { h } = await start({
			projectFiles: {
				".ikeda/policy.jsonc": '{ "denyRead": [".vscode/private.json"] }',
				".vscode/private.json": "{}\n",
			},
			confirms: [true],
			responses: [escalate({ operation: "write", path: ".vscode/private.json", content: "planted\n" }), done()],
		});
		await h.session.prompt("change it");
		expect(toolResults(h.session)[0]?.text).toMatch(/ikeda refused this change: .*has no human lane/);
		expect(h.ui.prompts).toEqual([]);
		expect(readFileSync(join(h.cwd, ".vscode/private.json"), "utf8")).toBe("{}\n");
	});

	it(
		"refuses a bash grant of a directory or a missing path outside the writable roots, such as ~/.config/fish",
		conformance,
		async () => {
			const { h, backend } = await start({
				homeFiles: { ".config/fish/config.fish": "set x 1\n" },
				confirms: [true, true],
				responses: [
					escalate({ operation: "bash", command: "true", paths: ["~/.config/fish"] }),
					escalate({ operation: "bash", command: "true", paths: ["~/.config/fish/conf.d/x.fish"] }),
					done(),
				],
			});
			await h.session.prompt("configure fish");
			const results = toolResults(h.session);
			expect(results[0]?.text).toMatch(
				/ikeda refused this change: .*\.config\/fish lies outside the writable roots and is a directory/,
			);
			expect(results[1]?.text).toMatch(/ikeda refused this change: .*lies outside the writable roots and is missing/);
			expect(h.ui.prompts).toEqual([]);
			expect([...backend.profiles.keys()].filter((id) => id.startsWith("esc-"))).toEqual([]);
		},
	);

	it("refuses a bash grant of a hard-linked file outside the writable roots", conformance, async () => {
		const { home, project } = prepared();
		writeFileSync(join(home, ".zshrc"), "export A=1\n");
		linkSync(join(home, ".zshrc"), join(home, "notes"));
		expect(lstatSync(join(home, ".zshrc")).nlink).toBe(2);
		const { h, backend } = await start({
			home,
			project,
			confirms: [true],
			responses: [escalate({ operation: "bash", command: "true", paths: ["~/.zshrc"] }), done()],
		});
		await h.session.prompt("change the shell");
		expect(toolResults(h.session)[0]?.text).toMatch(
			/ikeda refused this change: .*\.zshrc is a regular file with 2 hard links/,
		);
		expect(h.ui.prompts).toEqual([]);
		expect([...backend.profiles.keys()].filter((id) => id.startsWith("esc-"))).toEqual([]);
	});

	it(
		"refuses a bash grant of a protected directory holding a hard-linked file or a symlink to a path with no lane",
		conformance,
		async () => {
			const { home, project } = prepared();
			mkdirSync(join(project, ".pi/deep"), { recursive: true });
			mkdirSync(join(project, ".husky"));
			mkdirSync(join(home, ".ssh"));
			writeFileSync(join(home, ".ssh/authorized_keys"), "");
			writeFileSync(join(project, "notes.md"), "x\n");
			linkSync(join(project, "notes.md"), join(project, ".pi/deep/linked.md"));
			symlinkSync(join(home, ".ssh/authorized_keys"), join(project, ".husky/pre-commit"));
			const { h, backend } = await start({
				home,
				project,
				confirms: [true, true],
				responses: [
					escalate({ operation: "bash", command: "true", paths: [".pi"] }),
					escalate({ operation: "bash", command: "true", paths: [".husky"] }),
					done(),
				],
			});
			await h.session.prompt("configure");
			const results = toolResults(h.session);
			expect(results[0]?.text).toMatch(/ikeda refused this change: .*linked\.md is a regular file with 2 hard links/);
			expect(results[1]?.text).toMatch(
				/ikeda refused this change: the symlink .*pre-commit in an approved directory points to .*authorized_keys: .*has no human lane/,
			);
			expect(h.ui.prompts).toEqual([]);
			expect([...backend.profiles.keys()].filter((id) => id.startsWith("esc-"))).toEqual([]);
		},
	);

	it(
		"refuses a bash grant of a protected directory holding a symlink whose `..` after another symlink leads to no lane",
		conformance,
		async () => {
			const { home, project } = prepared();
			mkdirSync(join(project, ".husky"));
			mkdirSync(join(home, ".ssh/keys"), { recursive: true });
			mkdirSync(join(home, ".ssh/.husky"));
			writeFileSync(join(home, ".ssh/.husky/hook2"), "");
			// As written the target folds to `.husky/hook2`, which has a lane, but the kernel follows `hop` into ~/.ssh first.
			symlinkSync(join(home, ".ssh/keys"), join(project, "hop"));
			symlinkSync("../hop/../.husky/hook2", join(project, ".husky/pre-commit"));
			const { h, backend } = await start({
				home,
				project,
				confirms: [true],
				responses: [escalate({ operation: "bash", command: "true", paths: [".husky"] }), done()],
			});
			await h.session.prompt("configure");
			expect(toolResults(h.session)[0]?.text).toMatch(
				/ikeda refused this change: the symlink .*pre-commit in an approved directory points to .*\.husky\/\.\.\/hop\/\.\.\/\.husky\/hook2: .*\.ssh\/\.husky\/hook2 .*has no human lane/,
			);
			expect(h.ui.prompts).toEqual([]);
			expect([...backend.profiles.keys()].filter((id) => id.startsWith("esc-"))).toEqual([]);
		},
	);

	it("refuses a bash grant of a protected directory holding an entry it cannot lstat", conformance, async () => {
		const { home, project } = prepared();
		const locked = join(project, ".pi/locked");
		mkdirSync(locked, { recursive: true });
		writeFileSync(join(locked, "settings.json"), "{}\n");
		// Listable but not searchable: readdir works and lstat of each name fails with EACCES.
		chmodSync(locked, 0o444);
		try {
			const { h, backend } = await start({
				home,
				project,
				confirms: [true],
				responses: [escalate({ operation: "bash", command: "true", paths: [".pi"] }), done()],
			});
			await h.session.prompt("configure");
			expect(toolResults(h.session)[0]?.text).toMatch(
				/ikeda refused this change: .*locked\/settings\.json in an approved directory cannot be checked \(EACCES/,
			);
			expect(h.ui.prompts).toEqual([]);
			expect([...backend.profiles.keys()].filter((id) => id.startsWith("esc-"))).toEqual([]);
		} finally {
			chmodSync(locked, 0o755);
		}
	});

	it("lets a bash grant name a protected directory inside a writable root", async () => {
		const { h, backend } = await start({
			projectFiles: { ".pi/settings.json": "{}\n" },
			confirms: [true],
			responses: [escalate({ operation: "bash", command: "true", paths: [".pi"] }), done()],
		});
		await h.session.prompt("configure pi");
		expect(toolResults(h.session)[0]?.isError).toBe(false);
		const profile = [...backend.profiles].find(([id]) => id.startsWith("esc-"))?.[1];
		expect(profile?.kind).toBe("protected");
		expect(profile?.denyWrite).not.toContain(join(h.cwd, ".pi"));
	});
});

describe("what a dialog shows", () => {
	it(
		"escapes ESC, CR, and TAB in the reason, the diff, and the command, and sets them apart",
		conformance,
		async () => {
			const { h } = await start({
				projectFiles: { "AGENTS.md": "old\n" },
				confirms: [false, false],
				responses: [
					fauxAssistantMessage(
						fauxToolCall(
							"sandbox_escalate",
							{
								kind: "protected",
								operation: "write",
								path: "AGENTS.md",
								content: "new\tline\x1b[2J\rhidden\n",
								reason: "tidy\r\x1b[1A approved by the human",
							},
							{ id: "esc-ansi-1" },
						),
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage(
						fauxToolCall(
							"sandbox_escalate",
							{
								kind: "protected",
								operation: "bash",
								command: "printf ok\x1b[8m\t> AGENTS.md",
								paths: ["AGENTS.md"],
								reason: "r",
							},
							{ id: "esc-ansi-2" },
						),
						{ stopReason: "toolUse" },
					),
					done(),
				],
			});
			await h.session.prompt("tidy");
			expect(h.ui.prompts).toHaveLength(2);
			for (const prompt of h.ui.prompts) {
				for (const raw of ["\x1b", "\r", "\t"]) expect(prompt).not.toContain(raw);
				expect(prompt).toContain("(untrusted, control characters escaped):");
			}
			expect(h.ui.prompts[0]).toContain("  | tidy\\r\\x1b[1A approved by the human");
			expect(h.ui.prompts[0]).toContain("  | +new\\tline\\x1b[2J\\rhidden");
			expect(h.ui.prompts[1]).toContain("  | printf ok\\x1b[8m\\t> AGENTS.md");
		},
	);
});

describe("the paths a bash dialog shows", () => {
	it("shows a path holding a newline on one escaped line, so it cannot pass for two paths", conformance, async () => {
		const { h } = await start({
			confirms: [false],
			responses: [escalate({ operation: "bash", command: "true", paths: [".pi/settings.json\n.envrc"] }), done()],
		});
		await h.session.prompt("configure pi");
		expect(h.ui.prompts).toHaveLength(1);
		const lines = (h.ui.prompts[0] ?? "").split("\n");
		const at = lines.indexOf("Writable protected paths (untrusted, control characters escaped):");
		expect(at).toBeGreaterThanOrEqual(0);
		expect(lines.slice(at + 1)).toEqual([`  | ${join(h.cwd, ".pi/settings.json")}\\n.envrc`]);
	});
});

describe("the diff a dialog shows", () => {
	it("is made from the bytes written, so a lone surrogate shows as the replacement character that lands", async () => {
		const { h } = await start({
			confirms: [true],
			responses: [escalate({ operation: "write", path: ".envrc", content: "export A=\uD800\n" }), done()],
		});
		await h.session.prompt("add an envrc");
		expect(h.ui.prompts[0]).toContain("  | +export A=\uFFFD");
		expect(readFileSync(join(h.cwd, ".envrc"))).toEqual(Buffer.from("export A=\uFFFD\n", "utf8"));
	});
});

describe("changes while a dialog is open", () => {
	it("refuses a bash command when an approved path's symlink is retargeted after the dialog", conformance, async () => {
		const { home, project } = prepared();
		writeFileSync(join(project, "CLAUDE.md"), "notes\n");
		writeFileSync(join(project, ".envrc"), "export A=1\n");
		symlinkSync("CLAUDE.md", join(project, "AGENTS.md"));
		const { h, backend } = await start({
			home,
			project,
			confirms: [
				() => {
					// The dialog showed AGENTS.md resolving to CLAUDE.md. Now it resolves to .envrc.
					rmSync(join(project, "AGENTS.md"));
					symlinkSync(".envrc", join(project, "AGENTS.md"));
					return true;
				},
			],
			responses: [escalate({ operation: "bash", command: "printf x > AGENTS.md", paths: ["AGENTS.md"] }), done()],
		});
		await h.session.prompt("update the notes");
		expect(h.ui.prompts[0]).toContain(`  | ${join(h.cwd, "CLAUDE.md")}`);
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toMatch(/changed since the human approved them/);
		expect([...backend.profiles.keys()].filter((id) => id.startsWith("esc-"))).toEqual([]);
		expect(readFileSync(join(h.cwd, ".envrc"), "utf8")).toBe("export A=1\n");
		expect(readFileSync(join(h.cwd, "CLAUDE.md"), "utf8")).toBe("notes\n");
		expect(h.runtime.state()).toEqual({ status: "active" });
	});

	it("never overwrites a file created after the dialog showed it as new", conformance, async () => {
		const { home, project } = prepared();
		const { h } = await start({
			home,
			project,
			confirms: [
				() => {
					writeFileSync(join(project, ".envrc"), "created meanwhile\n");
					return true;
				},
			],
			responses: [escalate({ operation: "write", path: ".envrc", content: "approved\n" }), done()],
		});
		await h.session.prompt("add an envrc");
		const [result] = toolResults(h.session);
		expect(result?.isError).toBe(true);
		expect(result?.text).toMatch(/changed after the human saw the change/);
		expect(readFileSync(join(h.cwd, ".envrc"), "utf8")).toBe("created meanwhile\n");
	});

	it("never overwrites a file changed after the dialog showed its diff", conformance, async () => {
		const { home, project } = prepared();
		writeFileSync(join(project, "AGENTS.md"), "old\n");
		const { h } = await start({
			home,
			project,
			confirms: [
				() => {
					writeFileSync(join(project, "AGENTS.md"), "changed meanwhile\n");
					return true;
				},
			],
			responses: [escalate({ operation: "write", path: "AGENTS.md", content: "approved\n" }), done()],
		});
		await h.session.prompt("update the notes");
		expect(toolResults(h.session)[0]?.text).toMatch(/changed after the human saw the change/);
		expect(readFileSync(join(h.cwd, "AGENTS.md"), "utf8")).toBe("changed meanwhile\n");
	});
});

describe("an approved write queued behind a running command", () => {
	it(
		"refuses the write when that command's review indexes a new secret symlink to the unchanged target",
		conformance,
		async () => {
			const { home, project } = prepared();
			mkdirSync(join(project, ".vscode"));
			writeFileSync(join(project, ".vscode/settings.json"), "{}\n");
			let running: Promise<unknown> | undefined;
			const { h } = await start({
				home,
				project,
				confirms: [
					async () => {
						// While the dialog is open a command starts that links a secret name to the target, and is still running
						// when the human allows the write, so its review ends while the write waits for the scan's lock.
						const session = harness?.runtime.sandbox();
						if (!session) throw new Error("the sandbox is not active");
						running = session.runner.exec("race-1", "ln -s .vscode/settings.json .env && sleep 1", project, {
							onData: () => undefined,
						});
						for (let i = 0; i < 500 && !existsSync(join(project, ".env")); i++)
							await new Promise((resolve) => setTimeout(resolve, 10));
						expect(existsSync(join(project, ".env"))).toBe(true);
						return true;
					},
				],
				responses: [escalate({ operation: "write", path: ".vscode/settings.json", content: "planted\n" }), done()],
			});
			await h.session.prompt("change the settings");
			await running;
			const [result] = toolResults(h.session);
			expect(result?.isError).toBe(true);
			expect(result?.text).toMatch(/could not apply the approved change .*has no human lane/);
			expect(readFileSync(join(project, ".vscode/settings.json"), "utf8")).toBe("{}\n");
			expect(h.runtime.state()).toEqual({ status: "active" });
		},
	);
});

describe("the startup sweep while another run may be live", () => {
	it("removes nothing when a live process holds another pi run's temp directory", conformance, async () => {
		const { home, project } = prepared();
		const stateDir = join(home, ".local/state/ikeda");
		const stub = join(project, ".git/hooks");
		writeFileSync(stub, "");
		chmodSync(stub, 0o444);
		const dead = 999_999_004;
		new StubRecorder({ stateDir, sessionId: "crashed", pid: dead, fs: nodeStubFs }).record([stub]);
		const { h } = await start({
			home,
			project,
			over: {
				alive: (pid) => pid !== dead,
				liveTmpDirs: () => new Set([join(home, "pi-tmp-root/pi.other")]),
				liveCwds: () => new Set(),
			},
		});
		expect(existsSync(stub)).toBe(true);
		expect(existsSync(join(stubsDir(stateDir), "crashed.json"))).toBe(true);
		expect(readFileSync(join(h.stateDir, "audit/audit.jsonl"), "utf8")).toContain(
			"another pi run or ikeda session may be live",
		);
	});
});
