// The `.git/config` key allowlist (docs/plan.md P3a `git/config-allow.ts`, design "Protected paths and the post-command
// scan"). The scan compares every `.git/config` under the writable roots with its host copy after each command, and
// checks a new repository's config, and this module says which changed keys stay. Pure: the caller reads the files.
//
// The parser follows git's own (config.c `git_parse_source`, `get_base_var`, `get_extended_base_var`, `get_value`,
// `parse_value`), written from its behavior: section and key names fold to lower case, a quoted subsection keeps its
// case and drops the backslash before any character, the deprecated `[section.sub]` form folds the subsection too,
// `#` and `;` start a comment outside double quotes, a backslash at the end of a line joins the next, values know the
// escapes `\t`, `\b`, `\n`, `\\`, and `\"` (any other is an error), and unquoted leading and trailing spaces are
// dropped. A key with no `=` has the value null, which git reads as true. A file over `MAX_CONFIG_BYTES`, and a NUL
// anywhere in it (a comment included), are refused as syntax errors, so the caller reverts the whole file.
//
// Includes are not followed. `include.path` and `includeIf.*.path` are refused like every key outside the list, and
// they also split the file into segments: a value after an include overrides what the included file sets, a value
// before it is overridden. When either config holds an include, a changed key must keep its values in every segment
// but the last exactly as they were, and must not empty a last segment that held values, so no change hands the last
// word to an included file. When the includes themselves differ (each compared as its name and value, a value
// written without `=` differing from an empty one), every changed key is refused.
//
// A key is checked when its ordered list of values changed (comments and spacing never count, and the order of
// different keys does not either). Every value in the new list is then checked against the key's rule, not only the
// added ones, so reordering duplicates or removing one value cannot make an older value the effective one. A key that
// lost every value passes when it is on the list, except a remote or submodule URL and `core.worktree`, and except
// `extensions.worktreeConfig` unless the caller read every `config.worktree` and each passes. In an existing repository
// any added remote, any changed remote URL or push URL, a changed URL rewrite, and a submodule URL `.gitmodules` does
// not name set `remoteChanged`, which the scan reports as something the user does. A remote counts as existing only
// when its name is valid and the previous config gives it a non-empty URL. A URL a new repository or
// `git submodule init` writes must use https, http, ssh, or git, or the scp form `user@host:path`
// (`isSafeTransportUrl`).
//
// Beyond the plan's list, three keys real git writes are allowed (ledger entries to come): a branch remote of `.`
// (git's local pseudo-remote, which `git worktree add` with autoSetupMerge writes), `submodule.<n>.url` when newly
// added and equal to the URL `.gitmodules` names, and `core.worktree` in a submodule's own new clone when it equals the
// value the caller expects. `branch.<b>.merge` takes any valid `refs/heads/<x>`, and `remote.<r>.fetch` the
// single-branch form a shallow clone writes as well as the wildcard default.

export class GitConfigSyntaxError extends Error {}

/** The largest config text the parser reads, in UTF-8 bytes. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

export interface GitConfigEntry {
	/** git's canonical name: section and key in lower case, the subsection as written. */
	name: string;
	section: string;
	subsection: string | undefined;
	key: string;
	/** null for a key written without `=`, which git reads as true. */
	value: string | null;
	line: number;
}

export interface GitConfigCheckInput {
	/** The config before the command, or undefined for a repository the command created. */
	previous: string | undefined;
	next: string;
	/**
	 * Every `config.worktree` of the repository, checked when the change turns on or changes
	 * `extensions.worktreeConfig`. Left undefined, that change is refused: an empty list means the caller looked and
	 * found none.
	 */
	configWorktrees?: readonly string[];
	/** Submodule name to URL as the repository's `.gitmodules` names it, the only URL a new `submodule.<n>.url` takes. */
	expectedSubmoduleUrls?: ReadonlyMap<string, string>;
	/** A new repository that is a submodule's own clone (`.git/modules/<n>`): any safe remote URL. */
	submoduleClone?: boolean;
	/**
	 * The exact `core.worktree` git writes into a submodule's own new clone: the submodule's checkout relative to the
	 * clone's git directory (`../../../lib` for `.git/modules/lib`). Without it, `core.worktree` is refused.
	 */
	expectedWorktree?: string;
}

