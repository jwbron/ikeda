# macos P0a spike kit

This kit answers the macos gates of P0a in `docs/plan.md` in one run on the work Mac: G-0.1 (keychain), G-0.2 (process information), G-0.3 (process cleanup), G-0.4 (TLS clients), G-0.5a (local IPC), G-0.5 (DNS), the macos half of G-0.7 (proxy behavior), and G-0.15 on macos (local binding). Every probe runs inside srt 0.0.83 through its library API, except the host controls, which run the same command outside srt to show the probe itself works.

## Run it

From the root of the ikeda checkout, in Terminal, as yourself (no sudo):

```
bash spikes/macos-p0a/run.sh
```

It takes about 7 minutes and writes `spikes/macos-p0a/results-workmac-<date>.md`. The file name and title use the fixed label workmac, never the machine name, and the results redact your login name, home path, this Mac's address, and the machine name. Paste that file back. `bash spikes/macos-p0a/run.sh --only G-0.4,G-0.5` reruns some gates only.

Prerequisites: node 22.19 or later from Homebrew, and python3 from Homebrew (the Security.framework query, the sysctl probe, one of the two G-0.3 reapers, and the socket probes use it through ctypes, standard library only). If `spikes/node_modules` is missing, run.sh runs `npm ci --ignore-scripts` with an empty environment, empty user and global npmrc, `--registry=https://registry.npmjs.org/`, and a cache in the work dir, so no corporate registry, token, `~/.npmrc`, or `~/.npm` is used. uv, go, and gpg are used if installed and skipped otherwise. The kit avoids `/usr/bin/git` and `/usr/bin/python3` when the Xcode command line tools are missing, because those stubs open an install dialog.

## What it touches

The keychain: exactly one generic password that run.sh creates, with service `ikeda-spike-test`, account `ikeda-spike`, and a random value, readable by any app so no dialog appears. run.sh refuses to start if that item already exists and deletes it on exit, whatever happens. No other keychain item is read, listed, or changed. The value is kept in a mode 0600 file in the work dir that every sandbox profile read-denies, and the results show only whether a probe got it back, never the value.

Files: everything goes in one `mktemp -d` work dir under `$TMPDIR`, including srt's ephemeral CA, the npm, pip, uv, brew, and go caches, and the fake home. run.sh deletes it on exit. The only file left behind is the results file.

Processes: the kit starts a target process for G-0.2, a localhost-only TCP listener (127.0.0.1, so no firewall prompt), the G-0.3 reapers, and the probe commands. On exit it kills every process under any profile this run generated (with the G-0.3 mechanism), every process group it started that still exists (a group is forgotten as soon as its leader exits, so a recycled pid is never signalled), and, as a last resort, any process whose arguments carry the run's random tag. Ctrl-C, kill, and closing the terminal (SIGINT, SIGTERM, SIGHUP) run the same cleanup and then run.sh's trap, which deletes the keychain item.

