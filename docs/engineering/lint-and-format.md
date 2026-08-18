---
title: "lint and format"
status: engineering spec, 2026-08-17; citation conventions in ../README.md
---

# Lint and format

One tool for formatting and linting (biome), one owned script for the rule that matters most (import boundaries), and two owned scripts for prose and commit messages. This doc is the biome config, the decision behind it, the import-boundary rules and their two enforcers, the docs and commit-message checkers, and `npm run fix`. The rules themselves come from `../design/packages.md` ("Import rules"); this doc does not change them.

## biome.json

```json
{
  "$schema": "https://biomejs.dev/schemas/2.3.5/schema.json",
  "vcs": { "enabled": true, "clientKind": "git", "useIgnoreFile": true },
  "files": {
    "includes": [
      "packages/*/src/**/*.ts",
      "packages/*/test/**/*.ts",
      "packages/*/extensions/**/*.ts",
      "packages/*/vendor/**/*",
      "scripts/**/*.mjs",
      "examples/**/*.ts",
      "examples/**/*.js",
      "vitest.config.ts",
      "!**/node_modules/**",
      "!**/fixtures/**"
    ]
  },
  "linter": {
    "enabled": true,
    "rules": {
      "recommended": true,
      "style": {
        "useConst": "error",
        "useImportType": "error",
        "useNodejsImportProtocol": "error",
        "noRestrictedImports": "off"
      },
      "suspicious": { "noExplicitAny": "error" },
      "correctness": { "noUnusedImports": "error", "noUnusedVariables": "error" }
    }
  },
  "formatter": {
    "enabled": true,
    "indentStyle": "tab",
    "lineWidth": 120
  },
  "javascript": { "formatter": { "quoteStyle": "double", "semicolons": "always" } },
  "overrides": [ "see Import boundaries below" ]
}
```

- `recommended: true` is the base; the deltas are few and each is stated: `useConst` error, `noExplicitAny` error (pi-mono turns it off, `pi-mono biome.json:13`; ikeda keeps it on because the protocol and policy code is exactly where an `any` hides a wrong shape; vendored files that need it carry a line-level suppression with the reason), `useImportType` error (the same rule `verbatimModuleSyntax` enforces, `typescript-and-build.md`), `useNodejsImportProtocol` error (`node:fs`, never bare `fs`), unused imports and variables as errors so `--error-on-warnings` never has warnings to promote.
- `noRestrictedImports` is `off` at the root and turned on per directory in `overrides` (below).
- Formatter: tabs, line width 120. Tabs and width are a tiebreaker: they match pi-mono (`pi-mono biome.json:19-25`), so contributions from that repo and vendored pi examples do not reformat on arrival. pi-mono also sets `indentWidth: 3` (`pi-mono biome.json:23`), which only affects how biome measures a tab against the width; ikeda leaves biome's default and accepts the rare reflow.
- `vendor/` is included: vendored code is formatted and linted like owned code, because it is owned code once vendored (`dependencies-and-pinning.md`); test fixtures are excluded because their content is data.
- `--error-on-warnings` on every invocation (`check:lint` and the hook), so the config's warning level is never a soft state.
- biome is pinned exact (`2.3.5` at the time of writing, `pi-mono package.json:53`; the exact number is whatever the root `devDependencies` say, `dependencies-and-pinning.md`).

## The decision: biome, not eslint plus prettier

Weighed on the merits: biome is one binary, one config file, no plugin graph, formats and lints in one pass fast enough to run on every commit against staged files, is actively maintained with good rule documentation and a stable schema per version. eslint plus prettier gives a larger rule ecosystem (type-aware rules through typescript-eslint, `eslint-plugin-import` for boundaries) at the cost of two tools, two configs, a resolver plugin, and a plugin set that each need pinning and each drift; and the rules ikeda cares most about are repo-specific (import boundaries, prose, commit messages) and belong in owned scripts either way, so the ecosystem advantage does not buy the thing that matters. Type-aware lint is covered by `tsc --noEmit` with the strict options in `typescript-and-build.md`. Tiebreaker, applied only to formatter settings: pi-mono uses biome with tabs and width 120.

## Import boundaries

The allowed edges, copied from `../design/packages.md` "Import rules" (that doc is the source; a change lands there first):

| from | may import (suite) | peers and deps allowed |
| --- | --- | --- |
| ikeda-comms | nothing | typebox |
| ikeda-client | ikeda-comms | pi-coding-agent (types and `ExtensionAPI` only), typebox |
| ikeda-review | ikeda-comms | typebox |
| ikeda-sandbox | ikeda-comms | `@anthropic-ai/sandbox-runtime` (types) |
| ikeda-core | ikeda-comms, ikeda-review, ikeda-sandbox, ikeda-contracts, ikeda-templates | pi-coding-agent, pi-ai, typebox |
| ikeda-pi | ikeda-core, ikeda-comms | pi-coding-agent, pi-tui |
| ikeda-contracts | ikeda-comms | typebox |
| ikeda-templates | ikeda-core (types only) | none |

