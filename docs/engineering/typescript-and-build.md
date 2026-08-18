---
title: "typescript and build"
status: engineering spec, 2026-08-18; citation conventions in ../README.md
---

# Typescript and build

ikeda is typescript source that runs without a build step: node 24 strips types when it loads a `.ts` file, pi loads extension entry points through jiti, and vitest transforms tests itself. This doc is the one `tsconfig.json`, the constraints the no-build model imposes on the source, the typecheck gate, and what happens if compiled output is ever needed. Layout is in `repo-layout.md`.

## The runtime facts this rests on

- node 24 runs `.ts` files directly by type stripping: verified locally on 2026-08-17 with node 24.18.0, `process.features.typescript === "strip"`, and a two-file probe where `a.ts` does `import "./b.ts"` printed `ok 42` with no warning. This is why `.node-version` is `24` and `engines.node` is `">=24.0.0 <25"` (`repo-layout.md`).
- pi requires node `>=22.19.0` (`pi-mono packages/coding-agent/package.json:105-107`) and loads extension modules with jiti, `createJiti(import.meta.url, { moduleCache: false, ... })`, requiring a default-exported function (`pi-mono packages/coding-agent/src/core/extensions/loader.ts:444-459`), so a `.ts` extension entry point works inside pi regardless of node's stripping.
- pi's own sources import with `.ts` extensions (`pi-mono packages/coding-agent/src/cli/args.ts:7`) under `allowImportingTsExtensions: true` (`pi-mono tsconfig.base.json:18`), so the import style below is the one pi's examples already use.
- vitest transforms `.ts` on its own (`testing.md`).

Node's stripping is exactly that: it removes type syntax and runs the rest as javascript. Anything typescript would have to compile into runtime code is not allowed (constraints below), and no `.js` file is ever produced.

## tsconfig.json

One file at the root; no per-package `tsconfig.json`, no build-only tsconfig, no `references`.

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["ES2023"],
    "types": ["node"],
    "strict": true,
    "noEmit": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "allowImportingTsExtensions": true,
    "exactOptionalPropertyTypes": true,
    "noUncheckedIndexedAccess": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true
  },
  "include": [
    "packages/*/src/**/*.ts",
    "packages/*/test/**/*.ts",
    "packages/*/extensions/**/*.ts",
    "examples/**/*.ts",
    "vitest.config.ts"
  ]
}
```

One reason per option:

- `target: "ES2023"`: node 24 implements everything through ES2023 natively, and with `noEmit` the target only decides which syntax the checker accepts and which `lib` types apply. pi-mono uses ES2022 (`pi-mono tsconfig.base.json:3`); ikeda takes the newer year because it has no consumers on older runtimes.
- `module: "NodeNext"` and `moduleResolution: "NodeNext"`: node's own resolution rules, so what tsc resolves is what node resolves; the root `package.json` has `"type": "module"` so every file is ESM.
- `lib: ["ES2023"]`: no DOM; ikeda is a node program.
- `types: ["node"]`: only `@types/node` is loaded globally; nothing else leaks ambient types in.
- `strict: true`: the whole strict family.
- `noEmit: true`: tsc is a checker here, never a compiler.
- `erasableSyntaxOnly: true`: rejects the constructs node's stripping cannot run (enums, namespaces with values, parameter properties, `import x = require`); this is the option that makes "runs on node without a build" a compile-time guarantee instead of a convention. pi-mono sets it too (`pi-mono tsconfig.base.json:7`).
- `verbatimModuleSyntax: true`: type-only imports must be written `import type`, so node never tries to load a module that exists only as types; also forces `export type` for re-exported types.
- `isolatedModules: true`: every file must be checkable alone, which is what a per-file stripper or transformer (node, jiti, vitest) needs; implied in part by `verbatimModuleSyntax`, stated explicitly.
- `allowImportingTsExtensions: true`: relative imports are written with the `.ts` extension node needs; legal only with `noEmit`, which is another reason there is no build.
- `exactOptionalPropertyTypes: true`: `{ a?: string }` does not accept `{ a: undefined }`; the protocol schemas and role specs are typebox-checked at the boundary and this keeps the static types as strict as the runtime ones.
- `noUncheckedIndexedAccess: true`: `arr[i]` and `obj[key]` are `T | undefined`; the review plane and the run-log reducer index by string constantly, and this catches the missing-key case at compile time.
- `skipLibCheck: true`: pi's `.d.ts` files are checked upstream; rechecking them costs seconds on every run and can only report problems ikeda cannot fix.
- `forceConsistentCasingInFileNames: true`: the same rule the package-source casing test enforces for docs (`versioning-and-release.md`), applied to imports.

Not set, on purpose: `rewriteRelativeImportExtensions` (pi-mono sets it for its build, `pi-mono tsconfig.base.json:19`; ikeda emits nothing so there is nothing to rewrite), `experimentalDecorators` and `emitDecoratorMetadata` (decorators are not erasable), `paths` (workspace packages resolve through `node_modules` symlinks and each package's `exports`), `declaration` and `sourceMap` (nothing is emitted).

## Constraints on the source

- Erasable syntax only: no `enum` (use `as const` objects and union types), no `namespace` with runtime members, no constructor parameter properties (`constructor(private x: T)`), no decorators, no `import x = require(...)`. tsc rejects each under `erasableSyntaxOnly`.
- Relative imports carry the `.ts` extension: `import { foo } from "./foo.ts"`. Cross-package imports use the package name (`import { Tracker } from "@ikeda/ikeda-comms"`), which resolves through the workspace symlink and the target's `exports` map to `src/index.ts`. Never a relative path such as `../ikeda-comms/src` that crosses a package root; `scripts/check-import-boundaries.mjs` fails it (`lint-and-format.md`).
- Type-only imports say so: `import type { X } from "..."`, or `import { type X, y } from "..."`. Under `verbatimModuleSyntax` tsc rejects the untyped form when only types are used.
- No `.js` specifiers anywhere: nothing exists as `.js`, and pi-mono's `check-ts-relative-imports.mjs` rule (`pi-mono scripts/check-ts-relative-imports.mjs:71`) is inherited as a case in the boundaries script.
- No top-level `await` in an extension entry point: pi's loader expects a synchronous default export of a function; async work goes inside handlers.
- A module modeled on an external `.mjs` is written as `.ts` from the start under the same constraints (`dependencies-and-pinning.md`); no `.mjs` source lives under `packages/`.
- Scripts under `scripts/` are plain `.mjs` (node builtins only) so a hook can run them before any install; they are not typechecked by tsc, they are tested by the `unit` project.

## The no-build model per runner

- The CLI: `bin.ikeda` is `packages/ikeda-core/src/cli.ts` with a `#!/usr/bin/env node` line; node strips types on load. npm does not link a workspace root's own `bin` into `node_modules/.bin`, so inside the checkout the entry points are `npx ikeda` (which resolves the root package's `bin`) and `node packages/ikeda-core/src/cli.ts`; a consumer who installs ikeda as a pi package never runs the binary. Requires node 24 (`engine-strict=true` in `.npmrc` refuses older nodes at install time).
- Extensions inside pi: pi's jiti loader transforms `packages/ikeda-pi/extensions/ikeda-pi.ts` and everything it imports (`moduleCache: false`, so each session gets fresh modules); the same file also runs under plain node when a test imports it directly. Both paths must work, which is why the constraints above are the intersection of node's stripping and jiti's transform.
- Tests: vitest transforms `.ts` (esbuild) and applies the same import rules; the `rpc` and `policy` projects spawn a real `pi` whose loader is jiti (`testing.md`).
- Docs examples: `examples/swarms/implement.ts` is typechecked (it is in `include`) so a doc that cites it cites code that compiles.

