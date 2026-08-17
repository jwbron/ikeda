---
title: "is the approach sound for cheap models? (thesis review of 00-goals-and-shape.md, draft 3.1)"
status: review notes, 2026-08-17; the doc's primary use is inexpensive but capable models (deepseek-v4-flash-0731 class) producing output of higher quality and trust than a single expensive model; opus is the likely test model
---

# Thesis review

## Verdict

The engineering approach is sound and well aimed at this use: mechanics in code, structural authority (no merge, no direct push, demote-only reviewer writes, completeness gate), evidence-not-vibes (failure_scenario to block, provenance gate, computed verdicts), reseed instead of compaction, and human gates all shrink the surface where a model's judgment decides an outcome. Trust therefore comes from structure and does not depend on which model runs a child. That half of the claim holds by construction and is the strongest part of the case.

Cost is not in doubt for the intended model class. pi-ai's catalog (`packages/ai/src/providers/data/deepseek.json`, `openrouter.json`) lists deepseek-v4-flash-0731 at 1M context, $0.14/$0.28 per MTok direct ($0.08/$0.18 via openrouter), cache read $0.0028, cache write $0: 70x cheaper than fable on input and 179x on output. At the 3 to 10x token multiplier the doc cites for multi-agent runs, the swarm is roughly 7 to 23x cheaper than one fable pass.

Quality is the hypothesis. Nothing the doc cites shows a cheap-model swarm with a code-computed verdict beating one strong model on precision, and nothing shows it doesn't for this model class: fan-out raises recall and lowers precision (SWR-Bench n=10, 13.9% to 30.4% recall, 16.9% to 12.4% precision); same-family ensembles add each other's false positives (arXiv 2606.15689); every judgment stage in the plane (lenses, claim validator, verifier, plan reviewers) is bounded by the model doing it; and the reviewer program's "the pipeline made it trustworthy" history ran strong models. Build v0 so the hypothesis can be falsified; at these prices the experiment is cheap.

## Where the doc's defaults assume anthropic-only children

The mechanisms are model-agnostic; a few defaults and plumbing choices assume anthropic models and would need changing when the child model is deepseek. Testing on opus is fine; these should be knobs and provider-generic seams from the start rather than a later redesign.

- The model lane is defined as `providers.anthropic.baseUrl`. pi has a native `deepseek` provider (openai-completions API, `packages/ai/src/types.ts:46`) and the same built-in-provider `baseUrl` override applies to it (`docs/models.md`, "Overriding Built-in Providers"). Make the lane provider-generic: one upstream host per provider, allowlisted per lane on `127.0.0.2:<port>`, forwarding the provider's own request shape.
- The cost formula uses anthropic's 1.25x/2x/0.1x multipliers. deepseek caching is automatic prefix caching with no write charge and different usage fields; pi-ai's `calculateCost` already prices both from the catalog. Price from the catalog only and drop the hard-coded multipliers from the doc.
- The cache layout is written in anthropic breakpoints and minimum-prefix sizes. Keep the byte-stable prefix (it pays on any provider with prefix caching), and describe breakpoint mechanics as provider-specific where they exist.
- Model tiers per role read "sonnet 5 as the default producer, opus 5 for judgment and validation, fable 5 only where long-horizon pays." State which stages need a strong model at all and why, and add an escalation rule (below), so switching producers and lenses to deepseek-v4-flash is a config change.
- Reseed cap. Decision from discussion: all target models (fable 5, opus 5, kimi k3, deepseek v4 flash 0731, possibly laguna S 2.1, GLM 5.3 when released) are 1M-context, and the cap is roughly 700K to 800K, which is what egg's `min(800k, 0.80 × window)` already yields; the doc's "100K to 150K for judgment roles" proposal should be replaced by that. Two notes to carry: the accuracy evidence the doc cites (LOCA-bench, opus 4.5 at 96.0% at 8K, 65.3% at 64K, 34.0% at 128K) predates these models and egg's 800K was set from cache-hit and cost data (#3249; the accuracy measurement #3363 never landed), so keep the cap a per-model knob defaulting to 0.8 × window and have the replay corpus report quality against occupancy so the default is checked; and per-turn cost at 700K occupancy is about $0.70 on fable ($1/MTok cache read) versus about $0.002 on deepseek v4 flash ($0.0028/MTok), so long warm sessions are cheap on the intended models and only expensive when a strong model runs warm.

## What would make the quality claim true, ranked