Credentials: the HTTPS clients run with `HOME` set to an empty directory and their own config files switched off (`GIT_CONFIG_GLOBAL=/dev/null`, `PIP_CONFIG_FILE=/dev/null`, an empty npmrc, `uv --no-config`, `curl -q`), so no token from `.npmrc`, `.netrc`, a git credential helper, `pip.conf`, or `brew.env` is read or sent. Sandboxed commands get a minimal environment (PATH, HOME, USER, LANG, and the kit's own variables), never your shell environment. The G-0.2 probes against the kit's own driver process print only whether a canary was seen, never the process environment. Sockets (Docker, ssh-agent, gpg-agent, and 1Password only when `SSH_AUTH_SOCK` already points at it) are only connected to and closed, nothing is sent. The kit never looks inside `~/Library/Group Containers`, which can raise a macos privacy prompt.

Network. These are every host the kit contacts, all through srt's proxy unless marked host-side:

- github.com: curl and `git ls-remote` (octocat/Hello-World).
- registry.npmjs.org: node `fetch` of `/-/ping`, `npm view left-pad`, and run.sh's `npm ci` when `spikes/node_modules` is missing (host-side).
- pypi.org and files.pythonhosted.org: python urllib, certifi, and requests GETs, `pip download six`, and `uv pip compile`.
- formulae.brew.sh: `brew info --json=v2 hello` with an empty cache, which downloads the formula API.
- proxy.golang.org and sum.golang.org: `go mod download golang.org/x/text`, only if go is installed.
- example.com: one GET. example.net: two POSTs that the kit's decider refuses before any upstream connection, and host-side `dig` lookups of its addresses through the system resolver.
- localtest.me and 10.0.0.1.nip.io: looked up by srt's proxy on the host through the system resolver, then refused because they resolve to loopback and a private range. Nothing is dialed.
- 127.0.0.1 in several spellings, 169.254.169.254, this Mac's own address, localhost, and foo.localhost: refused by the kit's ask callback before anything is dialed. One INFO probe lets srt dial 127.0.0.1, the kit's own listener, to record srt's raw behavior.
- github.com and example.net through the system resolver (host-side DNS controls of G-0.5). No public resolver such as 1.1.1.1 is queried.

Settings, sudo, and system configuration are never touched. The environment section only reads `sw_vers`, `spctl --status`, `csrutil status`, the Enable lines of `scutil --proxy`, and the two yes or no lines of `profiles status -type enrollment` (the MDM server line is dropped).

## Variants, and which ones change srt's profile

srt 0.0.83 has no configuration for adding Seatbelt rules, its default profile allows the keychain services `com.apple.SecurityServer` and `com.apple.securityd.xpc`, and `allowLocalBinding` on macos opens connects to every host loopback port (docs/evidence/F-0.1.md). So several probes run in more than one variant, and the label in brackets says which.

- `srt-default`: srt's profile as generated. Nothing changed.
- `two-services +edited`: srt's profile with only `com.apple.SecurityServer` and `com.apple.securityd.xpc` denied, the two keychain services srt allows. The keychain probes and curl, node, python3, and git run under it, so a client failure can be pinned to these two services. This modifies srt's generated profile text.
- `mach-only +edited` and `ikeda +edited`: srt's profile with the kit's full list of mach-lookup denies inserted into the profile text inside the command string `wrapWithSandbox` returned (after srt's last mach-lookup allow, since Seatbelt applies the last matching rule). `ikeda` also read-denies `~/Library/Keychains` through srt configuration. These modify srt's generated profile text.
- `srt-default +outer`: srt's unedited command run inside a second `sandbox-exec` whose profile allows everything except the keychain services. This wraps srt's profile instead of editing it, and records whether macos lets the inner `sandbox-exec` apply at all.
- `lb-on`: `allowLocalBinding` set through srt configuration. Nothing edited.
- `+edited:own-port`: `allowLocalBinding` off, plus inserted rules that allow bind and accept and allow loopback connects to one port the host assigned in advance. This modifies srt's generated profile text. Seatbelt's ip filter takes a single port or `*`, so "only the ports this command bound" cannot be written, and an assigned port is the closest expressible rule.

The `+edited` and `+outer` variants are the candidate fallbacks the human decides on. The appendix of the results holds the full edited profile and the outer profile.

## Reading the results

The summary table gives each gate a verdict: PASS when every must-pass probe passed, FAIL when any failed, INCOMPLETE when one was skipped or errored, INFO for a gate with only observations. Each probe below it lists the variant, where it ran, the command, exit code, time, trimmed output (secrets, proxy credentials, this Mac's address, and your home path redacted), its verdict, and the criterion. Host controls are INFO when they work and ERROR when they do not, because then a failure inside srt proves nothing.

What decides each gate: G-0.1 is the `ikeda +edited` keychain probes plus curl, node, python3, and git under that variant, and the other variants are the evidence for the human's choice. G-0.4's "python with certifi" is requests, which honors `REQUESTS_CA_BUNDLE` (srt sets it to its CA), and is SKIP, so INCOMPLETE, if requests is not installed. A client that passes `certifi.where()` directly as cafile is recorded as INFO, unsupported under TLS termination, the same on both platforms. The curl row says whether Homebrew curl ran or only `/usr/bin/curl` was available. G-0.5a and G-0.15 are decided with `allowLocalBinding` off, and the `lb-on` and `own-port` rows show the trade. G-0.7's refusal rows say which layer refused: the kit's ask callback (IP literals and localhost names, as ikeda will refuse them, docs/evidence/G-0.7.md) or srt's resolved-address check. G-0.3 needs one mechanism with 100 of 100 clean runs and every command under 50 ms. G-0.2 and G-0.1 have host controls that show the probes do read the markers and the item outside srt.

## How the G-0.3 mechanisms work

Each wrapped command read-denies its own marker file `<id>.deny` through srt's `denyRead`, while the sibling `<id>.allow` stays readable. A reaper lists every pid and asks the kernel with `sandbox_check()` (in libsystem_sandbox) whether that process's sandbox denies the first file and allows the second. Only a process under that command's profile does both. Matches are stopped with SIGSTOP until no new one appears, then killed. Nothing is compiled.

Two reapers run the same check, 100 runs each, so the results show which way of shipping works on the managed Mac. `helpers/reaper.py` uses python ctypes and stays running, so a reap costs only the scan, but it needs a python3 that macos does not ship. `helpers/reaper-jxa.js` runs under `/usr/bin/osascript`, which is part of macos, but each request here starts one osascript process, so its cost is the round trip. `sandbox_check` is variadic, and on arm64 the JXA bridge cannot declare that, so the script fills the five remaining argument registers with unused values to put the path in the first stack slot, where a variadic argument goes. Each reaper's row records clean runs, survivors found three independent ways, timing, and how it would ship, and the Gatekeeper, MDM, quarantine, and code-signature facts follow.

## Testing on linux

`node spikes/macos-p0a/selftest.mjs` checks what does not need a Mac: srt's own macos profile generator (a pure function) with the kit's edits, shell quoting round trips of the edited and outer-layer commands, the ask callback's refusal of every spelling in docs/evidence/G-0.7.md, the report module, and the syntax of every helper. `node spikes/macos-p0a/kit.mjs --smoke --out <file>` runs the platform-independent probes (G-0.4, G-0.5, G-0.7, G-0.15) inside a real linux srt sandbox to exercise the driver, and skips the macos-only gates.
