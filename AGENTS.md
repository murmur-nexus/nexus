# nexus

nexus is the terminal UI for Murmur capsules, and runs Transit boards (`nexus transit`). It is a
TypeScript CLI for Node 22 or later: ES modules, bundled with tsup, tested with `node:test`.

## Layout

| Path | What is there |
|---|---|
| `src/index.ts`, `src/App.ts` | Entry point, and the interactive app |
| `src/screens/`, `src/components/`, `src/tui/` | Screens, UI parts and terminal handling |
| `src/transit/` | The Transit commands, board, runner and presets |
| `presets/transit/` | The presets nexus ships |
| `tests/` | One `*.test.ts` per behaviour; helpers in `tests/support/`, sample data in `tests/fixtures/` |
| `docs/content/` | The user documentation. `docs/adr/` holds decisions, `docs/transit/` the Transit specs |

## Commands

nexus builds on `murmur-sdk-ts`, from a checkout beside this one or at `MURMUR_NEXUS_SDK_PATH`. The
`npm` commands link and build it first.

| To | Run |
|---|---|
| Install | `npm install` |
| Run from source | `npm run dev` |
| Type-check | `npm run typecheck`, or `node node_modules/typescript/bin/tsc --noEmit` |
| Run every test | `npm test`, or `node scripts/run-tests.mjs` |
| Run one test file | `node scripts/run-tests.mjs tests/<name>.test.ts` |
| Check the docs | `npm run check:docs` |
| Check the preset versions | `npm run check:presets` |

## Working here

- Read the code around a change first, and follow its style. Prefer the smallest change that works.
- Add or update a test with every change in behaviour, and update `docs/content/` when users see it.
- Type-check and run the tests that cover your change before you call it done. Say what you did not
  run.
- Tests must not need the network, a real `mur` or a model; use the stubs in `tests/support/`.
- Keep secrets, personal details and paths of your own machine out of the repository.
- Leave uncommitted work you did not make alone. Commit, push or rewrite history only when asked.
