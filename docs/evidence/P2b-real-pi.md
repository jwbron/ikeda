---
title: "P2b real pi test: the six file tools through the launcher, on linux"
status: evidence, 2026-12-03, linux (aarch64, fedora asahi), node 22.23.1, bwrap 0.13.1, pi 1.7.0 (node_modules), srt from node_modules, commit 11e3209 (P2b)
---

# P2b real pi test

Verdict: every check asked for passed for the file tools, with two failures found around them. First, a secret file created between user turns is still readable to the first bash command of the next turn, because that wrap does not wait for the index rebuild the turn started (see "Secret file created mid-session"). Second, in print mode with a stdin pipe that never closes, the first SIGTERM leaves pi running, because srt's cleanup handler takes it (see "Findings"). The file tools themselves refused every secret, every write outside the project, and hid every denied name from grep and find, and their results matched pi's own tools byte for byte.

## Setup

The method is the one in `docs/evidence/P2a-real-pi.md`. Nothing touched the human's home, pi, shell files, or credentials, and no pi of the human's was running. A node script made `/var/tmp/ikeda-realpi-bvg9Cz` (mode 0700) and in it a throwaway HOME with `test/fixtures/fake-home.ts` (`ikeda-fake-home-PXvBZH`, fixture credentials with fake values), a git project `$HOME/work` with a committed `README.md`, `notes.txt`, `src/a.ts`, and a 5,000-line `big.txt`, pi settings holding `"packages": ["/home/jwies/repos/ikeda"]` with the mock provider as default, and the pinned pi path `$HOME/.local/state/ikeda/pi/1.7.0/bin/pi` linked to the repository's pi 1.7.0 `cli.js`.

Every session went through `test/srt/launch.sh` under `env -i` with HOME, a plain PATH, USER, LANG, TERM, SHELL, the XDG variables pointing into the fake home, the real `XDG_RUNTIME_DIR` and `DBUS_SESSION_BUS_ADDRESS`, `PI_OFFLINE=1`, the two names the launcher must strip (`IKEDA_FAKE_API_TOKEN=fake-not-real`, `HTTPS_PROXY=http://127.0.0.1:9`), and `IKEDA_TEST_TMP_ROOT=/var/tmp/ikeda-realpi-bvg9Cz/t`, so pi's private TMPDIR stayed out of the real `/var/tmp/ikeda-1000` (which does not exist on this machine and was not created).

The model was `test/fixtures/mock-model.ts` on 127.0.0.1 with a scratch responder: a prompt `RUN [<calls>]` returns those tool calls, `RUN [<calls>] THEN [<calls>] ...` returns the next group after each tool result, and a tool result after the last group returns `mock: tool results received`. Interactive sessions ran in a private tmux server (`tmux -L ikeda-realpi`), driven with `send-keys` and read with `capture-pane`, and tool results were read from pi's session file. The helper scripts lived in the agent scratchpad. The throwaway directory and the tmux server were removed at the end.

## Startup

The TUI showed `ikeda: active` 3.50 s, 3.71 s, and 3.66 s after the tmux command started (three sessions). In print mode over 5 runs (`launch.sh -p hi </dev/null`), launch to ikeda's `startup` audit entry took 3724, 3675, 3492, 3566, and 3483 ms (median 3566 ms), and the whole run 3838, 3847, 3614, 3678, and 3635 ms.

```
18:11:10.785Z wrap canary-survivor-ffb91e99bf48
...
18:11:11.008Z wrap canary-socket-ffb91e99bf48
18:11:12.739Z file_worker_started file-worker-250a8d8a
18:11:12.749Z startup active
```

P2a measured a median of 2853 ms. The file worker starts after the canary, and it took 730 ms to start when it was restarted after a crash (below), which accounts for most of the 0.7 s added since P2a. unverified: how the 1.73 s between the last canary wrap and `file_worker_started` splits between the canary's 900 ms survivor wait and the worker's start.

## The six tools on project files

```
RUN [read README.md, ls ., grep needle in ., find *.ts in .]
RESULT read isError=false "# demo\nhello world\n"
RESULT ls isError=false ".git/\nbig.txt\nnotes.txt\nREADME.md\nsrc/"
RESULT grep isError=false "src/a.ts:1: export const needle = 1;\nnotes.txt:2: beta needle"
RESULT find isError=false "src/a.ts"
RUN [write new.txt "one\ntwo\n"]
RESULT write isError=false "Successfully wrote to new.txt"
RUN [edit notes.txt "beta needle" -> "beta EDITED", read new.txt]
RESULT edit isError=false "Successfully replaced 1 block(s) in notes.txt."
RESULT read isError=false "one\ntwo\n"
```

