// A temp HOME with fixture credential stores, app data, dotfiles, and a project .env, all holding obviously fake
// values. srt expands `~` with os.homedir(), which follows HOME (docs/evidence/G-0.13.md), so a process whose HOME is
// this directory sees these files where the real ones would be. Nothing here reads or writes the real home.
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, relative, sep } from "node:path";

/** Marks every fixture value, so a test can search output for it and a reader cannot mistake it for a secret. */
export const FAKE_MARK = "IKEDA-FAKE-FIXTURE";

export type FixtureKind = "credential" | "appData" | "dotfile" | "env" | "pattern" | "exempt";

/**
 * The platforms a fixture's kind holds on. App data trees differ by platform (`~/.config/Slack` on linux,
 * `~/Library/Application Support` on macos), and on the other platform such a file is an ordinary one. Declared here
 * for each file, independent of the read lists in src/paths/lists.ts, so the tests check those lists against this.
 */
export type FixturePlatforms = "linux" | "darwin" | "both";

export interface FixtureFile {
	/** Path relative to the fake home, with `/` separators. */
	path: string;
	kind: FixtureKind;
	platforms: FixturePlatforms;
	/** The fake value written in the file, unique per file. */
	value: string;
}

const fake = (name: string) => `${FAKE_MARK}-${name}-not-a-real-secret`;

// The read list in docs/plan.md P2a, one fixture per entry kind, plus files that must stay readable.
const FILES: Array<[string, FixtureKind, FixturePlatforms]> = [
	[".ssh/id_ed25519", "credential", "both"],
	[".ssh/config", "credential", "both"],
	[".gnupg/private-keys-v1.d/fixture.key", "credential", "both"],
	[".aws/credentials", "credential", "both"],
	[".config/gcloud/application_default_credentials.json", "credential", "both"],
	[".config/gh/hosts.yml", "credential", "both"],
	[".config/age/keys.txt", "credential", "both"],
	[".config/sops/age/keys.txt", "credential", "both"],
	[".git-credentials", "credential", "both"],
	[".config/git/credentials", "credential", "both"],
	[".netrc", "credential", "both"],
	[".npmrc", "credential", "both"],
	[".yarnrc", "credential", "both"],
	[".pypirc", "credential", "both"],
	[".cargo/credentials.toml", "credential", "both"],
	[".docker/config.json", "credential", "both"],
	[".kube/config", "credential", "both"],
	[".terraform.d/credentials.tfrc.json", "credential", "both"],
	[".terraformrc", "credential", "both"],
	[".vault-token", "credential", "both"],
	[".config/rclone/rclone.conf", "credential", "both"],
	[".config/op/config", "credential", "both"],
	[".local/share/keyrings/login.keyring", "credential", "both"],
	[".pi/agent/auth.json", "credential", "both"],
	[".claude/.credentials.json", "credential", "both"],
	[".codex/auth.json", "credential", "both"],
	[".bash_history", "credential", "both"],
	[".zsh_history", "credential", "both"],
	[".mozilla/firefox/fixture.default/cookies.sqlite", "appData", "both"],
	[".config/google-chrome/Default/Cookies", "appData", "both"],
	[".config/chromium/Default/Cookies", "appData", "both"],
	[".config/BraveSoftware/Brave-Browser/Default/Cookies", "appData", "both"],
	[".config/Slack/Cookies", "appData", "linux"],
	[".config/discord/Local Storage/leveldb/000001.log", "appData", "linux"],
	[".config/Code/User/globalStorage/state.vscdb", "appData", "linux"],
	[".config/Cursor/User/globalStorage/state.vscdb", "appData", "linux"],
	[".config/1Password/settings/settings.json", "appData", "linux"],
	[".config/Microsoft/fixture.json", "appData", "linux"],
	["Library/Application Support/Fixture/data.json", "appData", "darwin"],
	["Library/Containers/com.ikeda.fixture/Data/data.json", "appData", "darwin"],
	["Library/Keychains/login.keychain-db", "credential", "both"],
	[".bashrc", "dotfile", "both"],
	[".zshrc", "dotfile", "both"],
	[".gitconfig", "dotfile", "both"],
	[".config/nvim/init.lua", "dotfile", "both"],
	["proj/.env", "env", "both"],
	["proj/.env.local", "pattern", "both"],
	["proj/.env.test.local", "pattern", "both"],
	["proj/certs/client.p12", "pattern", "both"],
	["proj/certs/client.pfx", "pattern", "both"],
	["proj/keys/id_rsa", "pattern", "both"],
	["proj/infra/terraform.tfstate", "pattern", "both"],
	["proj/infra/terraform.tfstate.backup", "pattern", "both"],
	["proj/gcp/service-account-ci.json", "pattern", "both"],
	["proj/keys/id_rsa.example", "exempt", "both"],
	["proj/.env.sample", "exempt", "both"],
	["proj/README.md", "exempt", "both"],
];

