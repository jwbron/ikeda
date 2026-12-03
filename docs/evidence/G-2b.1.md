---
title: "G-2b.1 evidence: the file worker"
status: evidence, 2026-12-03, linux (aarch64, fedora asahi, kernel 7.3.4), node 22.23.1, pi 1.7.0, srt 0.0.83, bwrap, rg, fd, commit 11e3209. macos not run
---

# G-2b.1 evidence

Verdict: PASS WITH DEVIATIONS on linux. Every P2b test the plan names exists and passes against a real srt, `npm run check` passes, the race tests at G-0.8's full settings found no escape, and the three binding conditions from the G-0.8 review are met. The implementation departs from `docs/plan.md` and `docs/design.md` in the places listed under "Deviations", and each needs a doc change, which the docs keeper folds in. Two P2b behaviors have no test (a missing policy acknowledgement closing the session, and rg or fd missing from `PATH`), listed under "Open items".

Criterion from `docs/plan.md` (P2b, G-2b.1): the P2b conformance tests pass on linux.

This file was written by the plan verifier from the plan, the design, and the code at commit 11e3209, not from the builder's report.

## What was tested

The offline gate, the srt and rpc projects at their default race settings, and the race file alone at G-0.8's full settings, each run once from the repository root on the host, one after another. The srt tests run pi in memory with the faux provider, ikeda loaded, a real srt, and a fake home outside `/tmp` (`test/srt/sandbox-harness.ts`). The plugin tests run the same worker program through a fake sandbox backend (`test/plugin/fake-sandbox.ts`). No test reaches the network.

## Reproduce

From `/home/jwies/repos/ikeda`: `npm run check`, then `npx vitest run --project srt --project rpc`, then `IKEDA_SWAP_RUNS=100 IKEDA_SOAK_RUNS=10000 npx vitest run --project srt test/srt/fs-race.test.ts --reporter=verbose` (about 3 minutes).

## Output tails

`npm run check`:

```
check-boundaries: ok
check-pins: ok
check-prose: ok

 RUN  v5.1.2 /home/jwies/repos/ikeda

 Test Files  18 passed (18)
      Tests  462 passed (462)
   Start at  09:42:17
   Duration  18.78s (tests 87%, import 12%, transform 1%)
EXIT 0
```

`npx vitest run --project srt --project rpc` (the race file at its defaults, 1 run per pause point and a 1,000-run soak):

```
 Test Files  11 passed (11)
      Tests  84 passed (84)
   Start at  09:42:39
   Duration  62.52s (tests 98%, import 2%)
EXIT 0
```

The race file at G-0.8's full settings:

```
deterministic swaps: 66800 runs, 66800 refused, 0 escapes
 ✓ |srt| test/srt/fs-race.test.ts > symlink swaps against the file worker > refuses every deterministic swap 129994ms
swap and swap back: 15838 runs, 12550 refused, 0 escapes
 ✓ |srt| test/srt/fs-race.test.ts > symlink swaps against the file worker > lets no swap-and-swap-back pair escape 31905ms
soak: 10000 runs, window 2169 us, 3043 refused or failed, 6957 completed, 0 escapes
 ✓ |srt| test/srt/fs-race.test.ts > symlink swaps against the file worker > finds no escape in a 10000-run random soak 14672ms
 Test Files  1 passed (1)
      Tests  3 passed (3)
   Start at  09:43:45
   Duration  179.34s (tests 100%)
EXIT 0
```

The deterministic run is 100 runs for every pause point, component, and operation (read, write over, write new, edit, ls), so every pause point got 100 of 100 refusals, and the test also fails if any swapped run completes. The swap-and-swap-back test runs each ordered pair of pause points once per component, not scaled by `IKEDA_SWAP_RUNS`, so it made 15,838 runs where G-0.8 made 41,020 (10 per pair). In the soak a swap undone before anything observed it may complete, and the window (1.5 times the median round trip, measured from the host through the client) is wider than G-0.8's, so more runs completed. Only escapes count there.

## Criteria: G-2b.1 tests

