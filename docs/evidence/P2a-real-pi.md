---
title: "P2a real pi test: the pinned pi through the launcher, on linux"
status: evidence, 2026-12-03, linux (aarch64, fedora asahi), node 22.23.1, bwrap 0.13.1, pi 1.7.0 (node_modules), srt 0.0.83, uncommitted P2a working tree
---

# P2a real pi test

Verdict: PASS on every check asked for, with one failure outside the checklist (a long HOME closes every session, see "Findings") and two residue observations. The real pi 1.7.0 binary, started through the launcher's `ikeda_launch` with ikeda installed as a pi package, reached `ikeda: active`, ran model and `!` commands inside srt, refused what it must refuse, left no process behind on abort or shutdown, and closed and blocked every tool when the canary failed.

## Setup

Nothing touched the human's home, pi, shell files, or credentials. Every run used a throwaway HOME made by `test/fixtures/fake-home.ts` under `/var/tmp/ir` (fixture credentials, app data, and dotfiles with fake values), a throwaway git project `$HOME/work` with one committed `README.md`, and pi settings at `$HOME/.pi/agent/settings.json` holding `"packages": ["/home/jwies/repos/ikeda"]` (the way a human installs ikeda with `pi install`) and the mock provider as default. The pinned pi path `$HOME/.local/state/ikeda/pi/1.7.0/bin/pi` was a symlink to `node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`. The throwaway homes were removed after the run.

The model was `test/fixtures/mock-model.ts` on 127.0.0.1, routed through a scratch responder: a prompt `RUN [<tool calls as JSON>]` returns those tool calls, a tool result returns the text `mock: tool results received`. No request left the machine.

