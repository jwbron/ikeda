# G-0.11 spike: TLS clients through srt's terminating proxy (linux)

Throwaway spike for gate G-0.11 in `docs/plan.md` (P0b). The evidence write-up, with verdicts and plan impact, is `docs/evidence/G-0.11.md`. This README says what the spike asks, how it runs, and what each file is.

## Question

With srt 0.0.83's library API (`SandboxManager`) and TLS termination on (`network.tlsTerminate: {}`, an ephemeral CA), does each client in the must-pass set fetch through srt's proxy, and which of the variables srt sets in the sandbox (or which extra variable) does each client need? The must-pass set is curl, git, node, npm, pnpm, python with certifi, pip, uv, cargo, and go. cargo and go are not installed on this host, so they are not run.

## Reproduce

From the repository root, on linux with bwrap, socat, rg, curl, git, node, npm, pnpm, python3, pip, and uv on `PATH`, and the spikes installed (`npm ci` in `spikes/`):

```sh
node spikes/g-0.11-tls/run.mjs > spikes/g-0.11-tls/run-output.txt 2>&1
```

A full run takes about 25 minutes, almost all of it npm retrying a failed TLS handshake for 70 s in each variant where its trust variable is missing. `node run.mjs "<client>" ...` runs a subset (client names as in `run.mjs`). The run reaches only registry.npmjs.org, github.com, pypi.org, and files.pythonhosted.org.

## How it works

`lib.mjs` (shared with `../g-0.12-caches/`) builds the stand-in sandbox root under `.work/ikeda-sandbox/` (`sessions/s1/tmp` as `${sessionTmp}`, `toolchains` as `${userCache}`, `state` as `${userState}`), the P2a environment (exactly the names in `docs/plan.md` P2a "Environment", plus `npm_config_userconfig` and `PIP_CONFIG_FILE` pointing at empty files under `.work/conf/`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, and `NODE_USE_ENV_PROXY=1`), and one srt session:

- `network.tlsTerminate: {}`, `allowedDomains: []`, `deniedDomains: []`.
- An ask callback that allows registry.npmjs.org, pypi.org, files.pythonhosted.org, github.com, and codeload.github.com and denies (and records) every other host.
- A request decider (`network.filterRequest`) that records the method and URL of every terminated request and allows the same hosts. A request the decider saw is proof that it went through the proxy with termination on.
- `allowWrite` holding only `.work/`, and `denyRead` on `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config/gh`, `~/.netrc`, `~/.git-credentials`, `~/.npmrc`, `~/.yarnrc`, `~/.pypirc`, `~/.config/pip`, `~/.pip`, the cargo credential files, and `~/.docker/config.json`.
- `CLAUDE_CODE_TMPDIR` set to `${sessionTmp}` and the proxy variables removed from the host process before srt starts (G-0.7).

Commands are spawned with stdin ignored, as pi's bash tool does. With a socket on stdin (node's default `pipe`), this host's bash takes itself for an rshd child and sources `~/.bashrc`, which added host variables to the sandbox environment in a first run.

`run.mjs` first records the sandbox environment and the trust bundle, then runs every client once per variant. The variant is a shell prefix inside the wrapped command:

- `srt`: srt's variables as set.
- `none`: every variable in srt's `CA_TRUST_VARS` unset. The client must fail, or it reached the network some other way.
- `only:<VAR>`: every trust variable unset except `<VAR>`, set to srt's trust bundle.
- `proxy-upper` and `proxy-lower`: only `HTTP_PROXY`/`HTTPS_PROXY`, or only `http_proxy`/`https_proxy`, left set (`ALL_PROXY`, `GRPC_PROXY`, and the other case unset).
- `no-env-proxy`: `NODE_USE_ENV_PROXY` unset (node, npm, and pnpm only).

A run passes when the client exits 0 and the decider saw at least one terminated request. npm and pnpm get a fresh cache and store per run (npm answers from a stale cache with exit 0 when TLS fails), and the python downloads use `--no-cache-dir` and `--no-cache`.

Clients: curl, `git ls-remote`, `git clone --depth 1` (octocat/Hello-World into a `mktemp -d` under `${sessionTmp}`), node `fetch` and `https.get` (`clients/fetch.mjs`, `clients/https.mjs`), `npm view`, `pnpm install` of one package in a temp project, python `urllib`, `urllib` with `ssl.create_default_context(cafile=certifi.where())`, and `requests` (`clients/py.py`), the last two also from a venv under `${sessionTmp}` holding requests and certifi from PyPI, `pip download --no-deps`, and `uv pip install --no-deps --target`.

## Files

- `run.mjs`: the driver, prints one line per client and variant and writes `.work/results.json` and `.work/sandbox-env.txt`.
- `lib.mjs`: layout, environment, srt session, spawn helper, token redaction.
- `clients/`: the node and python clients.
- `run-output.txt`: the recorded run (proxy credentials redacted).
- `.gitignore`: ignores `.work/`.
