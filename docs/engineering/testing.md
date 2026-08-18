---
title: "testing"
status: engineering spec, 2026-08-18; citation conventions in ../README.md
---

# Testing

One runner (vitest 4.x, pinned exact) with six projects named by layer: `unit`, `plugin`, `rpc`, `policy`, `srt`, `model`. Each layer answers one question, runs one way, needs one set of prerequisites, and skips under one stated condition. This doc is the projects, an illustrative skeleton per layer, fixtures, determinism, coverage, naming, and how tests modeled on external ones are written. Commands are in `local-commands-and-doctor.md`; there is no CI (continuous integration), and `ci.md` says why the local chain is the whole gate.

## Why one runner

vitest 4.x pinned exact is the runner for every layer, including the ones that spawn processes; node's built-in `node:test` is not used, so there is one reporter, one watch mode, one coverage tool (`@vitest/coverage-v8`), and one place to set timeouts and env. Reason on the merits: vitest is actively maintained, its `projects` feature gives per-layer include globs and settings in one config, its transform runs `.ts` with the same `verbatimModuleSyntax` rules tsc enforces, and it is what pi-mono (`pi-mono packages/coding-agent/package.json:41`, `vitest --run`) and the actions reviewer (`actions package.json:8`) already use, so tests modeled on the actions ones read the same way (tiebreaker). agent-settings uses `node:test` (`agent-settings package.json:17-22`); a test modeled on one of its `.mjs` tests is written in vitest.

## vitest.config.ts

```typescript
import { defineConfig } from "vitest/config";

const layer = (name: string, extra: Record<string, unknown> = {}) => ({
	test: {
		name,
		include: [`packages/*/test/${name}/**/*.test.ts`, ...(name === "unit" ? ["scripts/**/*.test.mjs"] : [])],
		environment: "node",
		env: { PI_OFFLINE: "1", TZ: "UTC" },
		passWithNoTests: true,
		...extra,
	},
});

export default defineConfig({
	test: {
		reporters: ["dot"],
		coverage: { provider: "v8", reporter: ["text", "lcov"], include: ["packages/*/src/**"] },
		projects: [
			layer("unit", { testTimeout: 5_000 }),
			layer("plugin", { testTimeout: 30_000 }),
			layer("rpc", { testTimeout: 60_000, fileParallelism: false }),
			layer("policy", { testTimeout: 120_000, fileParallelism: false }),
			layer("srt", { testTimeout: 120_000, fileParallelism: false }),
			layer("model", { testTimeout: 600_000, fileParallelism: false }),
		],
	},
});
```

- Projects are by layer, not by package; a package is selected with vitest's path filter (`npx vitest run packages/ikeda-review`) and a layer with `--project` (`npx vitest run --project unit --project plugin`).
- `PI_OFFLINE: "1"` for every project, as pi's own vitest config sets it (`pi-mono packages/coding-agent/vitest.config.ts:13`), so no version check or telemetry leaves the machine; the `model` project overrides it per test.
- The process-spawning layers run files serially (`fileParallelism: false`) because they bind alias ports and write config dirs.
- `passWithNoTests: true` on every project: `vitest run --project <name>` exits 1 with "No test files found" on a project whose glob matches nothing, and the scaffold has empty projects by design (`plugin` until the first extension test, `srt` until the launcher slice), so without it `npm run check` and `npm run test:srt` are red before any code exists.

## The six projects

