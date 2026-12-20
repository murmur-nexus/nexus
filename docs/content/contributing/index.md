# Contributing

nexus is TypeScript, ESM, on Node.js 22 or later. Its first purpose is to exercise `murmur-sdk-ts`
and `mur` end to end under real interactive use, so a change that drives an untested SDK path is
worth more here than one that only polishes the screen.

## Layout

| Path | What it holds |
|---|---|
| `src/index.ts` | The entry point |
| `src/tui/` | The generic terminal layer: drawing, input, keys. No capsule concepts |
| `src/screens/`, `src/components/` | The Murmur-specific views built on `src/tui/` |
| `src/transit/` | Transit: presets, cards, the board, admission, runs, workspaces |
| `presets/transit/` | The shipped presets |
| `tests/` | The test suite, one `*.test.ts` file per area |
| `docs/transit/`, `docs/adr/` | Transit's design specifications and decision records |
| `docs/archive/` | History: designs that were cut from nexus or never built as written. Not part of this site |
| `docs/content/` | This site |

## Build and test

`murmur-sdk-ts` is built from a local checkout, not installed from npm. Every command below but
`npm run check:presets` links and builds it first; set `MURMUR_NEXUS_SDK_PATH` when the checkout is
not at the default path.

| Command | What it does |
|---|---|
| `npm install` | Installs dependencies and builds the SDK |
| `npm run dev -- --manifest <path>` | Runs nexus from source, without building |
| `npm run typecheck` | Type-checks the code |
| `npm test` | Type-checks, then runs every test file in its own process |
| `npm run check:docs` | Follows every link and anchor in README.md, `docs/content/`, `docs/transit/`, `docs/adr/` and `docs/archive/`, and checks every `nexus transit <command>` the live docs name against the commands nexus has. Offline. Prints one `<file>:<line>:` line per problem and ends `broken: 0` when there is none; exits 1 otherwise. `npm test` runs the same check |
| `npm run check:presets` | Fails a preset package under `presets/` that changed without a new version; see [Preset package versions](releasing.md#preset-package-versions). Needs no SDK checkout |
| `npm run pack-release` | Builds the release package and checks it installs and starts; see [Releasing](releasing.md) |
| `npm run build` | Builds `dist/index.js`, which the linked `nexus` command runs |

## Work on nexus from its own capsule

`murmur.yaml` at the repository root is a capsule for working on nexus itself. The
`murmur-sdk-ts` checkout is outside the work folder, so a contained capsule needs your permission to
read it. Add its path on your machine to `~/.murmur/config.yaml`, never to `murmur.yaml`:

```yaml
host_paths:
  - path: /path/to/murmur-sdk-ts
    access: read
```

Use `read-write` to let the capsule change the SDK too. The entry applies to every contained capsule
on your machine.

## Docs

The site is MkDocs with Material. From the repository root:

```bash
python3 -m venv .venv-docs
source .venv-docs/bin/activate
pip install -r docs/requirements.txt
cd docs
mkdocs build --strict
```

`mkdocs serve` serves it locally. The build reads the newest `murmur` artifact versions from the
latest `murmur-nexus/murmur-artifacts` release, so it needs network access. A page writes a
version as `{{ '{{ v.murmur_tool_report }}' }}`.
