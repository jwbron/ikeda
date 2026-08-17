---
title: "references"
status: source list for the design doc, compiled 2026-08-17; the external claims in goals-and-shape.md trace to entries here
---

# References

Grouped by the design doc's landscape subsections. Each entry is the item or claim as it appeared in the research notes, then its sources. Dates are publication or access dates as recorded on 2026-08-17.

## Orchestration and protocols

- Claude Code subagents: https://code.claude.com/docs/en/sub-agents
- Claude Code agent teams: https://code.claude.com/docs/en/agent-teams
- Claude Code dynamic workflows: https://code.claude.com/docs/en/workflows, https://code.claude.com/docs/en/whats-new/2026-w22
- Claude Code cross-session messaging: https://code.claude.com/docs/en/cross-session-messaging
- Claude Code cloud sessions / Remote Control: https://code.claude.com/docs/en/claude-code-on-the-web, https://code.claude.com/docs/en/remote-control
- Claude Agent SDK: https://code.claude.com/docs/en/agent-sdk/hosting, https://code.claude.com/docs/en/agent-sdk/subagents, https://code.claude.com/docs/en/agent-sdk/hooks
- Claude Managed Agents: https://platform.claude.com/docs/en/managed-agents/overview, https://platform.claude.com/docs/en/managed-agents/multiagent-orchestration, https://www.anthropic.com/engineering/managed-agents
- MCP: https://modelcontextprotocol.io/specification/latest/changelog, https://blog.modelcontextprotocol.io/posts/2025-12-09-mcp-joins-agentic-ai-foundation/
- A2A: https://a2a-protocol.org/latest/specification/, https://github.com/a2aproject/A2A/releases, https://www.linuxfoundation.org/press/a2a-protocol-surpasses-150-organizations-lands-in-major-cloud-platforms-and-sees-enterprise-production-use-in-first-year
- ACP (Zed): https://agentclientprotocol.com/, https://github.com/agentclientprotocol/agent-client-protocol
- AG-UI: https://docs.ag-ui.com/introduction
- OpenAI Agents SDK / AgentKit: https://openai.github.io/openai-agents-python/multi_agent/, https://openai.github.io/openai-agents-python/human_in_the_loop/, https://developers.openai.com/api/docs/deprecations
- Google ADK: https://adk.dev/workflows/patterns/index.md, https://adk.dev/graphs/index.md, https://github.com/google/adk-python/releases
- LangGraph: https://docs.langchain.com/oss/python/langgraph/interrupts, https://docs.langchain.com/oss/python/langgraph/persistence
- Microsoft Agent Framework: https://learn.microsoft.com/en-us/agent-framework/overview/agent-framework-overview, https://devblogs.microsoft.com/agent-framework/microsoft-agent-framework-version-1-0/, https://github.com/microsoft/autogen
- AG2: https://github.com/ag2ai/ag2/releases
- CrewAI Flows: https://docs.crewai.com/en/concepts/flows
- flue (withastro): https://github.com/withastro/flue, https://flueframework.com/docs/guide/subagents/
- OpenHands: https://docs.openhands.dev/sdk/guides/task-tool-set.md, https://docs.openhands.dev/llms.txt
- pi core: https://github.com/earendil-works/pi/blob/main/packages/coding-agent/CHANGELOG.md, https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/containerization.md
- pi-subagents (nicobailon): https://github.com/nicobailon/pi-subagents
- Cursor cloud agents: https://cursor.com/docs/cloud-agent
- OpenAI Codex cloud: https://learn.chatgpt.com/docs/cloud
- Google Jules: https://jules.google/docs
- GitHub Copilot coding agent: https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-coding-agent
- Devin: https://docs.devin.ai/get-started/devin-intro.md, https://docs.devin.ai/llms.txt
- Amp: https://ampcode.com/manual
- 1: https://www.anthropic.com/engineering/multi-agent-research-system
- 3: https://techcommunity.microsoft.com/blog/appsonazureblog/context-engineering-lessons-from-building-azure-sre-agent/4481200
- Context loss and conflicting implicit decisions across parallel workers: Cognition, "Actions carry implicit decisions, and conflicting de: https://cognition.com/blog/dont-build-multi-agents, https://claude.com/blog/building-multi-agent-systems-when-and-how-to-use-them
- Sequential work degrades under multi-agent: Google Research/MIT measured +81% on parallelizable tasks but 39 to 70% degradation on sequen: https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/
- Coordination pathologies: "spawning 50 subagents for simple queries: https://arxiv.org/abs/2503.13657

