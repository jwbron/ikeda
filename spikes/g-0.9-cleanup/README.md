# G-0.9: process cleanup on linux

## Question

After a command wrapped by srt returns, or is aborted mid-run, does any process it started survive, including `setsid`, double-forked, `env -i`, and `nohup` children? Which srt mechanism makes that so? And how does srt's process-wide cleanup counter behave on the abort path (the open item from G-0.6)?

## Procedure

`spike.ts` initializes srt 0.0.83 through its library API with `network.allowedDomains: []` (so every wrap gets `--unshare-net`) and one writable temp directory. Each run wraps a command with `SandboxManager.wrapWithSandbox` and runs the wrapped string through pi 1.7.0's own `createLocalBashOperations().exec`, the path ikeda's bash tool takes. The command starts seven escapees: a `setsid` child in a subshell, `setsid -f`, a double fork, `env -i /bin/sh`, `nohup` with HUP and TERM ignored, a `disown`ed child, and a child that keeps the inherited stdout open. Each writes `<kind>.start` at once, then sleeps 2 s and writes `<kind>`. The command waits until all seven start files exist, so a clean run means the escapees were killed, not that they never started. Each escapee's `$0` carries a per-process token so the host can find it with `pgrep -f`.

A run is clean when all seven start files exist, no late marker exists 3 s after the command returned, and no process carrying the run's token is alive at return or 3 s later. The return path ends the command normally. The abort path ends the command with `sleep 30` and aborts pi's exec signal at 400 ms, which makes pi send SIGKILL to the shell's process group. Runs go 10 at a time. A positive control runs the same command unwrapped once and shows all seven survive.

`VARIANT` strips parts of srt's bwrap invocation to find which mechanism does the work: `no-dwp` removes `--die-with-parent`, `no-pidns` removes `--unshare-pid`, `no-pidns-no-seccomp` also sets `allowAllUnixSockets` (so no `apply-seccomp` and its nested pid namespace), and `none` removes all three.

`counter.ts` probes srt's `activeSandboxCount` through the stub bwrap leaves on the host for an absent `denyWrite` path: a wrap that is never run, a wrap with an aborted signal, an abort mid-run, a cleanup while another command runs, and an extra cleanup while another command runs.

## Run

From `/home/jwies/repos/ikeda/spikes`: `PI_OFFLINE=1 node g-0.9-cleanup/spike.ts` (the gate, 100 runs per path), `VARIANT=<variant> RUNS=20 CONTROL=0 PI_OFFLINE=1 node g-0.9-cleanup/spike.ts` (the dissection), and `PI_OFFLINE=1 node g-0.9-cleanup/counter.ts`. Logs: `run-srt.log`, `run-no-dwp.log`, `run-no-dwp-debug.log`, `run-no-pidns.log`, `run-no-pidns-no-seccomp.log`, `run-none.log`, `run-counter.log`. Every script kills what it started (`pkill -KILL -f <token>`) and removes its temp directory.

## Result

PASS. With srt as shipped, 100 of 100 return-path runs and 100 of 100 abort-path runs were clean, with all seven escapees started in every run. The unwrapped control left all seven alive. The dissection shows two mechanisms: on a normal return any pid namespace teardown is enough (bwrap's or apply-seccomp's nested one), but on abort only `--die-with-parent` together with bwrap's own `--unshare-pid` kills the tree. Without `--die-with-parent`, srt's own socat relays and bwrap's init also outlive every command. The counter probe shows that one extra `cleanupAfterCommand()` while another command runs removes that command's deny stub, and the running command then wrote the denied path on the host. Details and plan impact are in `docs/evidence/G-0.9.md`.