| Plan test | Code | Test | Result |
| --- | --- | --- | --- |
| Results match pi's tools on the fixture, grep and find as line sets | `src/pi/fs-hosted.ts:146`, `src/fs/search.ts:95`, `:300` | `test/srt/fs-worker.test.ts:54`, `test/plugin/fs-tools.test.ts:44`, `:187`, fixture `test/fixtures/fs-cases.ts` (38 cases) | met |
| Every deterministic swap is refused, write-new with an intermediate component swapped included | `src/fs/vfs.ts:162` to `:258` | `test/srt/fs-race.test.ts:189` | met, 66,800 of 66,800 (see the narrow-profile note below) |
| The swap-and-swap-back pairs | `src/fs/vfs.ts:231` to `:250` | `test/srt/fs-race.test.ts:212` | met, 15,838 runs with no escape, 1 run per pair |
| The random soak, harness fixed so it cannot crash itself, finds no escape | `test/srt/fs-race.test.ts:113` (`swap`), `:124` (`restore`) | `test/srt/fs-race.test.ts:236` | met, 10,000 runs, 0 escapes, no harness crash |
| A read or edit of a FIFO is refused without blocking | `src/fs/vfs.ts:184` to `:196`, `:201`, `:217`, `:228`, `src/fs/vfs.ts:375` (grep root) | `test/srt/fs-worker.test.ts:106`, `test/plugin/fs-tools.test.ts:96` | met, grep of a FIFO included |
| A `.env` created after the worker started is refused | `src/fs/names.ts:35` | `test/srt/fs-worker.test.ts:121`, `test/plugin/fs-tools.test.ts:59` | met, read and edit |
| `grep -r` skips it | `src/fs/search.ts:143`, `:215` | `test/srt/fs-worker.test.ts:134` to `:140` | met, a caller's `.env*` glob cannot bring it back |
| grep and find given it as an explicit path refuse | `src/fs/vfs.ts:365`, `src/fs/search.ts:120`, `:334` | `test/srt/fs-worker.test.ts:141`, `:142`, `test/plugin/fs-tools.test.ts:74` | met |
| A write outside the allowlist fails | `src/fs/names.ts:72` | `test/srt/fs-worker.test.ts:89`, `test/plugin/fs-tools.test.ts:88` | met, also with new directories, and checked on the host |
| Killing the worker twice closes the session | `src/fs/client.ts:397` to `:433` | `test/srt/fs-worker.test.ts:201`, `test/plugin/fs-tools.test.ts:106` | met |

The race arena's outside tree sits under the fake home, which srt does not let the worker write, so the write cases there are refused by the kernel as well as by the worker, and the results do not say which. G-0.8 ran a second "race" profile in which srt allowed writes to the outside tree so the worker's own order was tested alone. P2b does not repeat it. Reads and ls do test the worker's own check, since the outside tree is readable to the kernel and denied only by name (`id_rsa-outside`, `test/srt/fs-race.test.ts:50`).

## Criteria: P2b deliverables

