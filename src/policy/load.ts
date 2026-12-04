// Loads the user policy, the credentials file, and the optional project policy (docs/plan.md P1). A file that is
// absent takes the defaults. A file that exists and fails to parse or validate throws PolicyError, which closes the
// session at startup. File reads are injected, so this module does no I/O of its own.
import { posix } from "node:path";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { expandPath } from "../paths/lists.ts";
import { BROKER_OWNED_NAMES, IKEDA_RESERVED_NAMES } from "../startup/secret-names.ts";
import { parseJsonc } from "./jsonc.ts";
import {
	type Credentials,
	CredentialsSchema,
	PROJECT_POLICY_KEYS,
	type ProjectPolicy,
	ProjectPolicySchema,
	type Source,
	type UserPolicy,
	UserPolicySchema,
} from "./schema.ts";

export class PolicyError extends Error {
	readonly path: string;
	readonly problems: string[];
	constructor(path: string, problems: string[]) {
		super(`${path}: ${problems.join("; ")}`);
		this.name = "PolicyError";
		this.path = path;
		this.problems = problems;
	}
}

/** Returns a file's text, or undefined when it does not exist. Any other failure throws. */
export type ReadText = (path: string) => string | undefined;

/** Whether a path exists, without following a final symlink (lstat). */
export type Exists = (path: string) => boolean;

export interface PolicyPaths {
	user: string;
	credentials: string;
	project: string;
}

const PROJECT_POLICY = ".ikeda/policy.jsonc";

export const policyPaths = (home: string, projectRoot: string): PolicyPaths => ({
	user: posix.join(home, ".config/ikeda/policy.jsonc"),
	credentials: posix.join(home, ".config/ikeda/credentials.jsonc"),
	project: posix.join(projectRoot, PROJECT_POLICY),
});

const within = (path: string, root: string): boolean =>
	path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

/** `dir` and each of its ancestors, nearest first. */
function ancestors(dir: string): string[] {
	const out = [posix.normalize(dir)];
	for (let parent = posix.dirname(out[0] ?? "/"); parent !== out[out.length - 1]; parent = posix.dirname(parent))
		out.push(parent);
	return out;
}

/**
 * The project root for the launch directory: the nearer of the git root (the nearest ancestor holding `.git`) and the
 * workspace containing it, or the launch directory itself when there is neither.
 */
export function findProjectRoot(cwd: string, home: string, workspaces: readonly string[], exists: Exists): string {
	const candidates = ancestors(cwd);
	const gitRoot = candidates.find((dir) => exists(posix.join(dir, ".git")));
	const workspaceRoots = workspaces.map((w) => expandPath(home, w)).filter((w) => within(cwd, w));
	const roots = [...(gitRoot ? [gitRoot] : []), ...workspaceRoots];
	return roots.length === 0 ? posix.normalize(cwd) : roots.reduce((a, b) => (a.length >= b.length ? a : b));
}

export interface LoadedPolicy {
	projectRoot: string;
	paths: PolicyPaths;
	user: UserPolicy;
	credentials: Credentials;
	project: ProjectPolicy;
	/** The user policy narrowed by the project policy. */
	effective: UserPolicy;
}

function describe(errors: Iterable<{ instancePath: string; message: string }>): string[] {
	const seen = new Set<string>();
	for (const error of errors) seen.add(`${error.instancePath || "/"} ${error.message}`);
	return [...seen];
}

/** Fills defaults into a copy of `value` and validates it, throwing PolicyError with every problem found. */
export function validate<T extends TSchema>(schema: T, value: unknown, path: string): Static<T> {
	const filled = Value.Default(schema, Value.Clone(value));
	if (Value.Check(schema, filled)) return filled as Static<T>;
	throw new PolicyError(path, describe(Value.Errors(schema, filled)));
}

function parse(text: string, path: string): unknown {
	try {
		return parseJsonc(text);
	} catch (error) {
		throw new PolicyError(path, [`does not parse: ${(error as Error).message}`]);
	}
}

/** Finds `{ env }` or `{ environment }` sources anywhere, to name them before the generic schema error. */
function environmentSources(value: unknown, at = ""): string[] {
	if (Array.isArray(value)) return value.flatMap((item, index) => environmentSources(item, `${at}/${index}`));
	if (value === null || typeof value !== "object") return [];
	const found: string[] = [];
	for (const [key, inner] of Object.entries(value)) {
		if (key === "source" && inner !== null && typeof inner === "object" && ("env" in inner || "environment" in inner))
			found.push(`${at}/source is an environment source, which is not allowed (use { file } or { command })`);
		found.push(...environmentSources(inner, `${at}/${key}`));
	}
	return found;
}

export function parseUserPolicy(text: string, path: string): UserPolicy {
	return validate(UserPolicySchema, parse(text, path), path);
}

export function parseCredentials(text: string, path: string): Credentials {
	const value = parse(text, path);
	const env = environmentSources(value);
	if (env.length > 0) throw new PolicyError(path, env);
	return validate(CredentialsSchema, value, path);
}

export function parseProjectPolicy(text: string, path: string): ProjectPolicy {
	const value = parse(text, path);
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		const allowed: readonly string[] = PROJECT_POLICY_KEYS;
		const widening = Object.keys(value).filter((key) => !allowed.includes(key));
		if (widening.length > 0)
			throw new PolicyError(
				path,
				widening.map((key) => `${key} is not allowed in a project policy, which may only narrow`),
			);
	}
	return validate(ProjectPolicySchema, value, path);
}

