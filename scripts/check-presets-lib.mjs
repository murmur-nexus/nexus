// What `npm run check:presets` compares (scripts/check-presets.mjs): each preset package under
// presets/ in the working tree against the same folder at every revision that released its version.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { parse } from 'yaml';

/** A reason the check could not run: exit 2, never a pass. */
export class CannotCheck extends Error {}

const RELEASE_TAG = /^v\d+\.\d+\.\d+$/;

function git(root, args) {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    const why = String(err.stderr ?? '').trim().split('\n')[0] || err.message;
    throw new CannotCheck(`git ${args[0]} failed: ${why}`);
  }
}

const split = (out) => out.split('\0').filter((p) => p !== '');

/** The files of the working tree under presets/ that git does not ignore, deleted ones left out. */
function presetFiles(root) {
  const listed = split(git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'presets']));
  return [...new Set(listed)].filter((p) => fs.lstatSync(path.join(root, p), { throwIfNoEntry: false }) !== undefined).sort();
}

/** The package folders: each outermost folder holding a package.yaml or a preset.yaml. */
export function packageFolders(files) {
  const dirs = [...new Set(files.filter((f) => /\/(package|preset)\.yaml$/.test(f)).map((f) => path.posix.dirname(f)))].sort();
  return dirs.filter((d) => !dirs.some((o) => d.startsWith(`${o}/`)));
}

/** `name` and `version` of a package.yaml's text; null for each that is not a string. */
function identity(text, where) {
  let doc;
  try {
    doc = parse(text);
  } catch (err) {
    throw new CannotCheck(`${where} does not parse as YAML: ${err.message.split('\n')[0]}`);
  }
  const string = (v) => (typeof v === 'string' ? v : null);
  return { name: string(doc?.name), version: string(doc?.version) };
}

/** The revisions compared with: every release tag, then `base` when given. */
export function baselines(root, base) {
  const out = split(git(root, ['for-each-ref', '--sort=version:refname', '--format=%(refname:strip=2)%00', 'refs/tags/v*']).replaceAll('\n', ''))
    .filter((t) => RELEASE_TAG.test(t))
    .map((t) => ({ rev: `refs/tags/${t}`, label: t }));
  if (base !== null) {
    let rev;
    try {
      rev = git(root, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`]).trim();
    } catch {
      throw new CannotCheck(`--base ${base} is not a commit in this checkout`);
    }
    out.push({ rev, label: base });
  }
  if (out.length === 0) throw new CannotCheck('no release tag v<version> in this checkout, so there is nothing to compare with: run git fetch --tags, or give --base <commit>');
  return out;
}

const WORD = { A: 'added', D: 'removed' };

/** What differs between `dir` at `rev` and in the working tree: `{ path, change }`, sorted by path. */
function differences(root, rev, dir) {
  const changed = split(git(root, ['diff', '--name-status', '--no-renames', '-z', rev, '--', dir]));
  const out = new Map();
  for (let i = 0; i < changed.length; i += 2) out.set(changed[i + 1], WORD[changed[i]] ?? 'changed');
  for (const p of split(git(root, ['ls-files', '-z', '--others', '--exclude-standard', '--', dir]))) out.set(p, out.has(p) ? 'changed' : 'added');
  return [...out].map(([p, change]) => ({ path: p.slice(dir.length + 1), change })).sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** The version `dir` had at a revision: null when its package.yaml gave none; undefined when the folder was not there. */
function versionAt(root, { rev, label }, dir) {
  if (git(root, ['ls-tree', '-z', '--name-only', rev, '--', dir]) === '') return undefined;
  const file = `${dir}/package.yaml`;
  if (git(root, ['ls-tree', '-z', '--name-only', rev, '--', file]) === '') return null;
  return identity(git(root, ['show', `${rev}:${file}`]), `${file} at ${label}`).version;
}

/**
 * Every package with its version, the revisions that released that version, and the first of
 * them whose files differ. A package with no version is compared with the revisions where it
 * had none either.
 */
export function checkPresets(root, base = null) {
  const revisions = baselines(root, base);
  const folders = packageFolders(presetFiles(root));
  if (folders.length === 0) throw new CannotCheck('found no preset package under presets/');
  const packages = folders.map((dir) => {
    const file = path.join(root, dir, 'package.yaml');
    const { name, version } = fs.existsSync(file) ? identity(fs.readFileSync(file, 'utf8'), `${dir}/package.yaml`) : { name: null, version: null };
    const released = revisions.filter((r) => versionAt(root, r, dir) === version);
    const differs = released.map((r) => ({ label: r.label, files: differences(root, r.rev, dir) })).find((d) => d.files.length > 0) ?? null;
    return { dir, name: name ?? path.posix.basename(dir), version, released: released.map((r) => r.label), differs };
  });
  return { compared: revisions.map((r) => r.label), packages };
}

/** Whether a package fails: its files differ from a release of its version, or it is a new package with no version. */
export function failed(pkg) {
  return pkg.differs !== null || (pkg.version === null && pkg.released.length === 0);
}

/** The report, one string ending in a newline. */
export function formatReport({ compared, packages }) {
  const out = [`preset packages compared with ${compared.join(', ')}`];
  for (const p of packages) {
    const title = `${p.name} ${p.version ?? '(no version)'}`;
    if (!failed(p)) {
      out.push(`ok    ${title}: ${p.released.length === 0 ? 'a version not released yet' : `the same as in ${p.released.join(', ')}`}`);
      continue;
    }
    if (p.differs === null) out.push(`FAIL  ${title}: a new package needs a version`);
    else {
      out.push(`FAIL  ${title}: its files differ from ${p.version ?? 'those'} in ${p.differs.label}`);
      for (const f of p.differs.files) out.push(`        ${f.change.padEnd(7)} ${f.path}`);
    }
    const bump = p.version === null ? `Give it a version in ${p.dir}/package.yaml (it has none to bump)` : `Bump the version in ${p.dir}/package.yaml`;
    out.push(`      ${bump} and add an entry for it to ${p.dir}/CHANGELOG.md.`);
  }
  const bad = packages.filter(failed).length;
  out.push(`${packages.length} package${packages.length === 1 ? '' : 's'} checked, ${bad} failed`);
  return `${out.join('\n')}\n`;
}