| project | what belongs | how it runs | needs | skipped when |
| --- | --- | --- | --- | --- |
| unit | pure modules: schemas, tracker, guards, reducer, composer, masking, router, dedup, verdict, parsers, the `scripts/*.mjs` checks | in-process, no I/O beyond fixtures | node | never |
| plugin | extension behavior through pi's SDK: `createAgentSession` with in-memory session and settings, the faux provider scripted | in-process pi, no child, no network | the pinned pi in `node_modules` | never |
| rpc | executor against a real `pi --mode rpc` child through `RpcClient`; spawn contract, resume, event handling | spawns pi as a child of the test process | the pinned pi binary | `IKEDA_PI_BIN` unset and `node_modules/.bin/pi` missing |
| policy | what a child sees from inside: loaded extensions, tools, denied paths, config dir contents | spawns pi with `-e <probe>` and exits in `before_agent_start` | the pinned pi | same as rpc |
| srt | the sandbox holds: denied read fails, allowed write works, denied host unreachable, alias port reachable | spawns `srt --settings <tmp> node -e "..."` | linux, `bwrap`, `socat`, `srt` at the pinned version, capability-bearing user namespaces | any of those missing (reported as skipped with the reason) |
| model | the two v0 acceptance tests and the thesis experiment | real provider calls through the model lane to openrouter, model `openrouter/deepseek/deepseek-v4-flash-0731` | `IKEDA_MODEL_TESTS=1` and `IKEDA_MODEL_API_KEY` (the developer's openrouter key, an environment variable and never a repo file) | either unset (always in `check` and `check:all`; the project is opt-in) |

Fixture and prerequisite detection is centralized in `packages/ikeda-core/test/harness.ts` (`hasPi()`, `hasSrt()`, `piBin()`), so a layer's skip condition is one function, not a per-file guess.

## Skeletons (illustrative)

### unit: a pure stage

```typescript
import { describe, expect, it } from "vitest";
import { dedupFindings } from "../../src/stages/dedup.ts";
import findings from "../fixtures/findings/two-lenses-same-anchor.json" with { type: "json" };

describe("dedupFindings", () => {
	it("keeps one finding per anchor and records both lenses as sources", () => {
		const out = dedupFindings(findings, { clock: () => 0 });
		expect(out).toHaveLength(1);
		expect(out[0]?.sources.map((s) => s.lens).sort()).toEqual(["correctness", "security"]);
	});
});
```

### plugin: an extension under createAgentSession with the faux provider

pi's SDK exposes `createAgentSession(options)` (`pi-mono packages/coding-agent/src/core/sdk.ts:169`) with `sessionManager`, `settingsManager`, and `resourceLoader` options (`sdk.ts:38-85`); `SessionManager.inMemory()` (`pi-mono packages/coding-agent/src/core/session-manager.ts:1568`), `SettingsManager.inMemory(settings)` (`pi-mono packages/coding-agent/src/core/settings-manager.ts:348`), and `DefaultResourceLoader({ extensionFactories, noExtensions: true, ... })` (`pi-mono packages/coding-agent/src/core/resource-loader.ts:158-193`, `:451-453` for the `noExtensions` path) give a session that loads only the inline extension. pi-ai's faux provider (`pi-mono packages/ai/src/providers/faux.ts:685-708`, re-exported at `pi-mono packages/ai/src/index.ts:36`) scripts responses with `setResponses`; `registerFauxProvider()` from `@earendil-works/pi-ai/compat` (`pi-mono packages/ai/src/compat.ts:160`) registers the api globally. pi's own harness wires these together (`pi-mono packages/coding-agent/test/suite/harness.ts:101-135`) but it lives under `test/` and is not a published export, so ikeda writes its own small harness at `packages/ikeda-core/test/harness.ts` that does the same four things (register faux, in-memory session, in-memory settings, a resource loader with the extension factory) and returns `{ session, faux, events }`. How the faux model reaches `createAgentSession` (a `models.json` in a temp `agentDir` naming the faux api, or a `modelRuntime` built from an in-memory registry) is fixed in milestone 0.

```typescript
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import ikedaClient from "../../extensions/ikeda-client.ts";
import { createPluginHarness } from "../../../ikeda-core/test/harness.ts";

describe("ikeda-client submit_result", () => {
	it("posts the result to the coordination service and ends the turn", async () => {
		const h = await createPluginHarness({ extensionFactories: [ikedaClient], settings: {} });
		h.faux.setResponses([
			fauxAssistantMessage([fauxToolCall("submit_result", { verdict: "ok", findings: [] })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("done")]),
		]);
		await h.session.prompt("review this");
		expect(h.coordination.received.map((m) => m.type)).toEqual(["RESULT"]);
	});
});
```

### rpc: a real child through pi's RpcClient

`RpcClient` is exported from pi (`pi-mono packages/coding-agent/src/index.ts:340`); `RpcClientOptions { cliPath?, cwd?, env?, provider?, model?, args? }` (`pi-mono packages/coding-agent/src/modes/rpc/rpc-client.ts:28-41`); `start()` spawns `node [cliPath, "--mode", "rpc", ...args]` with piped stdio (`rpc-client.ts:81-98`); methods used here are `onEvent`, `prompt`, `waitForIdle(timeout = 60000)`, `getState`, `getStderr`, `stop` (`rpc-client.ts:145-498`). The child runs offline: `PI_OFFLINE=1` in `env`, and a `-e` probe extension registers the faux provider inside the child so the child's model is scripted, not the network.

```typescript
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { hasPi, piCliPath, probePath } from "../../../ikeda-core/test/harness.ts";

describe.skipIf(!hasPi())("spawn contract over rpc", () => {
	it("starts a child, receives agent_end, and reads state", async () => {
		const client = new RpcClient({
			cliPath: piCliPath(),
			env: { PI_OFFLINE: "1", PI_CODING_AGENT_DIR: tmpAgentDir() },
			args: ["-ne", "-e", probePath("faux-provider.ts"), "--no-session", "-a"],
		});
		await client.start();
		const events: string[] = [];
		client.onEvent((e) => events.push(e.type));
		await client.prompt("hello");
		await client.waitForIdle(30_000);
		expect(events).toContain("agent_end");
		expect((await client.getState()).isStreaming).toBe(false);
		await client.stop();
	});
});
```

### policy: a probe inside a real pi session

agent-settings' pattern (`agent-settings test/pi-sandbox-probe.ts:62-90`): a probe extension hooks `before_agent_start`, collects what it can see, writes JSON to `$PROBE_OUT`, and calls `process.exit(0)` before any model call; the test launches `pi -ne -e <probe> --api-key sk-probe-not-used --no-session --offline -a -p x` and asserts on the file (`agent-settings test/pi-sandbox-integration.test.mjs:77-106`). pi needs an api key to reach `before_agent_start`, which is why the fake key is passed. ikeda's probe records the loaded extension list (from the extension runner or `pi.getExtensions()`, confirmed in milestone 0), the active tool names, the config dir's file list, and whether each path in a `denied` list is readable, so the v0 acceptance test's "probe-verified from inside the child" clause (`../design/goals-and-shape.md`, "v0, and what comes after") is a test, not a claim.

```typescript
import { execFile } from "node:child_process";
import { describe, expect, it } from "vitest";

describe.skipIf(!hasPi())("child policy as seen from inside", () => {
	it("loads exactly ikeda-client and cannot read the user's auth.json", async () => {
		const out = tmpFile("probe.json");
		await run(piBin(), ["-ne", "-e", ikedaClientEntry, "-e", probePath("policy.ts"),
			"--api-key", "sk-probe-not-used", "--no-session", "--offline", "-a", "-p", "x"],
			{ env: { ...childEnv(agentDir), PROBE_OUT: out, PROBE_DENIED: `${home}/.pi/agent/auth.json` } });
		const seen = JSON.parse(await readFile(out, "utf8"));
		expect(seen.extensions).toEqual(["ikeda-client"]);
		expect(seen.tools).toEqual(["read", "grep", "find", "ls", "bash", "submit_result"]);
		expect(seen.denied[`${home}/.pi/agent/auth.json`]).toBe("EACCES-or-ENOENT");
	});
});
```

### srt: the sandbox holds

Spawns `srt --settings <tmp> node -e "..."` (`srt readme`, "Specify custom settings file"), where the settings file is rendered by ikeda-sandbox's policy renderer from a fixture role spec, and asserts from inside the wrapped process: reading a `denyRead` path fails; writing under `allowWrite` succeeds; a `fetch` to a host outside `allowedDomains` rejects; a `fetch` to `127.0.0.2:<port>` where the test has bound a listener succeeds. Skipped unless `bwrap`, `socat`, and `srt` are present (linux); on ubuntu 24.04 hosts the machine needs `kernel.apparmor_restrict_unprivileged_userns=0` (`srt readme`, "Ubuntu 24.04+ note"), which the person sets by hand (`onboarding.md`). The project runs where bubblewrap exists and nowhere else; a contributor without it reports the skip line in the PR (pull request) body and the owner runs the project on a linux host before merging a sandbox-relevant change (`ci.md`, "A contributor without bubblewrap").

```typescript
describe.skipIf(!hasSrt())("srt smoke", () => {
	it("denies a read, allows a write, blocks a host, reaches the alias port", async () => {
		const port = await listenOnAlias("127.0.0.2");
		const settings = renderSrtSettings(fixtureRole("lens-readonly"), { alias: "127.0.0.2", ports: [port], denyRead: [secretFile] });
		const r = await run("srt", ["--settings", writeTmp(settings), "node", "-e", PROBE_JS], { env: { PROBE_PORT: String(port) } });
		expect(JSON.parse(r.stdout)).toEqual({ deniedRead: "fail", allowedWrite: "ok", deniedHost: "fail", aliasPort: "ok" });
	});
});
```

### model: opt-in, real provider

Runs only with `IKEDA_MODEL_TESTS=1` and `IKEDA_MODEL_API_KEY` set, on the developer's machine, against openrouter (`https://openrouter.ai/api/v1`, pi's native `openrouter` provider) with the test model `openrouter/deepseek/deepseek-v4-flash-0731` (pi-ai catalog: 0.08 in, 0.18 out, 0.016 cache read per million tokens, `pi-mono packages/ai/src/providers/data/openrouter.json`); the thesis experiment's baseline arm and its different-family validator use `openrouter/anthropic/claude-opus-5` through the same key (`../design/evals.md`). Contains `v0-plane.test.ts` (the first acceptance test: `/review` over a branch diff and over a clean diff, probe-verified children, byte-identical root and envelope across two runs, byte-identical replay, cost reported, no posting path) and `v0-thesis.test.ts` (the second acceptance test: the corpus, the baseline arm, the three model plans, the precision and cost comparison), both as written in `../design/goals-and-shape.md` "v0, and what comes after" and `../design/evals.md`. Never in `check` or `check:all`; a person runs `IKEDA_MODEL_TESTS=1 IKEDA_MODEL_API_KEY=... npm run test:model` on demand and pastes the run's summary and cost line into the PR when the PR claims a model-visible behavior (`ci.md`). It also needs srt, so the sandbox prerequisites apply.

