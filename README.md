# ikeda

A sandboxed pi in auto mode: every shell command and file operation runs inside srt, an LLM judge moderates writes outside an allowlist and anything that leaves the machine, credentials stay with host-side brokers, and subagents get the same guarantees. One pi package, no forks or patches, linux and macos.

Status: designed, not yet built. Implementation starts with the P0 spikes in the plan.

Docs: `docs/problem.md` (requirements), `docs/design.md` (approach and decisions), `docs/plan.md` (phases and gates), `docs/reference/pi-and-srt-notes.md` (facts to recheck against the pins), `docs/future/swarms.md` (swarm ideas for later, not planned). Agents start at `AGENTS.md`.
