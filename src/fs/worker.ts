// The file worker: the program inside srt that serves ikeda's read, write, edit, grep, find, and ls (docs/plan.md P2b
// `fs/worker.ts`, design "File tools inside srt"). It runs with the narrow profile, long-lived, one per session, and
// talks the protocol in `protocol.ts` over stdin and stdout.
//
// This main thread only speaks the protocol and answers pings. The calls run in a thread of their own
// (`executor.ts`), so how long a call takes never decides whether the worker counts as alive: a ping goes unanswered
// only when the whole process is stuck or stopped. A protocol violation from the host, or an executor that fails,
// ends the worker, which the host takes as a crash.
import { Worker } from "node:worker_threads";
import {
	encode,
	type HostMessage,
	isHostMessage,
	isWorkerMessage,
	LineSplitter,
	parseLine,
	type WorkerMessage,
} from "./protocol.ts";

const send = (message: WorkerMessage): void => {
	process.stdout.write(encode(message));
};

function fatal(message: string): never {
	send({ type: "fatal", message });
	process.exit(70);
}

let executor: Worker | undefined;

function startExecutor(config: Extract<HostMessage, { type: "config" }>): void {
	const thread = new Worker(new URL("./executor.ts", import.meta.url), { workerData: config, stdout: false });
	thread.on("message", (message: unknown) => {
		if (!isWorkerMessage(message)) fatal("the executor sent a message outside the protocol");
		send(message);
	});
	thread.on("error", (error) => fatal(`the executor failed: ${error.message}`));
	thread.on("exit", (code) => fatal(`the executor exited (${code})`));
	executor = thread;
}

const lines = new LineSplitter();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	for (const line of lines.push(chunk)) {
		let message: HostMessage;
		try {
			message = parseLine(line, isHostMessage, "host");
		} catch (error) {
			fatal(error instanceof Error ? error.message : String(error));
		}
		switch (message.type) {
			case "config":
				if (executor) fatal("the host sent a second configuration");
				startExecutor(message);
				break;
			case "ping":
				send({ type: "pong", seq: message.seq });
				break;
			default:
				if (!executor) fatal("the host sent a call before the configuration");
				executor.postMessage(message);
				break;
		}
	}
});
// The host closing stdin is the only orderly stop.
process.stdin.on("end", () => process.exit(0));