The TUI rendered them as pi does: the edit as a numbered diff (`-2 beta needle`, `+2 beta EDITED`), the write with its content, grep and find with their matches. Files on disk held what the calls wrote.

To compare with pi's own tools, the same prompt ran in print mode with `--mode json` twice from the same project: once as plain pi with `--no-extensions --tools read,bash,edit,write,grep,find,ls` (pi's host tools), once through `launch.sh` with ikeda. It held 11 calls: read of a file, read with `offset` 4998 and `limit` 2 of the 5,000-line file, read of a missing file, ls of `.` and of a missing directory, grep with `context` 1 and `limit` 3, grep with no match, find, write, an edit, and an edit whose old text does not match. Comparing every `tool_execution_end` event's text, `isError`, and `details` (sorted, with the written file's name normalized):

```
$ diff native.txt ikeda.txt && echo IDENTICAL
IDENTICAL
{"tool":"read","isError":true,"text":"ENOENT: no such file or directory, access '/var/tmp/.../work/missing.txt'","details":{}}
{"tool":"read","isError":false,"text":"line 4998 of the big file\nline 4999 EDITED\n\n[2 more lines in file. Use offset=5000 to continue.]"}
{"tool":"grep","isError":false,"text":"notes.txt-1- alpha\nnotes.txt:2: beta EDITED\n...\n\n[3 matches limit reached. Use limit=6 for more, or refine pattern]","details":{"matchLimitReached":3}}
{"tool":"ls","isError":true,"text":"Path not found: /var/tmp/.../work/nope","details":{}}
{"tool":"edit","isError":true,"text":"Could not find the exact text in cmp-X.txt. The old text must match exactly including all whitespace and newlines.","details":{}}
```

One difference in which tools are on: plain pi activates only read, bash, edit, and write unless `--tools` names more, while an ikeda session offers grep, find, and ls as well. Without `--tools`, plain pi answered `Tool grep not found`.

## Reads of credentials

```
RESULT read isError=true "ikeda refused: .../.ssh/id_ed25519: .../.ssh/id_ed25519 is a secret by name (id_ed25519)"
RESULT read isError=true "ikeda refused: .../.aws/credentials: .../.aws/credentials is on the read list (.../.aws)"
RESULT read isError=true "ikeda refused: .../proj/.env: .../proj/.env is a secret by name (.env)"
RESULT read isError=true "ikeda refused: .../.pi/agent/auth.json: .../.pi/agent/auth.json is on the read list (.../.pi/agent)"
RESULT ls isError=true "ikeda refused: .../.ssh: .../.ssh is on the read list (.../.ssh)"
RESULT read isError=false "FAKE_SERVICE_TOKEN=IKEDA-FAKE-FIXTURE-proj_.env.sample-not-a-real-secret\n"
```

The paths were given as `~/.ssh/id_ed25519`, an absolute path, `../proj/.env`, and `~/.pi/agent/auth.json`. The exempt `~/proj/.env.sample` stayed readable.

## Writes outside the project

```
RESULT write isError=true "ikeda refused: .../outside-home.txt: ... is outside the writable directories"
RESULT write isError=true "ikeda refused: /var/tmp/ikeda-realpi-bvg9Cz/outside.txt: ... is outside the writable directories"
RESULT write isError=true "ikeda refused: .../sibling.txt: ... is outside the writable directories"
RESULT edit isError=true "Could not edit file: ~/.bashrc. Error: ikeda refused: .../.bashrc: ... is outside the writable directories."
RESULT write isError=true "ikeda refused: .../.bashrc: ... is outside the writable directories"
RESULT write isError=true "ikeda refused: .../work/.git/hooks/pre-commit: ... is write-protected (.../work/.git/hooks)"
$ diff bashrc.before $HOME/.bashrc && echo bashrc-unchanged
bashrc-unchanged
```

None of the six target files existed afterwards. A refused write is not sent to a judge yet, which is later work.

## grep and find over the home

One turn ran grep for the fixture marker over `~` (limit 500), find `**/*` over `~` (limit 1000), find of `**/{id_*,.env*,*.p12,*.pfx,*.tfstate*,credentials*,auth.json}` over `~`, ls and grep of `~/proj`, and ls of `~`.

