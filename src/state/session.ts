// The session state reducer (docs/design.md "Fail closed"). `active`: containment and the judge hold. `degraded`:
// containment holds and the judge does not, so judged actions are denied. `closed`: containment cannot be trusted and
// every tool call is blocked. `closed` is terminal: no event leaves it and its first reason is kept. A reload starts
// a new runtime with a fresh state, which reruns every startup check.

export type SessionState =
	| { status: "active" }
	| { status: "degraded"; reason: string }
	| { status: "closed"; reason: string };

export type SessionEvent =
	| { type: "degrade"; reason: string }
	| { type: "recover" }
	| { type: "close"; reason: string };

export const initialSession: SessionState = { status: "active" };

export function reduceSession(state: SessionState, event: SessionEvent): SessionState {
	if (state.status === "closed") return state;
	switch (event.type) {
		case "close":
			return { status: "closed", reason: event.reason };
		case "degrade":
			return { status: "degraded", reason: event.reason };
		case "recover":
			return { status: "active" };
	}
}

/** The footer text for a state. */
export function footer(state: SessionState): string {
	return state.status === "active" ? "ikeda: active" : `${state.status}: ${state.reason}`;
}
