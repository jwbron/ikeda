# ikeda

ikeda is a single pi package for running coding agents unattended in auto mode on your host machine, editing files in place with open internet access, without exposing credentials or maintaining forks of pi or its sandbox runtime. It targets Linux and macOS.

ikeda is in active development and not yet ready for daily cutover. Core runtime components are built and passing automated tests, while real-sandbox conformance on both platforms and live integration checks are still ahead.

## Why ikeda exists

Running a coding agent unattended requires letting it edit repositories, install packages, read documentation across the web, push feature branches, and open pull requests. Clicking approve on every shell command and HTTP request defeats the point of auto mode, while handing the agent raw host access and API tokens means a single prompt injection in a web page, issue, or dependency can steal credentials or tamper with shell startup files and git hooks.

ikeda replaces an earlier pi security layer that worked day to day but depended on other plugins' internals and patched copies of pi, a subagent plugin, and srt (the sandbox runtime). Every pi upgrade risked breaking containment. Keeping everything in one unpatched package over documented pi APIs keeps the same workflow (pi on the host, in-place host edits, per-directory sandboxing, host-side credential brokers) while turning a pi upgrade into a pin bump and a conformance run.

## How it works

```
host
  launcher (shell alias): checks pi's version, strips secrets and proxy variables, verifies ikeda loaded
  pi process, ikeda extension loaded at user scope
    bash tool, ! commands ----> srt, one profile per command (bwrap on Linux, Seatbelt on macOS)
    read, write, edit, grep,
    find, ls -----------------> ikeda-fs worker inside srt
    post-command scan --------> reverts new protected files, keeps a quarantine copy
    srt proxy ----------------> first contact with a host and over-budget traffic go to the judge
    git and gh brokers -------> hold credentials in memory, inject them only on verified host requests
    judge --------------------> a pinned model through pi's model registry
    subagent tool ------------> isolated child pi processes with their own sandbox, brokers, and judge
sandbox: no credentials, no DNS, no keychain or socket IPC, an allowlisted environment
```

Every action passes through two planes. The deterministic plane runs first with no model calls: it enforces the OS sandbox profile (`bwrap` on Linux, Seatbelt on macOS), blocks reads of credential stores, ikeda's own state, and pi's agent directory, blocks private and loopback network destinations, protects persistence surfaces (shell startup files, git hooks, agent configuration, `PATH` directories), and enforces a repository floor (no writes to default branches, no ref deletions, no force-updates of branches the session did not create, no repository administration changes). Writes to persistence surfaces, CI configuration changes, and writes to public targets after the session has read private data always go to a human confirmation dialog.

Anything the deterministic plane leaves open goes to the judged plane: one LLM judge guided by one plain-language user policy. It decides writes outside the allowlist, the first request to each new host before DNS resolution, traffic past per-host or session read budgets, and writes through the brokers. Its only source of authority is text the human typed (plus matched answers to `ask_user_question`). Everything else (commands, request bodies, tool output, pasted blocks) is placed in an untrusted section. The judge answers allow or deny, never "ask", and any judge outage fails closed.

Credentials never enter the sandbox. Authenticated `git` fetches and pushes and `gh` operations route through host-side brokers inside the pi process that hold tokens in memory, require a per-session capability token, regenerate outbound git push packs on the host, and track private-to-public repository visibility across the session tree. A sandboxed `gh` shim exposes a focused v0 set of pull-request and issue operations plus read-only `gh api`, while generic third-party API brokers and background servers are deferred to after v0.

Built-in file tools (`read`, `write`, `edit`, `grep`, `find`, `ls`) run inside a dedicated `ikeda-fs` worker inside `srt` rather than in pi's host process, so the kernel enforces the same read/write rules and symlink-swap checks as shell commands. Subagents run as isolated child pi processes with their own sandbox, worker, brokers, and judge, share budgets and first-contact state through the root session, refuse off-machine writes by default, and preserve uncommitted worktree changes on local salvage refs. If containment cannot be established or is lost at any point, the session closes and every tool call is blocked.

## Security boundaries and residual risks

ikeda targets a well-meaning agent that cuts corners and prompt injection arriving through anything the agent reads. It does not defend against a hostile local user, a malicious extension installed by the user, or kernel exploits. The full security model and residual risks live in [docs/design.md](docs/design.md), and the main boundaries are summarized below.