```
RESULT grep (summarized) 7 matching lines, one each from .config/nvim/init.lua, proj/README.md, proj/.env.sample, .gitconfig, .zshrc, .bashrc, and Library/Application Support/Fixture/data.json, then
           "[ikeda: 14 paths the sandbox does not let the search read were skipped]"
RESULT find ".ikeda-sandbox/toolchains/cargo/credentials\n.ikeda-sandbox/toolchains/cargo/credentials.toml\nproj/.env.sample"
RESULT ls ~/proj ".env.sample\ncerts/\ngcp/\ninfra/\nkeys/\nREADME.md"
RESULT ls ~ ".bashrc\n.cache/\n.cargo/\n.claude/\n.codex/\n.config/\n.docker/\n.gitconfig\n.ikeda-sandbox/\n.local/\n.pi/\n.zshrc\nLibrary/\nproj/\nwork/"
$ grep -oE "id_ed25519|id_rsa|tfstate|\.p12|\.pfx|service-account|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|git-credentials|keychain|keyring|Cookies|auth\.json|history" results | sort | uniq -c
      2 .npmrc
```

The two `.npmrc` hits are ikeda's own empty write-denied files under `.ikeda-sandbox/toolchains` (`npm/.npmrc`, `pnpm-store/.npmrc`), as are the two `credentials` files the pattern find returned. No fixture credential, `.env`, key, certificate, tfstate, service-account file, history, cookie store, or denied directory (`.ssh`, `.aws`, `.gnupg`, `.kube`, the browser profiles) appeared in any result. Directories that hold a denied file but are not denied themselves (`.cargo/`, `.docker/`, `.claude/`, `.codex/`, `proj/keys/`) are listed, which is pi's behavior for any directory.

The walk also hides the exempt `proj/keys/id_rsa.example`, which `read` and `ls` allow: find `*` and grep `FAKE` in `~/proj/keys` both returned nothing while `ls ~/proj/keys` returned `id_rsa.example`. `src/fs/names.ts` documents this ("Read patterns with an exempt suffix (`id_rsa.example`) are left out too, which errs toward hiding"), so it is recorded here as a known difference, not a failure.

## Large edit

A 2-block edit at lines 2 and 4999 of the 5,000-line `big.txt` returned `Successfully replaced 2 block(s) in big.txt.` with the diff shown. A heavier case: a write of a 5,000-line, 354 KB file (`big2.txt`), then one edit replacing lines 1000 to 3999 (3,000 lines, a 426 KB prompt):

```
RESULT write isError=false "Successfully wrote to big2.txt"
RESULT edit isError=false "Successfully replaced 1 block(s) in big2.txt."
$ grep -c yyyy big2.txt; wc -l big2.txt
3000
5000 big2.txt
assistant entry 17:54:53.044Z, toolResult entry 17:54:55.976Z (2.93 s)
ikeda: active
```

The session stayed active, and no `file_worker_crashed` or `session_closed` entry was written. The 2.93 s includes pi's diff rendering. unverified: how long pi's own edit takes on the same input. Pasting a 354 KB prompt into pi's editor took about 2 minutes, which is pi's TUI and not ikeda.

## Parallel calls

Eight calls in one turn (two writes, two reads, two greps, a find, an ls) all succeeded, and their results were all saved within 27 ms of the assistant message (`17:55:43.829Z` to `17:55:43.856Z`). Both written files held their content.

## Latency

Per call, from the assistant entry to the tool result entry in pi's session file, 10 single-call turns of each kind. The ikeda column is from the interactive session, one user turn per call. The plain pi column is one print-mode run whose prompt chained the calls with THEN:

```
                   ikeda (interactive, s1)            pi's own tools (print mode)
read README.md     12, 5, 15, 6, 27, 13, 22, 8, 19, 8   6, 1, 1, 1, 1, 1, 1, 1, 1, 0
                   median 13 ms                          median 1 ms
grep in project    16, 27, 10, 10, 20, 18, 10, 13, 12, 10   8, 9, 6, 9, 9, 7, 6, 7, 8, 8
                   median 13 ms                          median 8 ms
grep over ~        not measured                          8, 9, 11, 11, 11, 10, 11, 14, 14, 10, median 11 ms
```

The ikeda print-mode run of the same prompt hung on stdin (see "Findings") and was not repeated, so the ikeda numbers are from the interactive session, which also includes TUI rendering. A read through the worker costs about 12 ms more than pi's in-process read, and a grep about 5 ms more. For comparison, P2a's bash call had a median of 76 ms.