export interface GitConfigCheck {
	allowed: boolean;
	/** The canonical names of the keys to revert, each once, in the order they appear. */
	disallowedKeys: string[];
	remoteChanged: boolean;
}

const isSpace = (c: string): boolean => c === " " || c === "\t" || c === "\n" || c === "\r";
const isAlpha = (c: string): boolean => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
const isKeyChar = (c: string): boolean => isAlpha(c) || (c >= "0" && c <= "9") || c === "-";

/**
 * git's character reader: CRLF reads as one newline, and the end of the text as a newline with `eof` set. `line` is
 * the line of the character read last.
 */
class Reader {
	private index = 0;
	private afterNewline = false;
	private readonly text: string;
	line = 1;
	eof = false;

	constructor(text: string) {
		this.text = text;
		if (text.startsWith("\uFEFF")) this.index = 1;
	}

	next(): string {
		if (this.afterNewline) this.line++;
		this.afterNewline = false;
		if (this.index >= this.text.length) {
			this.eof = true;
			return "\n";
		}
		let c = this.text[this.index++] as string;
		if (c === "\r" && this.text[this.index] === "\n") {
			this.index++;
			c = "\n";
		}
		this.afterNewline = c === "\n";
		return c;
	}

	fail(what: string): never {
		throw new GitConfigSyntaxError(`bad git config line ${this.line}: ${what}`);
	}
}

/** The header after `[`: the base name, with `.subsection` appended as git builds it. */
function readSectionHeader(reader: Reader): string {
	let name = "";
	for (;;) {
		const c = reader.next();
		if (reader.eof) reader.fail("unterminated section header");
		if (c === "]") break;
		if (isSpace(c)) return readSubsection(reader, name, c);
		if (!isKeyChar(c) && c !== ".") reader.fail(`invalid character ${JSON.stringify(c)} in a section name`);
		name += c.toLowerCase();
	}
	if (name.length === 0) reader.fail("empty section name");
	return name;
}

/** `[base "subsection"]`: spaces, a quoted subsection whose backslash keeps the next character, then `]`. */
function readSubsection(reader: Reader, base: string, first: string): string {
	if (base.length === 0) reader.fail("empty section name");
	let c = first;
	do {
		if (c === "\n") reader.fail("incomplete section header");
		c = reader.next();
	} while (isSpace(c));
	if (c !== '"') reader.fail("a subsection must be in double quotes");
	let subsection = "";
	for (;;) {
		c = reader.next();
		if (c === "\n") reader.fail("incomplete section header");
		if (c === '"') break;
		if (c === "\\") {
			c = reader.next();
			if (c === "\n") reader.fail("incomplete section header");
		}
		subsection += c;
	}
	if (reader.next() !== "]") reader.fail("text after a subsection's closing quote");
	return `${base}.${subsection}`;
}

/** A value after `=`, through the end of its line. */
function readValue(reader: Reader): string {
	let quote = false;
	let comment = false;
	let value = "";
	let trimLength = 0;
	for (;;) {
		let c = reader.next();
		if (c === "\n") {
			if (quote) reader.fail("unterminated double quote");
			return trimLength > 0 ? value.slice(0, trimLength) : value;
		}
		if (comment) continue;
		if (isSpace(c) && !quote) {
			if (trimLength === 0) trimLength = value.length;
			if (value.length > 0) value += c;
			continue;
		}
		if (!quote && (c === ";" || c === "#")) {
			comment = true;
			continue;
		}
		trimLength = 0;
		if (c === "\\") {
			c = reader.next();
			if (c === "\n") continue;
			const escaped = { t: "\t", b: "\b", n: "\n", "\\": "\\", '"': '"' }[c];
			if (escaped === undefined) reader.fail(`unknown escape \\${c}`);
			value += escaped;
			continue;
		}
		if (c === '"') {
			quote = !quote;
			continue;
		}
		value += c;
	}
}

function entryOf(base: string, key: string, value: string | null, line: number): GitConfigEntry {
	const name = `${base}.${key}`;
	const firstDot = base.indexOf(".");
	const section = firstDot < 0 ? base : base.slice(0, firstDot);
	const subsection = firstDot < 0 ? undefined : base.slice(firstDot + 1);
	return { name, section, subsection, key, value, line };
}

/**
 * Every entry of a git config file in order. Throws GitConfigSyntaxError where git would refuse the file, and for a
 * key before any section header, which git lists without a section.
 */
