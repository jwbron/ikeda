// The file-tool conformance check shared by the plugin layer (the worker over the fake backend) and the srt layer (the
// worker inside srt): every case in `test/fixtures/fs-cases.ts` through pi's own tool on one copy of the tree and
// through ikeda's registered tool on another, then the trees compared.
import {
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { CASES, type Case, type Outcome, outcome, snapshot } from "../fixtures/fs-cases.ts";
import type { Harness } from "./harness.ts";

type Execute = (id: string, params: never, signal: undefined, onUpdate: undefined, ctx: never) => Promise<unknown>;

const piTool = (tool: Case["tool"], cwd: string): Execute => {
	const make = {
		read: createReadToolDefinition,
		write: createWriteToolDefinition,
		edit: createEditToolDefinition,
		grep: createGrepToolDefinition,
		find: createFindToolDefinition,
		ls: createLsToolDefinition,
	}[tool] as (cwd: string) => { execute: Execute };
	const definition = make(cwd);
	return definition.execute.bind(definition);
};

/** ikeda's registered tool of that name, as pi would call it. */
export const ikedaTool = (h: Harness, tool: Case["tool"]): Execute => {
	const definition = h.session.getToolDefinition(tool) as unknown as { execute: Execute } | undefined;
	if (!definition) throw new Error(`no tool named ${tool}`);
	return definition.execute.bind(definition);
};

export interface Compared {
	name: string;
	pi: Outcome;
	ikeda: Outcome;
}

/** Runs every case on both sides, in order (writes and edits change the trees), and returns both outcomes. */
export async function compareCases(h: Harness, piRoot: string, ikedaRoot: string): Promise<Compared[]> {
	const out: Compared[] = [];
	for (const [index, c] of CASES.entries()) {
		const id = `conf-${index}`;
		const params = structuredClone(c.params) as never;
		const pi = await outcome(
			() => piTool(c.tool, piRoot)(id, params, undefined, undefined, { cwd: piRoot, model: c.model } as never),
			piRoot,
			c.lineSet ?? false,
		);
		const ikeda = await outcome(
			() =>
				ikedaTool(h, c.tool)(id, structuredClone(c.params) as never, undefined, undefined, {
					cwd: ikedaRoot,
					model: c.model,
				} as never),
			ikedaRoot,
			c.lineSet ?? false,
		);
		out.push({ name: c.name, pi, ikeda });
	}
	return out;
}

export const trees = (piRoot: string, ikedaRoot: string) => ({ pi: snapshot(piRoot), ikeda: snapshot(ikedaRoot) });
