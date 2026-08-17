---
title: "review of 00-goals-and-shape.md (draft 4)"
status: review notes, 2026-08-17; follows the draft 2, draft 3, and thesis reviews
---

# Draft 4 check

## Outcome

Draft 4 carries every point from the thesis review and the two earlier reviews, and the new text is consistent with the rest of the doc: the thesis section separates trust (by construction), cost (by arithmetic, with the catalog numbers), and quality (hypothesis with a falsification statement); the model lane, pricing, and cache mechanics are provider-generic; the reseed cap is 0.8 × window per model on the 1M-context targets with draft 3's judgment-role cap withdrawn and the corpus reporting quality against occupancy; execution is the default validator with a different-family validator model for the remainder; the escalation cascade and its rate are in, with the useful addition that producers are the riskier bet and NACK cycles per slice by model is a metric; map-reduce lens dispatch shards by component with the SWR-Bench missing-context reason (48% of false positives) given for not sharding per hunk; mixed models get their consequences including the fallback-model downgrade and hiding the producing model's identity from peers; and v0 has the baseline arm, three plans, and the second acceptance test. Eleven calls still count.

## Two things to fix

- The test-time model plan still names haiku 4.5 ("anthropic's tiers (haiku 4.5, sonnet 5, opus 5, fable 5) are the test-time plan", under caching economics). The target model set stated in the reseed section is fable 5, opus 5, kimi k3, deepseek v4 flash 0731, later laguna S 2.1 and GLM 5.3, with opus 5 as the test model, and haiku is out. State the target set once in the thesis section and make the test-time plan opus 5 (fable 5 or sonnet 5 where a second anthropic model is wanted); the caching-fact lines that mention haiku's 4,096-token minimum can stay as external facts or go, either is fine.
- "Injection cases seeded from the actions sanitizer tests" mis-sources the corpus. `workflows/review/lib/sanitizer-normalize.ts` mirrors gh-aw's output sanitizer (unicode hardening, comment removal, XML tag conversion, URL redaction) so the dispatch gate's rule 7 can compare plans against sanitized outputs; its test file has no injection cases (0 matches for "injection"). Seed injection cases from purpose-built material instead: a dozen or so hand-written cases with instructions embedded in diff content, comments, READMEs, test fixtures, and PR text (the evidence gatherer's "material, never instructions" framing is what they test).