Two rules apply to every row: no package imports another package's `vendor/` directory, and no package imports pi's internal paths (only `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-ai/compat`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-tui`, and pi's documented subpath exports such as `@earendil-works/pi-coding-agent/client`, `pi-mono packages/coding-agent/package.json:14-26`).

Two enforcers, coarse and exact:

### biome overrides (coarse, in the editor)

`style/noRestrictedImports` takes `paths` (module name to message or `{ message, importNames, allowImportNames }`) and `patterns` (`{ group: [gitignore-style], message }`), per biome 2.3.5's schema (`pi-mono node_modules/@biomejs/biome/configuration_schema.json:4228-4242,5606-5626`). The exact option shape is confirmed against a running biome in milestone 0; the script below is the gate either way. Sketch:

```json
"overrides": [
  {
    "includes": ["packages/ikeda-client/**"],
    "linter": { "rules": { "style": { "noRestrictedImports": { "level": "error", "options": {
      "paths": {
        "@ikeda/ikeda-core": "ikeda-client is child-side; it may import only ikeda-comms",
        "@ikeda/ikeda-pi": "ikeda-client may not import ikeda-pi",
        "@ikeda/ikeda-sandbox": "ikeda-client may not import ikeda-sandbox",
        "@ikeda/ikeda-review": "ikeda-client may not import ikeda-review",
        "@earendil-works/pi-ai": "ikeda-client uses pi-coding-agent types only"
      },
      "patterns": [
        { "group": ["**/vendor/**"], "message": "vendored code is private to its package" },
        { "group": ["@earendil-works/*/src/**", "@earendil-works/*/dist/**"], "message": "pi internals are not imported" }
      ]
    } } } } }
  },
  { "includes": ["packages/ikeda-review/**"], "linter": { "rules": { "style": { "noRestrictedImports": { "level": "error", "options": { "paths": { "@ikeda/ikeda-core": "...", "@ikeda/ikeda-pi": "...", "@ikeda/ikeda-sandbox": "...", "@earendil-works/pi-coding-agent": "..." } } } } } } },
  { "includes": ["packages/ikeda-core/**"], "linter": { "rules": { "style": { "noRestrictedImports": { "level": "error", "options": { "paths": { "@ikeda/ikeda-pi": "ikeda-core may not import ikeda-pi", "@ikeda/ikeda-client": "..." } } } } } } },
  { "includes": ["packages/ikeda-comms/**"], "linter": { "rules": { "style": { "noRestrictedImports": { "level": "error", "options": { "patterns": [ { "group": ["@ikeda/**", "@earendil-works/**"], "message": "ikeda-comms depends on typebox and node only" } ] } } } } } },
  { "includes": ["packages/ikeda-sandbox/**"], "linter": { "rules": { "style": { "noRestrictedImports": { "level": "error", "options": { "patterns": [ { "group": ["@ikeda/**", "!@ikeda/ikeda-comms"], "message": "ikeda-sandbox may import ikeda-comms only" } ] } } } } } }
]
```

The overrides can only see specifiers, so "types only" and "no relative import across a package root" are not expressible here; that is what the script is for.

### scripts/check-import-boundaries.mjs (exact, the gate)

- Input: every `.ts`, `.mts`, `.js`, `.mjs` file under `packages/*/src`, `packages/*/extensions`, `packages/*/roles`, `packages/*/swarms`, `packages/*/vendor`, and `examples/`; test files are included too (a test may only import what its package may import, plus vitest and the harness).
- Extraction: a regex over `import ... from "<spec>"`, `import "<spec>"`, `export ... from "<spec>"`, `import type ... from "<spec>"`, and dynamic `import("<spec>")` with a string literal; comments and template strings are stripped first by a small tokenizer that understands `//`, `/* */`, and backtick strings. The extractor is fenced by `scripts/check-import-boundaries.test.mjs` with the tricky cases: a specifier inside a comment, inside a template string, `export * from`, `export { a as b } from`, multi-line import lists, `import type` versus `import { type X }`, and a dynamic import with a non-literal argument (ignored, reported as a warning line).
- Resolution: a specifier starting with `@ikeda/` resolves to that workspace package; a relative specifier resolves against the importing file and, if the resolved path leaves the importing package's root, becomes an edge to whichever package (or `vendor/` of whichever package) it lands in; anything else is external.
- The allowed-edges table is data at the top of the script (`ALLOWED_EDGES`, an object keyed by package name with `suite`, `suiteTypesOnly`, and `external` arrays) and mirrors the table above; the doc-touch check (`documentation.md`) maps the script to this doc, so a table change here and in `../design/packages.md` travels with the code change.
- Types-only edges (ikeda-client to pi-coding-agent, ikeda-templates to ikeda-core): the import statement must be `import type` or every specifier in it must carry `type`; a value import on such an edge fails.
- Vendor privacy: an edge whose resolved target is under `packages/<other>/vendor/` fails; an import of the importing package's own `vendor/` is allowed.
- No pi internals: a specifier starting with `@earendil-works/` must be one of the allowed public entry points listed above; `.../src/...`, `.../dist/...`, or any other subpath fails.
- No `.js` relative specifiers and no relative specifier without an extension (pi-mono's `check-ts-relative-imports.mjs` rule, `pi-mono scripts/check-ts-relative-imports.mjs:71`, generalized).
- Declared graph equals actual graph: for each workspace `package.json`, every `@ikeda/*` in `dependencies` must be an allowed suite edge, and every actual suite edge must appear in `dependencies` (peer packages in `peerDependencies`); a missing or extra entry fails. This is the phantom-import check pnpm's strict layout would have given for free (`repo-layout.md`).
- Output: one line per violation as `<file>:<line>: <rule>: <specifier> -> <target>`; exit 1 on any; `--json` prints the edge list for tooling.
- Runs in `npm run check:boundaries`, in `npm run check`, and in the pre-commit hook when a `.ts` file is staged (`local-commands-and-doctor.md`).

## Prose checks: scripts/check-docs.mjs

Walks every `.md` in the repo except `node_modules/`, `.git/`, and `vendor/`, skips fenced code, frontmatter, and inline code (backticked spans) for the prose kinds, exempts the frozen `docs/research/` and `docs/design/reviews/` from the prose kinds and `missing-file-ref` (`documentation.md` owns the full kind list and the scope), and reports, one line each as `<file>:<line>: <kind>: <excerpt>`:

- `em-dash`: any U+2014.
- `bold`: text wrapped in a pair of double asterisks outside inline code, outside `docs/plan/ikeda-plan.md`, where bold labels are grammar tokens of the actionable-plans parser (`../plan/README.md`); the plan file is the only allow-listed path.
- `numbered-list`: a line starting with `<digits>. `.
- `hard-wrap`: two consecutive prose lines (not list, heading, table, quote, or fence) where the first is under 100 characters, the heuristic for a wrapped paragraph; the rule is one paragraph per line.
- `dead-link`: a markdown link to a local path that does not exist.
- `missing-file-ref`: a backticked token that looks like a repo path (starts with `docs/`, `packages/`, `scripts/`, `.github/`, `examples/`, `../`, `./`, or is one of the root file names) and does not exist; tokens with spaces, `<`, `*`, or `{` are skipped as patterns.
- `not-indexed`: a markdown file under `docs/` that `docs/README.md` does not link (`documentation.md`).
- `undefined-shorthand` and `frontmatter`, as specified in `documentation.md` (the shorthand rule expands once per file and exempts headings and inline code).

Exit 1 on any finding. Runs in `npm run check:docs`, in `npm run check`, and in the pre-commit hook on staged markdown. Its own tests live in `scripts/check-docs.test.mjs` with one fixture per kind.

## Commit messages: scripts/check-commit-message.mjs

Reads the message file path from `argv[2]` (git passes it to `commit-msg`), strips comment lines, and fails on: an em dash anywhere; a `Co-Authored-By:` trailer; a line containing `Generated with`; a subject line over 72 characters; an empty subject. Imperative mood is not enforced. Exit 1 with the offending line printed. Runs from `.githooks/commit-msg` and, on CI, over every commit in the PR range (`ci.md`).

## npm run fix

`biome check --write --error-on-warnings .` applies formatter and safe lint fixes (unsafe fixes are never applied automatically; `biome check --write --unsafe` is a person's choice). Nothing else in the repo rewrites files: the docs, boundary, and commit checks only report. After `npm run fix`, `npm run check` is the confirmation.

## Discrepancies

- Beyond `useConst` and `noExplicitAny`, this doc adds `useImportType`, `useNodejsImportProtocol`, `noUnusedImports`, and `noUnusedVariables` as errors. These are all inside biome's `recommended` set at some level or are the lint form of options already required by `tsconfig.json`; they are listed so the config is explicit, not to add policy. Whether `recommended` already covers each at error level is confirmed in milestone 0; if it does, the explicit lines are redundant and harmless.
