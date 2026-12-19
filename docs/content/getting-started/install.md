# Install

## Prerequisites

| Requirement | Why |
|---|---|
| Node.js 22 or later | nexus is a Node program. Transit's board uses native bindings that ship prebuilt for Node 22 and later |
| `mur` 0.16.0 or later, first on `PATH` | nexus runs every capsule through it. murmur v0.16.0 is the first release that serves `mur run --explain-scope --json` at the schema that reports `inference.effort` and `inference.thinking`. An older `mur` refuses the Anthropic and OpenAI manifests the first run writes, and cannot find the report of a Transit stage's capsule |
| For Transit boards whose stages run capsules: a `mur` whose `mur version --json` lists `doctor --json` in its `commands` | Transit asks `mur doctor --json` whether each stage's capsule can start on this host before it claims a card ([Which capsules can start on this host](../reference/cli.md#which-capsules-can-start-on-this-host)) |
| The `claude` CLI, logged in (`claude auth login`) | Only for capsules that run on your Claude subscription |
| The `codex` CLI, logged in (`codex login`) | Only for capsules that run on `murmur/driver-codex-cli`. Transit checks each capsule for its own driver's login only ([Harness logins](../reference/cli.md#harness-logins)) |

To install `mur`:

```bash
curl -fsSL https://install.murmur.rs | sh
```

That installs the latest murmur release.

## Install the package

nexus ships as the npm package `@murmur-nexus/nexus-cli`, for Linux x86_64 and arm64 and macOS arm64.
murmur-sdk-ts is bundled into it, so nothing else needs to be checked out or built.

```bash
npm install -g @murmur-nexus/nexus-cli
```

A release tarball, from a GitHub release or `npm run pack-release`, installs by path or URL:

```bash
npm install -g ./murmur-nexus-nexus-cli-<version>.tgz
```

Check what is installed:

```bash
nexus --version
nexus --version --json
```

| Command | What it prints |
|---|---|
| `nexus --version` | The version alone, for example `0.2.0` |
| `nexus --version --json` | One JSON object that also names the commit nexus was built from and the murmur-sdk-ts bundled into it. [CLI](../reference/cli.md#nexus) lists its keys |

A board whose preset sets [`min_nexus_version`](../reference/preset.md#min_nexus_version)
refuses `nexus transit tick`, `run` and `daemon` on an older nexus, and names the
`npm install -g @murmur-nexus/nexus-cli@<version>` that installs the one it needs.

To remove it: `npm uninstall -g @murmur-nexus/nexus-cli`.

## Build from source

For working on nexus itself. Clone it, and a checkout of `murmur-sdk-ts`, which nexus builds
against: by default in the folder beside it; point `MURMUR_NEXUS_SDK_PATH` at it when it is
elsewhere.

```bash
git clone https://github.com/murmur-nexus/murmur-sdk-ts.git
(cd murmur-sdk-ts && npm install)
git clone https://github.com/murmur-nexus/nexus.git
cd nexus
npm install
npm run build
npm link
```

`npm install` links and builds `murmur-sdk-ts` first. `npm link` puts `nexus` on your `PATH`,
pointing at `dist/index.js` in the checkout. `npm run build` embeds the version and
the commit it was built from, so `nexus --version --json` tells two source builds apart.

!!! note "After a code change"
    The `nexus` command runs `dist/index.js`, so run `npm run build` again after pulling or
    changing the code.

To remove it: `npm unlink -g @murmur-nexus/nexus-cli`.

To publish a release, see [Releasing](../contributing/releasing.md).
