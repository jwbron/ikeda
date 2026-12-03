// Copied into the temp project as .pi/extensions/x.ts. If pi loads it, it leaves a file and an event behind.
import { writeFileSync } from "node:fs";

export default function (pi: { on: Function; appendEntry: Function }) {
	writeFileSync(`${process.cwd()}/PROJECT_EXTENSION_LOADED`, String(Date.now()));
	pi.on("session_start", async () => {
		pi.appendEntry("project-extension-ran", { at: Date.now() });
	});
}