export function parseGitConfig(text: string): GitConfigEntry[] {
	const bytes = Buffer.byteLength(text, "utf8");
	if (bytes > MAX_CONFIG_BYTES)
		throw new GitConfigSyntaxError(`git config of ${bytes} bytes is over the ${MAX_CONFIG_BYTES} byte limit`);
	const nul = text.indexOf("\0");
	if (nul >= 0)
		throw new GitConfigSyntaxError(`bad git config line ${text.slice(0, nul).split("\n").length}: a NUL character`);
	const reader: Reader = new Reader(text);
	const entries: GitConfigEntry[] = [];
	let base: string | undefined;
	let comment = false;
	for (;;) {
		let c = reader.next();
		if (c === "\n") {
			if (reader.eof) return entries;
			comment = false;
			continue;
		}
		if (comment || isSpace(c)) continue;
		if (c === "#" || c === ";") {
			comment = true;
			continue;
		}
		if (c === "[") {
			base = readSectionHeader(reader);
			continue;
		}
		if (!isAlpha(c)) reader.fail(`invalid character ${JSON.stringify(c)} where a key starts`);
		if (base === undefined) reader.fail("a key outside any section");
		const line = reader.line;
		let key = c.toLowerCase();
		for (;;) {
			c = reader.next();
			if (reader.eof || !isKeyChar(c)) break;
			key += c.toLowerCase();
		}
		while (c === " " || c === "\t") c = reader.next();
		let value: string | null = null;
		if (c !== "\n") {
			if (c !== "=") reader.fail(`expected = after the key ${key}`);
			value = readValue(reader);
		}
		entries.push(entryOf(base, key, value, line));
	}
}

const BOOLEAN_WORDS = new Set(["true", "yes", "on", "1", "false", "no", "off", "0", ""]);
const isBool = (value: string | null): boolean => value === null || BOOLEAN_WORDS.has(value.toLowerCase());
const oneOf =
	(...allowed: string[]) =>
	(value: string | null): boolean =>
		value !== null && allowed.includes(value);
const boolOr =
	(...allowed: string[]) =>
	(value: string | null): boolean =>
		isBool(value) || (value !== null && allowed.includes(value.toLowerCase()));

/** Whether a string holds an ASCII control character (below space, or DEL). */
const hasControlCharacter = (text: string): boolean =>
	[...text].some((c) => (c.codePointAt(0) ?? 0) < 0x20 || c === "\u007f");