| Deliverable | Code | Test | Result |
| --- | --- | --- | --- |
| `fs/worker.ts`: G-0.8's verification as built (walk 1, parent opened `O_DIRECTORY` and `O_NOFOLLOW` and compared, final component opened relative to it with `O_NOFOLLOW` and `O_NONBLOCK` and compared, regular file or expected directory only, walk 2, then create, truncate, read, or write, new entries with `O_CREAT`, `O_EXCL`, `O_NOFOLLOW` relative to the parent) | `src/fs/vfs.ts:162` to `:258`, `:292` (truncate through the descriptor after the checks), `src/fs/worker.ts`, `src/fs/executor.ts` | `test/srt/fs-race.test.ts:189`, `:212`, `:236` | met with deviations (the executor thread, linux only) |
| `fs/client.ts`: the six tools registered under the built-in names with their own `execute`, nothing done with the path in pi's process | `src/pi/fs-tools.ts:58` to `:96`, `src/fs/client.ts:146` | `test/plugin/fs-tools.test.ts:59`, `:233` to `:261` | met with a deviation (registration lives in `src/pi/fs-tools.ts`, the edit preview is skipped) |
| `fs/names.ts`: the denied-name matcher, shared with P3a | `src/fs/names.ts:35`, `:72`, `:100` | `test/unit/fs-pure.test.ts:19` to `:82` | met |
| The worker checks each canonical path against the read list and denied names, not a root list | `src/fs/names.ts:35`, `src/fs/vfs.ts:146`, `:152`, `src/sandbox/session.ts:431` | `test/srt/fs-worker.test.ts:67`, `:151`, `:166` | met, and the policy is refreshed on each index rebuild |
| grep and find refuse denied names as explicit paths and inside their walks | `src/fs/vfs.ts:365`, `src/fs/search.ts:143`, `:215`, `:362`, `:384` | `test/srt/fs-worker.test.ts:121`, `:151`, `:166` | met with a deviation (grep and find rewritten from pi's code) |
| One restart after a crash, then the session closes | `src/fs/client.ts:416` to `:432`, hang check `:268` to `:278` | `test/srt/fs-worker.test.ts:201`, `test/plugin/fs-tools.test.ts:106`, `:121`, `:140`, `:149`, `:165` | met, a hung worker counts as a crash and a long edit does not |
| A `write` or `edit` outside the allowlist is refused (judged from P4) | `src/fs/names.ts:72` to `:74` | `test/srt/fs-worker.test.ts:89` | met |
| The canary gains a file-worker symlink probe and a read-list probe through the worker | `src/fs/canary.ts:132` to `:172`, run from `src/sandbox/session.ts:589` | `test/unit/fs-pure.test.ts:148` to `:198`, `test/srt/fs-worker.test.ts:44` (every srt session starts through it) | met, plus a grep probe and a write probe outside the allowlist |

## Binding conditions from the G-0.8 review

Every final open is nonblocking and refuses anything but a regular file, or a directory where one is expected. The type is checked from walk 1 before any open and again from the descriptor's fstat (`src/fs/vfs.ts:184` to `:196`, `:228`), the parent open carries `O_NONBLOCK` too (`:201`), and a grep or find root that is a file must be a regular file (`:375`). Met (`test/srt/fs-worker.test.ts:106`).

grep and find refuse denied names both as explicit paths and inside their walks. The search root is checked as given and canonically before rg or fd starts (`src/fs/vfs.ts:365`), every read pattern is excluded by name after the caller's glob for rg and with fd's `--exclude` (`src/fs/search.ts:143`, `:362`), and every result whose canonical path the current policy denies is dropped and not counted toward a limit (`:215`, `:384`). Met (`test/srt/fs-worker.test.ts:121`, `:151`, `:166`).

The soak harness's own crash is fixed. The attacker no longer assumes the component it moved aside can be moved straight back, and the restore removes whatever the worker left at the path first (`test/srt/fs-race.test.ts:113` to `:130`). The full 10,000-run soak finished without a harness error. Met.

G-0.8's "Plan impact" also suggested pinning the grep and find root by giving rg a `/proc/<pid>/fd/<n>` working directory. It is not done: rg runs with the canonical root as its working directory (`src/fs/search.ts:147`), so the root can still change between the check and rg's `chdir`, and srt is what confines the walk, as G-0.8 recorded under "Not covered".

## Deviations from the plan and the design

Each item says which doc text must change. The absent-deny change is the one loosening against P2a and is called out as such.

Tool calls run in an executor thread inside the worker process (`src/fs/executor.ts`), separate from the main thread, which only speaks the protocol and answers pings (`src/fs/worker.ts:31` to `:66`). pi's edit computes its diff synchronously, and on a large file that took longer than the hang deadline, so a single-threaded worker was killed as hung (`test/plugin/fs-tools.test.ts:165`). The host pings every 2 s and counts 15 s of silence as a crash (`src/fs/client.ts:48` to `:50`, `:268`). Plan must change (P2b `fs/worker.ts`, name the executor and the ping and hang check). Design "File tools inside srt" should say a hung worker counts as a crash.

The worker holds one srt cleanup count for its life, released once when it stops or crashes and held for good when its kill fails (`src/fs/client.ts:290`, `:397` to `:415`). Since srt removes its placeholders only when its count reaches zero (G-0.9), every placeholder srt makes stays on the host for the whole session. Plan must say so in P2b. Design "Shell commands inside srt" and "File tools inside srt" must say the worker keeps srt's count above zero for the session, so srt's own stub cleanup runs only at shutdown.

Absent write denies are passed to srt only inside git directories, for every profile, bash included (`src/paths/denies.ts:123` to `:127`). An absent entry of the home write lists or of the policy's `denyWrite` inside a writable root is no longer kernel-denied, because its placeholder would stay in the working tree for the whole session (the previous item). Absent working-tree names were already left out (G-0.13). Until P3a's scan, a bash command can create an absent path that the policy's `denyWrite` names, and only file tools refuse it, through the worker's own check (`src/fs/names.ts:76`). This loosens P2a's kernel coverage of absent policy denies (`test/unit/sandbox-pure.test.ts:78` changed its expectation from two denies to one). Plan must change (P2a `paths/denies.ts`, which says nothing of absent home or policy denies, and P3a, which must cover them). Design "Protected paths and the post-command scan" must widen its "no absent-path denies for working-tree names" sentence to every absent deny outside a git directory, and the human should know that a policy `denyWrite` on a path that does not exist yet is enforced by the file worker and, from P3a, by the scan, not by the kernel.

The worker's kernel profile is the narrow profile as of its start, so it carries only the write denies that existed then (the previous item), and denies added later reach only the worker's own check. Design "File tools inside srt" already says paths created after the start are not in the kernel profile. No change beyond the next item.

Policy updates are pushed to the worker after every index rebuild whose result changes the policy, and the worker acknowledges each one, and a worker that does not acknowledge within the hang deadline closes the session (`src/sandbox/session.ts:355`, `:410` to `:424`, `src/fs/client.ts:192` to `:218`, `src/fs/executor.ts:170`). Calls already running use the new policy for their remaining checks (`src/fs/vfs.ts:76`). The worker is not respawned, so its kernel profile stays as it was. Design "v0 scope" lists "Respawning the file worker when the deny set grows" as deferred, which must be reworded: the worker's own check is refreshed on every rebuild from P2b, and only the kernel profile is not. Plan must add the push to P2b.

grep and find are ikeda's own code modeled on pi's (`src/fs/search.ts`, header `// modeled on pi-coding-agent 1.7.0`), not pi's definitions hosted in the worker as G-0.8's "Plan impact" proposed, because pi's grep and find take no operation that changes how rg and fd run, and the worker needs the root check, the name excludes, and the result filter. find no longer passes `--max-results` and counts results itself, so a dropped result does not count toward the limit (`src/fs/search.ts:353`). An rg "Permission denied (os error 13)" line, which inside srt means a kernel-denied file pi on the host would have read, is skipped with a notice in the result instead of failing the search (`src/fs/search.ts:242` to `:251`, `:278`). Output and messages otherwise match pi's on the fixture. Plan must change (P2b, grep and find). Design "File tools inside srt" should say grep and find are reimplemented and that denied files are skipped with a notice.

The worker's opens use `/proc/self/fd/<parent>/<name>` and have no macos path (`src/fs/vfs.ts:213`, `:321`, `src/pi/fs-hosted.ts:160`). G-0.8 left `O_NOFOLLOW_ANY` or another descriptor-relative open as the macos checkpoint's question. unverified: what happens on macos, where every open of the magic link would fail and the worker would refuse every call. Design "File tools inside srt" says "on both platforms" and must note that the macos worker is not built. Plan should name the macos open as P3b's checkpoint work.

rg and fd must be on the host `PATH`. The host looks up `rg`, and `fd` or `fdfind`, on `PATH` at each worker start and passes their canonical paths (`src/sandbox/session.ts:141`, `:381` to `:382`). Without them grep or find fails with pi's own "not available" text (`src/fs/search.ts:116`, `:330`). pi downloads a missing rg or fd into its agent directory, which the worker's `PI_OFFLINE=1` and private agent directory prevent. Plan must say it (P2b, and the README's requirements). Design should list rg and fd as host requirements.

File layout: beyond the plan's three files, the work is `src/fs/vfs.ts` (the verified layer), `executor.ts`, `protocol.ts`, `search.ts`, `paths.ts` (pi's path resolution), and `canary.ts`, and the pi-facing parts sit in `src/pi/fs-tools.ts` (registration) and `src/pi/fs-hosted.ts` (pi's read, write, edit, and ls over the verified layer), since only `src/pi` imports pi. Plan should list them.

The edit tool's call renderer is run as if its arguments were still streaming, so pi's diff preview, which would read the file from pi's process, is skipped (`src/pi/fs-tools.ts:7` to `:9`, `:68` to `:76`, `test/plugin/fs-tools.test.ts:234`). The diff in the result still shows. Design "File tools inside srt" should note it.

pi's `images.autoResize` setting is read on the host and passed with each call (`src/pi/fs-tools.ts:86`, `src/fs/executor.ts:142`). No doc change needed.

## Open items

No test makes the worker withhold a policy acknowledgement and checks that the session closes (`src/fs/client.ts:212` to `:217`). `test/unit/fs-pure.test.ts:109` checks only the message schemas. unverified: the close path.

No test starts a session with rg or fd missing from `PATH`. unverified: the error text a model sees then.

No P2b race profile lets srt write the outside tree, so the write-new swap results show the worker and the kernel together, not the worker's order alone (see "Criteria: G-2b.1 tests"). The swap-and-swap-back test runs once per pair, a tenth of G-0.8's count.

grep and find root pinning is not done (see "Binding conditions"). srt confines the walk.

macos, unverified throughout: none of these tests has run on macos, and the verified open has no macos implementation.

## Independent review

A correctness review found six problems, all fixed: a hang check that killed long edits, placeholders in the working tree from the worker's held count, two error texts, `autoResizeImages`, three search details, and test gaps.

Two security reviewer agents stalled, so the orchestrator reviewed security directly. Argument handling, excludes, ignore files, and result rechecks held. The one gap found was the worker policy not refreshing on index rebuilds, now fixed with an srt test that fails when the send is disabled (`test/srt/fs-worker.test.ts:166`).

unverified: an independent agent security review of P2b.
