// The mode type and stricter-of (docs/design.md "Modes and escalation"). `auto` sends judged actions to the judge,
// `strict` to the human, and `sandbox-only` denies them without a model call, so the order is auto < strict <
// sandbox-only.
import type { Mode } from "../policy/schema.ts";

export type { Mode };

export const MODES: readonly Mode[] = ["auto", "strict", "sandbox-only"];

const rank = (mode: Mode): number => MODES.indexOf(mode);

export const isMode = (value: string): value is Mode => (MODES as readonly string[]).includes(value);

/** The stricter of two modes. A child runs in the stricter of the root's current mode and the policy default. */
export const stricterOf = (a: Mode, b: Mode): Mode => (rank(a) >= rank(b) ? a : b);