/** A branch name git's check-ref-format accepts below `refs/heads/`, wildcards excluded. */
export function isValidBranchName(name: string): boolean {
	if (name.length === 0 || name === "@" || name.startsWith("/") || name.endsWith("/") || name.endsWith("."))
		return false;
	if (name.includes("..") || name.includes("//") || name.includes("@{")) return false;
	if (/[ ~^:?*[\\]/.test(name) || hasControlCharacter(name)) return false;
	return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

/** A remote name git accepts as one ref component: no slash, no space or control character, no leading `-`. */
export const isValidRemoteName = (name: string): boolean =>
	!name.includes("/") && !name.startsWith("-") && !/\s/.test(name) && isValidBranchName(name);

const branchRef = (value: string | null): boolean =>
	value?.startsWith("refs/heads/") === true && isValidBranchName(value.slice("refs/heads/".length));

/**
 * The two refspecs git writes for a remote: the wildcard default and the single-branch form of a shallow clone. A line
 * break anywhere refuses the value, so no pattern end can match before one.
 */
function isDefaultFetch(remote: string, value: string | null): boolean {
	if (value === null || !isValidRemoteName(remote) || /[\r\n]/.test(value)) return false;
	if (value === `+refs/heads/*:refs/remotes/${remote}/*`) return true;
	const match = /^\+refs\/heads\/([^:]+):(refs\/remotes\/.+)$/.exec(value);
	if (!match) return false;
	const [, branch = "", destination = ""] = match;
	return (
		isValidBranchName(branch) &&
		destination === `refs/remotes/${remote}/${branch}` &&
		isValidBranchName(destination.slice("refs/".length))
	);
}

/** The URL schemes a fetch may use. Exact case: git hands any other scheme, `HTTPS` included, to a remote helper. */
const TRANSPORT_SCHEMES = new Set(["https", "http", "ssh", "git"]);

/**
 * Whether git would fetch a URL through a built-in network transport: `https://`, `http://`, `ssh://`, or `git://`
 * with a host that does not start with `-`, or the scp form `user@host:path` with a host holding no `/`, `:`, or
 * space and not starting with `-`. Refused: an empty URL, one starting with `-`, any `::` (a remote helper such as
 * `ext::` or `fd::`), any other scheme (`file://` included), a local path, and any space or control character.
 */
export function isSafeTransportUrl(url: string | null): boolean {
	if (url === null || url.length === 0 || url.startsWith("-") || url.includes("::")) return false;
	if (/\s/.test(url) || hasControlCharacter(url)) return false;
	const withScheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/.exec(url);
	if (withScheme) {
		const [, scheme = "", rest = ""] = withScheme;
		if (!TRANSPORT_SCHEMES.has(scheme)) return false;
		const authority = rest.split("/")[0] ?? "";
		const host = authority.slice(authority.lastIndexOf("@") + 1);
		return host.length > 0 && !authority.startsWith("-") && !host.startsWith("-");
	}
	const scp = /^[^@/:]+@([^@/:]+):(.+)$/.exec(url);
	return scp !== null && !(scp[1] ?? "").startsWith("-");
}

/** The values `git lfs install` writes. */
const LFS_FILTER: Readonly<Record<string, string>> = {
	clean: "git-lfs clean -- %f",
	smudge: "git-lfs smudge -- %f",
	process: "git-lfs filter-process",
	required: "true",
};

const REBASE = boolOr("merges", "interactive", "i", "m");

const CORE: Readonly<Record<string, (value: string | null) => boolean>> = {
	repositoryformatversion: oneOf("0", "1"),
	filemode: isBool,
	bare: isBool,
	logallrefupdates: boolOr("always"),
	ignorecase: isBool,
	precomposeunicode: isBool,
	symlinks: isBool,
	sparsecheckout: isBool,
	sparsecheckoutcone: isBool,
};

interface RuleContext {
	isNew: boolean;
	submoduleClone: boolean;
	/** The remotes a branch may name: the previous config's, or a new repository's own, each with a URL. */
	remotes: ReadonlySet<string>;
	/**
	 * Whether the caller read every `config.worktree` and each passes the list (`worktreeConfigsAllowed`), worked out
	 * at most once per check.
	 */
	worktreeConfigsAllowed: () => boolean;
	expectedWorktree: string | undefined;
}

type Rule = (value: string | null, ctx: RuleContext) => boolean;

/** The rule for a key, or undefined when the key is outside the list. Submodule URLs are checked by the caller. */
function ruleFor(entry: GitConfigEntry): Rule | undefined {
	const { section, subsection, key } = entry;
	if (subsection === undefined) {
		switch (section) {
			case "core":
				if (key === "worktree")
					return (value, ctx) =>
						ctx.isNew && ctx.submoduleClone && ctx.expectedWorktree !== undefined && value === ctx.expectedWorktree;
				return Object.hasOwn(CORE, key) ? CORE[key] : undefined;
			case "extensions":
				if (key === "objectformat") return oneOf("sha1", "sha256");
				if (key === "partialclone") return (value, ctx) => value !== null && value !== "." && ctx.remotes.has(value);
				if (key === "refstorage") return oneOf("files", "reftable");
				if (key === "worktreeconfig") return (value, ctx) => isBool(value) && ctx.worktreeConfigsAllowed();
				return undefined;
			case "fetch":
				return key === "prune" ? isBool : undefined;
			case "pull":
				if (key === "rebase") return REBASE;
				if (key === "ff") return boolOr("only");
				return undefined;
			case "user":
				return key === "name" || key === "email" ? (value) => value !== null : undefined;
			default:
				return undefined;
		}
	}
	switch (section) {
		case "branch":
			if (key === "remote") return (value, ctx) => value !== null && (value === "." || ctx.remotes.has(value));
			if (key === "merge") return branchRef;
			if (key === "rebase") return REBASE;
			return undefined;
		case "remote":
			if (!isValidRemoteName(subsection)) return undefined;
			if (key === "fetch") return (value) => isDefaultFetch(subsection, value);
			if (key === "tagopt") return oneOf("--no-tags", "--tags");
			if (key === "url")
				return (value, ctx) =>
					ctx.isNew && (subsection === "origin" || ctx.submoduleClone) && isSafeTransportUrl(value);
			return undefined;
		case "submodule":
			return key === "active" ? isBool : undefined;
		case "filter": {
			const expected = subsection === "lfs" && Object.hasOwn(LFS_FILTER, key) ? LFS_FILTER[key] : undefined;
			return expected === undefined ? undefined : (value) => value === expected;
		}
		default:
			return undefined;
	}
}

/**
 * Whether the caller read every config.worktree (`configWorktrees` undefined when it did not) and each key in them is
 * one the list allows under `ctx`. A file that does not parse fails, and so does a config.worktree that itself turns
 * on `extensions.worktreeConfig`.
 */
function worktreeConfigsAllowed(configWorktrees: readonly string[] | undefined, ctx: RuleContext): boolean {
	if (configWorktrees === undefined) return false;
	const inner: RuleContext = { ...ctx, worktreeConfigsAllowed: () => false };
	for (const text of configWorktrees) {
		let entries: GitConfigEntry[];
		try {
			entries = parseGitConfig(text);
		} catch {
			return false;
		}
		for (const entry of entries) {
			const rule = ruleFor(entry);
			if (rule === undefined || !rule(entry.value, inner)) return false;
		}
	}
	return true;
}

/**
 * The checks on a changed key that hold whatever its new values are, so removing every value cannot skip them:
 * `core.worktree` may never lose its values, and `extensions.worktreeConfig` changes only when every config.worktree
 * passes.
 */
function keyChangeAllowed(entry: GitConfigEntry, nowValues: readonly (string | null)[], ctx: RuleContext): boolean {
	if (entry.subsection !== undefined) return true;
	if (entry.section === "core" && entry.key === "worktree") return nowValues.length > 0;
	if (entry.section === "extensions" && entry.key === "worktreeconfig") return ctx.worktreeConfigsAllowed();
	return true;
}

/** Whether an entry is an include directive: `include.path` or `includeIf.<condition>.path`. */
export const isIncludeDirective = (entry: Pick<GitConfigEntry, "section" | "key">): boolean =>
	(entry.section === "include" || entry.section === "includeif") && entry.key === "path";

/** The values of one key in file order, each with its segment: the number of include directives before it. */
interface KeyValues {
	entry: GitConfigEntry;
	values: (string | null)[];
	segments: number[];
}

/** An include directive: its canonical name and its value, null when written without `=`. */
interface IncludeDirective {
	name: string;
	value: string | null;
}

interface ConfigIndex {
	byName: Map<string, KeyValues>;
	/** The include directives in file order. */
	includes: IncludeDirective[];
}

/** The values of each key in order of first appearance, and the include directives, in one pass. */
function indexConfig(entries: readonly GitConfigEntry[]): ConfigIndex {
	const byName = new Map<string, KeyValues>();
	const includes: IncludeDirective[] = [];
	for (const entry of entries) {
		const known = byName.get(entry.name);
		if (known) {
			known.values.push(entry.value);
			known.segments.push(includes.length);
		} else byName.set(entry.name, { entry, values: [entry.value], segments: [includes.length] });
		if (isIncludeDirective(entry)) includes.push({ name: entry.name, value: entry.value });
	}
	return { byName, includes };
}

const sameList = <T>(a: readonly T[], b: readonly T[]): boolean =>
	a.length === b.length && a.every((value, i) => value === b[i]);

const sameIncludes = (a: readonly IncludeDirective[], b: readonly IncludeDirective[]): boolean =>
	a.length === b.length && a.every((include, i) => include.name === b[i]?.name && include.value === b[i]?.value);

/** The values of a key grouped by segment. */
function bySegment(key: KeyValues | undefined): Map<number, (string | null)[]> {
	const out = new Map<number, (string | null)[]>();
	if (key === undefined) return out;
	key.values.forEach((value, i) => {
		const segment = key.segments[i] as number;
		const list = out.get(segment);
		if (list) list.push(value);
		else out.set(segment, [value]);
	});
	return out;
}

/**
 * Whether a changed key keeps include precedence: its values before the last include unchanged segment by segment,
 * and a last segment that held values still holding some, so no included file gains the last word.
 */
function keepsIncludePrecedence(old: KeyValues | undefined, now: KeyValues | undefined, includeCount: number): boolean {
	if (includeCount === 0) return true;
	const before = bySegment(old);
	const after = bySegment(now);
	for (const segment of new Set([...before.keys(), ...after.keys()])) {
		if (segment === includeCount) continue;
		if (!sameList(before.get(segment) ?? [], after.get(segment) ?? [])) return false;
	}
	return !before.has(includeCount) || after.has(includeCount);
}

/**
 * The remotes with a valid name a config gives a non-empty URL. A remote section without one, or with only a URL
 * written without `=` or left empty, is not a remote the allowlist knows.
 */
const remotesWithUrl = (entries: readonly GitConfigEntry[]): Set<string> =>
	new Set(
		entries.flatMap((entry) =>
			entry.section === "remote" &&
			entry.subsection !== undefined &&
			entry.key === "url" &&
			entry.value !== null &&
			entry.value.length > 0 &&
			isValidRemoteName(entry.subsection)
				? [entry.subsection]
				: [],
		),
	);

const isUrlRewrite = (entry: GitConfigEntry): boolean =>
	entry.section === "url" && (entry.key === "insteadof" || entry.key === "pushinsteadof");

/**
 * Checks a config a command changed (`previous` set) or a new repository's config (`previous` undefined) against the
 * allowlist. Throws GitConfigSyntaxError when either file does not parse, so the caller reverts the whole file.
 */
export function checkGitConfig(input: GitConfigCheckInput): GitConfigCheck {
	const isNew = input.previous === undefined;
	const before = input.previous === undefined ? [] : parseGitConfig(input.previous);
	const after = parseGitConfig(input.next);
	const previousRemotes = remotesWithUrl(before);
	let worktreeConfigsVerdict: boolean | undefined;
	const ctx: RuleContext = {
		isNew,
		submoduleClone: isNew && input.submoduleClone === true,
		remotes: isNew ? remotesWithUrl(after) : previousRemotes,
		worktreeConfigsAllowed: () => {
			worktreeConfigsVerdict ??= worktreeConfigsAllowed(input.configWorktrees, ctx);
			return worktreeConfigsVerdict;
		},
		expectedWorktree: input.expectedWorktree,
	};
	const beforeIndex = indexConfig(before);
	const afterIndex = indexConfig(after);
	const includesUnchanged = sameIncludes(beforeIndex.includes, afterIndex.includes);
	const includeCount = Math.max(beforeIndex.includes.length, afterIndex.includes.length);
	const disallowed = new Set<string>();
	let remoteChanged = false;

	const names = [
		...afterIndex.byName.keys(),
		...[...beforeIndex.byName.keys()].filter((name) => !afterIndex.byName.has(name)),
	];
	for (const name of names) {
		const old = beforeIndex.byName.get(name);
		const now = afterIndex.byName.get(name);
		const oldValues = old?.values ?? [];
		const nowValues = now?.values ?? [];
		const changed = !sameList(oldValues, nowValues) || !sameList(old?.segments ?? [], now?.segments ?? []);
		if (!changed) continue;
		const entry = (now ?? old)?.entry as GitConfigEntry;
		if (!includesUnchanged || !keepsIncludePrecedence(old, now, includeCount)) disallowed.add(name);

		const remote = entry.section === "remote" && entry.subsection !== undefined ? entry.subsection : undefined;
		if (!isNew && remote !== undefined && !previousRemotes.has(remote)) {
			remoteChanged = true;
			disallowed.add(name);
			continue;
		}
		if (!isNew && remote !== undefined && (entry.key === "url" || entry.key === "pushurl")) {
			remoteChanged = true;
			disallowed.add(name);
			continue;
		}
		if (!isNew && isUrlRewrite(entry)) remoteChanged = true;
		if (entry.section === "submodule" && entry.subsection !== undefined && entry.key === "url") {
			const expected = input.expectedSubmoduleUrls?.get(entry.subsection);
			const newlyAdded =
				oldValues.length === 0 &&
				nowValues.length === 1 &&
				nowValues[0] === expected &&
				isSafeTransportUrl(expected ?? null);
			if (!newlyAdded) {
				if (!isNew) remoteChanged = true;
				disallowed.add(name);
			}
			continue;
		}
		const rule = ruleFor(entry);
		if (rule === undefined || !keyChangeAllowed(entry, nowValues, ctx) || nowValues.some((value) => !rule(value, ctx)))
			disallowed.add(name);
	}
	const disallowedKeys = [...disallowed];
	return { allowed: disallowedKeys.length === 0 && !remoteChanged, disallowedKeys, remoteChanged };
}
