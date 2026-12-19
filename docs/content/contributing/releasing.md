# Releasing

A release is the npm package `@murmur-nexus/nexus-cli`: the bundled JavaScript, `package.json`, `README.md`,
`LICENSE` and an `npm-shrinkwrap.json`, with murmur-sdk-ts built in. The presets stay in the
repository. `npm run pack-release` builds the package and checks that it installs and starts. Pushing
a version tag publishes it.

## Steps

1. Bump the minor with `npm version minor --no-git-tag-version`, which changes `package.json` and
   `package-lock.json`, and merge that change into `main`.
2. Push the tag of that version from `main`:

    ```bash
    git tag -a v<version> -m "nexus <version>"
    git push origin v<version>
    ```

The `Release` workflow (`.github/workflows/release.yml`) does the rest: it checks the tag against
`package.json`, runs the tests and `npm run pack-release` with the newest released `murmur-sdk-ts`,
publishes to npm and creates the GitHub release with the package attached. When nexus needs an SDK
change, release the SDK first. To try the build without publishing, run the workflow by hand from the
Actions tab.

The version is what `nexus --version` prints and what a preset's `min_nexus_version` and a package's
[`requires.nexus`](../reference/preset.md#the-versions-a-package-needs) are compared with.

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
