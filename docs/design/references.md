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
- pi-subagents (nicobailon) 0.50.0, 2026-08-15: https://github.com/nicobailon/pi-subagents
- Cursor cloud agents: https://cursor.com/docs/cloud-agent
- OpenAI Codex cloud: https://learn.chatgpt.com/docs/cloud
- Google Jules: https://jules.google/docs
- GitHub Copilot coding agent: https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-coding-agent
- Devin: https://docs.devin.ai/get-started/devin-intro.md, https://docs.devin.ai/llms.txt
- Amp: https://ampcode.com/manual
- Orchestrator-worker with isolated contexts as the default shape: Anthropic's research system (2025-06-13): https://www.anthropic.com/engineering/multi-agent-research-system
- Handoffs demoted: Microsoft's Azure SRE team found problems needing more than four handoffs almost always failed (2025-12-26): https://techcommunity.microsoft.com/blog/appsonazureblog/context-engineering-lessons-from-building-azure-sre-agent/4481200
- Context loss and conflicting implicit decisions across parallel workers: Cognition, "Actions carry implicit decisions, and conflicting decisions carry bad results" (2025-06-12); Anthropic's 2026 follow-up on context loss, routing errors, and the verifiers' "early victory problem" (2026-01-23): https://cognition.com/blog/dont-build-multi-agents, https://claude.com/blog/building-multi-agent-systems-when-and-how-to-use-them
- Sequential work degrades under multi-agent: Google Research/MIT measured +81% on parallelizable tasks but 39 to 70% degradation on sequential planning, and independent agents amplified errors 17.2x versus 4.4x with centralized coordination (arXiv 2512.08296, 2025-12-09; blog 2026-01-28): https://research.google/blog/towards-a-science-of-scaling-agent-systems-when-and-why-agent-systems-work/
- Coordination pathologies: "spawning 50 subagents for simple queries" (Anthropic, 2025-06-13); the MAST taxonomy of 14 failure modes in three groups over 1600-plus traces (arXiv 2503.13657, updated 2025-10-26): https://arxiv.org/abs/2503.13657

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
- CaMeL (DeepMind, arXiv 2503.18813, 2025-03-24, v2 2025-06-24): a privileged LLM writes a program from the trusted query, a quarantined LLM parses untrusted data without tools, and an interpreter tracks provenance and enforces capability policies at each tool call; 77% of AgentDojo tasks solved with provable security versus 84% undefended: https://arxiv.org/abs/2503.18813
- Willison: the Dual LLM pattern (2023-04-25) and the lethal trifecta of private data plus untrusted content plus external communication (2025-06-16); Meta's Agents Rule of Two (2025-10-31): https://simonwillison.net/2023/Apr/25/dual-llm-pattern/, https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/, https://ai.meta.com/blog/practical-ai-agent-security/
- OWASP: Top 10 for LLM Applications 2025 lists LLM01 Prompt Injection and LLM06 Excessive Agency; Top 10 for Agentic Applications 2026 (announced 2025-12-09), entry names via cycode: https://genai.owasp.org/llm-top-10/, https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/, https://cycode.com/blog/owasp-top-10-agentic-applications/
- Model-side defenses (training or prompting): OpenAI instruction hierarchy (arXiv 2404.13208, 2024-04-19), Microsoft spotlighting (arXiv 2403.14720, 2024-03-20), Google's approach for secure AI agents (2025-06, deterministic policy enforcement outside the model as layer 1), and Anthropic's docs calling the auto-mode classifier "a per-action control, not an isolation boundary": https://research.google/pubs/an-introduction-to-googles-approach-for-secure-ai-agents/, https://code.claude.com/docs/en/sandboxing
- Capabilities and policy engines: CaMeL's enforcement is capability based; OPA, Cedar, and oso are the general-purpose policy engines: https://github.com/open-policy-agent/opa, https://github.com/cedar-policy/cedar, https://github.com/osohq/oso
- Agent identity and authz specs: MCP authorization revision 2026-07-28 makes MCP servers OAuth 2.1 resource servers and requires RFC 9728 protected-resource metadata and RFC 8707 resource indicators; Okta Cross App Access; Auth0 Token Vault (GA 2026-06-11); SPIFFE: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization, https://www.okta.com/newsroom/press-releases/okta-announces-cross-app-access-partners/, https://auth0.com/blog/token-vault-with-organization-support-generally-available/, https://github.com/spiffe/spiffe
- GitHub primitives: installation access tokens expire after 1 hour and can be narrowed at mint time to specific repositories and permissions; fine-grained PATs (personal access tokens) with a 30-day default expiry; rulesets with most-restrictive-wins and bypass lists: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation, https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens, https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets
- Signing: gitsign v0.17.1 (2026-08-05) signs commits keylessly with a Sigstore OIDC identity: https://github.com/sigstore/gitsign
- Anthropic's broker: Claude Code on the web keeps "git credentials or signing keys" out of the sandbox and authenticates "through a secure proxy using scoped credentials"; the self-hosted guidance mints short-lived least-scoped push tokens per session and restricts pushes with a ruleset: https://code.claude.com/docs/en/self-hosted-environments-deploy
- Codex cloud: internet off in the agent phase by default: https://developers.openai.com/codex/cloud/agent-internet, https://developers.openai.com/codex/cloud/environments, https://developers.openai.com/codex/concepts/sandboxing
- Cursor Cloud Agents: Firecracker microVMs in a separate AWS account: https://cursor.com/docs/cloud-agent/security, https://cursor.com/docs/cloud-agent/security-network
- Copilot cloud agent: ephemeral GitHub Actions environment: https://docs.github.com/en/copilot/concepts/agents/cloud-agent/risks-and-mitigations, https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/customize-the-firewall
- Devin: org, personal, repo, and session-scoped secrets: https://docs.devin.ai/product-guides/oidc, https://docs.devin.ai/cli/sandbox
- Docker Sandboxes: secrets in the OS keychain, injected by the host proxy with proxy-managed sentinels: https://docs.docker.com/ai/sandboxes/security/credentials/, https://www.1password.dev/get-started/secure-ai-access, https://1password.com/press/2026/mar/1password-unified-access
- A microVM tier for roles that both read untrusted content and can push: Docker Sandboxes' isolation model: https://docs.docker.com/ai/sandboxes/security/isolation/
- The six design patterns for securing LLM agents against prompt injections (arXiv 2506.08837, 2025-06-10): https://arxiv.org/abs/2506.08837
- Linux network alternatives to srt's model: pasta and slirp4netns give the namespace general NAT egress that must be firewalled separately: https://passt.top/passt/about/, https://github.com/rootless-containers/slirp4netns
- Gondolin boots in under a second, so per-task VMs are not blocked by latency on a laptop: https://earendil-works.github.io/gondolin/