## Fixtures and recorded runs

- `packages/<pkg>/test/fixtures/`: JSON and markdown inputs, one directory per subject (`findings/`, `diffs/`, `roles/`, `runs/`); fixtures are data, excluded from biome (`lint-and-format.md`).
- Recorded runs: a run dir captured under `packages/ikeda-core/test/fixtures/runs/<name>/` (`run.json`, `log.jsonl`, `sessions/`) is the input to replay tests, which assert the reducer's output hash equals the recorded `summary.json.replayHash`; recorded runs are re-captured by a script when the log schema changes, and the diff is reviewed.
- Probe extensions used by `rpc` and `policy` live in `packages/ikeda-core/test/probes/`.

## Determinism rules

- No `Date.now()`, `Math.random()`, `process.hrtime`, or `crypto.randomUUID()` in pure code: every stage and reducer takes an injected `clock` and `ids` from its options; the executor injects the real ones. A `unit` test that needs time passes `() => 0`.
- No reads of `process.env` inside `src/` except at the CLI and extension entry points, which pass values down.
- `TZ=UTC` in every project; the run log stores ISO strings in UTC.
- Byte-identity assertions (protected root, envelope, replay) compare `Buffer`s, not parsed objects.

## Coverage, naming, and tests modeled on external ones

- Coverage: `@vitest/coverage-v8`, reported (text and lcov) in milestone 0 and not gated; a floor of 80 percent lines on the `unit` and `plugin` projects is added to `vitest.config.ts` (`coverage.thresholds`) when v0 lands.
- Naming: `<module>.test.ts` next to the module's layer directory (`test/unit/dedup.test.ts` for `src/stages/dedup.ts`); `describe` names the exported symbol; `it` is a sentence stating the behavior; no `should`.
- Nothing is vendored (decision 0011): no test file is copied from actions, agent-settings, or egg. A test for a module modeled on an external one is written against ikeda's spec in the package's own `test/` directory and run by the project its layer belongs to; its `it` titles may mirror the source's test titles (`actions workflows/review/lib/*.test.ts` for the review stages) so a side-by-side read against the source stays easy, and the module's `// modeled on` header plus `ports.json` name the source (`dependencies-and-pinning.md`).
- Modules modeled on egg's (pytest, `egg orchestrator/tests/test_action_guards.py` and friends) get vitest tests whose `it` titles mirror the pytest names (`test_zero_proposal_producers` stays `test_zero_proposal_producers`), so the rewrite can be checked against the source by name.
- Modules modeled on agent-settings' `.mjs` (`node:test`) get vitest tests with mirrored names in the package that owns the module.

## Discrepancies

- Two readings of the vitest layout were possible (projects per package, or projects per layer). This doc uses six projects by layer (the layer is what decides how a test runs and when it skips) and selects a package with vitest's path filter (`npx vitest run packages/ikeda-review`); the intent (run one package's tests) is met, the flag differs.
- An earlier draft of the policy-layer command line omitted `--no-session`; agent-settings' actual invocation includes it (`agent-settings test/pi-sandbox-integration.test.mjs:77-106`), and without it a probe run would write a session file under the runner's home; this doc uses the full form.
- The 2026-08-17 draft ran the `model` project from a `model-e2e.yml` workflow with a repository secret and had CI's `srt-smoke` job set the ubuntu sysctl; the no-CI decision of 2026-08-18 (`ci.md`) makes `model` a local opt-in run on the developer's openrouter key against `openrouter/deepseek/deepseek-v4-flash-0731` and makes `srt` run wherever bubblewrap exists.
