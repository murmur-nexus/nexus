# Releasing

A release is the npm package `@murmur-nexus/nexus-cli`: the bundled JavaScript, `package.json`, `README.md`,
`LICENSE` and an `npm-shrinkwrap.json`, with murmur-sdk-ts built in. The presets stay in the
repository. `npm run pack-release` builds the package and checks that it installs and starts. Pushing
a version tag publishes it.

## Steps

1. Bump the minor with `npm version minor --no-git-tag-version`, which changes `package.json` and
   `package-lock.json`, and merge that change into `main`.
2. Check that every preset package that changed since the last release has a new version and a
   `CHANGELOG.md` entry for it. `npm run check:presets` checks the versions; see
   [Preset package versions](#preset-package-versions).
3. Push the tag of that version from `main`:

    ```bash
    git tag -a v<version> -m "nexus <version>"
    git push origin v<version>
    ```

The `Release` workflow (`.github/workflows/release.yml`) does the rest: it checks the tag against
`package.json`, runs `npm run check:presets`, the tests and `npm run pack-release` with the newest released `murmur-sdk-ts`,
publishes to npm and creates the GitHub release with the package attached. When nexus needs an SDK
change, release the SDK first. To try the build without publishing, run the workflow by hand from the
Actions tab.

The version is what `nexus --version` prints and what a preset's `min_nexus_version` and a package's
[`requires.nexus`](../reference/preset.md#the-versions-a-package-needs) are compared with.

## Preset package versions

A preset package is a folder under `presets/` holding a `package.yaml` or a `preset.yaml`. People
install the packages from a clone of the repository, so every change to a file of a package needs a
new version in its `package.yaml` and an entry for that version in its `CHANGELOG.md`. That includes a
change to its `README.md` or `CHANGELOG.md` alone.

A version counts as released once either holds it:

| Released in | Why |
|---|---|
| A release tag `v<version>` of nexus | Anyone who checks out the tag gets that version's files |
| The branch a change is merged into | People install from a clone of `main`, so a version is given out once it is merged |

`npm run check:presets` compares each package in the working tree, files not committed yet included,
with every revision that released its version. A file git ignores does not count.

| Command | Compares with |
|---|---|
| `npm run check:presets` | Every release tag |
| `npm run check:presets -- --base origin/main` | Every release tag and `origin/main`: what a pull request gets |

| Exit | Meaning |
|---|---|
| 0 | Every package is the same as in each release of its version, or has a version not released yet |
| 1 | A package differs. The output names the package and each file added, removed or changed, and says to bump the version and add a `CHANGELOG.md` entry |
| 2 | It could not compare: no release tag in the checkout (run `git fetch --tags`), a `--base` that is not a commit, or an unknown option. The reason is on stderr |

The `Check presets` workflow (`.github/workflows/check-presets.yml`) runs it with `--base` on every
pull request and every push to `main`, and the `Release` workflow runs it before a release is built.

`runtime-rust-sdlc` also carries its version in `VERSION` and on the first lines of `preset.yaml` and
`README.md`; change all four together. `research` has no `package.yaml`, so no version: it passes
while it matches the last release, and its next change gives it its first version, in a new
`package.yaml`.

## What `pack-release` does

`npm run pack-release` builds from a clean tree: it refuses uncommitted changes in the nexus checkout
or the murmur-sdk-ts checkout. It needs network, because the check installs the dependencies from the
npm registry and better-sqlite3 downloads its prebuilt binary from GitHub. Each check prints a line
starting `ok`. The run stops at the first that fails, with one line saying why, exits 1 and leaves no
tarball.

| Step | What happens |
|---|---|
| Clean trees | Refuses when the nexus or murmur-sdk-ts checkout has uncommitted changes |
| SDK | Builds murmur-sdk-ts from its checkout (`scripts/sync-sdk.mjs`) |
| Bundle | Runs tsup into a temporary staging folder, with the build info embedded. The repo's `dist/` is not written |
| Package | Writes the release `package.json` (no scripts, no devDependencies), copies `README.md` and `LICENSE`, and writes `npm-shrinkwrap.json` from `package-lock.json` less its dev entries |
| Pack | `npm pack` into `release/`, then a `.sha256` beside the tarball |
| Check | Lists the tarball, installs it into a scratch prefix with a scratch HOME and a working folder outside the repo, runs `nexus --version --json` and `nexus transit --help`, and checks the installed tree holds no murmur-sdk-ts and the native addons the lock pins |

| Option | What it does |
|---|---|
| `--out <dir>` | Writes the tarball there instead of `release/` |
| `--allow-dirty` | Builds from a dirty tree. `nexus --version --json` then says `"dirty": true`; never publish one |

Pass options after `--`: `npm run pack-release -- --out /tmp/rel`.

## What it makes

| File | What it is |
|---|---|
| `release/murmur-nexus-nexus-cli-<version>.tgz` | The package |
| `release/murmur-nexus-nexus-cli-<version>.tgz.sha256` | Its sha256, in `sha256sum` format |

`release/` is ignored by git.

## Publishing by hand

The script prints these last, with the version and the commit filled in, and runs none of them. Run
them in order, and skip the first two when the tag is already on GitHub. `--verify-tag` makes `gh`
refuse when the tag is not there.

```bash
git tag -a v<version> -m "nexus <version>" <commit>
git push origin v<version>
npm publish ./release/murmur-nexus-nexus-cli-<version>.tgz --access public
gh release create v<version> --verify-tag release/murmur-nexus-nexus-cli-<version>.tgz release/murmur-nexus-nexus-cli-<version>.tgz.sha256
```

After publishing, `npm install -g @murmur-nexus/nexus-cli@<version>` installs it on any host with Node 22
and `mur`, and `nexus --version --json` there names the commit it was built from.
