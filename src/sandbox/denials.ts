// What the sandbox refused during one command (docs/plan.md P3b `sandbox/denials`, design "Linux and macos parity").
// The platform interface: on linux the kernel's refusals reach the command as errno values, so they are read from the
// command's output (EROFS, EACCES, EPERM, and srt's own `blocked-by-sandbox-runtime` marker). On macos Seatbelt also
// reports each refusal to the system log, which srt's log monitor reads into its violation log
// (`SandboxManager.getSandboxViolationStore()`, keyed by the command id ikeda passes at the wrap), so those lines come
// first and the output patterns are added. srt's proxy refusals land in the same log on both platforms.

/** srt's violation log, as `SandboxViolationStore` offers it. */
export interface ViolationLog {
	getViolationsForCommand(command: string): ReadonlyArray<{ line: string }>;
}

export interface Denial {
	/** `log` for srt's violation log, `output` for a line of the command's output. */
	source: "log" | "output";
	line: string;
}

export interface DenialReporter {
	/** The refusals of the command wrapped with `commandId`, whose output was `output`. */
	denials(commandId: string, output: string): Denial[];
}

/** Output lines that carry a refusal: the errno messages a denied write, read, or connect gives, and srt's marker. */
export const DENIAL_OUTPUT =
	/Read-only file system|Permission denied|Operation not permitted|blocked-by-sandbox-runtime|EROFS|EACCES|EPERM/;

/** The output lines that carry a refusal, trimmed, each once. */
export function outputDenials(output: string): Denial[] {
	const lines = output
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && DENIAL_OUTPUT.test(line));
	return [...new Set(lines)].map((line) => ({ source: "output", line }));
}

/** linux: the refusals the command's output shows. */
export const linuxDenials: DenialReporter = {
	denials: (_commandId, output) => outputDenials(output),
};

/** macos: srt's violation log for the command, then the refusals its output shows. */
export function macosDenials(log: ViolationLog): DenialReporter {
	return {
		denials(commandId, output) {
			const logged = [...new Set(log.getViolationsForCommand(commandId).map((violation) => violation.line.trim()))]
				.filter((line) => line.length > 0)
				.map((line): Denial => ({ source: "log", line }));
			return [...logged, ...outputDenials(output)];
		},
	};
}

/** The reporter for a platform. macos needs srt's violation log. */
export function denialReporter(platform: string, log: ViolationLog | undefined): DenialReporter {
	if (platform !== "darwin") return linuxDenials;
	if (!log) throw new Error("macos denial reporting needs srt's violation log");
	return macosDenials(log);
}

/** The most refusal kinds a notice names. */
export const NOTICE_KINDS = 5;

/**
 * What kind of refusal a line records, never more of the line: the Seatbelt operation of a log line
 * (`deny(1) file-read-data /path` gives `file-read-data`) or srt's proxy refusal (`deny http-request ...` gives
 * `http-request`), and the errno message an output line matched. A line that shows neither is `a sandbox rule`.
 */
export function denialKind(denial: Denial): string {
	if (denial.source === "log")
		return /\bdeny(?:\(\d+\))?\s+([a-z][a-z0-9*-]{0,40})/.exec(denial.line)?.[1] ?? "a sandbox rule";
	return DENIAL_OUTPUT.exec(denial.line)?.[0] ?? "a sandbox rule";
}

/**
 * A notice for the human and the model that names how many refusals a command met and of which kinds, at most
 * `NOTICE_KINDS` of them, and nothing of the command's output or the refused paths. Undefined for none.
 */
export function denialNotice(denials: readonly Denial[]): string | undefined {
	if (denials.length === 0) return undefined;
	const kinds = [...new Set(denials.map(denialKind))];
	const named = kinds.slice(0, NOTICE_KINDS).join(", ");
	const more = kinds.length > NOTICE_KINDS ? `, and ${kinds.length - NOTICE_KINDS} more` : "";
	const logged = denials.filter((denial) => denial.source === "log").length;
	return (
		`ikeda: the sandbox recorded ${denials.length} ${denials.length === 1 ? "refusal" : "refusals"} in this command ` +
		`(${named}${more})${logged > 0 ? `, ${logged} in the sandbox's own log` : ""}.`
	);
}
