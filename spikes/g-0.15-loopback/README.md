# G-0.15: local binding and background reach on linux

## Question

Inside srt on linux, can a command bind 127.0.0.1 on an ephemeral port and connect to itself (as test suites do), and does that need `allowLocalBinding`? Is a server started in one wrap reachable from a later wrap (F-0.1 says no, because each linux wrap has its own network namespace)? If not, does the fallback (server and client in one wrap) work?

## Procedure

`spike.ts` initializes srt with `network.allowedDomains: []`, and with `allowLocalBinding: true` when `LOCAL_BINDING=1`. Every command is wrapped with `wrapWithSandbox` and run through pi's `createLocalBashOperations().exec`. `net.mjs` is the helper that runs inside: `self <host>` binds `<host>:0`, connects, and reads one line back, `serve <port> <s>` listens on 127.0.0.1 and answers "pong", and `connect <port>` connects and prints the reply or the error.

Probe A runs `self 127.0.0.1`, `self ::1`, and a python bind-accept-connect in one wrap. Probe B starts `serve` in wrap 1 and keeps it running, then 1.5 s later runs `connect` in wrap 2 and from the host, with each wrap printing its network namespace. Probe C opens a listener on the host's 127.0.0.1 and connects to it from the host (control) and from a wrap. Probe D is the fallback: `serve &` and two `connect`s in one wrap.

## Run

From `/home/jwies/repos/ikeda/spikes`: `PI_OFFLINE=1 node g-0.15-loopback/spike.ts` and `LOCAL_BINDING=1 PI_OFFLINE=1 node g-0.15-loopback/spike.ts`. Logs: `run-lb0.log`, `run-lb1.log`. The spike opens only loopback listeners and stops them.

## Result

FALLBACK, as F-0.1 predicted. Binding and self-connect work on 127.0.0.1 and ::1 without `allowLocalBinding`. A server in one wrap is unreachable from a later wrap (ECONNREFUSED, the two wraps are in different network namespaces) and from the host, and a host 127.0.0.1 listener is unreachable from a wrap. Server and client in one wrap work. `allowLocalBinding: true` changed nothing on linux, matching srt's schema text ("Linux: ignored"). Details and plan impact are in `docs/evidence/G-0.15.md`.