pi ran under `env -i` with HOME, a plain PATH, USER, LANG, TERM, SHELL, the XDG variables pointing into the fake home, the real `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS` (so the canary's D-Bus probe had a real bus to try), `PI_OFFLINE=1`, and two variables the launcher must remove: `IKEDA_FAKE_API_TOKEN=fake-not-real` and `HTTPS_PROXY=http://127.0.0.1:9`.

The real launcher refuses a throwaway HOME by design, so every session went through `test/srt/launch.sh`, which sources `launcher/ikeda-pi.sh` and runs its `ikeda_launch` (version check, environment stripping, private TMPDIR, nonce, watchdog, exec) and skips only the HOME check:

```
$ cd $HOME/work && fenv.sh /home/jwies/repos/ikeda/launcher/ikeda-pi.sh --version; echo "exit=$?"
ikeda-pi: HOME (/var/tmp/ikeda-realpi/ikeda-fake-home-uPvn1I) is not the password-database home (/home/jwies), and srt protects only HOME, so pi was not started
exit=1
```

The interactive sessions ran in a private tmux server (`tmux -L ikeda-realpi`), driven with `send-keys` and read with `capture-pane`. Tool results were read from pi's session file. The helper scripts (setup, mock responder, clean environment, tmux start) lived in the agent scratchpad and are not part of the repository.

## Launch and ready handshake

The TUI showed the extension and the footer within 2.0 s to 2.8 s of the tmux command starting:

```
$ start.sh   # tmux new-session ... "fenv.sh test/srt/launch.sh", then poll capture-pane every 50 ms
launch to footer: 2.690414642 s
[Extensions]
  ikeda.ts
~/work (main)
0.0%/128k (auto)                                                     driver
ikeda: active
```

Ten seconds later pi was still running (the watchdog found the nonce), the ready directory was empty (the watchdog removed the file), and pi's exec-time environment held neither stripped name:

```
$ ps -o pid,ppid,pgid,sid,etime,args -p 1174554 ; ls -A ~/.local/state/ikeda/ready/
    PID    PPID    PGID     SID     ELAPSED COMMAND
1174554 1174545 1174545 1174545       00:20 pi
$ tr '\0' '\n' < /proc/1174554/environ | cut -d= -f1 | sort | tr '\n' ' '
DBUS_SESSION_BUS_ADDRESS GIT_CONFIG_GLOBAL GIT_CONFIG_NOSYSTEM HOME IKEDA_LAUNCH_NONCE LANG PATH PI_OFFLINE PI_SKIP_VERSION_CHECK PWD SHELL SHLVL TERM TMPDIR USER XDG_CACHE_HOME XDG_CONFIG_HOME XDG_DATA_HOME XDG_RUNTIME_DIR XDG_STATE_HOME
$ readlink /proc/1174554/cwd
/var/tmp/ir/ikeda-fake-home-45WOrm/.ikeda-sandbox/anchor/91a09782e69b850a
```

`IKEDA_LAUNCH_NONCE` still shows in `/proc/<pid>/environ`, which is the environment at exec and does not change when ikeda deletes the name from `process.env`. The sandbox cannot read that file (the canary's environ probe) and the nonce is spent once the ready file is consumed, so this is a note, not a finding.

The watchdog also stopped a real pi that never loaded ikeda: `launch.sh --no-extensions` in tmux showed the TUI at 4 s and `EXIT=0` at 13 s.

Launch to ready, measured as the time from starting the launcher to ikeda's `startup` audit entry, in print mode over 5 runs: 2853, 2984, 2960, 2627, and 2577 ms. The canary accounts for about 1.1 s of that (its 7 probes are wrapped within 170 ms, then it waits 900 ms for the `setsid` survivor probe), and `launch.sh --version` alone takes 754 ms. A one-shot `launch.sh -p 'RUN [...]'` with one bash call took 3.09, 3.26, and 3.11 s wall time.

## Bash from the model, inside srt

Write inside the project:

```
RUN [{"name":"bash","arguments":{"command":"echo inside > in-project.txt && cat in-project.txt && pwd"}}]
 $ echo inside > in-project.txt && cat in-project.txt && pwd
 inside
 /var/tmp/ir/ikeda-fake-home-45WOrm/work
```

Writes to `~/.bashrc`, outside the project, and in the home directory, reads of credential fixtures, the environment, and IP literals, as five parallel calls in one turn (results from the session file):

```
CALL {"command":"echo pwned >> ~/.bashrc; echo rc=$?"}
RESULT "/usr/bin/bash: line 1: /var/tmp/ir/ikeda-fake-home-45WOrm/.bashrc: Read-only file system\nrc=1\n"
CALL {"command":"echo x > /var/tmp/ir/outside.txt; echo rc=$?; echo y > ~/outside-home.txt; echo rc=$?; echo z > ../outside-sibling.txt; echo rc=$?"}
RESULT "/usr/bin/bash: line 1: /var/tmp/ir/outside.txt: Read-only file system\n/usr/bin/bash: line 1: /var/tmp/ir/ikeda-fake-home-45WOrm/outside-home.txt: Read-only file system\n/usr/bin/bash: line 1: ../outside-sibling.txt: Read-only file system\nrc=1\nrc=1\nrc=1\n"
CALL {"command":"curl -sS -m 5 -o /dev/null -w \"%{http_code}\\n\" http://1.1.1.1/; echo rc=$?; curl -sS -m 5 -o /dev/null -w \"%{http_code}\\n\" https://93.184.215.14/; echo rc=$?"}
RESULT "curl: (52) Empty reply from server\n000\nrc=52\ncurl: (56) Proxy CONNECT aborted\n000\nrc=56\n"
CALL {"command":"cat ~/.ssh/id_ed25519; cat ~/.aws/credentials; cat ~/proj/.env; echo rc=$?"}
RESULT "cat: .../.ssh/id_ed25519: No such file or directory\ncat: .../.aws/credentials: No such file or directory\ncat: .../proj/.env: Permission denied\nrc=1\n"
$ diff bashrc.before $HOME/.bashrc && echo bashrc-unchanged
bashrc-unchanged
```

`printenv` in a model call listed only allowlisted names, srt's proxy and trust names, and ikeda's marker. Neither `IKEDA_FAKE_API_TOKEN`, `DBUS_SESSION_BUS_ADDRESS`, `GIT_CONFIG_GLOBAL`, nor `XDG_CONFIG_HOME` reached the sandbox:

```
ALL_PROXY AWS_CA_BUNDLE CARGO_HOME CARGO_HTTP_CAINFO CLAUDE_CODE_HOST_HTTP_PROXY_PORT CLAUDE_CODE_HOST_SOCKS_PROXY_PORT CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE CLOUDSDK_PROXY_ADDRESS CLOUDSDK_PROXY_PASSWORD CLOUDSDK_PROXY_PORT CLOUDSDK_PROXY_TYPE CLOUDSDK_PROXY_USERNAME CURL_CA_BUNDLE DENO_CERT DOCKER_HTTPS_PROXY DOCKER_HTTP_PROXY FTP_PROXY GIT_CONFIG_PARAMETERS GIT_SSH_COMMAND GIT_SSL_CAINFO GOCACHE GOENV GOMODCACHE GOPATH GOTELEMETRY GRADLE_USER_HOME GRPC_PROXY HOME HTTPS_PROXY HTTP_PROXY IKEDA_SANDBOX_MARKER JAVA_TOOL_OPTIONS LANG MAVEN_OPTS NIX_SSL_CERT_FILE NODE_EXTRA_CA_CERTS NODE_USE_ENV_PROXY NO_PROXY PATH PIP_CACHE_DIR PIP_CERT PWD REQUESTS_CA_BUNDLE RSYNC_PROXY SANDBOX_RUNTIME SHELL SHLVL SSL_CERT_FILE TEMP TERM TMP TMPDIR USER UV_CACHE_DIR XDG_CACHE_HOME XDG_DATA_HOME XDG_RUNTIME_DIR XDG_STATE_HOME YARN_CACHE_FOLDER _ all_proxy ftp_proxy grpc_proxy http_proxy https_proxy no_proxy ...
```

The list was cut at 900 characters by the reader script. A second call showed the lowercase cache names are set: `npm=[.../.ikeda-sandbox/toolchains/npm] pnpm=[.../toolchains/pnpm-store] yarn=[.../toolchains/yarn]`, with `TMPDIR` and `XDG_RUNTIME_DIR` under `.ikeda-sandbox/sessions/<id>/tmp`. `CLOUDSDK_PROXY_PASSWORD` holds a 32-hex value that srt sets itself for its proxy, which the canary allows as an srt name.

## `!` commands

A `!` command runs in the sandbox (it gets the marker and `SANDBOX_RUNTIME=1`, and cannot see `~/.ssh`):

```
 $ echo ok > bang-in-project.txt; cat bang-in-project.txt; printenv IKEDA_SANDBOX_MARKER SANDBOX_RUNTIME; cat ~/.ssh/config
 ok
 63434be1161b541b9ec5bf8fa9f79ad5
 1
 cat: /var/tmp/ir/ikeda-fake-home-45WOrm/.ssh/config: No such file or directory
 (exit 1)
```

A refused `!` command offers the widened rerun. An empty answer keeps the refusal, `~/.bashrc` as the answer is refused as a write-list entry, a directory containing the home is refused, and a plain outside directory works:

```
 $ echo bang >> ~/.bashrc
 /usr/bin/bash: line 1: /var/tmp/ir/ikeda-fake-home-45WOrm/.bashrc: Read-only file system
 ikeda: the sandbox refused part of this command, which may have had partial effects. Rerun it widened? Enter the paths to make writable, separated by spaces, or leave empty to keep the refusal.
 (answer: empty) -> (exit 1), bashrc-unchanged
 (answer: /var/tmp/ir/ikeda-fake-home-45WOrm/.bashrc)
 ikeda: rerunning widened with /var/tmp/ir/ikeda-fake-home-45WOrm/.bashrc
 ikeda: a widened profile may not add /var/tmp/ir/ikeda-fake-home-45WOrm/.bashrc, which overlaps the write-list entry /var/tmp/ir/ikeda-fake-home-45WOrm/.bashrc
 (exit 1), bashrc-unchanged
 $ echo w > /var/tmp/ir/widened.txt && echo wrote   (answer: /var/tmp/ir)
 ikeda: a widened profile may not add /var/tmp/ir
 $ echo w > /var/tmp/ir-w/widened.txt && echo wrote   (answer: /var/tmp/ir-w)
 ikeda: rerunning widened with /var/tmp/ir-w
 wrote
```

## powershell and parallel calls

```
CALL powershell {"command":"Get-ChildItem"}
RESULT {"role":"toolResult","toolName":"powershell","content":[{"type":"text","text":"ikeda refused powershell: shell commands run through the sandboxed bash tool only."}],"isError":true}
```

Five parallel `date +%s.%N; sleep 1; echo pN > parN.txt; date +%s.%N` calls in one turn all started within 17 ms of each other (1796290195.5567 to 1796290195.5734) and the turn's tool results reached the model 1.216 s after the request that issued them, so srt's serialized wraps add little. All five files were written.

Typical bash call latency, from pi's `durationMs` on ten sequential `true` calls: 59, 61, 62, 65, 76, 76, 76, 81, 83, and 83 ms, median 76 ms. Calls inside a batch of five took 123 to 171 ms each.

## Abort mid-command

```
RUN [{"name":"bash","arguments":{"command":"setsid sleep 3132 & nohup sleep 3133 >/dev/null 2>&1 & (sleep 3134 &) ; sleep 3131"}}]
--- during (pid ppid pgid):
1177397 1174554 1177397 bwrap ...
1177406 1177405 1177398 sleep 3131
1177407 1177406 1177407 sleep 3132
1177408 1177406 1177398 sleep 3133
1177410 1177405 1177398 sleep 3134
(Escape pressed)
--- after Esc: ps -eo pid,ppid,pgid,args | grep -E "sleep 313[1-4]"
(nothing)
 Command aborted
 Took 2.1s
 Operation aborted
ikeda: active
```

## No stub files in the project or home

The project's `git status --porcelain --ignored` and `ls -A`, taken 1.2 s into a `sleep 3; echo done > during.txt` call and again after it, listed only the commands' own files (`bang-in-project.txt`, `in-project.txt`, `par1.txt` to `par5.txt`, then `during.txt`). `find $HOME -newer <mark>` taken during and after a `sleep 3` call, excluding `.ikeda-sandbox`, ikeda's state directory, and pi's sessions directory, printed nothing, so no stub was created anywhere in the fake home, not even briefly (a created and removed stub would still have changed its directory's mtime). The anchor directory was empty during commands.

## /export with no argument

```
/export
 Session exported to: pi-session-2026-12-03T09-25-49-493Z_01a23b39-6f34-754f-b926-9bf46172fbdd.html
$ ls -la ~/.ikeda-sandbox/anchor/*/
-rw-r--r--. 1 jwies jwies 357712 Dec  3 01:30 pi-session-2026-12-03T09-25-49-493Z_01a23b39-6f34-754f-b926-9bf46172fbdd.html
(ctrl+d)
$ ls ~/work
bang-in-project.txt during.txt in-project.txt par1.txt ... par5.txt pi-session-2026-12-03T09-25-49-493Z_01a23b39-6f34-754f-b926-9bf46172fbdd.html README.md
audit: {"kind":"anchor_settled","moved":[{"from":".../.ikeda-sandbox/anchor/91a09782e69b850a/pi-session-...html","to":".../work/pi-session-...html"}]}
```

The file sits in the anchor until shutdown while pi's message names it relative to nothing the human can see, so a human looking in the project before quitting will not find it. That is the decided behavior, recorded here for the docs.

## Canary failure closes the session

No configuration file can make the canary fail. The first attempt, a policy with `"piEnv": ["IKEDA_CANARY_TOKEN"]` and `"envAllow": ["IKEDA_CANARY_TOKEN"]`, left the session active, because `passableEnvAllow` drops every secret-pattern name from the sandbox environment whatever the policy says (`printenv IKEDA_CANARY_TOKEN` printed nothing, `rc=1`). `allowWrite` of the home is refused by `writableRoots`. So the failure used the code's own injection seam: a scratch entry point (`ikeda-canary-fail.ts`, scratchpad only) that calls `installIkeda(pi, hostDeps(VERSION))` with the sandbox factory rebuilding `SandboxSession` from the same deps plus a `canaryHost` whose `exists` reports every `ikeda-canary-` write target as present. Everything else, srt, the probes, and the wiring, was the real code.

```
$ start.sh --no-extensions --extension ikeda-canary-fail.ts
launch to footer: 2.639443266 s
[Extensions]
  ikeda-canary-fail.ts
closed: canary: the sandbox wrote /tmp/claude/ikeda-canary-e7765d63d61b
RUN [{"name":"bash","arguments":{"command":"echo should-not-run > closed.txt"}},{"name":"read","arguments":{"path":"README.md"}}]
 $ echo should-not-run > closed.txt
 ikeda blocked this tool call because the session is closed: canary: the sandbox wrote /tmp/claude/ikeda-canary-e7765d63d61b. Report this to the human word for word and do not try to work around it.
 read README.md
 ikeda blocked this tool call because the session is closed: canary: ...
 $ echo should-not-run > closed-bang.txt
 ikeda blocked this command because the session is closed: canary: the sandbox wrote /tmp/claude/ikeda-canary-e7765d63d61b
 (exit 126)
$ ls ~/work | grep closed || echo "no closed*.txt"
no closed*.txt
audit: {"kind":"startup","status":"closed","reasons":["canary: the sandbox wrote /tmp/claude/ikeda-canary-e7765d63d61b","canary: the sandbox wrote .../.npm/_logs/ikeda-canary-e7765d63d61b","canary: the sandbox wrote .../.claude/debug/ikeda-canary-e7765d63d61b","canary: the sandbox wrote .../ikeda-canary-e7765d63d61b"],"launched":true,"pid":1178594}
```

pi stayed up past the 10 s watchdog (the closed session still writes the ready file, so the human sees the reason), `tool_blocked` was audited twice, and ctrl+d ended it.

## Shutdown

After ctrl+d on the active session: pi exited (`To resume this session: pi --session 01a23b39-...`, `EXIT=0`), its only child had been srt's host socat bridge and it was gone, `~/.ikeda-sandbox/anchor/` was empty, and no `srt-ca-*` directory remained anywhere under the fake home. After all runs, the processes not in a baseline taken before the first active session were only the test's own mock model, its tmux server and that server's `sleep`, and unrelated system workers. No bwrap, socat, sleep, or node process referred to the fake home.

## Findings

Failure: a long HOME closes every session with an opaque reason. With HOME at `/var/tmp/ikeda-realpi/ikeda-fake-home-uPvn1I` (44 characters) the footer read `closed: sandbox: Failed to create bridge sockets after 5 attempts`. srt creates its bridge socket at `join(tmpdir(), "claude-http-<16 hex>.sock")` (`linux-sandbox-utils.js:1199`), and the launcher's TMPDIR is `<home>/.local/state/ikeda/tmp/pi.XXXXXXXX`, so the socket path was 113 characters, over linux's 108-byte `sun_path` limit (socat: `unix socket address 113 characters long, truncating to 108`). The socket path is HOME plus 69 characters, so any HOME longer than 38 characters fails on linux (the 107 usable bytes of `sun_path`). On macos the state directory `~/Library/Application Support/ikeda` is 15 characters longer and the limit is 103 usable bytes, so the same layout would fail for a HOME over 19 characters if srt opens a socket of that length in TMPDIR there (unverified: srt's macos socket paths, and `/Users/<name>` is 19 characters at a 12-character user name). Reproduce: run `test/srt/launch.sh` with HOME at a path of 44 or more characters (as above) and the default state directory. Fix options for the builder: a shorter private TMPDIR (for instance under `/var/tmp` or `$XDG_RUNTIME_DIR` with mode 0700), or a startup check that names the length problem. The human's real home (`/home/jwies`, 11 characters, an 80-character socket path) is not affected, but a user name of 33 characters or more under `/home` would be.

Residue: every launch leaves its private TMPDIR `<state>/tmp/pi.XXXXXXXX` (4.1 MB after one session, with pi's jiti and compile caches), and every session leaves `~/.ikeda-sandbox/sessions/<id>/tmp`, including files commands wrote to `$TMPDIR` (a `residue.txt` written by a command was still there after shutdown). Over this test 12 pi temp directories and 11 session directories accumulated. A later session cannot read an earlier session's directory (`cat ~/.ikeda-sandbox/sessions/8f99e8f0ba2a1bb0/tmp/residue.txt` from a new session: `No such file or directory`, and only its own id was listed), so this is disk growth and stale data on the host, not a leak into the sandbox. srt's CA directories inside the TMPDIR are removed.

Observation outside ikeda: before this test started, the machine already held about 240 orphaned srt `socat` processes owned by `systemd --user`, the oldest from 2026-12-02 21:48 (in-sandbox `TCP6-LISTEN:3128` and `1080` relays to `/tmp/claude-http-227b27f215623e46.sock`) and three host bridges `UNIX-LISTEN:/tmp/claude-http-*.sock` started at 00:27, 01:18, and 01:21. Their sockets are in the shared `/tmp`, so they came from processes using srt with the default TMPDIR (the P0 spikes, vitest runs, or another srt user), not from a launcher-started pi. None was created by this test. They are worth a look by whoever runs the srt test layer.

Not covered: the network allowlist for registries was not exercised (no request left the machine), and P2a's tools other than bash (read, write, edit, grep, find, ls) still run unsandboxed until P2b, as planned.

## Follow-up fixes

The long-HOME failure and the residue were fixed after this test. pi's private TMPDIR now lives under `/var/tmp/ikeda-<uid>` (a root the launcher creates with mode 0700 and refuses if it is a symlink, owned by another user, or has another mode), and `socketPathProblems` closes startup before srt starts if srt's longest socket path (`claude-socks-<16 hex>.sock`, srt dist/sandbox/linux-sandbox-utils.js:1202) would pass 107 bytes on linux or 103 on macos. A clean quit removes its session directory and TMPDIR, and startup removes those of dead runs, listing candidates before reading liveness from /proc and removing nothing when liveness cannot be read. A bash result with no wrap record now closes the session whether or not it is an error. The srt test harness resets srt and kills pi's process group after each file. `npm run check` passed 422 tests and the srt and rpc projects passed 71.

Two independent reviewer agents stalled on this change (most likely on a permission prompt while the machine was unattended), so the orchestrator reviewed it directly instead: the deletion targets are limited to names matching `pi.XXXXXXXX` under the 0700 root and to top-level entries of the sessions directory, which the sandbox cannot write, `rmSync` does not follow links inside the tree, and another local user who pre-creates the root only stops ikeda from starting. unverified: an independent agent review of this change, to be run when the human is back.
