---
title: "example: implement swarm"
status: example, 2026-08-17; illustrative only, not the shipped template; the shapes are those of ../roles-and-swarms.md ("The swarm spec"); citation conventions in ../../README.md
---

# Example: implement swarm

Two shapes for the same swarm, both against the `Executor` interface in `../roles-and-swarms.md`. The first is the predefined form, a typescript module exporting `defineSwarm(...)`, which is what `packages/ikeda-templates/swarms/implement.ts` could look like and what `ikeda eject swarm implement` would copy into `.ikeda/swarms/implement.ts`. The second is the on-the-fly form, a short script the parent session writes through `ikeda_define_swarm`, run in the worker-plus-vm sandbox after a `permission:script:<sha256>` decision. Roster sizes, budgets, and model ids are placeholders.

## Predefined form: a typescript module

```typescript
import { defineSwarm, type Executor, type SwarmContext } from "@ikeda/ikeda-core";   // types only; ikeda-core exports all three (../packages.md)

export default defineSwarm({
  name: "implement",
  roster: [
    { role: "producer", count: "perSlice", source: "roles/producer.md" },
    { role: "verifier", count: "perSlice", source: "roles/verifier.md" },
    { role: "reviewer_contract", count: "perSlice" },                 // a phase reviewer is an ikeda-review lens file, referenced by name
    { role: "documenter", count: 0, source: "roles/documenter.md" }, // opt-in per slice
    { role: "correctness-reviewer", count: 1 },
    { role: "skill-auditor", count: 1 },
  ],
  selection: {
    alwaysOn: ["correctness-reviewer", "skill-auditor"],
    routed: { routingFile: ".ikeda/ROUTING" },
    optIn: ["holistic", "test-adequacy", "documentation"],
  },
  protocol: "brc-lite",
  stages: ["spawn-producer", "propose", "review-edges", "verify", "converge", "close-slice"],
  gates: { human: ["close-slice"], completeness: true, provenance: true },
  commitReview: "full",                                            // the default written out; "triage" runs one cheap lens per commit, "none" nothing (../review-plane.md, "BRC integration")
  modelPlan: {
    roles: {
      producer: { pin: "openrouter/deepseek/deepseek-v4-flash-0731", fallback: [] },
      verifier: { pin: "openrouter/deepseek/deepseek-v4-flash-0731", fallback: [] },
      "correctness-reviewer": { pin: "openrouter/deepseek/deepseek-v4-flash-0731", fallback: [] },
      "skill-auditor": { pin: "openrouter/deepseek/deepseek-v4-flash-0731", fallback: [] },
      reviewer_contract: { pin: "openrouter/anthropic/claude-sonnet-5", fallback: [] },
    },
    validator: { pin: "openrouter/anthropic/claude-sonnet-5", fallback: ["openrouter/anthropic/claude-opus-5"] },
    verifier: "execute",
    escalation: { triggers: ["lens_disagreement", "validator_plausible", "high_risk_tier"], to: { pin: "openrouter/anthropic/claude-opus-5", fallback: [] }, budgetUsd: 5 },
    reseedCap: { "openrouter/deepseek/deepseek-v4-flash-0731": 800_000, "openrouter/anthropic/claude-sonnet-5": 800_000, "openrouter/anthropic/claude-opus-5": 800_000 },
  },
  budget: { usd: 25, wallClockMinutes: 180, maxChildren: 24, maxConcurrent: 6 },
  shedRanking: ["documentation", "holistic", "test-adequacy"],
  outputs: ["contract-rows", "findings", "summary"],
  onStop: { converge: "human-gate", failure: "salvage-and-stop", ceiling: "stop" },

  // The stage function is the only place a template sequences work. Everything it may do is on `x`.
  async run(x: Executor, ctx: SwarmContext) {
    for (const slice of ctx.readySlices()) {          // slices whose parents converged; the executor bounds concurrency
      x.log("stage", { stage: "spawn-producer", slice: slice.id });
      // spawn resolves at the producer's idle point with the derived proposal (its HEAD at agent_end), or with the explicit propose when the tool fired first;
      // the commit tier ran on every commit in between per commitReview and its notes went into the producer's next spawn envelope, not returned here
      let proposal = await x.spawn("producer", { slice: slice.id, event: "start" });
      for (;;) {
        // completeness gate on an explicit propose is inside the service; on a derived proposal the executor puts the rejection into the producer's next spawn envelope; either surfaces here as proposal.rejected
        if (proposal.rejected) { proposal = await x.spawn("producer", { slice: slice.id, event: "propose-rejected", payload: proposal }); continue; }
        const verdict = await x.review({ kind: "proposal", slice: slice.id, sha: proposal.sha });   // review edges through the plane; superseded by a newer derived proposal if the producer commits again first
        const verify = await x.spawn("verifier", { slice: slice.id, sha: proposal.sha });           // host-run checks write verified rows
        const contract = await x.spawn("reviewer_contract", { slice: slice.id, sha: proposal.sha });
        const gate = await x.gate("completeness", { slice: slice.id, check: "converge" });
        if (verdict.ack && verify.ack && contract.ack && gate.ok) break;
        proposal = await x.spawn("producer", { slice: slice.id, event: "nack", payload: { verdict, verify, contract, gate } });
      }
      const close = await x.decide(`close-slice:${slice.id}`, `Slice ${slice.id} converged. Close it?`, [
        { id: "approve", label: "Approve" }, { id: "request_changes", label: "Request changes" },
      ]);
      if (close.option !== "approve") { await x.spawn("producer", { slice: slice.id, event: "directive", payload: close }); }
    }
    return { status: "converged" };
  },
});
```

