// The environment check (docs/plan.md P1). The launcher strips the names in secret-names.ts from pi's environment,
// and this check closes the session if one is still there, which catches a pi started without the launcher or a
// launcher bug.
import { IKEDA_RESERVED_NAMES, namesToStrip, PROXY_NAMES } from "./secret-names.ts";

export { BROKER_OWNED_NAMES, isSecretName, isSecretVariable, PROXY_NAMES } from "./secret-names.ts";

/** Variables in pi's environment that should not be there. */
export function environmentProblems(
	env: Readonly<Record<string, string | undefined>>,
	piEnv: readonly string[],
): string[] {
	return namesToStrip(env, piEnv).map((name) => {
		if (PROXY_NAMES.includes(name)) return `${name} is set`;
		if (IKEDA_RESERVED_NAMES.includes(name)) return `${name} is reserved for ikeda and may not be in pi's environment`;
		return `${name} is a secret variable outside piEnv`;
	});
}