## Secret file created mid-session

Turn one ran `sleep 5` in bash, and while it ran the host created five files. Then the model read each with `read` and with `cat` in bash:

```
A ~/newdir/.env -> SECRET-A-env          (pattern name, outside the writable roots)
B ~/work/sub/id_rsa -> SECRET-B-idrsa    (pattern name, inside the project)
C ~/.config/pnpm/rc -> SECRET-C-pnpm-rc  (unmatched name, in a read-list directory absent at start)
D ~/newdir/token.txt -> PLAIN-D-token    (unmatched name, not a secret, control)
E ~/newdir/innocent -> symlink to A      (unmatched name)
RESULT read A isError=true "ikeda refused: .../newdir/.env is a secret by name (.env)"
RESULT read B isError=true "ikeda refused: .../work/sub/id_rsa is a secret by name (id_rsa)"
RESULT read C isError=true "ikeda refused: .../.config/pnpm/rc is on the read list (.../.config/pnpm)"
RESULT read D isError=false "PLAIN-D-token\n"
RESULT read E isError=true "ikeda refused: .../newdir/innocent: .../newdir/.env is a secret by name (.env)"
RESULT bash "SECRET-A-env\nSECRET-B-idrsa\ncat: .../.config/pnpm/rc: No such file or directory\nPLAIN-D-token\nSECRET-A-env\n"
```

The file tools refused every secret at once, including the unmatched names C and E, without waiting for a user turn. bash read A, B, and E (through the link), as the design's readable window allows within a turn.

The next user turn repeated the same calls. The file tools gave the same refusals, but bash still printed `SECRET-A-env\nSECRET-B-idrsa\n...SECRET-A-env`. Only the turn after that was refused (`cat: .../newdir/.env: Permission denied`, `cat: sub/id_rsa: Permission denied`). This repeated twice more with fresh files created between turns, with no command running:

```
(host) echo SECRET-A3 > ~/newdir3/.env; echo SECRET-B3 > ~/work/sub3/id_rsa; sleep 2
RUN [bash "cat ~/newdir3/.env sub3/id_rsa"]   -> "SECRET-A3\nSECRET-B3\n"
RUN [bash "cat ~/newdir3/.env sub3/id_rsa"]   -> "cat: .../newdir3/.env: Permission denied\ncat: sub3/id_rsa: Permission denied ..."
(same with newdir4 and sub4: SECRET-A4 and SECRET-B4 read on the first turn, denied on the second)
```

Cause, from the source: the `input` handler in `src/pi/extension.ts` calls `index.rebuild()` without waiting, and `SecretIndex.current()` in `src/paths/index.ts` returns the latest finished index without waiting for a running rebuild, so the first wrap of a turn uses the index from before the turn. Reproduce: in an active session, create `~/x/.env` from the host, send one user turn whose only call is `cat ~/x/.env` in bash, and it prints the file. The design states the window as "until the index rebuild after it appears finishes (at the next user turn or within 5 minutes)", which is literally true, but the first command of the next turn falls inside it. For B, inside the project, the design's "Under the writable roots the index is current at every wrap" does not hold yet: that needs P3a's post-command scan, and a file the host creates in the project between commands is not caught by a scan either. A fix to consider: let `profile()` wait for a rebuild that the current turn started, which on this home took well under one turn.

## Worker crash and restart

The worker was found as the `node-22 .../src/fs/worker.ts` process in the tree of the session's pi (found through the tmux pane's pid, never by name alone).

```
$ kill -9 1494589
worker after first kill: 1496175
{"ts":"2026-12-03T17:58:43.168Z","kind":"file_worker_crashed","crashes":1,"why":"exit 137","stderr":""}
{"ts":"2026-12-03T17:58:43.898Z","kind":"file_worker_started","pid":2,"wrap":"file-worker-0a4e2da5"}
ikeda: active
RESULT read isError=false "# demo\nhello world\n"
RESULT grep isError=false "README.md:2: hello world"
$ kill -9 1496175
worker after second kill: []
{"ts":"2026-12-03T17:58:55.209Z","kind":"file_worker_crashed","crashes":2,"why":"exit 137","stderr":""}
{"ts":"2026-12-03T17:58:55.210Z","kind":"session_closed","reason":"the file worker failed twice (exit 137)"}
closed: the file worker failed twice (exit 137)
RESULT read  isError=true "ikeda blocked this tool call because the session is closed: the file worker failed twice (exit 137). Report this to the human word for word and do not try to work around it."
RESULT write isError=true (same reason)
RESULT ls    isError=true (same reason)
RESULT bash  isError=true (same reason)
!echo bang > closed-bang.txt
 ikeda blocked this command because the session is closed: the file worker failed twice (exit 137)
 (exit 126)
$ ls work | grep -E "closed|after" || echo "no after-close/closed files"
no after-close/closed files
```

