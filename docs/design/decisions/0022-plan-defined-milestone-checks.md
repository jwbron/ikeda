---
title: "0022: plan-defined milestone checks (ikeda gating its own slices and the v1 acceptance run)"
status: accepted
date: 2026-08-17
call: settled
---

# 0022: plan-defined milestone checks (ikeda gating its own slices and the v1 acceptance run)

## Context

The founding doc (`../goals-and-shape.md`, "v0, and what comes after") and decision 0010 define the milestone gates as the v0 acceptance test, the thesis experiment, the v0.5 end-to-end implement slice, and v1 as egg's shape; the plan's M3 additionally requires that ikeda gates ikeda's own slices (`../../plan/ikeda-plan.md`, S-45) and that a v1 acceptance run over a real task passes (S-46). The review of the founding docs (`../reviews/founding-docs.review.md`, "Plan", milestone gates) asked that these two checks be recorded as plan-defined rather than left looking like founding requirements, and the thesis-experiment record that S-27 writes needed a number.

## Options

- Record S-45 and S-46 as plan-defined milestone checks in a decision record and leave the founding doc and 0010 unchanged.
- Amend the founding doc and 0010 to carry the two checks as founding requirements.

## Decision

The first option: the self-gating check (S-45: `ikeda review` over the current branch as the required pre-PR review with its summary pasted into the PR from v0, the verifier role running the check chain host-side as the acceptance check on the plan's own slices from v0.5, so the plan's slices are contract rows ikeda gates; there is no CI dogfood job because the repo runs no CI; acceptance criterion AC-44) and the v1 acceptance run over a real task (S-46; AC-45) are milestone checks the plan defines for M3, not requirements of the founding doc or of decision 0010; the human made this call while approving the plan. The thesis-experiment record that S-27 writes is `0023-thesis-result.md`, since this record takes 0022.

## Consequences

- M3's done line in `../../plan/README.md` keeps both checks; a later plan may drop or move them without amending the founding doc.
- If the second option is ever chosen, `../goals-and-shape.md` "v0, and what comes after" and 0010 gain the two checks and this record is superseded.
- Plan tasks that depend on it: S-45-T-1 to S-45-T-3, S-46-T-1 to S-46-T-3, and S-27-T-3 (which writes 0023).

## Evidence

The plan's M3 slices S-45 and S-46 and their acceptance criteria AC-44 and AC-45; the review's "Plan" section, milestone gates bullet.