## On-the-fly form: a script the parent writes

The parent session composes this through `ikeda_define_swarm({ name: "implement-one", script })`; the executor validates that only the primitives appear, renders the script in the session, and opens the `permission:script:<sha256 of the script>` decision. The script has `spawn`, `review`, `gate`, `decision`, `log`, and `console` in scope and nothing else; it runs inside `vm.createContext` with `codeGeneration: { strings: false, wasm: false }` in a worker (`pi-subagents src/workflows/scripted-workflow.ts:388,636`), and every primitive call crosses to the executor as a message.

```javascript
// implement one slice, one producer, one verifier, the always-on lenses; no ROUTING, no documenter
const slice = "S-1";
log("stage", { stage: "spawn-producer", slice });
let proposal = await spawn("producer", { slice, event: "start" });
for (let cycle = 0; cycle < 3; cycle++) {
  if (proposal.rejected) { proposal = await spawn("producer", { slice, event: "propose-rejected", payload: proposal }); continue; }
  const verdict = await review({ kind: "proposal", slice, sha: proposal.sha }, { lenses: ["correctness-reviewer", "skill-auditor"] });
  const verify = await spawn("verifier", { slice, sha: proposal.sha });
  const done = await gate("completeness", { slice, check: "converge" });
  if (verdict.ack && verify.ack && done.ok) {
    const close = await decision(`close-slice:${slice}`, `Slice ${slice} converged after ${cycle + 1} cycle(s). Close it?`, [
      { id: "approve", label: "Approve" }, { id: "request_changes", label: "Request changes" },
    ]);
    return { status: close.option === "approve" ? "converged" : "changes-requested", cycles: cycle + 1 };
  }
  proposal = await spawn("producer", { slice, event: "nack", payload: { verdict, verify, gate: done } });
}
await decision(`nonconvergence:${slice}`, `Slice ${slice} did not converge in 3 cycles.`, [{ id: "stop", label: "Stop" }, { id: "one-more-cycle", label: "One more cycle" }]);
return { status: "nonconvergence", cycles: 3 };
```

Notes:

- The script cannot widen anything: the roles it names come from the resolved role files with their policies, the model plan comes from the run's configuration, and the ceiling is the run's; if the producer's role file needs a policy the human has not granted, the executor's validation refuses the spawn and opens a `permission` decision, not the script.
- `proposal` in both forms is the derived proposal (`../protocol.md`, "Derived proposals and withdraws"): a `spawn("producer", ...)` resolves when the producer's turn ends with a moved HEAD, or earlier when the explicit `propose` tool fires; the script never asks the producer to push, and nothing in either form pushes or opens a PR (the human does, from the parent session; decision 0021). The script form has no `commitReview` field, so it runs the default `full` commit tier.
- The `for` bound and the `nonconvergence` decision are the script's own convergence loop; the predefined module leaves that to `onStop` and the executor's `max_hitl_review_cycles`. Both are fine: the executor logs every spawn and decision either way, and the run replays from the log.
- Decision options are objects `{ id, label, description? }` and a resolution is read through `option` (`../protocol.md`, the `Decision` schema); a bare string list is a validation error.
- The model plan is the one `ModelPlan` schema from ikeda-comms (`../roles-and-swarms.md`): a role's own `model` in its file is the default, and a role missing from `roles` (the documenter here) runs on that default; `escalation.to` carries its own fallback list like the validator.
- A script that referenced `require`, `process`, `fetch`, or `globalThis` would fail at compile time inside the worker before any spawn; a script that changed by one byte would need a new `permission:script:<sha256>` decision.
