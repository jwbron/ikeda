# F-0.17: pi child handshake and project trust

## Question

Does a child started with `pi --mode json -p --no-session --no-approve --no-context-files` skip a project `.pi/extensions/x.ts` and an `AGENTS.md` in its working directory? Does a user-scope extension in it emit a custom first event before any model call?

## Procedure

`spike.ts` builds a fresh temp tree: a temp `HOME`, an agent dir inside it named by `PI_CODING_AGENT_DIR` (pi's variable, `@earendil-works/pi-coding-agent dist/config.js:495`), and one project dir per run. The user's `~/.pi` is never read or written. The agent dir holds `extensions/ikeda-probe.ts` (from `fixtures/`), standing in for ikeda, and a `models.json` with one provider, `spike`, of api `openai-completions` whose `baseUrl` is a fake server on 127.0.0.1 inside the spike process and whose key is `fake-key-not-real`. Each project holds `.pi/extensions/x.ts` (from `fixtures/project-ext.ts`, which writes `PROJECT_EXTENSION_LOADED` and appends a `project-extension-ran` entry if loaded), `.pi/APPEND_SYSTEM.md` with a random marker, and `AGENTS.md` with another random marker.

The child is pi 1.7.0's own cli (`dist/bundle/cli.js`) run by node under `strace -f -e trace=connect`, with an environment of only `PATH`, `HOME`, `PI_CODING_AGENT_DIR`, `PI_OFFLINE=1`, `TERM`, `IKEDA_HANDSHAKE` (a random value per child), and `HANDSHAKE_KIND`, plus `--provider spike --model spike-model --api-key fake-key-not-real "say ok"`. The probe extension emits the value at `session_start`, through `pi.appendEntry` (an `entry_appended` event) or `pi.sendMessage` (a custom message), then deletes the variable. The fake server answers with a two-chunk SSE stream and records each request's arrival time and whether its body holds the AGENTS.md marker, the APPEND_SYSTEM marker, or the handshake value. The parent timestamps every stdout line.

Four runs: `--approve` as a positive control, the gate flags with `appendEntry`, the gate flags with `sendMessage`, and no trust flag at all.

## Run

From `/home/jwies/repos/ikeda/spikes`: `node f-0.17-child/spike.ts`. Log: `run.log`. The temp tree is removed at the end.

## Result

With `--no-approve --no-context-files` the project extension did not load and neither marker reached the model, and the probe extension's handshake was the first event after the `session` header, 26 ms to 39 ms before the model request arrived. The control loaded both, and its project extension's event came before the handshake. `sendMessage` puts the handshake value into the model request, `appendEntry` does not. With no trust flag, json mode skipped `.pi/` but loaded `AGENTS.md`. The only network connection any child made was to the local fake server. Details and plan impact are in `docs/evidence/F-0.17.md`.