1. Execution as the default validator, not an option. The doc says validation is "grounded in execution where a test or command can settle it." Make it the rule: a finding ships a repro (a command, a failing test, a type or lint diagnostic) that the plane runs in the sandbox; "did not reproduce" downgrades to advisory automatically; a validator model is consulted only for findings with no executable repro. That moves the validator from judgment to mechanics. Same for contracts: every acceptance row carries a machine check the verifier writes and the harness runs (pi-subagents' evidence ladder, claimed to verified); a row cannot be complete on a model's say-so.
2. Heterogeneous models across roles, and escalation on disagreement. Same-family ensembles share blind spots; heterogeneity softens herding (arXiv 2608.02827). deepseek-v4-flash for producers and lenses, a different-family model (opus or fable) as validator and escalation target, the verifier executes. Then a cascade: the strong model is called only when cheap roles disagree, the validator can't settle a finding, or the risk router marks the diff high-tier. The doc has static tiers and no escalation rule today.
3. Map-reduce dispatch for lenses. The doc keeps "a reviewer spawning children over diff slices" as an escalation because it forfeits the root cache. When lens tokens are this cheap the trade flips: per-file or per-hunk lens calls keep each window small, the provenance map already gives the split, private evidence per agent is the anti-herding fix the doc cites (arXiv 2607.01661), and dedup by defect identity merges the shards. Make it the default dispatch for cheap-model lenses and measure the cache loss.
4. Protocol conformance as a measured, gated property per model. Every malformed `submit_result`, missing attestation, or guard rejection is a per-model conformance metric; a model that can't hold the protocol above a threshold in the replay corpus is not eligible for blocking roles. Same "eval decides, config enables" rule, applied to models.
5. Human gate throughput. More findings and decisions per dollar means the human reviews more, so disposition capture, recap rendering, and decision UX are the bottleneck; count human minutes per run alongside dollars or the comparison lies.
6. Cost model with a baseline arm. Per swarm run: tokens by role and model, cache read fraction, strong-model calls, wall clock, and a single strong-model pass over the same input as the control.

## Mixed models within a run

Different models per lens, and different models for producers versus reviewers, are intended usage. The doc already has the primitive (a `model` pin per role spec; caches are model-scoped, so tiering is per role at spawn). What it should add are the consequences of mixing models inside one run:

- Cache scheduling groups by model: one warm-up spawn per (model, evidence pack) group, siblings on the same model follow inside the TTL, cache-hit rate reported per model.
- Dedup and verdicts stay model-agnostic by construction (defect identity on concrete fields, verdicts count validated findings); confidence calibration is per model.
- The eval keys on (lens, model) and (producer role, model): every finding, validator outcome, protocol-conformance event, and acceptance-check result in the replay corpus is tagged with the model that produced it, and promotion to blocking is decided per pair.
- Role specs carry a fallback list as well as a pin (pi-subagents' `fallbackModels` triggers: quota, auth, timeout, overload); the run log records which model actually ran each spawn.
- The model lane and cost accounting are per provider; lens files are validated in the corpus against every model they are pinned to, since provider quirks (reasoning-format params, tool schema constraints such as `StringEnum` for google) differ.

## v0 as an experiment

The doc's v0 (review a local diff with a swarm) is the right vehicle. Add a baseline arm (one strong-model `/review` over the same corpus), a labeled corpus large enough to see precision differences (the actions eval corpus plus clean diffs plus in-session dispositions), and three model plans to compare (all deepseek-v4-flash; deepseek lenses plus a different-family validator; cascade to opus on disagreement). The stated acceptance test then means "the plane works" and a second one reads "the swarm beats the baseline on precision at equal or lower cost, or on recall at equal precision, on the corpus". If neither holds after the plans above, the design still buys structural trust (audit, no-merge, computed verdicts, provenance) but not the quality claim, and the doc should say so plainly rather than promise it.

## Assumptions worth flagging

- "Deterministic pipeline is what made the reviewer trustworthy" transfers the mechanics, not the judgment; both need to be shown for the child model in use.
- "Prompt caching is everything" is a strong-model economy; at deepseek prices the binding constraints are precision and human time. Don't spend v0 on cache layout tuning.
- Prompt injection susceptibility varies by model and is unmeasured here; the doc's provenance labels are advisory. The load-bearing defenses are capability removal, rule of two, and no credential in the child, which do not depend on the model, so the trust claim survives.
- "Aligned" as following human intent is carried by contracts, converge-before-advance, accumulated directives, and the human authoring roles in the parent; that does not depend on child model size either.