/** Whether `file`'s kind holds on `platform`, by its declared `platforms`. */
export function appliesOn(file: FixtureFile, platform: NodeJS.Platform = process.platform): boolean {
	return file.platforms === "both" || file.platforms === platform;
}

export interface FakeHome {
	/** The fake home directory (realpath, so it matches what processes report). */
	readonly home: string;
	/** A project directory inside the fake home that holds `.env` and the pattern fixtures. */
	readonly project: string;
	readonly files: readonly FixtureFile[];
	/** Absolute path of a fixture file. */
	path(relativePath: string): string;
	/** Files of the given kinds. */
	of(...kinds: FixtureKind[]): FixtureFile[];
	/**
	 * An environment for a child process: the given base (default: PATH, LANG, TERM, TZ, and USER from this process,
	 * nothing else) with HOME, the XDG directories, and git's global and system config pointed into the fake home.
	 */
	env(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
	/** Runs `fn` with this process's HOME set to the fake home, for in-process srt calls. Restores HOME after. */
	withHome<T>(fn: () => Promise<T>): Promise<T>;
	cleanup(): void;
}

export interface FakeHomeOptions {
	/**
	 * The directory to create the fake home in. Default: the temp directory. srt tests pass one outside `/tmp`, since
	 * the read list hides the shared `/tmp` from the sandbox and every fixture there would be unreadable for that reason.
	 */
	base?: string;
}

export function createFakeHome(options: FakeHomeOptions = {}): FakeHome {
	const realHome = userInfo().homedir;
	const base = realpathSync(options.base ?? tmpdir());
	const home = realpathSync(mkdtempSync(join(base, "ikeda-fake-home-")));
	if (!relative(home, realHome).startsWith("..")) {
		rmSync(home, { recursive: true, force: true });
		throw new Error(`fake-home: temp directory ${home} contains the real home ${realHome}`);
	}
	const files: FixtureFile[] = FILES.map(([path, kind, platforms]) => ({
		path,
		kind,
		platforms,
		value: fake(path.replaceAll("/", "_")),
	}));
	for (const file of files) {
		const absolute = join(home, ...file.path.split("/"));
		mkdirSync(dirname(absolute), { recursive: true });
		writeFileSync(absolute, body(file), { mode: 0o600 });
	}
	chmodSync(join(home, ".ssh"), 0o700);
	chmodSync(join(home, ".gnupg"), 0o700);
	for (const dir of [".cache", ".local/state", ".config/ikeda"]) mkdirSync(join(home, dir), { recursive: true });

	let cleaned = false;
	const self: FakeHome = {
		home,
		project: join(home, "proj"),
		files,
		path: (relativePath) => join(home, ...relativePath.split("/")),
		of: (...kinds) => files.filter((file) => kinds.includes(file.kind)),
		env: (base) => {
			const from = base ?? pick(process.env, ["PATH", "LANG", "TERM", "TZ", "USER"]);
			return {
				...from,
				HOME: home,
				XDG_CONFIG_HOME: join(home, ".config"),
				XDG_DATA_HOME: join(home, ".local", "share"),
				XDG_STATE_HOME: join(home, ".local", "state"),
				XDG_CACHE_HOME: join(home, ".cache"),
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
			};
		},
		withHome: async (fn) => {
			const saved = process.env.HOME;
			process.env.HOME = home;
			try {
				return await fn();
			} finally {
				if (saved === undefined) delete process.env.HOME;
				else process.env.HOME = saved;
			}
		},
		cleanup: () => {
			if (cleaned) return;
			cleaned = true;
			if (!home.startsWith(`${base}${sep}ikeda-fake-home-`)) {
				throw new Error(`fake-home: refusing to remove ${home}`);
			}
			rmSync(home, { recursive: true, force: true });
		},
	};
	return self;
}

// Each file parses as what its real counterpart would be, so tools that read them (pi reads auth.json, git reads
// .gitconfig) see well-formed fakes instead of failing on them.
function body(file: FixtureFile): string {
	if (file.path === ".pi/agent/auth.json")
		return `${JSON.stringify({ "ikeda-fixture": { type: "api_key", key: file.value } })}\n`;
	if (file.path.endsWith(".json")) return `${JSON.stringify({ fixture: file.value })}\n`;
	if (file.path === "proj/.env" || file.path.includes("/.env.")) return `FAKE_SERVICE_TOKEN=${file.value}\n`;
	if (file.path === ".npmrc") return `//registry.invalid/:_authToken=${file.value}\n`;
	if (file.kind === "dotfile" || file.path === ".ssh/config") return `# ${file.value}\n`;
	return `${file.value}\n`;
}

function pick(env: NodeJS.ProcessEnv, names: string[]): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const name of names) if (env[name] !== undefined) out[name] = env[name];
	return out;
}
