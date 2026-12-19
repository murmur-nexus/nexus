# ADR 0020 — nexus Ships as an npm Package

**Status:** Accepted
**Date:** 2026-11-08
**Amended:** 2026-12-18 (card fb3b422d): every release is a minor release with an annotated `v<version>` tag on its merge commit, and `nexus --version` prints only the version while `nexus --version --json` holds the commit and the murmur-sdk-ts (decisions 4 and 5).
**Builds on:** ADR 0010 (the board service). Card 66f3207a.

## Context

nexus had no release. Every host that ran it, a person's laptop or a Transit load machine, cloned
the repo, cloned murmur-sdk-ts beside it, ran `npm install`, `npm run build` and `npm link`. Two
hosts could run different code with nothing to tell them apart: `nexus --version` printed the
`version` in package.json, which never changed. A board could not say which nexus it needs, so a
preset using a field an older nexus lacks failed on that nexus with an unknown-key error that named
no version.

Facts that bound the choice:

- nexus loads two native addons. `@dolthub/doltlite` 0.51.4 ships `prebuilds/<platform>-<arch>/doltlite.node`
  inside its npm tarball (darwin-arm64, darwin-x64, linux-arm64, linux-x64, win32-x64).
  better-sqlite3 12 downloads a prebuilt binary per Node ABI from its GitHub release at install
  time, through `prebuild-install`.
- murmur-sdk-ts is not on npm and is not in package.json. `scripts/sync-sdk.mjs` links a local
  checkout into `node_modules/` before every build. tsup bundles every import not named in
  `dependencies`, so the SDK is already inlined into `dist/`.
- No module reads a bundled asset at runtime: templates and manifests are strings in code. The one
  exception, added by 607c272b, is the preset library: `nexus transit preset install <name>` reads
  `presets/transit/<name>/` beside the package's `dist/`.

## Decision

1. **An npm package, not a single executable.** nexus ships as the npm package `@murmur-nexus/nexus-cli`,
   installed with `npm install -g @murmur-nexus/nexus-cli` or `npm install -g <tarball>`. A Node single-file
   executable cannot load a native addon without unpacking it to disk first, and better-sqlite3's
   binary is chosen and downloaded at install time for the host's Node ABI. npm already does both.
   Node 22 or later is the only runtime prerequisite besides `mur`.
2. **The SDK is bundled, not depended on.** The package holds the bundled JavaScript, and its
   package.json names no murmur-sdk-ts. A host needs no SDK checkout, and the SDK commit a release
   carries is the one it was tested with.
3. **npm-shrinkwrap.json pins the tree.** The release carries the repo's package-lock.json, less
   its dev entries, as `npm-shrinkwrap.json`. npm honours a shrinkwrap in a published package, so
   every host installs the dependency versions the repo's suite ran against, native addons
   included.
4. **Build info is embedded at build time.** `tsup.config.ts` defines `__NEXUS_BUILD_INFO__`: the
   nexus version, the full commit, whether the tree was dirty, and the same for the bundled SDK.
   `nexus --version` prints it as three lines and `--version --json` as one object. A built nexus
   runs no git; from source under tsx it reads the checkout. `npm run build` embeds it too, so a
   source build and a release answer the same way.
5. **A script builds the release; a person publishes it.** `npm run pack-release` refuses a dirty
   nexus or SDK checkout unless given `--allow-dirty`, bundles into a staging folder (the repo's
   `dist/` is left alone), writes the package, packs `release/murmur-nexus-nexus-cli-<version>.tgz` and its
   `.sha256`, then installs the tarball into a scratch prefix with a scratch HOME and checks that
   `nexus --version --json` names the commits it was built from and that `nexus transit --help`
   runs. It prints the publish commands and runs none. There is no CI publish: the npm account,
   the tag and the GitHub release are a person's to make.
6. **`min_nexus_version` refuses drivers, not reads.** A preset may set `min_nexus_version: "X.Y.Z"`.
   `tick`, `run` and `daemon` on an older nexus refuse before running `mur` or opening the board,
   naming the version and `npm install -g @murmur-nexus/nexus-cli@<version>`. A daemon that takes up an edited
   preset needing a newer nexus stops dispatching, lets runs in flight end, releases the board and
   exits 1. Loading the preset never compares it, so `status`, `show` and the other read commands
   still let a person on an old nexus see the board. Only nexus's own version is ever compared;
   a `mur` is still judged by the commands its `mur version --json` lists.

## Consequences

- A host installs nexus with one command and no source tree, and `nexus --version` tells two hosts'
  builds apart by commit.
- Each release has to be built and published by hand from a clean tree; `docs/content/contributing/releasing.md`
  is the procedure. The package needs a license chosen before its first publish.
- Platforms are those both addons ship binaries for: Linux x86_64 and arm64 and macOS arm64 are
  the supported set. Windows and macOS x86_64 may install but are not checked.
- A nexus from before `min_nexus_version` refuses a preset that sets it as an unknown key, without
  naming the version it needs.
- Comparing the nexus version across hosts (702bdbf2) and preparing a host for a board (2ceab836)
  are left to later cards.
- The package's `files` are `dist`, `presets` and `npm-shrinkwrap.json`, so the tarball carries
  `presets/transit/` (607c272b), and the pack check allows it. `npm pack` drops every file named
  `.gitignore`, so a released library's runtime-rust-sdlc has none; installed from a checkout or a
  folder it has its own, and from a release the board writes its default `.gitignore` at its first
  command.