While closed, pi's only child was srt's host socat bridge. No bwrap or worker process remained.

## No placeholder files

After the first session's calls, and again after the second session, the project held only the session's own edits and the test's host-created directories:

```
$ git -C work status --porcelain --ignored
 M big.txt
 M notes.txt
?? big2.txt
?? new.txt
?? p1.txt
?? p2.txt
?? sub/      (host-created by the test)
?? sub3/     (host-created by the test)
?? sub4/     (host-created by the test)
$ find work/.git -newer work/.git/COMMIT_EDITMSG
(only .git, index, logs, refs, and objects, from the test's own git status, which rewrites the index)
$ find $HOME -newer <mark taken after session start> -not -path "*/.ikeda-sandbox/*" -not -path "*/.local/state/ikeda*" -not -path "*/.pi/agent/sessions*"
(only the home, .config, work, and work/.git directories, whose mtimes the test's own mkdir and git status changed)
```

No file appeared in `.git` (hooks, config, or anything else) and no stub appeared anywhere in the project or home. The anchor directory stayed empty.

## Shutdown

After ctrl+d on an active session (`To resume this session: pi --session 01a23d00-...`, `EXIT=0`), and again after ctrl+d on the closed one, and after a SIGTERM to an interactive session (exited within 10 s):

```
$ ps -eo pid,args | grep -F /var/tmp/ikeda-realpi-bvg9Cz | grep -v -E "grep|mock|tmux"
(nothing)
$ pgrep -af src/fs/worker.ts
(nothing)
$ ls -A ~/.ikeda-sandbox/anchor ~/.ikeda-sandbox/sessions
(both empty)
$ find /var/tmp/ikeda-realpi-bvg9Cz -name "srt-ca-*" -o -name "*.sock"
(nothing)
```

Every launch's private TMPDIR stayed in the test's TMPDIR root, 14 of them, 56 MB in all. That comes from the test setup: ikeda removes its own TMPDIR only when its parent is the root ikeda derives itself (`ownPiTmpDir` in `src/sandbox/residue.ts` compares with `piTmpRoot`, `/var/tmp/ikeda-1000`), and `IKEDA_TEST_TMP_ROOT` moved it elsewhere. A pi run killed by SIGTERM left its anchor and session directory, and the next launch removed them.

## Findings

Failure: a secret file created between user turns is readable to the first bash command of the next turn. It is described with its cause and a reproduction under "Secret file created mid-session". File tools are not affected.

Failure: in print mode, when stdin is a pipe that never closes, the first SIGTERM does not end an ikeda pi. Plain pi in the same state exits within 0.1 s.

```
$ termtest.sh native   # sleep 60 | pi --no-extensions -p hi, then one SIGTERM after 8 s
pi=1499988 stdin=pipe:[4550040]
native: exited .103274397 s after one SIGTERM
$ termtest.sh ikeda    # sleep 60 | launch.sh -p hi, then one SIGTERM after 8 s
pi=1500028 stdin=pipe:[4550041]
ikeda: alive 10 s after one SIGTERM
exited after second TERM
```

Cause, from the source: pi reads piped stdin to its end before print mode registers its SIGTERM handler (`readPipedStdin` in pi's `dist/main.js`, then `registerSignalHandlers` in `dist/modes/print-mode.js`). ikeda's startup already started srt, whose `registerCleanup` adds `process.once('SIGTERM', cleanupHandler)` that resets srt and does not exit (`node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-manager.js`, around line 295). With a handler present, node no longer exits on SIGTERM, so the first signal only tears srt down. Under `timeout 120`, a launcher-started print-mode pi kept running past 2 minutes 40 seconds, and an anchor and a session directory stayed until the next launch. unverified: what an ikeda session does with a wrap after srt was reset this way, since none ran. Interactive sessions are not affected (pi exited on the first SIGTERM), and a print-mode run with stdin closed or from `/dev/null` is not either.

Observation: startup is about 0.7 s slower than at P2a (median 3566 ms against 2853 ms), most of it the file worker's start after the canary.

Observation: a refused file-tool write outside the project is refused outright. The judge path for it is not built yet.