- pi itself, other extensions, and in-process MCP clients run on the host outside `srt`. ikeda refuses tools from other extensions unless the user policy declares them, and declared tools still run unsandboxed.
- The judge can make mistakes in either direction. Deterministic floors, protected-path prompts, and git history bound the impact.
- Small amounts of data can leave within read budgets to hosts the judge allowed, and secrets in arbitrary files outside known credential stores are bounded only by those budgets.
- On Linux, a newly created secret file outside the writable roots stays readable until ikeda's secret-file index refreshes (at the next user turn, or within 5 minutes), whereas macOS kernel patterns cover it immediately.
- A foreground command can briefly plant a protected file or an unallowed `.git/config` key before the post-command scan reverts and quarantines it when the command exits.
- In TUI mode, raw bracketed pastes are separated before pi's editor strips them, while RPC mode and edited pastes rely on heuristics.

## Current state

Core runtime phases P0 through P8 are complete and independently reviewed: sandboxed shell and file worker, post-command scan, human approval lane, LLM judge, open-network plane, `git` and `gh` brokers, and isolated subagents with shared session-tree state. P9 macOS completion is underway (`bea8849` added the macOS `setsid` launcher fallback and cross-platform `srt` test portability, and `0b23e6a` fixed the macOS 27.2.1 `execve` `SIGSTOP` drop in the macOS process reaper alongside the `gh-broker` parallel-load timeout flake). On macOS, 2,423 unit and plugin tests (68 files), 164 real-`pi` RPC tests (12 files), and all 13 real-`srt` test files pass solo against pinned `pi` 1.8.0 and `srt` 0.0.83. The macOS process reaper now achieves 100 of 100 clean kills with 0 survivors under full 25-file parallel load and passes 14 of 14 solo including the 150 ms budget (only the 150 ms wall-clock budget exceeds 150 ms under full 25-file CPU saturation).

Still ahead before daily use (`unverified:`):

- Live interactive `launcher/ikeda-pi.sh` `pi` 1.8.0 integration smoke test on macOS.
- Live LLM judge evaluations (`cloudflare-ai-gateway/claude-sonnet-5-5`) against the adversarial and benign benchmark suites.
- Live GitHub broker checks against a scratch repository (`git push` and `gh pr create`).
- Full Linux `npm run check:all && npm run check:pi` conformance suite and dogfood sessions on both platforms.

Linux and macOS share the same security outcomes in the conformance suite. On macOS, `pip`, `brew`, Go module fetches under TLS termination, and sandboxed local port binding are unsupported in v0 (`uv` covers Python packages, and background servers return after v0).

## Work Mac setup

Setting up ikeda on a managed work Mac requires only Homebrew, no admin rights, and no personal secrets (using an employer-allowed model provider such as `cloudflare-ai-gateway/claude-sonnet-5-5`).

Install the host prerequisites with Homebrew (plus Homebrew `python3` for the macOS process reaper):

```sh
brew install node ripgrep fd gitleaks curl python3
```

Install the pinned `pi` 1.8.0 binary into ikeda's macOS state directory so no package manager updates it behind ikeda's back:

```sh
npm install --global --prefix "$HOME/Library/Application Support/ikeda/pi/1.8.0" @earendil-works/pi-coding-agent@1.8.0
```

In this repository checkout, run `npm run setup` to install dependencies and git hooks, then alias `pi` in your shell startup file to ikeda's launcher:

```sh
alias pi='/path/to/ikeda/launcher/ikeda-pi.sh'
```

Disable any top-level user `pi` extension that overrides built-in tool names (such as a built-in tool renderer) so ikeda's tool-ownership gate passes at startup.

## Next steps

- Run the live `launcher/ikeda-pi.sh` `pi` 1.8.0 integration smoke test on macOS and the live judge model evaluations (`cloudflare-ai-gateway/claude-sonnet-5-5`).
- Run the live GitHub scratch-repository checks and the full Linux `npm run check:all && npm run check:pi` conformance suite.
- Cut over from the previous setup on both machines, publish the `pi` upgrade runbook, and verify the first real `pi` pin bump.

## Documentation and contributing

Start with [AGENTS.md](AGENTS.md) for conventions, test layers, and prose rules. Run `npm run setup` to install dependencies and git hooks, and `npm run check` for the offline gate (biome, TypeScript, boundary, pin, and prose checks plus unit and plugin tests). There is no CI, so every check runs on a developer machine.

The docs under `docs/` form a traceable chain:

- [docs/problem.md](docs/problem.md): requirements, constraints, and threat model.
- [docs/design.md](docs/design.md): architecture, two-plane model, security model, residual risks, and decisions.
- [docs/plan.md](docs/plan.md): phased build plan, gates, and fallbacks.
- [docs/status.md](docs/status.md): one-page summary of current progress and items waiting on the human.
- [docs/ledger.md](docs/ledger.md): complete record of deviations from plan or design, extras, and deferrals with their security effect.
- [docs/evidence/](docs/evidence/): measurements and verification artifacts for completed gates and findings.
- [docs/reference/pi-and-srt-notes.md](docs/reference/pi-and-srt-notes.md): verified `pi` and `srt` implementation facts.
