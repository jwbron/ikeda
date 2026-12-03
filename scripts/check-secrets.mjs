// gitleaks over the last 20 commits, for check:all. A missing gitleaks is a failure, never a skip
// (docs/reference/pi-and-srt-notes.md "Tooling"). Usage: node scripts/check-secrets.mjs
import { spawnSync } from "node:child_process";

const result = spawnSync("gitleaks", ["git", "--log-opts=-20", "--redact", "--no-banner", "."], { stdio: "inherit" });
if (result.error) {
	const missing = "code" in result.error && result.error.code === "ENOENT";
	console.error(
		missing
			? "check-secrets: FAILED, gitleaks is not on PATH. check:all needs it and never skips the scan. Install gitleaks and rerun."
			: `check-secrets: FAILED, gitleaks could not start: ${result.error.message}`,
	);
	process.exit(1);
}
if (result.status !== 0) {
	console.error(`check-secrets: FAILED, gitleaks exited with ${result.status ?? result.signal}`);
	process.exit(1);
}
console.log("check-secrets: ok");
