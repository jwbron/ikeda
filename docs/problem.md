---
title: "ikeda: problem statement"
status: accepted, 2026-12-02. First link in the chain: problem statement (this doc), design (design.md), plan (plan.md), phased implementation
---

# ikeda: problem statement

## The problem

The human runs pi coding agents all day, in repositories and in the home directory, on a linux laptop and on an employer-managed macos laptop. The agents need to work unattended, change files anywhere on the machine, reach the network freely, and use services such as GitHub and Jira. Today that runs on a pi security layer the human maintains, called the previous setup below (pi on the host, srt around each shell command, per-directory sandboxing, brokers for git and gh, an auto-review judge).

That layer works but is fragile. It depends on internals of pi-permission-system and other plugins, and it ships patched copies of the pi SDK, pi-subagents, and srt. Approvals are ferried between parent and child sessions through private service symbols. Each pi upgrade risks breaking one of those couplings, and repairing them means maintaining forks. Subagent support is the most fragile part.

The goal is a sandboxed pi that keeps what the human likes about the previous setup (pi on the host, host files modified in place, per-directory sandboxing, the brokers) and removes the fragility, as one pi package named ikeda.

## Requirements

Each requirement has an id that the design doc and the plan trace to.

R-1, auto mode. Agents work without routine approval prompts. Constant manual approvals are not acceptable. A human sees a prompt only for rare, high-consequence actions or after repeated denials.

R-2, broad local reach. Agents can modify almost anything on the machine, including files outside the current repository and in the home directory. A blocklist sets the hard limit, and the blocklist is "within reason", not a narrow allowlist.

R-3, two planes. A deterministic plane (sandboxing, blocklists, protocol checks) enforces hard limits without a model. A judged plane, an LLM judge, moderates what the deterministic plane leaves open: local writes outside an allowlist, and anything that leaves the machine. The judge covers tool calls as well as network traffic: shell commands, file tools, MCP tools, web tools, and calls to external services.

R-4, full network access. Agents can reach the internet. Blocking the network, or limiting it to a fixed allowlist, is not acceptable. Interaction with external services and sites (web fetch, curl, MCP, anything) is moderated by the judge rather than blocked.

R-5, zero credentials in the sandbox. No credential is readable from inside the sandbox in any form. Every credential is injected outside the sandbox.

R-6, service rules as judge policy. Service-specific rules (which GitHub repositories and branches, what kind of comments) are written as plain-language judge policy rather than as custom allow and deny lists from the start. Deterministic rules are added where the judge proves unreliable. The hard limits of R-3 (for example, never writing to a repository's default branch) are not service rules in this sense and may be deterministic from the start.

R-7, subagents. Subagents work, with the same guarantees as the root session, without depending on another plugin's internals.

R-8, fail closed. When containment cannot be established or is lost, tool use stops, as it does in the previous setup.

R-9, linux and macos. ikeda runs on both, behaving as close to identically as possible without weakening security on either.

R-10, no forks. No fork or patch of pi, srt, or any plugin. A pi upgrade is a pin bump plus a conformance run, not a repair job.

R-11, one plugin. ikeda ships as a single pi package.

R-12, minimal custom code. Prefer off-the-shelf components where they fit, and keep what ikeda maintains small. Rolling its own judge is acceptable.

## Constraints

Human constraint: pi runs on the host, as in the previous setup, and modifies host files in place, with sandboxing applied per directory. The human stated this preference during the design conversation.

The work macos laptop is employer-managed. No personal secrets or keys go onto it, and setup there must not need admin rights beyond what Homebrew needs. On 2026-12-02 it had no system proxy configured, and github.com presented a certificate from a public authority (Sectigo), so no TLS interception was seen. ikeda must keep working if that changes.

The ikeda repository runs no CI. Every check runs on the developer's machines, and the macos run is manual.

Pins (pi, srt, dependencies) are bumped only by the human.

## Threat model

In scope: a well-meaning agent that takes shortcuts under pressure, and prompt injection through anything the agent reads (web pages, issues, files, tool output, other agents' output).

Out of scope: a hostile local user (the same user can edit the policy), a malicious pi extension the user installed, and kernel exploits.

## What success looks like

The human uses ikeda as the daily driver on both machines for a week, in auto mode, with these results.

Routine work in a repository (editing code, running tests and builds, installing dependencies, reading docs on the web, pushing a branch and opening a PR) needs no human prompt, and routine work in the home directory (editing and committing dotfiles) needs at most an occasional one, as shown by a record of every prompt and what triggered it.

Automated checks show, on both platforms, that no credential is readable from inside the sandbox through any route the suite probes (R-5), that every always-denied path stays denied (R-2, R-3), and that the hard limits hold, such as refusing pushes to a default branch (R-3).

A real pi upgrade takes one pin bump and one run of those checks per platform, with no source changes unless pi changed an API ikeda depends on.

Subagents run in parallel with at least the root's denials and the same judge.

## Non-goals

Swarms, a review plane, contracts, and evals. An earlier ikeda design covered them, and it was set aside on 2026-12-02 for this smaller scope. If they return, they build on this, starting from `future/swarms.md`.

Virtual-machine isolation, and protection against a hostile local user.

## Where the decisions so far came from

The human's statements during the 2026-12-02 design conversation: auto mode is mandatory, network access cannot be lost, the judge covers tool calls as well as network traffic, the previous setup's shape is preferred minus its srt fragility, subagents must work, zero credentials in the sandbox with injection outside it, service rules in the judge's policy, one plugin named ikeda, fail-closed paths like the previous setup, macos support as close to linux as possible, and git and gh brokers are welcome.
