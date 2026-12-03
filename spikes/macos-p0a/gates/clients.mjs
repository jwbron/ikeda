// HTTPS clients fetched through srt's proxy with TLS termination on (G-0.1 and G-0.4).
// Every client runs with HOME set to an empty temp dir and its own config files switched off,
// so no user credential (.npmrc token, .netrc, git credential helper, pip index password,
// brew.env GitHub token) is read or sent.

const ok = (r) => r.code === 0 && !r.timedOut;

export const judges = {
	httpCode: (r) => (ok(r) && /^[23]\d\d$/.test(r.stdout.trim()) ? 'PASS' : 'FAIL'),
	exit0: (r) => (ok(r) ? 'PASS' : 'FAIL'),
	gitRef: (r) => (ok(r) && /\b[0-9a-f]{40}\b/.test(r.stdout) ? 'PASS' : 'FAIL'),
	nodeOk: (r) => (ok(r) && r.stdout.startsWith('OK') ? 'PASS' : 'FAIL'),
	npmVersion: (r) => (ok(r) && /^\d+\.\d+\.\d+/m.test(r.stdout) ? 'PASS' : 'FAIL'),
	uvSix: (r) => (ok(r) && /six==/.test(r.stdout) ? 'PASS' : 'FAIL'),
	brewJson: (r) => (ok(r) && r.stdout.trimStart().startsWith('{') ? 'PASS' : 'FAIL'),
};

const CURL_ARGS = `-q -sS -o /dev/null -w '%{http_code}' --max-time 30 https://github.com/`;
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };

/** The four clients G-0.1 requires to keep working under the keychain denies. */
export const coreClients = [
	{ id: 'curl', tool: 'curl', title: 'curl (Homebrew if installed) GET https://github.com/', cmd: `"$CURL" ${CURL_ARGS}`, judge: judges.httpCode },
	{
		id: 'node-fetch',
		tool: 'node',
		title: 'node fetch() with NODE_USE_ENV_PROXY=1',
		cmd: `"$NODE" "$K/helpers/node_net.mjs" fetch https://registry.npmjs.org/-/ping`,
		env: { NODE_USE_ENV_PROXY: '1' },
		judge: judges.nodeOk,
	},
	{
		id: 'python',
		tool: 'python',
		title: 'python3 urllib with the default ssl context',
		cmd: `"$PY" "$K/helpers/py_fetch.py" default https://pypi.org/simple/six/`,
		judge: judges.exit0,
	},
	{
		id: 'git',
		tool: 'git',
		title: 'git ls-remote over HTTPS',
		cmd: `"$GIT" ls-remote https://github.com/octocat/Hello-World.git HEAD`,
		env: GIT_ENV,
		judge: judges.gitRef,
	},
];

