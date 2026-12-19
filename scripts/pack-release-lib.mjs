// Pure logic for scripts/pack-release.mjs, kept free of filesystem and subprocess access so
// it can be unit tested directly.

/** The root package.json fields a release keeps, in this order. */
const KEPT = [
  'name', 'version', 'description', 'keywords', 'homepage', 'bugs', 'repository', 'license',
  'type', 'bin', 'engines', 'publishConfig', 'dependencies',
];

/**
 * The release's package.json from the repo's: the KEPT fields and `files`. No scripts
 * (`prepare` needs the SDK checkout), no devDependencies, no `private`. murmur-sdk-ts is
 * bundled into dist, so it is never named.
 * @param {Record<string, any>} rootPkg
 * @returns {Record<string, any>}
 */
export function releasePackageJson(rootPkg) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of KEPT) {
    if (rootPkg[key] !== undefined) out[key] = structuredClone(rootPkg[key]);
  }
  if (out.dependencies !== undefined) delete out.dependencies['murmur-sdk-ts'];
  // npm pack takes npm-shrinkwrap.json only when `files` names it.
  out.files = ['dist', 'npm-shrinkwrap.json'];
  return out;
}

/**
 * The release's npm-shrinkwrap.json: the repo's package-lock.json with every dev-only entry
 * removed and the root entry rewritten to the release package, so every host installs the
 * dependency tree the repo was tested with.
 * @param {Record<string, any>} lock
 * @param {Record<string, any>} releasePkg
 * @returns {Record<string, any>}
 */
export function shrinkwrapFrom(lock, releasePkg) {
  /** @type {Record<string, any>} */
  const packages = {};
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (key === '') continue;
    if (entry.dev === true) continue;
    if (key === 'node_modules/murmur-sdk-ts' || key.endsWith('/node_modules/murmur-sdk-ts')) continue;
    packages[key] = structuredClone(entry);
  }
  /** @type {Record<string, any>} */
  const root = { name: releasePkg.name, version: releasePkg.version };
  for (const key of ['license', 'dependencies', 'bin', 'engines']) {
    if (releasePkg[key] !== undefined) root[key] = structuredClone(releasePkg[key]);
  }
  return {
    name: releasePkg.name,
    version: releasePkg.version,
    lockfileVersion: lock.lockfileVersion,
    requires: lock.requires ?? true,
    packages: { '': root, ...packages },
  };
}

/**
 * The version a lock pins for a top-level package, or null.
 * @param {Record<string, any>} lock
 * @param {string} name
 * @returns {string | null}
 */
export function lockedVersion(lock, name) {
  return lock.packages?.[`node_modules/${name}`]?.version ?? null;
}

/**
 * What is wrong with an installed nexus's `--version --json` report against what was built:
 * one line per mismatch, empty when it matches.
 * @param {any} report
 * @param {{ name: string; version: string; commit: string | null; dirty: boolean; sdkCommit: string | null; sdkDirty: boolean }} expected
 * @returns {string[]}
 */
export function checkVersionReport(report, expected) {
  const problems = [];
  if (report === null || typeof report !== 'object') return ['the report is not a JSON object'];
  const field = (label, got, want) => {
    if (got !== want) problems.push(`${label} is ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  };
  field('name', report.name, expected.name);
  field('version', report.version, expected.version);
  field('commit', report.commit, expected.commit);
  field('dirty', report.dirty, expected.dirty);
  const sdk = report.sdk;
  if (sdk === null || typeof sdk !== 'object') {
    problems.push('sdk is missing');
  } else {
    field('sdk.name', sdk.name, '@murmur-nexus/murmur-sdk-ts');
    field('sdk.commit', sdk.commit, expected.sdkCommit);
    field('sdk.dirty', sdk.dirty, expected.sdkDirty);
  }
  return problems;
}

const TOP_FILES = new Set(['package/package.json', 'package/README.md', 'package/LICENSE', 'package/npm-shrinkwrap.json']);

/**
 * What is wrong with the tarball's entries (as `tar -tzf` lists them): only package.json,
 * README.md, LICENSE, npm-shrinkwrap.json and dist/ under package/, with dist/index.js present and no .d.ts or .node file in dist/. Empty when the
 * listing is right.
 * @param {string[]} entries
 * @returns {string[]}
 */
export function checkTarballListing(entries) {
  const problems = [];
  for (const raw of entries) {
    const entry = raw.trim();
    if (entry === '') continue;
    if (!entry.startsWith('package/')) {
      problems.push(`${entry} is outside package/`);
      continue;
    }
    if (TOP_FILES.has(entry) || entry === 'package/' || entry === 'package/dist/') continue;
    if (!entry.startsWith('package/dist/')) {
      problems.push(`${entry} is not package.json, README.md, LICENSE, npm-shrinkwrap.json or under dist/`);
      continue;
    }
    if (/\.d\.[cm]?ts$/.test(entry)) problems.push(`${entry} is a type declaration; a release holds no .d.ts`);
    else if (entry.endsWith('.node')) problems.push(`${entry} is a native addon; addons come from the dependencies`);
  }
  const listed = new Set(entries.map((e) => e.trim()));
  for (const needed of ['package/package.json', 'package/README.md', 'package/LICENSE', 'package/npm-shrinkwrap.json', 'package/dist/index.js']) {
    if (!listed.has(needed)) problems.push(`${needed} is missing`);
  }
  return problems;
}

/**
 * The commands a person runs to tag `commit` as `version` and publish `tarball`; the script
 * never runs them. `--verify-tag` makes gh refuse a missing tag; without it, gh creates a
 * lightweight one on the newest commit of the default branch.
 * @param {string} version
 * @param {string} tarball
 * @param {string} commit
 */
export function publishCommands(version, tarball, commit) {
  return [
    `git tag -a v${version} -m "nexus ${version}" ${commit}`,
    `git push origin v${version}`,
    `npm publish ${tarball} --access public`,
    `gh release create v${version} --verify-tag ${tarball} ${tarball}.sha256`,
  ];
}

/**
 * The file `npm pack` writes for a package: `@scope/name` becomes `scope-name`.
 * @param {string} name
 * @param {string} version
 */
export function tarballFileName(name, version) {
  return `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;
}

/**
 * The `.sha256` file's text, in `sha256sum` format.
 * @param {string} hex
 * @param {string} basename
 */
export function sha256Line(hex, basename) {
  return `${hex}  ${basename}\n`;
}

/**
 * The release script's options from its argv; throws on anything else.
 * @param {string[]} argv
 */
export function parseOptions(argv) {
  /** @type {{ out: string | null; allowDirty: boolean }} */
  const opts = { out: null, allowDirty: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--allow-dirty') opts.allowDirty = true;
    else if (arg === '--out') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error('--out needs a directory');
      opts.out = value;
    } else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else throw new Error(`unknown option ${arg} (allowed: --out <dir>, --allow-dirty)`);
  }
  return opts;
}
