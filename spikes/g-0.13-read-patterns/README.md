# G-0.13 spike: read patterns, stubs, and a fake home (linux half)

Throwaway spike for gate G-0.13 in `docs/plan.md` (P0b). Verdicts and plan impact are in `docs/evidence/G-0.13.md`.

## Question

On linux, how long does `SandboxManager.wrapWithSandbox` take when `denyRead` carries the plan's ten home-directory patterns (`docs/plan.md` P2a "The read list") over the human's real home directory? Is a `.env` present at wrap time unreadable, and one created after the wrap readable? Does a `denyWrite` entry for an absent path at a repository root block the write, and is srt's stub gone from the host after `cleanupAfterCommand()`? With `HOME` set to a temp directory, do srt's tilde paths and patterns follow it? What does the fallback (an index of matching files built by ikeda, passed as concrete paths) cost?

## Reproduce

From the repository root, on linux with bwrap, socat, rg, and git on `PATH`, and the spikes installed (`npm ci` in `spikes/`):

```sh
cd spikes/g-0.13-read-patterns && (time node run.mjs) > run-output.txt 2>&1
cd spikes/g-0.13-read-patterns && node home-check.mjs > home-check-output.txt 2>&1
```

`run.mjs` takes about 12 minutes on the recorded host. `WRAPS` (default 30), `EXEMPT_WRAPS` (default 5), and `INDEX_RUNS` (default 10) set the sample counts.

## Method

`run.mjs` creates `~/ikeda-g013-<random>/` holding a fresh git repository (`repo/`, also the process working directory, since srt anchors its mandatory-deny `rg` scan at `process.cwd()`), `present/.env` and `present/id_rsa.example` written before any wrap, and an empty `late/`. It removes the whole directory at the end. Then, each with a fresh `SandboxManager.initialize`:

- 30 wraps of `true` with no `denyRead` (baseline), 30 with the ten deny patterns, and 5 with the ten patterns plus six `allowRead` globs for the exemption (`~/**/id_rsa*.example` and the like). Only `id_rsa*` and `id_ed25519*` can match an exempt name, and a broad `~/**/*.example` allow would re-expose files inside denied directories such as `~/.ssh`. Each sample is the wall time of one `wrapWithSandbox` call, followed by `cleanupAfterCommand()`.
- The fallback: 10 builds of ikeda's own index (one synchronous walk of the home directory, symlinks not followed, nothing pruned, the same names matched, exempt suffixes dropped), then 30 wraps with the index's matches as concrete `denyRead` paths. Only the match count is printed.
- The asymmetry: one wrap with the patterns, then `late/.env` is written on the host, then the command reads `present/.env`, `present/id_rsa.example`, `late/.env`, and a `.env` it creates itself inside the writable repository.
- The stub: `denyWrite` names `repo/.envrc` and `repo/.pi`, both absent. The command writes `.envrc`, makes `.pi/extensions`, and writes an ordinary file. The host checks each path before the wrap, after the wrap, after the command, and after `cleanupAfterCommand()`.

`home-check.mjs` re-runs itself with `HOME` set to a fresh directory under the system temp directory holding `.ssh/fixture_key`, `proj/.env`, `.npm/_logs`, and `.claude/debug`, and with a `.env` fixture in a temp directory under the real home. It prints `os.homedir()` and `os.userInfo().homedir` (getpwuid), wraps a command with `denyRead: ["~/.ssh", "~/**/.env"]`, and reports what the command could read and write.

Nothing reads, prints, or copies a matched file in the real home directory. Every path printed is a fixture this spike created.

## Files

`run.mjs` the timing, asymmetry, and stub spike. `home-check.mjs` the fake-home check. `run-output.txt` and `home-check-output.txt` the recorded output.

## Result

Recorded 2026-12-03 on Fedora asahi (linux 7.3.4, aarch64, 10 cores), node 22.23.1, srt 0.0.83, home directory of about 1.97 million entries. Another agent's G-0.11 spike ran on the same host during part of the run (load average about 2 on 10 cores).