## Typecheck: the gate and the optional fast path

- `npm run check:ts` is `tsc --noEmit -p tsconfig.json`; it runs in `npm run check`, which is the whole gate because the repo has no CI (continuous integration) (`ci.md`). `typescript` is pinned exact at `5.9.3` for milestone 0. typescript 7.0.2 (the native, go-based compiler) has been the registry's `latest` since 2026-07-08 (6.0.2 shipped 2026-03-23), so 5.9.3 is a deliberate choice, not a lag: the no-emit setup here (`erasableSyntaxOnly`, `verbatimModuleSyntax`, `NodeNext`, `noEmit`) needs nothing that only 7.x provides, 5.9.x is the line pi-mono pins (`pi-mono package.json:61`; tiebreaker), and a compiler with a rewritten checker is a pin bump to make once there is code to typecheck against it. S-1 evaluates 7.x: run `tsc` from both on the scaffold, and if 7.x checks the same tree with the same options and no regressions, the pin moves in its own PR.
- `tsgo` (`@typescript/native-preview`, pi-mono's checker at `pi-mono package.json:55`) may be run locally for speed with the same `tsconfig.json`; it is the preview channel of the same native compiler and is not the gate. Reason: boring and complete beats fast and preview for the gate; the S-1 evaluation of typescript 7.x decides whether the native compiler becomes the gate. It is not a devDependency until then (nothing in the repo depends on it existing).
- Typecheck covers tests and examples, not only `src/`: a test that does not compile is a failing check even if vitest would have run it.

## exports maps to source

Every workspace package's `exports` is `{ ".": "./src/index.ts" }` (`repo-layout.md`). Consequences: consumers (only ikeda's own packages today) import `.ts` through the map; there is no `types` condition because the `.ts` file is its own types; the pi git package's consumers never import ikeda's packages, they load the two extension files by path from the manifest, so the maps are an internal contract only. If a subpath is ever needed (`@ikeda/ikeda-comms/schemas`), it is added to the map pointing at another `src/` file; deep imports past the map are an import-boundary failure.

## If compiled output is ever needed

The trigger is an npm publish or a consumer that cannot run typescript source (decision 0002 defers both). The first option is `tsc` with `emitDeclarationOnly` for `.d.ts` files plus node's stripping for execution, which keeps one source form and adds only declarations; adding `rewriteRelativeImportExtensions` and a real emit is the second option and mirrors what pi-mono does (`pi-mono tsconfig.base.json:19`); a bundler is not an option, because ikeda ships extension files pi must be able to read as modules with separate module roots and a bundle would break that. Any of these adds a `dist/` and a `build` script, and the `files` field, and is its own decision record.

## Checks

- `npm run check:ts`: `tsc --noEmit -p tsconfig.json`.
- `npm run check:lint`: `biome check --error-on-warnings .` (`lint-and-format.md`); biome's `useImportType` rule (part of `recommended`) reports type-only imports written without `type`, the same rule `verbatimModuleSyntax` enforces, so the fix (`npm run fix`) is automatic.
- `npm run check:boundaries`: `.js` specifiers, cross-root relative imports, and deep imports past an `exports` map (`lint-and-format.md`).
- The doctor checks the running node is 24.x (`local-commands-and-doctor.md`).

## Discrepancies

- pi-mono's `check` script runs `tsgo --noEmit` as its gate (`pi-mono package.json:18`). ikeda keeps `tsc` as the gate as decided; this line records the difference so a reader comparing the two repos does not read it as an oversight.
- The first draft said "revisit when typescript 7 ships"; the founding-docs review notes that 7.0.2 has been `latest` since 2026-07-08, so the pin rationale above now states why 5.9.3 is kept for milestone 0 and names S-1 as the point where 7.x is evaluated.
