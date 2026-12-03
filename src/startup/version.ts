// The pi version check (docs/plan.md P1): the session closes when the running pi differs from the pin in pins.json.

export const PI_PACKAGE = "@earendil-works/pi-coding-agent";

/** The pinned pi version from the text of pins.json. Throws when it is missing. */
export function pinnedPiVersion(pinsJson: string): string {
	const pins: unknown = JSON.parse(pinsJson);
	const version = pins !== null && typeof pins === "object" ? (pins as Record<string, unknown>)[PI_PACKAGE] : undefined;
	if (typeof version !== "string" || version.length === 0) throw new Error(`pins.json has no ${PI_PACKAGE} pin`);
	return version;
}

/** A reason to close the session, or undefined when the running pi is the pinned one. */
export function versionProblem(running: string, pinned: string): string | undefined {
	return running === pinned ? undefined : `pi ${running} is not the pinned ${pinned}`;
}