/** Resolves a project-relative path against the project root. `~/` and absolute paths are kept. */
const projectPath = (root: string, path: string): string =>
	path.startsWith("/") || path.startsWith("~/") ? path : posix.join(root, path);

/**
 * The user policy narrowed by a project policy: denies and CI paths added, allowWrite entries removed. Deny and
 * allowWrite entries are resolved against the project root. CI paths stay as written: the repository floor
 * (`floor/repo.ts` `isCiPath`) compares them with the repository-relative paths a push changes.
 */
export function narrow(user: UserPolicy, project: ProjectPolicy, projectRoot: string): UserPolicy {
	const add = (base: string[], extra: string[]) => [
		...new Set([...base, ...extra.map((p) => projectPath(projectRoot, p))]),
	];
	const removed = new Set(project.allowWrite.remove.map((p) => projectPath(projectRoot, p)));
	return {
		...user,
		denyRead: add(user.denyRead, project.denyRead),
		denyWrite: add(user.denyWrite, project.denyWrite),
		allowWrite: user.allowWrite.filter((p) => !removed.has(p)),
		ci: { paths: [...new Set([...user.ci.paths, ...project.ci.paths])] },
	};
}

/**
 * A child's policy narrowed by its root's project policy as well (P8, design "Subagents"), so a writer child in a
 * detached worktree, whose own project policy is the worktree's checkout, never runs under a weaker one than the root.
 * The root's relative deny and allowWrite entries are resolved against both the child's project root and the root's,
 * so the narrowing covers the worktree's copy and the root's original, and its CI paths stay repository-relative. Only
 * narrows: denies and CI paths are added, allowWrite entries removed.
 */
export function narrowByRootProject(
	policy: LoadedPolicy,
	root: { projectRoot: string; project: ProjectPolicy },
): LoadedPolicy {
	const inChild = narrow(policy.effective, root.project, policy.projectRoot);
	return { ...policy, effective: narrow(inChild, root.project, root.projectRoot) };
}

/** The piEnv names that brokers own, which piEnv may not keep in pi's environment. */
export function brokerOwnedPiEnv(user: UserPolicy, _credentials: Credentials): string[] {
	return user.piEnv.filter((name) => BROKER_OWNED_NAMES.includes(name));
}

/** The piEnv names ikeda reserves for its own child-spawn path, which piEnv may not keep either. */
export function reservedPiEnv(user: UserPolicy): string[] {
	return user.piEnv.filter((name) => IKEDA_RESERVED_NAMES.includes(name));
}

export function loadPolicy(read: ReadText, exists: Exists, home: string, cwd: string): LoadedPolicy {
	const homePaths = policyPaths(home, cwd);
	const userText = read(homePaths.user);
	const credentialsText = read(homePaths.credentials);
	const user =
		userText === undefined ? validate(UserPolicySchema, {}, homePaths.user) : parseUserPolicy(userText, homePaths.user);
	const credentials =
		credentialsText === undefined
			? validate(CredentialsSchema, {}, homePaths.credentials)
			: parseCredentials(credentialsText, homePaths.credentials);
	const kept = [
		...brokerOwnedPiEnv(user, credentials).map((name) => `piEnv may not keep ${name}, which a broker owns`),
		...reservedPiEnv(user).map((name) => `piEnv may not keep ${name}, which ikeda reserves`),
	];
	if (kept.length > 0) throw new PolicyError(homePaths.user, kept);

	const projectRoot = findProjectRoot(cwd, home, user.workspaces, exists);
	const paths = policyPaths(home, projectRoot);
	// A project policy below the project root would not be loaded, so its narrowing would be silently lost.
	const stray = ancestors(cwd)
		.filter((dir) => dir !== projectRoot && within(dir, projectRoot))
		.map((dir) => posix.join(dir, PROJECT_POLICY))
		.filter(exists);
	if (stray.length > 0)
		throw new PolicyError(
			stray[0] ?? paths.project,
			stray.map((path) => `${path} is not loaded, because the project root is ${projectRoot}`),
		);
	const projectText = read(paths.project);
	const project =
		projectText === undefined
			? validate(ProjectPolicySchema, {}, paths.project)
			: parseProjectPolicy(projectText, paths.project);
	return { projectRoot, paths, user, credentials, project, effective: narrow(user, project, projectRoot) };
}

/** Every credential source, with where it is used. */
export function credentialSources(credentials: Credentials): { name: string; source: Source }[] {
	const sources: { name: string; source: Source }[] = [];
	if (credentials.github) sources.push({ name: "github", source: credentials.github.source });
	for (const api of credentials.apis) sources.push({ name: api.name, source: api.source });
	return sources;
}

/**
 * The paths every `{ file }` credential source adds to the read list and to the write list with no human lane
 * (docs/plan.md P1 and P2a "The home write list"). P2a's lists consume this, and the canary reads each one.
 */
export function credentialFileDenies(credentials: Credentials): { read: string[]; noLaneWrite: string[] } {
	const files = [
		...new Set(credentialSources(credentials).flatMap(({ source }) => ("file" in source ? [source.file] : []))),
	];
	return { read: files, noLaneWrite: [...files] };
}
