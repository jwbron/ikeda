# G-0.12 spike: cache and state redirection (linux half)

Throwaway spike for gate G-0.12 in `docs/plan.md` (P0b). The evidence write-up, with verdicts and plan impact, is `docs/evidence/G-0.12.md`. This README says what the spike asks, how it runs, and what each file is.

## Question

With the environment in `docs/plan.md` P2a "Environment", do `npm install`, `pnpm install`, `pip install` (into a venv in the fixture), and `uv sync` in small fixture repositories write only to the fixture repository, `${sessionTmp}`, `${userCache}`, `${userState}`, `/dev`, and `/proc`? `go build` and `cargo build` are in the gate too, but go and cargo are not installed on this host, so they are not run.

## Reproduce

From the repository root, on linux with bwrap, socat, rg, strace, node, npm, pnpm, python3, and uv on `PATH`, and the spikes installed (`npm ci` in `spikes/`):

```sh
node spikes/g-0.12-caches/run.mjs > spikes/g-0.12-caches/run-output.txt 2>&1
```

A run takes about 40 s and reaches only registry.npmjs.org, pypi.org, and files.pythonhosted.org. `node run.mjs <mode ...> <fixture ...>` runs a subset (modes `baseline`, `srt`, `srt-extra`, fixtures `npm`, `pnpm`, `pip`, `uv`).

## How it works

Everything is created under `.work/` (ignored by git), one directory per mode, each with fresh caches and fresh fixtures:

- `.work/<mode>/ikeda-sandbox/` stands in for `~/.ikeda-sandbox`: `sessions/s1/tmp` (`${sessionTmp}`, mode 0700), `toolchains` (`${userCache}`), `state` (`${userState}`).
- `.work/<mode>/fixtures/{npm,pnpm,pip,uv}`: each a `git init` repository holding one manifest (two small npm packages, `six==1.17.0` for python).
- `.work/<mode>/conf/npmrc` and `pip.conf`: empty files that `npm_config_userconfig` and `PIP_CONFIG_FILE` point at, so the human's npm and pip configuration never loads.

The environment is built by `p2aEnv` in `../g-0.11-tls/lib.mjs`: exactly the P2a names (`PATH`, `HOME`, `USER`, `LANG`, `LC_*`, `TERM`, `SHELL`, `TZ`, `EDITOR`, `PAGER`, `TMPDIR`, `TMP`, `TEMP`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `npm_config_cache`, `PNPM_STORE_DIR`, `YARN_CACHE_FOLDER`, `GOMODCACHE`, `GOCACHE`, `CARGO_HOME`, `PIP_CACHE_DIR`, `UV_CACHE_DIR`, `GRADLE_USER_HOME`, `MAVEN_OPTS`), plus `npm_config_userconfig`, `PIP_CONFIG_FILE`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_TERMINAL_PROMPT=0`, and `NODE_USE_ENV_PROXY=1`. Commands are spawned with stdin ignored, as pi's bash tool does, because bash sources `~/.bashrc` when its stdin is a socket.

Three modes:

- `baseline`: on the host, no srt, `HOME` set to an empty `.work/baseline/home`, so a write the variables miss lands in the fake home (and is listed) rather than in the human's home.
- `srt`: inside srt 0.0.83 (`SandboxManager` from the library, the session in `../g-0.11-tls/lib.mjs`: TLS termination on, an ask callback and request decider allowing only the public registries and github.com), real `HOME`, `allowWrite` = the four fixtures, `${sessionTmp}`, `${userCache}`, `${userState}`, and the trace directory. `CLAUDE_CODE_TMPDIR` is set to `${sessionTmp}` in the host process.
- `srt-extra`: `srt` plus the variables this gate proposes for P2a (`pnpm_config_store_dir`, `XDG_RUNTIME_DIR`).

Each command runs as `strace -f -y -qq -e trace=%file,chdir,fchdir,clone,clone3,fork,vfork -o <trace> /bin/sh -c '<command>'` (inside the wrap for the srt modes). `analyze.mjs` reads the trace, resolves every path (relative paths through `-y` fd decoding and per-process cwd tracking), keeps the calls that write or create (`open*` with a write, create, truncate, append, or tmpfile flag, `creat`, `mkdir*`, `rename*`, `link*`, `symlink*`, `unlink*`, `rmdir`, `truncate`, `chmod`/`chown` families, `utime*`, `mknod*`, `*xattr`), and lists every one outside the allowed set, split into succeeded and failed.

The baseline removes `/tmp/pnpm-store-operation-locks-<uid>` after it runs if the run created it (pnpm 12 creates it there, see the evidence).

## Files

- `run.mjs`: the driver, prints one block per mode and fixture and writes `.work/summary-all.json`.
- `analyze.mjs`: the strace parser and the classifier.
- `run-output.txt`: the recorded run.
- `.gitignore`: ignores `.work/`.
