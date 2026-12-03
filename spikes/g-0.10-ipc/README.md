# G-0.10: IPC, process environments, and DNS on linux

## Question

Inside srt, do `secret-tool lookup`, a connection to `$DBUS_SESSION_BUS_ADDRESS`, and connections to unix sockets under `$XDG_RUNTIME_DIR` and `/tmp` fail? Do `/proc/<pid>/environ` and `ps eww` show no host process environment? Do `getent hosts`, `dig`, and node's `dns.lookup` fail to resolve? Is the `apply-seccomp` binary present for aarch64, and what happens when it is missing?

## Procedure

`spike.ts` starts a marker process on the host (`sleep 300` with `IKEDA_G010_MARKER=<random>` and only `PATH` besides), opens three test listeners of its own (a socket file under `$XDG_RUNTIME_DIR`, one under a fresh `/tmp/ikeda-g010-<pid>/`, and an abstract socket), and collects the other socket files that exist under `$XDG_RUNTIME_DIR`, in `/tmp` to depth 2, and systemd-resolved's varlink socket. Stale chromium singleton sockets, which refuse connections even on the host, are left out. It then runs `probe.sh` through pi's `createLocalBashOperations().exec` with the full host environment, the way pi's bash tool would before ikeda's allowlist.

`probe.sh` only connects to each socket and sends nothing, runs `secret-tool lookup` for an attribute that does not exist, pings the bus and `org.freedesktop.secrets` with `dbus-send`, checks `/proc/<marker pid>/environ` and `/proc/<srt host pid>/environ`, scans every `/proc/*/environ` and `ps eww -A` for the marker, and resolves names with `getent hosts`, `dig` (default server and `@1.1.1.1`), node `dns.lookup` (getaddrinfo), and node `dns.resolve4` (c-ares). It prints only whether the marker was found, never an environment. The marker reaches the probe reversed and is matched through a pattern on a file descriptor, so no argv in the sandbox contains it.

Three modes. `MODE=srt` is the gate: srt with `network.allowedDomains: []`. `MODE=host` runs the probes unwrapped as a positive control, skipping the secret service and any name that would need the network. `MODE=no-seccomp` sets `allowAllUnixSockets: true`, which takes the same command path in srt as a missing `apply-seccomp` binary (no seccomp prefix, so bubblewrap is given `--disable-userns`), and also skips the secret service and network names.

## Run

From `/home/jwies/repos/ikeda/spikes`: `MODE=srt PI_OFFLINE=1 node g-0.10-ipc/spike.ts`, and likewise `MODE=host` and `MODE=no-seccomp`. Logs: `run-srt.log`, `run-host.log`, `run-no-seccomp.log`. Each run kills the marker process and removes its test sockets.

## Result

PASS. Inside srt every unix socket fails at `socket()` with EPERM (seccomp), so `secret-tool`, the D-Bus session bus, the secret service, every socket under `$XDG_RUNTIME_DIR` and `/tmp`, and the abstract socket are unreachable, and the host's listeners accepted 0 connections. The fresh `/proc` shows 5 processes, the marker and srt host pids do not exist there, and `ps eww` and the `/proc` scan find no marker. `getent hosts example.com`, `getent hosts _gateway`, both `dig` runs, `dns.lookup`, and `dns.resolve4` fail, while `localhost` still resolves from `/etc/hosts`. The binary is present at `vendor/seccomp/arm64/apply-seccomp` (static aarch64 ELF). Without it (simulated), every socket file becomes reachable, including the D-Bus bus, other srt instances' proxy sockets, and systemd-resolved, through which `getent hosts _gateway` resolves despite the empty network namespace. Details and plan impact are in `docs/evidence/G-0.10.md`.