## Sandboxing and security

- @anthropic-ai/sandbox-runtime (srt) 0.0.73, 2026-08-13: https://github.com/anthropic-experimental/sandbox-runtime
- bubblewrap 0.11.2, 2026-04-23: https://github.com/containers/bubblewrap
- Hardened Docker container (Anthropic recipe): https://code.claude.com/docs/en/agent-sdk/secure-deployment
- gVisor runsc release-20260810.0: https://gvisor.dev/docs/, https://raw.githubusercontent.com/google/gvisor/master/g3doc/user_guide/FAQ.md
- Firecracker 1.16.1, 2026-07-02: https://github.com/firecracker-microvm/firecracker
- Docker Sandboxes (sbx) 0.38.0, 2026-08-06: https://docs.docker.com/ai/sandboxes/
- Gondolin 0.12.0, 2026-05-19: https://github.com/earendil-works/gondolin
- NVIDIA OpenShell 0.0.106, 2026-08-14 (alpha): https://github.com/NVIDIA/OpenShell, https://docs.nvidia.com/openshell/about/overview
- Apple container 1.2.2, 2026-08-08: https://github.com/apple/container
- E2B (cloud): https://docs.e2b.dev/network/internet-access, https://github.com/e2b-dev/infra
- Daytona (cloud): https://www.daytona.io/docs/en/isolation
- Modal Sandboxes (cloud): https://modal.com/docs/guide/sandbox-networking
- Fly.io Sprites (cloud): https://docs.sprites.dev/concepts/networking
- srt as of 2026-08-17: https://registry.npmjs.org/@anthropic-ai/sandbox-runtime, https://code.claude.com/docs/en/sandboxing#limitations, https://code.claude.com/docs/en/sandbox-environments
- CaMeL (DeepMind, arXiv 2503.18813, 2025-03-24, v2 2025-06-24): a privileged LLM writes a program from the trusted query, a quarantined LL: https://arxiv.org/abs/2503.18813
- Willison: Dual LLM pattern (2023-04-25, ) and the lethal trifecta: private data + untrusted content + external communication (2025-06-16, ): https://simonwillison.net/2023/Apr/25/dual-llm-pattern/, https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/, https://ai.meta.com/blog/practical-ai-agent-security/
- OWASP: Top 10 for LLM Applications 2025 lists LLM01 Prompt Injection and LLM06 Excessive Agency (): https://genai.owasp.org/llm-top-10/, https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/, https://cycode.com/blog/owasp-top-10-agentic-applications/
- Model-side defenses (training or prompting): OpenAI instruction hierarchy (arXiv 2404.13208, 2024-04-19), Microsoft spotlighting (arXiv 2: https://research.google/pubs/an-introduction-to-googles-approach-for-secure-ai-agents/, https://code.claude.com/docs/en/sandboxing
- Capabilities and policy engines: CaMeL's enforcement is capability based: https://github.com/open-policy-agent/opa, https://github.com/cedar-policy/cedar, https://github.com/osohq/oso
- Agent identity and authz specs: MCP authorization revision 2026-07-28 makes MCP servers OAuth 2.1 resource servers, requires RFC 9728 pro: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization, https://www.okta.com/newsroom/press-releases/okta-announces-cross-app-access-partners/, https://auth0.com/blog/token-vault-with-organization-support-generally-available/, https://github.com/spiffe/spiffe
- GitHub primitives: installation access tokens expire after 1 hour and can be narrowed at mint time to specific repositories and permissio: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation, https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens, https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets
- Signing: gitsign v0.17.1 (2026-08-05) signs commits keylessly with a Sigstore OIDC identity (): https://github.com/sigstore/gitsign
- Anthropic's broker: Claude Code on the web keeps "git credentials or signing keys" out of the sandbox and authenticates "through a secure: https://code.claude.com/docs/en/self-hosted-environments-deploy
- Codex cloud: internet off in the agent phase by default: https://developers.openai.com/codex/cloud/agent-internet, https://developers.openai.com/codex/cloud/environments, https://developers.openai.com/codex/concepts/sandboxing
- Cursor Cloud Agents: Firecracker microVMs in a separate AWS account: https://cursor.com/docs/cloud-agent/security, https://cursor.com/docs/cloud-agent/security-network
- Copilot cloud agent: ephemeral GitHub Actions environment: https://docs.github.com/en/copilot/concepts/agents/cloud-agent/risks-and-mitigations, https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/customize-the-firewall
- Devin: org, personal, repo, and session-scoped secrets: https://docs.devin.ai/product-guides/oidc, https://docs.devin.ai/cli/sandbox
- Docker Sandboxes: secrets in the OS keychain, injected by the host proxy with proxy-managed sentinels: https://docs.docker.com/ai/sandboxes/security/credentials/, https://www.1password.dev/get-started/secure-ai-access, https://1password.com/press/2026/mar/1password-unified-access
- 2: https://docs.docker.com/ai/sandboxes/security/isolation/
- 8: https://arxiv.org/abs/2506.08837
- 10: https://passt.top/passt/about/, https://github.com/rootless-containers/slirp4netns
- 12: https://earendil-works.github.io/gondolin/

## Review, verification, and specs

- Bias taxonomy is stable: position, verbosity, self-preference, bandwagon, authority: https://arxiv.org/abs/2411.15594, https://arxiv.org/abs/2410.02736, https://arxiv.org/abs/2309.17012
- Self-preference is mostly familiarity: GPT-4 rated low-perplexity text higher regardless of author (2024-10-29): https://arxiv.org/abs/2410.21819
- 2026 audit of 21 judges, 541k judgments: raw agreement overstates skill by 34-41 kappa points: https://arxiv.org/html/2606.19544v1
- Inter-judge consensus is not human alignment: judges agree with each other (r~0.35) more than with humans (r~0.27-0.32) and score along a: https://arxiv.org/abs/2606.03043
- Judges are overconfident: https://arxiv.org/abs/2508.06225, https://arxiv.org/abs/2410.12784, https://arxiv.org/abs/2602.02219
- Code judging: CodeJudgeBench: thinking models beat trained judges, pairwise beats pointwise, response order alone changes accuracy (2025-: https://arxiv.org/abs/2507.10535, https://arxiv.org/abs/2504.15253
- Code review benchmarks and false positives: SWR-Bench (1000 real PRs: https://arxiv.org/abs/2509.01494, https://arxiv.org/html/2606.15689v1, https://arxiv.org/abs/2508.12358, https://arxiv.org/html/2601.18844v1, https://arxiv.org/abs/2412.18531, https://arxiv.org/html/2604.24525v1, https://arxiv.org/abs/2607.03316, https://arxiv.org/abs/2607.21997
- Origin: Du et al: https://arxiv.org/abs/2305.14325, https://arxiv.org/abs/2311.17371, https://arxiv.org/abs/2402.18272, https://arxiv.org/abs/2310.01798
- 2025-2026 failure modes converge: debate often lowers accuracy, with more correct-to-wrong than wrong-to-correct flips (2025-09-05) Contr: https://arxiv.org/html/2509.05396v1, https://arxiv.org/abs/2511.07784, https://arxiv.org/html/2605.00914v1, https://arxiv.org/abs/2606.00820, https://arxiv.org/abs/2606.01637, https://arxiv.org/abs/2608.02827, https://arxiv.org/abs/2510.07517
- What works: an evidence-auditing adjudicator over the reasoning tree beats majority vote by up to 5.5 points and recovers correct minorit: https://arxiv.org/html/2602.09341v1, https://arxiv.org/abs/2402.06782, https://arxiv.org/abs/2606.19826, https://arxiv.org/abs/2607.01661
- Verification and best-of-n: sampling plus self-verification lifted Gemini 1.5 Pro past o1-preview: https://arxiv.org/abs/2502.01839, https://arxiv.org/abs/2504.07164, https://arxiv.org/abs/2407.00215
- Vendor precision claims are not comparable: Martian's open benchmark (2026-02-26) is quoted with different snapshots by Greptile (Greptil: https://withmartian.com/post/code-review-bench-v0, https://www.greptile.com/content-library/greptile-martian-code-review-benchmark, https://www.cubic.dev/blog/cubic-is-the-best-ai-code-reviewer-on-martian-s-benchmark
- CodeRabbit: https://www.coderabbit.ai/blog/coderabbit-review-reads-a-pr-how-author-would-explain-it, https://www.coderabbit.ai/blog/how-coderabbit-delivers-accurate-ai-code-reviews-on-massive-codebases, https://docs.coderabbit.ai/reference/configuration, https://docs.coderabbit.ai/guides/learnings, https://www.coderabbit.ai/blog/coderabbit-tops-martian-code-review-benchmark
- Graphite Agent (ex Diamond; Cursor acquired Graphite 2025-12-19 https://graphite.com/blog/graphite-joins-cursor): https://graphite.com/blog/graphite-joins-cursor, https://graphite.com/features/ai-reviews, https://graphite.com/docs/ai-review-customization, https://www.braintrust.dev/customers/graphite
- GitHub Copilot code review: https://github.blog/changelog/2026-05-12-copilot-code-review-comment-experience-improvements/, https://github.blog/changelog/2026-08-07-copilot-code-review-effort-levels-are-generally-available/, https://github.blog/changelog/2026-07-17-copilot-code-review-customization-and-configurability-improvements/, https://docs.github.com/en/copilot/how-tos/use-copilot-agents/request-a-code-review/use-code-review, https://github.blog/ai-and-ml/github-copilot/60-million-copilot-code-reviews-and-counting/
- Cursor Bugbot: https://cursor.com/docs/bugbot, https://cursor.com/blog/building-bugbot, https://cursor.com/blog/bugbot-learning, https://cursor.com/blog/bugbot-autofix, https://cursor.com/blog/bugbot-updates-june-2026
- Greptile: https://www.greptile.com/docs/code-review/first-pr-review, https://www.greptile.com/docs/code-review/greptile-config-reference, https://www.greptile.com/docs/how-greptile-works/nitpicks, https://www.greptile.com/blog/greptile-v5
- OpenAI Codex review: https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/review/rubric.md, https://learn.chatgpt.com/docs/third-party/github, https://learn.chatgpt.com/docs/security.md, https://alignment.openai.com/scaling-code-verification/
- Google internal (AutoCommenter, Critique): https://arxiv.org/abs/2405.13565, https://research.google/blog/resolving-code-review-comments-with-ml/, https://cloud.google.com/blog/products/ai-machine-learning/memory-for-ai-code-reviews-using-gemini-code-assist
- Anthropic Claude Code Review: https://code.claude.com/docs/en/code-review, https://claude.com/blog/code-review
- Vendor CLIs converged on plan-then-execute: Claude Code best practices (Explore, Plan, Implement, Commit: https://code.claude.com/docs/en/best-practices, https://github.com/openai/codex/releases, https://developers.openai.com/cookbook/articles/codex_exec_plans, https://cursor.com/docs/agent/planning, https://developers.googleblog.com/plan-mode-now-available-in-gemini-cli/, https://alistairmavin.com/ears/, https://cucumber.io/docs/gherkin/reference/, https://docs.coderabbit.ai/issues/pr-validation.md, https://martinfowler.com/articles/exploring-gen-ai/sdd-3-tools.html, https://tessl.io/registry/tessl-labs/spec-driven-development
- Kiro (docs 2026-08-12) https://kiro.dev/docs/specs/: https://kiro.dev/docs/specs/, https://github.com/github/spec-kit, https://github.com/Fission-AI/OpenSpec, https://github.com/bmad-code-org/BMAD-METHOD/releases
- Verify: https://kiro.dev/docs/specs/correctness/
- Delphi (anonymous independent first round, controlled feedback, iteration): Rowe and Wright's review found Delphi beat statistical groups: https://www.sciencedirect.com/science/article/abs/pii/S0169207099000187, https://www.pnas.org/doi/10.1073/pnas.1008636108
- Structured analytic techniques (Key Assumptions Check, ACH, Devil's Advocacy, Red Team, premortem: https://www.cia.gov/resources/csi/static/Tradecraft-Primer-apr09.pdf, https://www.tandfonline.com/doi/abs/10.1080/02684527.2017.1400230, https://onlinelibrary.wiley.com/doi/full/10.1002/acp.3550
- LLM ordering evidence: GPT-4o meta-reviewers anchor on the first review more than human committees (0.255 vs 0.193) and conform more (202: https://arxiv.org/abs/2503.13879, https://www.mdpi.com/2076-3417/16/13/6715
- 10: https://arxiv.org/abs/2408.02442
- 12: https://github.com/Fission-AI/OpenSpec/releases

## Context, durability, and cost

- Guidance: https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents, https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices, https://claude.com/blog/lessons-from-building-claude-code-prompt-caching-is-everything, https://code.claude.com/docs/en/context-window
- Degradation numbers: https://www.trychroma.com/research/context-rot, https://arxiv.org/abs/2502.05167, https://arxiv.org/abs/2602.07962
- Compaction evidence: https://arxiv.org/abs/2508.21433, https://arxiv.org/abs/2605.18854, https://platform.claude.com/docs/en/build-with-claude/compaction
- Resident prefix vs just-in-time: https://www.anthropic.com/engineering/advanced-tool-use, https://www.anthropic.com/engineering/code-execution-with-mcp, https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus
- Anthropic: https://claude.com/blog/context-management, https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool, https://code.claude.com/docs/en/memory
- Letta/MemGPT: https://arxiv.org/abs/2310.08560, https://arxiv.org/abs/2504.13171
- mem0 (2025-04-28, ): 26% relative gain over OpenAI memory and 91% lower p95 latency, yet its full-context baseline scored J=72.90 (about: https://arxiv.org/abs/2504.19413
- Zep/Graphiti (2025-01-20, ): LongMemEval with gpt-4o: full context 60.2% (28.9 s) vs Zep 71.2% (2.58 s), "up to 18.5%" gain, 90% latency: https://arxiv.org/abs/2501.13956
- Distilled memory vs replay is task dependent: MemoryAgentBench (v4 2026-06-28) has long-context Claude 3.7 Sonnet at 59.7 accurate-retrie: https://arxiv.org/abs/2507.05257, https://arxiv.org/abs/2510.04618
- Deterministic assembly: https://github.com/humanlayer/12-factor-agents
- Temporal (server 1.31.2): Event History is "an append-only log of Events": https://docs.temporal.io/workflow-execution/event, https://docs.temporal.io/activity-definition, https://temporal.io/blog/improving-java-sdk-codex-openai, https://temporal.io/resources/case-studies/replit-uses-temporal-to-power-replit-agent-reliably-at-scale
- Restate (1.7.3): single binary: https://docs.restate.dev/develop/ts/journaling-results
- DBOS (Python 2.29.0): library: https://docs.dbos.dev/architecture
- Inngest (1.41.1): memoized steps: https://www.inngest.com/docs/learn/how-functions-are-executed
- LangGraph (1.2.11): checkpoint per super-step keyed by thread_id: https://github.com/langchain-ai/open-swe
- pi's own log (@earendil-works/pi-coding-agent 0.84.2, 2026-08-14): JSONL with a header version, tree via id/parentId, entry types includi: https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/session-format.md
- Anthropic (, , fetched 2026-08-17): cache write 1.25x base input for the 5-minute TTL, 2x for the 1-hour TTL, cache read 0.1x: https://platform.claude.com/docs/en/about-claude/pricing, https://platform.claude.com/docs/en/build-with-claude/prompt-caching, https://developers.openai.com/api/docs/guides/prompt-caching, https://ai.google.dev/gemini-api/docs/pricing
- Sonnet 5's $2/$10 introductory price is now permanent (Opus 4.8: $5/$25, 1,024-token cache minimum): https://platform.claude.com/docs/en/about-claude/models/overview
- OTel GenAI semconv (fetched 2026-08-17): Status: Development: https://github.com/open-telemetry/semantic-conventions-genai
- Products (fetched 2026-08-17): Langfuse (MIT core: https://platform.claude.com/docs/en/manage-claude/usage-cost-api, https://code.claude.com/docs/en/monitoring-usage
- Budget patterns (docs fetched 2026-08-17): Console workspaces get monthly spend limits (): https://platform.claude.com/docs/en/manage-claude/workspaces, https://platform.claude.com/docs/en/managed-agents/budgets, https://code.claude.com/docs/en/agent-sdk/cost-tracking, https://docs.litellm.ai/docs/proxy/users
- 6: https://arxiv.org/abs/2605.24660
- 9: https://cqrs.files.wordpress.com/2010/11/cqrs_documents.pdf

## Libraries and the pi ecosystem

- Method: npm search API keywords:pi-package paged to exhaustion (5,247 unique packages: https://pi.dev/packages
- better-sqlite3; node:sqlite (13.0.3 (2026-08-05); built-in): https://nodejs.org/docs/latest-v24.x/api/sqlite.html
- pi-ai catalog (packages/ai/src/models.generated.ts; note added on review 2026-08-17: the anthropic entries live in packages/ai/src/provid: https://models.dev/api.json
- vitest; node:test + tsx: https://nodejs.org/docs/latest-v24.x/api/typescript.html
