import { createRequire } from "node:module";
export const cp = createRequire(import.meta.url)("child_process");
