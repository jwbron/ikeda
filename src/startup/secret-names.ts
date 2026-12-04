// The one list of environment names that must not reach pi (docs/plan.md P1). The launcher strips them through
// launcher/strip-env.ts and ikeda's startup check closes the session if one is still present (startup/env.ts), so
// both read this file. It has no imports, so the launcher can run it with node's type stripping.
//
// Matching ignores case and is by substring, which is stricter than the plan's suffix patterns: PGPASSWORD,
// MYSQL_PWD, OPENAI_APIKEY, and GITLAB_PAT are caught. SSH_AUTH_SOCK matches *_AUTH* and is stripped on purpose: an
// agent socket is a credential, and git over ssh goes through the git broker (P6), not pi's environment.

const CONTAINS = ["TOKEN", "SECRET", "PASSW", "APIKEY", "API_KEY", "CREDENTIAL", "_AUTH"];
const SUFFIXES = ["_PAT", "_PWD"];
const EXACT = ["DATABASE_URL"];

/** srt would adopt these as a parent proxy, and traffic through it skips srt's address check (F-0.1, G-0.7). */
export const PROXY_NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"];

/**
 * Names the brokers own. piEnv may not keep them, because a token in pi's environment would bypass the broker.
 * credentials.jsonc cannot name an environment variable in v0 (environment sources are rejected), so this list is
 * complete until a credential field names one.
 */
export const BROKER_OWNED_NAMES = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];

/**
 * Names ikeda sets itself and never takes from pi's environment: the tree token reaches a child ikeda starts (P8), and
 * the broker token reaches bash commands in their sandbox environment, never pi's own. piEnv may not keep them, the
 * launcher always removes them, and the startup check closes the session when one is present (L-089).
 */
export const IKEDA_RESERVED_NAMES = ["IKEDA_TREE_TOKEN", "IKEDA_BROKER_TOKEN"];

/**
 * The names a parent gives a child pi it starts through the launcher (P8): the handshake value, the root's tree socket,
 * the child's own tree token, and its depth, plus `IKEDA_CANARY_DIGEST`, which the child takes out and ignores, since it
 * reads the root's canary digest from the root's tree service. The child's ikeda takes all five out of its environment
 * at load (`startup/child.ts`), before the environment check, and none reaches a sandbox.
 */
export const CHILD_ENV_NAMES = [
	"IKEDA_CHILD_HANDSHAKE",
	"IKEDA_TREE_SOCKET",
	"IKEDA_TREE_TOKEN",
	"IKEDA_CHILD_DEPTH",
	"IKEDA_CANARY_DIGEST",
];

/** Whether an environment is a child spawn's: it carries both the handshake value and the root's tree socket. */
export const isChildSpawnEnv = (env: Readonly<Record<string, string | undefined>>): boolean =>
	!!env.IKEDA_CHILD_HANDSHAKE && !!env.IKEDA_TREE_SOCKET;

export function isSecretName(name: string): boolean {
	const upper = name.toUpperCase();
	return (
		CONTAINS.some((part) => upper.includes(part)) ||
		SUFFIXES.some((suffix) => upper.endsWith(suffix)) ||
		EXACT.includes(upper)
	);
}

/** A URL carrying `user:password@`, as in `postgres://app:hunter2@db/app`. */
export const hasUrlCredentials = (value: string): boolean => /^[a-z][a-z0-9+.-]*:\/\/[^/@\s:]*:[^/@\s]*@/i.test(value);

/** Whether a variable carries a secret: a secret-pattern name, or a `*_URL` whose value holds a password. */
export const isSecretVariable = (name: string, value: string): boolean =>
	isSecretName(name) || (name.toUpperCase().endsWith("_URL") && hasUrlCredentials(value));

/**
 * The names to remove from pi's environment: secret variables not kept by `keep`, the proxy variables, and ikeda's
 * reserved names. `keep` never keeps a broker-owned or reserved name.
 */
export function namesToStrip(env: Readonly<Record<string, string | undefined>>, keep: readonly string[]): string[] {
	const kept = new Set(
		keep.filter((name) => !BROKER_OWNED_NAMES.includes(name) && !IKEDA_RESERVED_NAMES.includes(name)),
	);
	return Object.keys(env).filter((name) => {
		const value = env[name];
		if (value === undefined) return false;
		if (PROXY_NAMES.includes(name) || IKEDA_RESERVED_NAMES.includes(name)) return true;
		return isSecretVariable(name, value) && !kept.has(name);
	});
}

/**
 * The names the launcher removes (`launcher/strip-env.ts`): `namesToStrip`, except that a child spawn
 * (`isChildSpawnEnv`) keeps its tree token for the child's ikeda to take, and a root launch also loses every child name
 * set in it. piEnv never keeps the tree token either way.
 */
export function launcherNamesToStrip(
	env: Readonly<Record<string, string | undefined>>,
	keep: readonly string[],
): string[] {
	const names = namesToStrip(env, keep);
	if (isChildSpawnEnv(env)) return names.filter((name) => name !== "IKEDA_TREE_TOKEN");
	const childNames = CHILD_ENV_NAMES.filter((name) => env[name] !== undefined && !names.includes(name));
	return [...names, ...childNames];
}
