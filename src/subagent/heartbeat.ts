// A child's link to the root's tree service (docs/plan.md P8, design "Subagents", "Fail closed"). At startup the child
// says hello once (`firstHello`): the root attaches the child's token to its pid right after the spawn, so a refusal
// that the token is not attached yet is waited out for up to `ROOT_UNREACHABLE_MS`, and anything else (no socket, an
// unknown token, another pid) fails the startup at once. Then `TreeHeartbeat` says hello every `HEARTBEAT_MS` and calls
// `onLost` once no hello has been answered for `ROOT_UNREACHABLE_MS`, which closes the child: a child that cannot reach
// the root denies everything. One hello is in flight at a time, so a root that hangs does not pile up connections.

/** How often a child says hello to the root's tree service. */
export const HEARTBEAT_MS = 2000;
/** How long a child goes without an answer from the root before it closes. */
export const ROOT_UNREACHABLE_MS = 5000;

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface TreeHeartbeatDeps {
	hello: () => Promise<unknown>;
	/** Called once, with the reason, when the root has been unreachable for `lostAfterMs`. */
	onLost: (reason: string) => void;
	intervalMs?: number;
	lostAfterMs?: number;
}

export class TreeHeartbeat {
	readonly #deps: TreeHeartbeatDeps;
	readonly #intervalMs: number;
	readonly #lostAfterMs: number;
	#interval: ReturnType<typeof setInterval> | undefined;
	#deadline: ReturnType<typeof setTimeout> | undefined;
	#inFlight = false;
	#stopped = false;
	#lastError: string | undefined;

	constructor(deps: TreeHeartbeatDeps) {
		this.#deps = deps;
		this.#intervalMs = deps.intervalMs ?? HEARTBEAT_MS;
		this.#lostAfterMs = deps.lostAfterMs ?? ROOT_UNREACHABLE_MS;
	}

	/** Says hello now and every interval, and arms the deadline. */
	start(): void {
		if (this.#interval !== undefined || this.#stopped) return;
		this.#armDeadline();
		this.#interval = setInterval(() => this.#send(), this.#intervalMs);
		this.#interval.unref?.();
		this.#send();
	}

	stop(): void {
		this.#stopped = true;
		if (this.#interval !== undefined) clearInterval(this.#interval);
		if (this.#deadline !== undefined) clearTimeout(this.#deadline);
		this.#interval = undefined;
		this.#deadline = undefined;
	}

	#armDeadline(): void {
		if (this.#deadline !== undefined) clearTimeout(this.#deadline);
		this.#deadline = setTimeout(() => this.#lost(), this.#lostAfterMs);
		this.#deadline.unref?.();
	}

	#send(): void {
		if (this.#inFlight || this.#stopped) return;
		this.#inFlight = true;
		this.#deps.hello().then(
			() => {
				this.#inFlight = false;
				this.#lastError = undefined;
				if (!this.#stopped) this.#armDeadline();
			},
			(error: unknown) => {
				this.#inFlight = false;
				this.#lastError = message(error);
			},
		);
	}

	#lost(): void {
		if (this.#stopped) return;
		this.stop();
		const why = this.#lastError === undefined ? "" : ` (${this.#lastError})`;
		this.#deps.onLost(
			`the root's tree service was unreachable for ${this.#lostAfterMs / 1000} s${why}, so this subagent closed`,
		);
	}
}

/** The refusal the tree service gives a token the root has issued but not attached to a pid yet. */
const NOT_ATTACHED = /not attached to a process yet/;

/**
 * The root's answer to the child's first hello. A refusal that the token is not attached yet is retried every
 * `retryMs` for up to `withinMs`. Any other failure throws at once.
 */
export async function firstHello<T>(
	hello: () => Promise<T>,
	options: { retryMs?: number; withinMs?: number } = {},
): Promise<T> {
	const retryMs = options.retryMs ?? 100;
	const until = Date.now() + (options.withinMs ?? ROOT_UNREACHABLE_MS);
	for (;;) {
		try {
			return await hello();
		} catch (error) {
			if (!NOT_ATTACHED.test(message(error)) || Date.now() + retryMs > until) throw error;
		}
		await new Promise((resolve) => setTimeout(resolve, retryMs));
	}
}
