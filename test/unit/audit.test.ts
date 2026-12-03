import { describe, expect, it } from "vitest";
import { type AuditFs, createAuditLog, DROPPED, KEEP_MS, ROTATE_BYTES, redact } from "../../src/audit/log.ts";

const DAY = 24 * 60 * 60 * 1000;

/** An in-memory AuditFs. `sizes` lets a test pretend a file is large without holding 50 MB. */
function memoryFs(files: Map<string, { text: string; mtime: number; extra?: number }>, now: () => number): AuditFs {
	return {
		mkdir: () => {},
		append: (path, text) => {
			const file = files.get(path) ?? { text: "", mtime: now() };
			files.set(path, { ...file, text: file.text + text, mtime: now() });
		},
		size: (path) => {
			const file = files.get(path);
			return file ? Buffer.byteLength(file.text) + (file.extra ?? 0) : undefined;
		},
		rename: (from, to) => {
			const file = files.get(from);
			if (file) files.set(to, file);
			files.delete(from);
		},
		list: (dir) => [...files.keys()].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1)),
		mtimeMs: (path) => files.get(path)?.mtime ?? 0,
		remove: (path) => {
			files.delete(path);
		},
	};
}

describe("audit log", () => {
	it("writes one JSON line per entry", () => {
		const files = new Map();
		const now = () => Date.UTC(2026, 11, 2);
		const log = createAuditLog({ stateDir: "/s", fs: memoryFs(files, now), now, pid: 7, secrets: () => [] });
		log.write("startup", { status: "closed" });
		log.write("mode", { to: "strict" });
		const lines = files.get("/s/audit/audit.jsonl").text.trim().split("\n").map(JSON.parse);
		expect(lines).toEqual([
			{ ts: "2026-12-02T00:00:00.000Z", kind: "startup", status: "closed" },
			{ ts: "2026-12-02T00:00:00.000Z", kind: "mode", to: "strict" },
		]);
	});

	it("drops values equal to a resolved credential and cuts credentials out of longer strings", () => {
		const secret = "ghp_abcdefghijklmnop";
		expect(redact({ a: secret, b: [`curl -H ${secret}`], c: 1, short: "ab" }, [secret, "ab"])).toEqual({
			a: DROPPED,
			b: [`curl -H ${DROPPED}`],
			c: 1,
			short: DROPPED,
		});
	});

	it("never writes a credential to the file", () => {
		const files = new Map();
		const now = () => 0;
		const secret = "s3cr3t-value-123";
		const log = createAuditLog({ stateDir: "/s", fs: memoryFs(files, now), now, pid: 7, secrets: () => [secret] });
		log.prompt("protected-write", { tool: "bash", command: `echo ${secret} > ~/.zshrc`, target: "~/.zshrc" });
		expect(files.get("/s/audit/audit.jsonl").text).not.toContain(secret);
	});

	it("logs a prompt with its trigger and action", () => {
		const files = new Map();
		const now = () => 0;
		const log = createAuditLog({ stateDir: "/s", fs: memoryFs(files, now), now, pid: 7, secrets: () => [] });
		log.prompt("ci-change", { tool: "write", path: ".github/workflows/ci.yml" }, "allow");
		expect(JSON.parse(files.get("/s/audit/audit.jsonl").text)).toMatchObject({
			kind: "prompt",
			trigger: "ci-change",
			action: { tool: "write", path: ".github/workflows/ci.yml" },
			answer: "allow",
		});
	});

	it("rotates at 50 MB", () => {
		const now = () => Date.UTC(2026, 11, 2);
		const files = new Map([["/s/audit/audit.jsonl", { text: "x\n", mtime: now(), extra: ROTATE_BYTES - 10 }]]);
		const log = createAuditLog({ stateDir: "/s", fs: memoryFs(files, now), now, pid: 7, secrets: () => [] });
		log.write("startup", { status: "closed" });
		const names = [...files.keys()].sort();
		expect(names).toEqual(["/s/audit/audit-2026-12-02T00-00-00-000Z-7-1.jsonl", "/s/audit/audit.jsonl"]);
		expect(files.get("/s/audit/audit.jsonl")?.text).toContain('"startup"');
	});

	it("gives two rotations in the same millisecond different names", () => {
		const now = () => Date.UTC(2026, 11, 2);
		const files = new Map<string, { text: string; mtime: number; extra?: number }>();
		const fs = memoryFs(files, now);
		const log = createAuditLog({ stateDir: "/s", fs, now, pid: 7, secrets: () => [] });
		for (const first of ["a", "b"]) {
			files.set("/s/audit/audit.jsonl", { text: `${first}\n`, mtime: now(), extra: ROTATE_BYTES });
			log.write("startup", {});
		}
		const rotated = [...files.keys()].filter((name) => name.includes("audit-"));
		expect(rotated).toHaveLength(2);
	});

	it("keeps rotated files for 30 days", () => {
		const now = () => 100 * DAY;
		const files = new Map([
			["/s/audit/audit-old.jsonl", { text: "", mtime: now() - KEEP_MS - 1 }],
			["/s/audit/audit-recent.jsonl", { text: "", mtime: now() - KEEP_MS + DAY }],
			["/s/audit/other.txt", { text: "", mtime: 0 }],
		]);
		createAuditLog({ stateDir: "/s", fs: memoryFs(files, now), now, pid: 7, secrets: () => [] });
		expect([...files.keys()].sort()).toEqual(["/s/audit/audit-recent.jsonl", "/s/audit/other.txt"]);
	});
});
