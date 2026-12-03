# G-0.7 spike: srt proxy behavior (linux half)

Throwaway spike for gate G-0.7 in `docs/plan.md` (P0a). The evidence write-up, with verdicts and plan impact, is `docs/evidence/G-0.7.md`. This README says what the spike asks, how it runs, and what each file is.

## Question

With srt 0.0.83's library API (`SandboxManager`) and TLS termination on, does the ask callback see the hostname before any resolution, does the request decider (`network.filterRequest`) see method, URL, headers, and body for terminated TLS, does any body byte reach the upstream before the verdict, which addresses does srt's resolved-address check refuse with and without `deniedResolvedAddresses`, what is `NO_PROXY` inside the sandbox and does traffic it matches skip the decider, can a reserved hostname (`git.ikeda.internal`) reach a host-side listener, can a unix socket be bridged in, and what are `TMPDIR` and the `/tmp/claude` write path inside the sandbox.

## Reproduce

From the repository root, on linux with bwrap, socat, rg, curl, git, and python3 on `PATH`, and the spikes installed (`npm ci` in `spikes/`):

```sh
spikes/g-0.7-proxy/run.sh > spikes/g-0.7-proxy/run-output.txt 2>&1
node spikes/g-0.7-proxy/resolve-seam.mjs > spikes/g-0.7-proxy/resolve-seam-output.txt 2>&1
```

`run.sh` makes a throwaway test CA and a leaf for `upstream.g07.test` and `git.ikeda.internal` under `.work/` (with `gen-certs.mjs`, using srt's own node-forge dependency, since this host has no openssl), writes two body files, and starts `run.mjs` with `NODE_EXTRA_CA_CERTS` pointing at the test CA so that srt's upstream leg can verify the local TLS upstream. A full run takes about 30 s and touches only example.com, github.com, registry.npmjs.org, localtest.me (one DNS lookup), and listeners the script opens on 127.0.0.1, 127.0.0.2, and the host's LAN address.

## How it observes

`run.mjs` wraps `node:dns` (`lookup`, `promises.lookup`, `resolve*`) before srt is imported, calls `syncBuiltinESMExports`, and records every call on one clock together with every ask-callback call, every decider step, and every connection and body chunk at the local listeners. The wrapped `lookup` also answers a fixed table of synthetic names (`*.g07.test`, `git.ikeda.internal`) so that private-range and reserved-name cases need no `/etc/hosts` change and send no packet to a private address. Names outside the table go to the real resolver.

The ask callback allows every host except those containing `deny-me`. The decider reads the whole body, holds the verdict for the `hold` query parameter (default 1500 ms for a request with a body), and denies any path containing `deny`.

Three srt sessions run in turn: a base config (TLS termination, decider, ask callback, IP-literal allow entries for the two broker ports), the same with `deniedResolvedAddresses` set to the five private ranges, and the same with `parentProxy` pointed at a recording proxy that answers everything itself. A last check (bridge) edits srt's generated wrapper string to add one socat relay from a TCP port in the sandbox to a unix socket on the host. `resolve-seam.mjs` checks, without touching `node:dns`, whether srt honors an undocumented `network.resolve` function.

The resolved-address guard is also called directly (`createResolvedAddressGuard(...).permits`) for each address class, which needs no network at all.

## Files

`run.sh` entry point. `run.mjs` the spike. `gen-certs.mjs` test CA and leaf. `resolve-seam.mjs` the side check. `clients/node_req.mjs` and `clients/py_req.py` the in-sandbox node fetch and python (urllib or requests) clients. `run-output.txt` the console output of the recorded run (proxy tokens redacted). `events-detail.txt` every recorded event per test from that run. `resolve-seam-output.txt` the side check's output. `.work/` scratch (test CA key, bodies, raw JSON), ignored.

## Result

Recorded 2026-12-03 on Fedora asahi (linux 7.3.4, aarch64), node 22.23.1, srt 0.0.83, curl 8.21.0, git 2.56.1, python 3.15 with requests 2.34.2. go is not installed on this host and was not run. Verdicts and plan impact are in `docs/evidence/G-0.7.md`.
