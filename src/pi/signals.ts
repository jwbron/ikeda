// One SIGTERM, SIGINT, or SIGHUP ends pi with ikeda's cleanup and srt's reset, in print and rpc mode, before and after
// session_start (P2b real pi test, "Findings", and its reviews). pi 1.7.0 registers SIGTERM and SIGHUP handlers when its
// mode starts (dist/modes/print-mode.js `registerSignalHandlers`, rpc/rpc-mode.js, interactive/interactive-mode.js
// `init`), in print mode only after it has read piped stdin to its end (dist/main.js `readPipedStdin`), and none for
// SIGINT. srt's own `process.once` listener on SIGINT and SIGTERM resets srt and does not exit, and `SrtBackend.start`
// removes it (`detachSrtSignals`). Without any listener a signal kills pi outright: no session_shutdown, no srt reset,
// and srt's socat bridges and the file worker are left behind. A `signal-exit` listener loaded with pi is there too,
// and it re-raises the signal only when its own listeners are the only ones, so it cannot be relied on.
//
// So ikeda keeps one listener per signal for the life of the process, installed once (a reload, new, resume, or fork
// reuses it and points it at the newest runtime). A listener does nothing while another listener of its signal exists
// that was added after ikeda's, other than srt's (told apart as one function on both SIGINT and SIGTERM): that is pi's
// mode handler, whose shutdown reaches ikeda through session_shutdown. Otherwise it runs ikeda's shutdown (which resets
// srt, then removes ikeda's session directory and leaves the anchor) and exits with 128 plus the signal number. In
// interactive mode (known at session_start) it does nothing at all, so the TUI's own handling is unchanged: its Ctrl-C
// comes from the terminal, not as SIGINT.

export type ShutdownSignal = "SIGTERM" | "SIGINT" | "SIGHUP";

/** Where a host keeps its one guard. */
export interface GuardSlot {
	guard?: SignalGuard;
}

/** The process's signal handling, injected so tests can fake it. */
export interface SignalHost {
	on(signal: ShutdownSignal, handler: () => void): void;
	/** A signal's listeners, in order. */
	listeners(signal: ShutdownSignal): unknown[];
	exit(code: number): void;
	/** Process-wide: it outlives an extension's reload, which may load this module again. */
	slot: GuardSlot;
}

const SLOT = Symbol.for("ikeda.signalGuard");
const globals = globalThis as unknown as Record<symbol, GuardSlot | undefined>;
globals[SLOT] ??= {};

export const processSignals: SignalHost = {
	on: (signal, handler) => {
		process.on(signal, handler);
	},
	listeners: (signal) => process.listeners(signal),
	exit: (code) => process.exit(code),
	slot: globals[SLOT],
};

/** 128 plus the signal number, the status pi's own handlers use. */
export const SIGNAL_EXIT: Readonly<Record<ShutdownSignal, number>> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
/** How long the shutdown may take before the process exits anyway. */
export const SIGNAL_BOUND_MS = 3000;
const SIGNALS: readonly ShutdownSignal[] = ["SIGTERM", "SIGINT", "SIGHUP"];

export interface SignalGuard {
	/** Makes `shutdown` the one a signal runs, until the returned function is called. */
	attach(shutdown: () => Promise<void>): () => void;
	/** pi's mode, from session_start. In "tui" the guard does nothing. */
	setMode(mode: string): void;
}

/** The host's guard, installed on first use. */
export function signalGuard(host: SignalHost, boundMs: number = SIGNAL_BOUND_MS): SignalGuard {
	if (host.slot.guard) return host.slot.guard;
	const before = new Set(SIGNALS.flatMap((signal) => host.listeners(signal)));
	const ours = new Set<unknown>();
	let current: (() => Promise<void>) | undefined;
	let tui = false;
	let shuttingDown = false;
	/** srt's listener: one function on both SIGINT and SIGTERM. */
	const isSrt = (listener: unknown) =>
		host.listeners("SIGINT").includes(listener) && host.listeners("SIGTERM").includes(listener);
	const handledElsewhere = (signal: ShutdownSignal): boolean =>
		host.listeners(signal).some((listener) => !ours.has(listener) && !before.has(listener) && !isSrt(listener));
	for (const signal of SIGNALS) {
		const handler = () => {
			if (tui) return;
			if (shuttingDown) {
				// A second signal while cleaning up ends the process at once, as in pi.
				host.exit(SIGNAL_EXIT[signal]);
				return;
			}
			if (handledElsewhere(signal)) return;
			shuttingDown = true;
			let timer: NodeJS.Timeout | undefined;
			const bound = new Promise<void>((resolve) => {
				timer = setTimeout(resolve, boundMs);
			});
			const shutdown = current ? current().catch(() => undefined) : Promise.resolve();
			void Promise.race([shutdown, bound]).then(() => {
				clearTimeout(timer);
				host.exit(SIGNAL_EXIT[signal]);
			});
		};
		ours.add(handler);
		host.on(signal, handler);
	}
	const guard: SignalGuard = {
		attach(shutdown) {
			current = shutdown;
			return () => {
				if (current === shutdown) current = undefined;
			};
		},
		setMode(mode) {
			tui = mode === "tui";
		},
	};
	host.slot.guard = guard;
	return guard;
}