/** The rest of the G-0.4 set. `must` marks the plan's must-pass clients. */
export const moreClients = [
	{
		id: 'curl-system',
		tool: 'curlSys',
		must: false,
		title: '/usr/bin/curl (system) GET https://github.com/',
		cmd: `"$CURL_SYS" ${CURL_ARGS}`,
		judge: judges.httpCode,
	},
	{
		id: 'node-fetch-plain',
		tool: 'node',
		must: false,
		title: 'node fetch() without NODE_USE_ENV_PROXY (srt does not set it on macos)',
		cmd: `"$NODE" "$K/helpers/node_net.mjs" fetch https://registry.npmjs.org/-/ping`,
		judge: judges.nodeOk,
	},
	{
		id: 'npm-view',
		tool: 'npm',
		must: true,
		title: 'npm view (empty npmrc, cache in the work dir)',
		cmd: `"$NPM" view left-pad version --cache "$W/npm-cache" --userconfig "$W/empty-npmrc-user" --globalconfig "$W/empty-npmrc-global" --no-update-notifier --fetch-retries=0 --loglevel=warn`,
		judge: judges.npmVersion,
	},
	{
		id: 'python-certifi',
		tool: 'python',
		must: false,
		failNote: 'unsupported under TLS termination (passes certifi.where() directly as cafile, so no trust variable reaches it)',
		title: 'python3 urllib with cafile=certifi.where(), recorded only',
		cmd: `"$PY" "$K/helpers/py_fetch.py" certifi https://pypi.org/simple/six/`,
		judge: (r) => (r.code === 3 ? 'SKIP' : judges.exit0(r)),
	},
	{
		id: 'python-requests',
		tool: 'python',
		must: true,
		title: 'python with certifi: requests (certifi by default, REQUESTS_CA_BUNDLE set to srt CA by srt), if installed',
		cmd: `"$PY" "$K/helpers/py_fetch.py" requests https://pypi.org/simple/six/`,
		judge: (r) => (r.code === 3 ? 'SKIP' : judges.exit0(r)),
	},
	{
		id: 'pip-download',
		tool: 'python',
		must: true,
		title: 'pip download --no-deps into the work dir',
		cmd: `"$PY" -m pip download --no-deps --no-cache-dir --disable-pip-version-check -d "$W/pipdl" six==1.16.0`,
		env: { PIP_CONFIG_FILE: '/dev/null' },
		timeoutMs: 120_000,
		judge: judges.exit0,
	},
	{
		id: 'uv',
		tool: 'uv',
		must: true,
		title: 'uv pip compile (resolves six against PyPI)',
		cmd: `printf 'six\\n' > "$W/req.in" && "$UV" pip compile --no-config --no-cache --no-python-downloads --quiet "$W/req.in"`,
		env: { UV_CACHE_DIR: '' },
		timeoutMs: 120_000,
		judge: judges.uvSix,
	},
	{
		id: 'brew',
		tool: 'brew',
		must: false,
		title: 'brew info --json=v2 hello with an empty HOMEBREW_CACHE (downloads the formula API)',
		cmd: `"$BREW" info --json=v2 --formula hello`,
		brew: 'plain',
		timeoutMs: 240_000,
		judge: judges.brewJson,
	},
	{
		id: 'brew-curlrc',
		tool: 'brew',
		must: false,
		title: 'brew info as above, with HOMEBREW_CURLRC pointing curl at srt trust bundle',
		cmd: `printf 'cacert = "%s"\\n' "$SSL_CERT_FILE" > "$W/brew-curlrc" && HOMEBREW_CURLRC="$W/brew-curlrc" "$BREW" info --json=v2 --formula hello`,
		brew: 'curlrc',
		timeoutMs: 240_000,
		judge: judges.brewJson,
	},
	{
		id: 'go',
		tool: 'go',
		must: false,
		title: 'go mod download (expected to fail under termination on macos, recorded only)',
		cmd: `"$GO" mod download -json golang.org/x/text@v0.14.0`,
		env: { GOTOOLCHAIN: 'local', GOFLAGS: '-modcacherw' },
		goEnv: true,
		timeoutMs: 180_000,
		judge: judges.exit0,
	},
];

/** Which curl binary ran, for the curl rows. */
export function curlNote(ctx) {
	const p = ctx.tools.curl ?? 'none';
	if (ctx.tools.curlIsBrew) return `ran Homebrew curl ${p}`;
	return `ran ${p}, NOT Homebrew curl (Homebrew curl is not installed, so the plan's Homebrew curl row is unproven)`;
}

/** Per-client environment that points caches into the work dir. */
export function clientEnv(ctx, c) {
	const env = { ...(c.env ?? {}) };
	if ('UV_CACHE_DIR' in env) env.UV_CACHE_DIR = `${ctx.work}/uv-cache`;
	if (c.brew) {
		Object.assign(env, {
			HOMEBREW_CACHE: `${ctx.work}/brew-cache-${c.brew}`,
			HOMEBREW_TEMP: `${ctx.work}/tmp`,
			HOMEBREW_LOGS: `${ctx.work}/brew-logs`,
			HOMEBREW_NO_AUTO_UPDATE: '1',
			HOMEBREW_NO_ANALYTICS: '1',
			HOMEBREW_NO_ENV_HINTS: '1',
		});
	}
	if (c.goEnv) {
		Object.assign(env, {
			GOPATH: `${ctx.work}/gopath`,
			GOMODCACHE: `${ctx.work}/gomod`,
			GOCACHE: `${ctx.work}/gocache`,
			GOENV: 'off',
		});
	}
	return env;
}
