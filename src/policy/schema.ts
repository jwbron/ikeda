// The v0 policy schemas (docs/plan.md P1 "Policy fields"). Every type below is derived from these schemas.
// Defaults are schema annotations, filled in by load.ts before validation, so a field with a default is required in
// the resolved type and a user file may leave it out. Objects reject unknown keys.
import { type Static, Type } from "typebox";

const strict = { additionalProperties: false } as const;
const paths = (description: string) => Type.Array(Type.String({ minLength: 1 }), { default: [], description });
const count = (value: number) => Type.Integer({ minimum: 0, default: value });

export const ModeSchema = Type.Union([Type.Literal("auto"), Type.Literal("strict"), Type.Literal("sandbox-only")]);
export type Mode = Static<typeof ModeSchema>;

export const ToolClassSchema = Type.Union([
	Type.Literal("local"),
	Type.Literal("readOnly"),
	Type.Literal("judged"),
	Type.Literal("hostExec"),
]);
export type ToolClass = Static<typeof ToolClassSchema>;

/** Registries reachable for unauthenticated fetches. Nothing that fetches from a named upstream. */
export const DEFAULT_REGISTRIES = [
	"registry.npmjs.org",
	"pypi.org",
	"files.pythonhosted.org",
	"crates.io",
	"static.crates.io",
	"index.crates.io",
];

export const UserPolicySchema = Type.Object(
	{
		mode: Type.Union([Type.Literal("auto"), Type.Literal("strict"), Type.Literal("sandbox-only")], {
			default: "auto",
		}),
		workspaces: paths("directories treated as writable workspaces when launched inside them"),
		allowWrite: paths("extra writable paths"),
		denyWrite: paths("extra write denies"),
		denyRead: paths("extra read denies"),
		appDataAllow: paths("paths inside the denied app data trees that stay readable"),
		envAllow: Type.Array(Type.String({ minLength: 1 }), { default: [], description: "names passed into the sandbox" }),
		piEnv: Type.Array(Type.String({ minLength: 1 }), {
			default: [],
			description: "secret-pattern names kept in pi's own environment for its model providers",
		}),
		network: Type.Object(
			{
				deniedDomains: Type.Array(Type.String({ minLength: 1 }), { default: [] }),
				registries: Type.Array(Type.String({ minLength: 1 }), { default: DEFAULT_REGISTRIES }),
				gitHosts: Type.Array(Type.String({ minLength: 1 }), { default: [] }),
				budgets: Type.Object({ hostBytes: count(8192), sessionBytes: count(1048576) }, { ...strict, default: {} }),
			},
			{ ...strict, default: {} },
		),
		// A map from tool name or `mcp:<server>` to its class, plus the readOnly argument budget.
		tools: Type.Object({ readOnlyBytes: count(65536) }, { additionalProperties: ToolClassSchema, default: {} }),
		subagents: Type.Object(
			{
				// Only `deny` exists in v0. Other values would widen and arrive, if ever, with P8.
				offMachineWrites: Type.Literal("deny", { default: "deny" }),
				maxDepth: count(2),
				maxConcurrent: Type.Integer({ minimum: 1, default: 4 }),
			},
			{ ...strict, default: {} },
		),
		judge: Type.Object(
			{
				model: Type.Optional(Type.String({ minLength: 1 })),
				timeoutMs: Type.Integer({ minimum: 1, default: 15000 }),
				escalateAfter: Type.Object(
					{ consecutive: count(3), session: count(20), degradedMinutes: count(5) },
					{ ...strict, default: {} },
				),
				// Plain-language judge policy, one entry per section, keyed by section name.
				policy: Type.Record(Type.String(), Type.String(), { default: {} }),
			},
			{ ...strict, default: {} },
		),
		ci: Type.Object({ paths: paths("CI configuration paths added to the built-in list") }, { ...strict, default: {} }),
	},
	strict,
);
export type UserPolicy = Static<typeof UserPolicySchema>;

const absolute = Type.String({ pattern: "^/" });

/** A credential source: a file, or a command run on the host. Environment sources are not a source. */
export const SourceSchema = Type.Union([
	Type.Object({ file: absolute }, strict),
	Type.Object({ command: absolute, args: Type.Optional(Type.Array(Type.String())) }, strict),
]);
export type Source = Static<typeof SourceSchema>;

export const ApiSchema = Type.Object(
	{
		name: Type.String({ minLength: 1 }),
		base: Type.String({ pattern: "^https://" }),
		header: Type.String({ minLength: 1 }),
		format: Type.String({ minLength: 1 }),
		source: SourceSchema,
		private: Type.Boolean({ default: true }),
	},
	strict,
);
export type Api = Static<typeof ApiSchema>;

export const CredentialsSchema = Type.Object(
	{
		github: Type.Optional(Type.Object({ source: SourceSchema }, strict)),
		apis: Type.Array(ApiSchema, { default: [] }),
	},
	strict,
);
export type Credentials = Static<typeof CredentialsSchema>;

/** A project policy can only narrow: add denies and CI paths, remove allowWrite entries. No judge text. */
export const ProjectPolicySchema = Type.Object(
	{
		denyRead: paths("read denies added for this project"),
		denyWrite: paths("write denies added for this project"),
		ci: Type.Object({ paths: paths("CI paths added for this project") }, { ...strict, default: {} }),
		allowWrite: Type.Object(
			{ remove: paths("user allowWrite entries removed for this project") },
			{ ...strict, default: {} },
		),
	},
	strict,
);
export type ProjectPolicy = Static<typeof ProjectPolicySchema>;

export const PROJECT_POLICY_KEYS = ["denyRead", "denyWrite", "ci", "allowWrite"] as const;
