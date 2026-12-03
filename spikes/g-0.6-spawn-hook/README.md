# G-0.6: srt under pi's bash tool

## Question

Does pi 1.7.0 run several tool calls from one assistant message in parallel, and can the code that wraps a command in srt know which tool call it is wrapping, so that each call gets its own srt `customConfig` and its wrap is recorded against its own tool call id?

## Procedure

`spike.ts` builds an in-memory pi session with the SDK (`createAgentSession`, `SessionManager.inMemory`, `SettingsManager.inMemory`, `DefaultResourceLoader` with no skills, prompts, themes, or context files) and pi-ai's `fauxProvider`, registered on a `ModelRuntime` whose auth and agent directories live in a fresh temp dir, so `~/.pi` is never read or written.

An inline extension registers a replacement `bash` tool (first approach). Its `execute(toolCallId, ...)` builds a new bash tool definition per call with `createBashToolDefinition`, capturing `toolCallId` in a closure. The per-call tool's `operations.exec` calls `SandboxManager.wrapWithSandbox(command, undefined, customConfig, signal, { commandId: toolCallId })`, where `customConfig.filesystem.allowWrite` is one directory private to that call, then runs the wrapped string through `createLocalBashOperations().exec` and calls `cleanupAfterCommand()`. The spawn hook is kept only to observe what pi hands it, because it is synchronous and the wrap is asynchronous.

The faux provider scripts 10 assistant messages with 5 `bash` tool calls each (50 calls), then a final text message. srt is initialized with no allowed domains and no write paths. Each command prints a start timestamp, sleeps 0.5 s, writes its own directory, then tries to write the directory of a sibling call in the same message (which is running at the same moment), the directory of a call in another message, and the shared parent directory, and prints an end timestamp.

The script passes only when, for all 50 calls: a record exists under the call's id, the config's only allowed write path is the call's own directory, bwrap's writable binds in the wrapped string include the call's own directory and no other call's directory, the command reports its own write succeeded and all three foreign writes denied, and on the host each directory holds exactly its own `own.txt` with its own id and nothing else. Parallelism is measured from the command-side timestamps (all 5 spans of a message overlapping) and a host-side in-flight counter.

`SPIKE_MODE=queue` runs the same script with the serialized-queue fallback (every `bash` call chained behind the previous one) to record its cost.

## Run

From `/home/jwies/repos/ikeda/spikes`: `PI_OFFLINE=1 node g-0.6-spawn-hook/spike.ts` and `SPIKE_MODE=queue PI_OFFLINE=1 node g-0.6-spawn-hook/spike.ts`. Logs of the recorded runs are `run-closure.log` and `run-queue.log`.

## Result

The first approach passes. pi ran the 5 calls of every message concurrently (10 of 10 messages fully overlapping, 5 commands in flight at once, about 0.51 s of wall time per message for 2.51 s of command time). Every one of the 50 calls was wrapped with its own config and recorded against its own tool call id, wrote its own directory, and was denied the sibling, far, and parent directories. The run took 6,028 ms for 50 calls. The serialized-queue fallback also passes isolation but took 27,393 ms, about 4.5 times as long. The second approach (`AsyncLocalStorage`) was not needed and was not built. Verdict and plan impact are in `docs/evidence/G-0.6.md`.
