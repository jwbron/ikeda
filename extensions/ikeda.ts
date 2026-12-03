// The one pi entry point. It hands pi's API and the running pi's version to src/pi, where the logic lives.
import { type ExtensionAPI, VERSION } from "@earendil-works/pi-coding-agent";
import { hostDeps } from "../src/pi/deps.ts";
import { installIkeda } from "../src/pi/extension.ts";

export default function ikeda(pi: ExtensionAPI): void {
	installIkeda(pi, hostDeps(VERSION));
}
