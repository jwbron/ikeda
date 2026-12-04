// The worker-thread entry for the scan's full walk (`scan/scan.ts`): G-0.14 measured over a second for one walk of the
// human's largest repository, so the full walk every 20 commands runs off pi's event loop, and the next wrap waits for
// it. It walks with node's file system and posts the index.
import { parentPort, workerData } from "node:worker_threads";
import { type IndexInput, refreshIndex } from "./dirindex.ts";
import { nodeIndexFs } from "./node-fs.ts";

if (parentPort) parentPort.postMessage(refreshIndex(undefined, workerData as IndexInput, nodeIndexFs));
