// Stands in for ikeda in a child: a user-scope extension (copied into the temp agent dir's extensions/).
// At session_start it emits the per-child handshake value from its environment, then deletes the variable.
// HANDSHAKE_KIND=entry uses pi.appendEntry (an entry_appended event), =message uses pi.sendMessage (a custom message).
export default function (pi: { on: Function; appendEntry: Function; sendMessage: Function }) {
	pi.on("session_start", async () => {
		const nonce = process.env.IKEDA_HANDSHAKE;
		delete process.env.IKEDA_HANDSHAKE;
		const kind = process.env.HANDSHAKE_KIND ?? "entry";
		if (kind === "entry") pi.appendEntry("ikeda-handshake", { nonce, at: Date.now() });
		else pi.sendMessage({ customType: "ikeda-handshake", content: String(nonce), display: false, details: { at: Date.now() } });
	});
}
