// Prints, one per line, the environment names launcher/ikeda-pi.sh removes before starting pi: every secret variable
// and proxy variable from src/startup/secret-names.ts (the one list, shared with ikeda's startup check), except the
// user policy's piEnv names that brokers do not own. A child spawn (P8: the parent set IKEDA_CHILD_HANDSHAKE and
// IKEDA_TREE_SOCKET) keeps its IKEDA_TREE_TOKEN, which the child's ikeda takes out of its environment at load. A root
// launch loses the tree token and every other child name (`launcherNamesToStrip`). Run with node's type stripping
// (node 22.18 or later), so it imports only dependency-free modules. It does not validate the rest of the policy: ikeda
// does that at startup and closes the session on any problem. When piEnv cannot be read it keeps no names and says so
// on stderr.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJsonc } from "../src/policy/jsonc.ts";
import { launcherNamesToStrip } from "../src/startup/secret-names.ts";

function piEnv(home: string): string[] {
	let text: string;
	try {
		text = readFileSync(join(home, ".config/ikeda/policy.jsonc"), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const policy = parseJsonc(text);
	const names = policy !== null && typeof policy === "object" ? (policy as { piEnv?: unknown }).piEnv : undefined;
	if (names === undefined) return [];
	if (!Array.isArray(names) || !names.every((name) => typeof name === "string"))
		throw new Error("piEnv must be a list of names");
	return names;
}

let keep: string[] = [];
try {
	keep = piEnv(process.env.HOME ?? "");
} catch (error) {
	process.stderr.write(
		`ikeda-pi: could not read piEnv from the policy (${(error as Error).message}), so every secret variable is removed\n`,
	);
}
const names = launcherNamesToStrip(process.env, keep).filter((name) => !name.includes("\n"));
if (names.length > 0) process.stdout.write(`${names.join("\n")}\n`);
