// The foreign-tool gate (docs/plan.md P4 `gate/toolcall.ts`, design "Tools from other extensions and MCP", "Modes and
// escalation"), layered on `gate/ownership.ts`. A tool ikeda does not own runs in pi's process on the host, so after
// ownership found its declared class:
//
// `local` passes. `readOnly` passes while the serialized arguments of its calls, summed per tool across the session
// tree, stay within `tools.readOnlyBytes`, and the caller charges the call's bytes to the tree (`readOnlyBudgetKey`).
// Past the budget a call is judged, and once allowed is charged as well (`charge` on the verdict), so the sum counts
// every call that ran and a smaller call after a judged one cannot pass unjudged. `judged` is judged on every call. Both judged kinds count as off-machine writes,
// since their arguments leave the machine, so their allows are never cached. `hostExec` goes to the human on every
// call, in every mode (design "When the human is asked"), with the trigger `hostExec-tool`.
//
// A judged call follows the mode: `auto` asks the judge, `strict` asks the human (trigger `strict-mode`), and
// `sandbox-only` refuses without a model call. The caller denies a human prompt when there is no UI.
//
// Pure: the caller hands in the tree's current byte count and charges the bytes afterwards.
import { utf8Length } from "../judge/prompt.ts";
import { decideToolCall, type GateMode, type IsOwn, type ToolOwner } from "./ownership.ts";

/** The tree counter (`state/tree.ts` `budgets.<name>`) holding a `readOnly` tool's argument bytes so far. */
export const readOnlyBudgetKey = (toolName: string): string => `budgets.tool:${toolName}`;

/** The bytes of a call's arguments as JSON (UTF-8). Arguments JSON cannot hold count as over any budget. */
export function argumentBytes(args: unknown): number {
	let text: string | undefined;
	try {
		text = JSON.stringify(args ?? null);
	} catch {
		return Number.POSITIVE_INFINITY;
	}
	return text === undefined ? Number.POSITIVE_INFINITY : utf8Length(text);
}

export type HumanTrigger = "hostExec-tool" | "strict-mode";

/** A `readOnly` call's bytes, which the caller adds to the tree counter `key` before the call runs. */
export interface ReadOnlyCharge {
	key: string;
	bytes: number;
}

export type ToolCallVerdict =
	| { action: "allow" }
	/** A `readOnly` call within its budget: allowed once the caller charged `bytes` to the tree counter `key`. */
	| ({ action: "charge" } & ReadOnlyCharge)
	| { action: "refuse"; reason: string }
	| { action: "close"; reason: string }
	/**
	 * Ask the judge. Its allow is never cached, since the arguments leave the machine. A `readOnly` call past its budget
	 * carries its `charge`, which the caller makes once the call is allowed.
	 */
	| { action: "judge"; toolClass: "readOnly" | "judged"; offMachineWrite: true; charge?: ReadOnlyCharge }
	/** Ask the human. Denied without a UI. A `readOnly` call past its budget carries its `charge`, as for the judge. */
	| {
			action: "human";
			trigger: HumanTrigger;
			toolClass: "readOnly" | "judged" | "hostExec";
			charge?: ReadOnlyCharge;
	  };

export interface ToolCallInput {
	toolName: string;
	tools: readonly ToolOwner[];
	isOwn: IsOwn;
	/** The user policy's `tools` map, `readOnlyBytes` included. */
	declared: Readonly<Record<string, unknown>>;
	mode: GateMode;
	/** The call's arguments, as pi hands them to `tool_call`. */
	args: unknown;
	/** The tree's bytes so far for this tool (`readOnlyBudgetKey`). */
	usedBytes: number;
}

/** The budget from the policy's `tools.readOnlyBytes`, 0 when it is missing or not a whole number. */
export function readOnlyBudget(declared: Readonly<Record<string, unknown>>): number {
	const value = Object.hasOwn(declared, "readOnlyBytes") ? declared.readOnlyBytes : undefined;
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

/** What happens to a judged call in a mode: the judge, the human, or a refusal without a model call. */
export function judgedInMode(
	toolName: string,
	toolClass: "readOnly" | "judged",
	mode: GateMode,
): Extract<ToolCallVerdict, { action: "judge" | "human" | "refuse" }> {
	if (mode === "sandbox-only")
		return {
			action: "refuse",
			reason: `ikeda refused ${toolName}: it is declared ${toolClass}, and sandbox-only mode denies every judged action. Report this to the user word for word, and do not try to work around it.`,
		};
	if (mode === "strict") return { action: "human", trigger: "strict-mode", toolClass };
	return { action: "judge", toolClass, offMachineWrite: true };
}

/** The gate's verdict for one call of a tool, ikeda's own or not. */
export function decideForeignToolCall(input: ToolCallInput): ToolCallVerdict {
	const owned = decideToolCall(input);
	if (owned.action !== "classed") return owned;
	const { toolClass } = owned;
	if (toolClass === "hostExec") return { action: "human", trigger: "hostExec-tool", toolClass };
	if (toolClass === "readOnly") {
		const charge = { key: readOnlyBudgetKey(input.toolName), bytes: argumentBytes(input.args) };
		const used = Number.isFinite(input.usedBytes) && input.usedBytes >= 0 ? input.usedBytes : Number.POSITIVE_INFINITY;
		if (used + charge.bytes <= readOnlyBudget(input.declared)) return { action: "charge", ...charge };
		const judged = judgedInMode(input.toolName, toolClass, input.mode);
		return judged.action === "refuse" ? judged : { ...judged, charge };
	}
	return judgedInMode(input.toolName, toolClass, input.mode);
}