## Review, verification, and specs

- Bias taxonomy is stable: position, verbosity, self-preference, bandwagon, authority: https://arxiv.org/abs/2411.15594, https://arxiv.org/abs/2410.02736, https://arxiv.org/abs/2309.17012
- Self-preference is mostly familiarity: GPT-4 rated low-perplexity text higher regardless of author (2024-10-29): https://arxiv.org/abs/2410.21819
- 2026 audit of 21 judges, 541k judgments: raw agreement overstates skill by 34-41 kappa points: https://arxiv.org/html/2606.19544v1
- Inter-judge consensus is not human alignment: judges agree with each other (r~0.35) more than with humans (r~0.27-0.32) and score along a: https://arxiv.org/abs/2606.03043
- Judges are overconfident: https://arxiv.org/abs/2508.06225, https://arxiv.org/abs/2410.12784, https://arxiv.org/abs/2602.02219
- Code judging: CodeJudgeBench, where thinking models beat trained judges, pairwise beats pointwise, and response order alone changes accuracy (2025-07-14); JETTS, where judges rerank competitively but their critiques do not steer refinement (ICML 2025): https://arxiv.org/abs/2507.10535, https://arxiv.org/abs/2504.15253
- Code review benchmarks and false positives: SWR-Bench (1000 real PRs, 500 clean; best F1 19.38%, 1.10 to 7.60 false comments per clean PR; 2025-09-01), the five-model study (F1 0.847 on synthetic bugs to 0.066 on real PRs, 2026-04), verifying code against natural-language specs (ASE 2025 NIER), Tencent's hybrid LLM plus static analysis, and the field studies of bot comment resolution (2026-07-03, 2026-07-24): https://arxiv.org/abs/2509.01494, https://arxiv.org/html/2606.15689v1, https://arxiv.org/abs/2508.12358, https://arxiv.org/html/2601.18844v1, https://arxiv.org/abs/2412.18531, https://arxiv.org/html/2604.24525v1, https://arxiv.org/abs/2607.03316, https://arxiv.org/abs/2607.21997
- Origin: Du et al. (2023-05-23); Smit et al. (ICML 2024, MAD does not reliably beat self-consistency); Wang et al. (2024-02-28, one agent with strong demonstrations matches the best discussion method); Huang et al. (ICLR 2024, intrinsic self-correction often degrades answers): https://arxiv.org/abs/2305.14325, https://arxiv.org/abs/2311.17371, https://arxiv.org/abs/2402.18272, https://arxiv.org/abs/2310.01798
- 2025-2026 failure modes converge: debate often lowers accuracy, with more correct-to-wrong than wrong-to-correct flips (2025-09-05); majority pressure suppresses correction (2025-11-11); isolated self-correction beat debate at 2 to 3x fewer tokens (2026-04-29); conformity flips (2026-05-30); "verify peer answers rather than aggregate them" (2026-06-01); a phase transition to biased consensus (ICML 2026); anonymizing peers reduces identity-weighted updating (2025-10-08, rev. 2026-04-09): https://arxiv.org/html/2509.05396v1, https://arxiv.org/abs/2511.07784, https://arxiv.org/html/2605.00914v1, https://arxiv.org/abs/2606.00820, https://arxiv.org/abs/2606.01637, https://arxiv.org/abs/2608.02827, https://arxiv.org/abs/2510.07517
- What works: an evidence-auditing adjudicator over the reasoning tree beats majority vote by up to 5.5 points and recovers correct minority answers 65 to 82% of the time (2026-02-10); adversarial debate lifts weak-judge accuracy 48% to 76% (ICML 2024); one honest heterogeneous peer cut harmful revisions 89% to 35% (2026-06-18); private evidence per agent restores value where identical inputs herd (2026-07-02): https://arxiv.org/html/2602.09341v1, https://arxiv.org/abs/2402.06782, https://arxiv.org/abs/2606.19826, https://arxiv.org/abs/2607.01661
- Verification and best-of-n: sampling plus self-verification lifted Gemini 1.5 Pro past o1-preview (2025-02-03); R2E-Gym's hybrid verifier reaches 51% on SWE-Bench Verified (2025-04-09); CriticGPT's human plus critic teams hallucinated fewer bugs than critics alone (2024-06-28): https://arxiv.org/abs/2502.01839, https://arxiv.org/abs/2504.07164, https://arxiv.org/abs/2407.00215
- Vendor precision claims are not comparable: Martian's open benchmark (2026-02-26) is quoted with different snapshots by Greptile (Greptile F1 60.8, Codex 59.4, CodeRabbit 57.5; 2026-07-30) and by cubic with a different ranking (2026-08-04): https://withmartian.com/post/code-review-bench-v0, https://www.greptile.com/content-library/greptile-martian-code-review-benchmark, https://www.cubic.dev/blog/cubic-is-the-best-ai-code-reviewer-on-martian-s-benchmark
- CodeRabbit: https://www.coderabbit.ai/blog/coderabbit-review-reads-a-pr-how-author-would-explain-it, https://www.coderabbit.ai/blog/how-coderabbit-delivers-accurate-ai-code-reviews-on-massive-codebases, https://docs.coderabbit.ai/reference/configuration, https://docs.coderabbit.ai/guides/learnings, https://www.coderabbit.ai/blog/coderabbit-tops-martian-code-review-benchmark
- Graphite Agent (ex Diamond; Cursor acquired Graphite 2025-12-19): https://graphite.com/blog/graphite-joins-cursor, https://graphite.com/features/ai-reviews, https://graphite.com/docs/ai-review-customization, https://www.braintrust.dev/customers/graphite
- GitHub Copilot code review: https://github.blog/changelog/2026-05-12-copilot-code-review-comment-experience-improvements/, https://github.blog/changelog/2026-08-07-copilot-code-review-effort-levels-are-generally-available/, https://github.blog/changelog/2026-07-17-copilot-code-review-customization-and-configurability-improvements/, https://docs.github.com/en/copilot/how-tos/use-copilot-agents/request-a-code-review/use-code-review, https://github.blog/ai-and-ml/github-copilot/60-million-copilot-code-reviews-and-counting/
- Cursor Bugbot: https://cursor.com/docs/bugbot, https://cursor.com/blog/building-bugbot, https://cursor.com/blog/bugbot-learning, https://cursor.com/blog/bugbot-autofix, https://cursor.com/blog/bugbot-updates-june-2026
- Greptile: https://www.greptile.com/docs/code-review/first-pr-review, https://www.greptile.com/docs/code-review/greptile-config-reference, https://www.greptile.com/docs/how-greptile-works/nitpicks, https://www.greptile.com/blog/greptile-v5
- OpenAI Codex review: https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/review/rubric.md, https://learn.chatgpt.com/docs/third-party/github, https://learn.chatgpt.com/docs/security.md, https://alignment.openai.com/scaling-code-verification/
- Google internal (AutoCommenter, Critique): https://arxiv.org/abs/2405.13565, https://research.google/blog/resolving-code-review-comments-with-ml/, https://cloud.google.com/blog/products/ai-machine-learning/memory-for-ai-code-reviews-using-gemini-code-assist
- Anthropic Claude Code Review: https://code.claude.com/docs/en/code-review, https://claude.com/blog/code-review
- gh-aw output sanitizer (the actions sanitizer whose tests cover it and contain no injection cases): `actions workflows/review/lib/sanitizer-normalize.ts`, read locally in Khan/actions.
- Vendor CLIs converged on plan-then-execute: Claude Code best practices (Explore, Plan, Implement, Commit; 2026-08-14), Codex plan mode and ExecPlans, Cursor Plan Mode, Gemini CLI plan mode (2026-03-11); the EARS and Gherkin requirement formats; CodeRabbit PR validation; Böckeler's spec-first, spec-anchored, spec-as-source taxonomy (2025-10-15) and Tessl's pivot: https://code.claude.com/docs/en/best-practices, https://github.com/openai/codex/releases, https://developers.openai.com/cookbook/articles/codex_exec_plans, https://cursor.com/docs/agent/planning, https://developers.googleblog.com/plan-mode-now-available-in-gemini-cli/, https://alistairmavin.com/ears/, https://cucumber.io/docs/gherkin/reference/, https://docs.coderabbit.ai/issues/pr-validation.md, https://martinfowler.com/articles/exploring-gen-ai/sdd-3-tools.html, https://tessl.io/registry/tessl-labs/spec-driven-development
- Spec tools: Kiro (docs 2026-08-12), Spec Kit (v0.16.4, 2026-08-14), OpenSpec (v1.9.0, 2026-08-13), BMAD v6.11 (2026-08-10): https://kiro.dev/docs/specs/, https://github.com/github/spec-kit, https://github.com/Fission-AI/OpenSpec, https://github.com/bmad-code-org/BMAD-METHOD/releases
- Verify: Kiro Correctness: https://kiro.dev/docs/specs/correctness/
- Delphi (anonymous independent first round, controlled feedback, iteration): Rowe and Wright's review found Delphi beat statistical groups 12:2 and interacting groups 5:1 (Int. J. Forecasting 1999); Lorenz et al. (PNAS 2011) found even mild exposure to others' estimates shrinks diversity and undermines crowd accuracy: https://www.sciencedirect.com/science/article/abs/pii/S0169207099000187, https://www.pnas.org/doi/10.1073/pnas.1008636108
- Structured analytic techniques (Key Assumptions Check, ACH, Devil's Advocacy, Red Team, premortem; CIA primer 2009); Chang et al. (2018) note nobody has measured whether they reduce bias or noise; Dhami et al. (2019) found mixed bias reduction: https://www.cia.gov/resources/csi/static/Tradecraft-Primer-apr09.pdf, https://www.tandfonline.com/doi/abs/10.1080/02684527.2017.1400230, https://onlinelibrary.wiley.com/doi/full/10.1002/acp.3550
- LLM ordering evidence: GPT-4o meta-reviewers anchor on the first review more than human committees (0.255 versus 0.193) and conform more (2025-03-18); an LLM multi-agent Delphi system found maximal diversity gave the widest exploration but the worst consensus quality (Applied Sciences, 2026-07-04): https://arxiv.org/abs/2503.13879, https://www.mdpi.com/2076-3417/16/13/6715
- Format-first prompting degrades reasoning (EMNLP 2024): https://arxiv.org/abs/2408.02442
- OpenSpec releases (validate --archived as a mechanical cross-artifact check): https://github.com/Fission-AI/OpenSpec/releases

## Context, durability, and cost

- Guidance: https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents, https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices, https://claude.com/blog/lessons-from-building-claude-code-prompt-caching-is-everything, https://code.claude.com/docs/en/context-window
- Degradation numbers: https://www.trychroma.com/research/context-rot, https://arxiv.org/abs/2502.05167, https://arxiv.org/abs/2602.07962
- Compaction evidence: https://arxiv.org/abs/2508.21433, https://arxiv.org/abs/2605.18854, https://platform.claude.com/docs/en/build-with-claude/compaction
- Resident prefix vs just-in-time: https://www.anthropic.com/engineering/advanced-tool-use, https://www.anthropic.com/engineering/code-execution-with-mcp, https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus
- Anthropic: https://claude.com/blog/context-management, https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool, https://code.claude.com/docs/en/memory
- Letta/MemGPT: https://arxiv.org/abs/2310.08560, https://arxiv.org/abs/2504.13171
- mem0 (2025-04-28): 26% relative gain over OpenAI memory and 91% lower p95 latency, yet its full-context baseline scored J=72.90 (about 26,031 tokens) versus Mem0 66.88 (about 1,764 tokens), so full context wins by 6 points at 15x the tokens: https://arxiv.org/abs/2504.19413
- Zep/Graphiti (2025-01-20): LongMemEval with gpt-4o, full context 60.2% (28.9 s) versus Zep 71.2% (2.58 s), "up to 18.5%" gain, 90% latency reduction: https://arxiv.org/abs/2501.13956
- Distilled memory versus replay is task dependent: MemoryAgentBench (v4 2026-06-28) has long-context Claude 3.7 Sonnet at 59.7 accurate-retrieval versus Mem0 32.6 and MemGPT 34.3; ACE (2025-10-06) documents context collapse (one rewrite shrank a playbook from 18,282 tokens to 122) and brevity bias in distilled memory: https://arxiv.org/abs/2507.05257, https://arxiv.org/abs/2510.04618
- Deterministic assembly: https://github.com/humanlayer/12-factor-agents
- Temporal (server 1.31.2): Event History is "an append-only log of Events": https://docs.temporal.io/workflow-execution/event, https://docs.temporal.io/activity-definition, https://temporal.io/blog/improving-java-sdk-codex-openai, https://temporal.io/resources/case-studies/replit-uses-temporal-to-power-replit-agent-reliably-at-scale
- Restate (1.7.3): single binary: https://docs.restate.dev/develop/ts/journaling-results
- DBOS (Python 2.29.0): library: https://docs.dbos.dev/architecture
- Inngest (1.41.1): memoized steps: https://www.inngest.com/docs/learn/how-functions-are-executed
- LangGraph (1.2.11): checkpoint per super-step keyed by thread_id: https://github.com/langchain-ai/open-swe
- pi's own log (@earendil-works/pi-coding-agent 0.84.2, 2026-08-14): JSONL with a header version, tree via id/parentId, entry types including compaction with a retained tail: https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/session-format.md
- Anthropic pricing and prompt caching (fetched 2026-08-17): cache write 1.25x base input for the 5-minute TTL, 2x for the 1-hour TTL, cache read 0.1x; prefix order is tools, then system, then messages; OpenAI and Google caching pages for comparison: https://platform.claude.com/docs/en/about-claude/pricing, https://platform.claude.com/docs/en/build-with-claude/prompt-caching, https://developers.openai.com/api/docs/guides/prompt-caching, https://ai.google.dev/gemini-api/docs/pricing
- Sonnet 5's $2/$10 introductory price is now permanent (Opus 4.8: $5/$25, 1,024-token cache minimum): https://platform.claude.com/docs/en/about-claude/models/overview
- OTel GenAI semconv (fetched 2026-08-17): Status: Development; upstream v1.42.0 (2026-06-12) moved all gen_ai.* and mcp.* conventions to their own repo: https://github.com/open-telemetry/semantic-conventions-genai
- Products (fetched 2026-08-17): Langfuse (MIT core, OTLP HTTP ingest), Braintrust, Arize Phoenix, LangSmith; Anthropic Admin Usage and Cost API (2025-08-18); Claude Code's cost and token metrics over OTel: https://platform.claude.com/docs/en/manage-claude/usage-cost-api, https://code.claude.com/docs/en/monitoring-usage
- Budget patterns (docs fetched 2026-08-17): Console workspaces get monthly spend limits; Managed Agents session budgets (2026-08-07); Claude Agent SDK max_budget_usd; LiteLLM max_budget plus budget_duration per key: https://platform.claude.com/docs/en/manage-claude/workspaces, https://platform.claude.com/docs/en/managed-agents/budgets, https://code.claude.com/docs/en/agent-sdk/cost-tracking, https://docs.litellm.ai/docs/proxy/users
- Tool-choice accuracy fell from 93.1% to 87.1% between 2.2 and 5 candidates (Meta, 2026-05-23): https://arxiv.org/abs/2605.24660
- Young's rolling snapshots (CQRS documents, 2010): https://cqrs.files.wordpress.com/2010/11/cqrs_documents.pdf

## Libraries and the pi ecosystem

- Method: npm search API keywords:pi-package paged to exhaustion (5,247 unique packages; pi.dev lists 5,346): https://pi.dev/packages
- better-sqlite3 versus node:sqlite (13.0.3, 2026-08-05; built-in, release candidate since node v24.15.0): https://nodejs.org/docs/latest-v24.x/api/sqlite.html
- pi-ai catalog (packages/ai/src/models.generated.ts; note added on review 2026-08-17: the anthropic entries live in packages/ai/src/providers/data/anthropic.json), generated from models.dev plus corrections: https://models.dev/api.json
- deepseek pricing source: the pi-ai catalog's deepseek provider data (`pi-mono packages/ai/src/providers/data/deepseek.json`; direct `deepseek-v4-flash` at $0.14 in, $0.28 out, cache read $0.0028 per MTok; the `-0731` id exists only under `openrouter.json`), read locally at pi 0.84.1.
- vitest (4.1.10) versus node:test plus tsx; node 24 strips types by default: https://nodejs.org/docs/latest-v24.x/api/typescript.html
