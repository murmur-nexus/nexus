#!/usr/bin/env node
// `npm run pack-release [-- --out <dir>] [-- --allow-dirty]`: builds the npm package nexus
// ships as (docs/adr/0020-nexus-ships-as-an-npm-package.md), installs it into a scratch
// prefix with a scratch HOME and checks that it starts. It never publishes: it prints the
// commands a person runs to do that (docs/content/contributing/releasing.md).
//
// Needs network: the check installs the dependencies from the npm registry, and
// better-sqlite3 downloads its prebuilt binary from GitHub.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  checkTarballListing,
  checkVersionReport,
  lockedVersion,
  parseOptions,
  publishCommands,
  releasePackageJson,
  sha256Line,
  shrinkwrapFrom,
  tarballFileName,
} from './pack-release-lib.mjs';
import { CANONICAL_SDK_PATH, resolveSdkPath } from './sync-sdk-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class Refusal extends Error {}

function fail(text) {
  throw new Refusal(text);
}

function say(text) {
  process.stdout.write(`${text}\n`);
}

function passed(text) {
  say(`ok    ${text}`);
}

/** Runs a command; its output is captured, and shown only when `inherit`. */
function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, {
    cwd: opts.cwd ?? ROOT,
    env: opts.env ?? process.env,
    encoding: 'utf8',
    stdio: opts.inherit ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) fail(`pack-release: cannot run ${cmd}: ${result.error.message}`);
  return result;
}

function must(what, result) {
  if (result.status !== 0) {
    const tail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim().split('\n').slice(-20).join('\n');
    fail(`pack-release: ${what} failed with exit ${result.status}${tail === '' ? '' : `:\n${tail}`}`);
  }
  return result;
}

function gitHead(dir) {
  const r = run('git', ['-C', dir, 'rev-parse', 'HEAD']);
  const head = r.status === 0 ? r.stdout.trim() : '';
  if (!/^[0-9a-f]{40}$/.test(head)) fail(`pack-release: ${dir} is not a git checkout; a release is built from one`);
  return head;
}

function gitDirty(dir) {
  const r = must(`git status in ${dir}`, run('git', ['-C', dir, 'status', '--porcelain']));
  return r.stdout.trim() !== '';
}

/** process.env without npm's run-script variables and the SDK override, so a scratch install sees none of the person's npm setup. */
function scrubbedEnv(overrides) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^npm_/i.test(key) || key === 'MURMUR_NEXUS_SDK_PATH' || key === 'INIT_CWD' || key === 'NODE_OPTIONS') continue;
    env[key] = value;
  }
  return { ...env, ...overrides };
}

/** Every directory under `dir` named `name`. */
function findDirs(dir, name, found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    if (entry.name === name) found.push(full);
    findDirs(full, name, found);
  }
  return found;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function main() {
  let opts;
  try {
    opts = parseOptions(process.argv.slice(2));
  } catch (err) {
    fail(`pack-release: ${err.message}`);
  }
  const out = path.resolve(ROOT, opts.out ?? 'release');

  // 1. Both checkouts clean, unless --allow-dirty.
  const { sdkPath } = resolveSdkPath(process.env, CANONICAL_SDK_PATH);
  if (!fs.existsSync(sdkPath)) fail(`pack-release: the murmur-sdk-ts checkout ${sdkPath} does not exist; set MURMUR_NEXUS_SDK_PATH to one`);
  const sdkDir = fs.realpathSync(sdkPath);
  const nexusCommit = gitHead(ROOT);
  const sdkCommit = gitHead(sdkDir);
  const nexusDirty = gitDirty(ROOT);
  const sdkDirty = gitDirty(sdkDir);
  for (const [label, dir, dirty] of [['nexus', ROOT, nexusDirty], ['murmur-sdk-ts', sdkDir, sdkDirty]]) {
    if (!dirty) continue;
    if (!opts.allowDirty) {
      fail(`pack-release: the ${label} checkout ${dir} has uncommitted changes; commit them, or pass --allow-dirty to build a release marked dirty. No tarball was written.`);
    }
    say(`warning: the ${label} checkout ${dir} has uncommitted changes; the release is marked dirty (--allow-dirty)`);
  }
  passed(`nexus ${nexusCommit}${nexusDirty ? ' (dirty)' : ''}, murmur-sdk-ts ${sdkCommit}${sdkDirty ? ' (dirty)' : ''}`);

  // 2. The SDK built from that checkout's HEAD.
  must('node scripts/sync-sdk.mjs', run(process.execPath, [path.join(ROOT, 'scripts', 'sync-sdk.mjs')], { inherit: true }));

  const rootPkg = readJson(path.join(ROOT, 'package.json'));
  const lock = readJson(path.join(ROOT, 'package-lock.json'));
  const releasePkg = releasePackageJson(rootPkg);
  const tarballName = tarballFileName(releasePkg.name, releasePkg.version);
  const tarball = path.join(out, tarballName);
  const shaFile = `${tarball}.sha256`;

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-release-stage-'));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-release-check-'));
  let packed = false;
  try {
    // 3. The bundle, into the stage: the repo's own dist/ is not written. tsup.config.ts embeds the build info.
    const tsup = path.join(ROOT, 'node_modules', '.bin', 'tsup');
    must('tsup', run(tsup, ['src/index.ts', '--format', 'esm', '--clean', '--out-dir', path.join(stage, 'dist')]));
    if (!fs.existsSync(path.join(stage, 'dist', 'index.js'))) fail('pack-release: tsup wrote no dist/index.js');
    passed(`bundled into ${path.join(stage, 'dist')}`);

    // 4–5. package.json, README.md, LICENSE and npm-shrinkwrap.json.
    fs.writeFileSync(path.join(stage, 'package.json'), `${JSON.stringify(releasePkg, null, 2)}\n`);
    for (const file of ['README.md', 'LICENSE']) fs.copyFileSync(path.join(ROOT, file), path.join(stage, file));
    fs.writeFileSync(path.join(stage, 'npm-shrinkwrap.json'), `${JSON.stringify(shrinkwrapFrom(lock, releasePkg), null, 2)}\n`);

    // 6. The tarball and its sha256.
    fs.mkdirSync(out, { recursive: true });
    fs.rmSync(tarball, { force: true });
    fs.rmSync(shaFile, { force: true });
    packed = true;
    must('npm pack', run('npm', ['pack', '--pack-destination', out], { cwd: stage, env: scrubbedEnv({}) }));
    if (!fs.existsSync(tarball)) fail(`pack-release: npm pack wrote no ${tarball}`);
    const bytes = fs.readFileSync(tarball);
    const sha = createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(shaFile, sha256Line(sha, tarballName));

    // 7. The listing, then an install into a scratch prefix that must start.
    const listing = must('tar -tzf', run('tar', ['-tzf', tarball])).stdout.split('\n').filter((l) => l !== '');
    const listingProblems = checkTarballListing(listing);
    if (listingProblems.length > 0) fail(`pack-release: the tarball holds the wrong files: ${listingProblems.join('; ')}`);
    passed(`tarball lists only package.json, README.md, LICENSE, npm-shrinkwrap.json and dist/ (${listing.length} entries)`);

    const prefix = path.join(scratch, 'prefix');
    const home = path.join(scratch, 'home');
    const work = path.join(scratch, 'work');
    for (const dir of [prefix, home, work]) fs.mkdirSync(dir);
    const env = scrubbedEnv({
      HOME: home,
      PATH: [path.dirname(process.execPath), path.join(prefix, 'bin'), '/usr/bin', '/bin'].join(path.delimiter),
    });
    must(
      'npm install -g of the tarball into the scratch prefix',
      run('npm', ['install', '-g', '--prefix', prefix, '--no-fund', '--no-audit', tarball], { cwd: work, env }),
    );
    passed(`installed into the scratch prefix ${prefix} (HOME ${home}, cwd ${work})`);

    const nexus = path.join(prefix, 'bin', 'nexus');
    const version = must('nexus --version --json', run(nexus, ['--version', '--json'], { cwd: work, env }));
    let report;
    try {
      report = JSON.parse(version.stdout);
    } catch {
      fail(`pack-release: nexus --version --json printed no JSON: ${version.stdout.trim()}`);
    }
    const reportProblems = checkVersionReport(report, {
      name: releasePkg.name,
      version: releasePkg.version,
      commit: nexusCommit,
      dirty: nexusDirty,
      sdkCommit,
      sdkDirty,
    });
    if (reportProblems.length > 0) fail(`pack-release: the installed nexus reports the wrong build: ${reportProblems.join('; ')}`);
    passed(`nexus --version --json: ${version.stdout.trim()}`);

    const help = must('nexus transit --help', run(nexus, ['transit', '--help'], { cwd: work, env }));
    if (!help.stdout.includes('$ nexus transit ')) fail('pack-release: nexus transit --help printed no transit usage');
    passed('nexus transit --help exits 0 with the transit usage');

    const installed = path.join(prefix, 'lib', 'node_modules', releasePkg.name);
    const sdkCopies = findDirs(installed, 'murmur-sdk-ts');
    if (sdkCopies.length > 0) fail(`pack-release: the installed tree holds murmur-sdk-ts at ${sdkCopies.join(', ')}`);
    passed('the installed tree holds no murmur-sdk-ts');
    for (const name of ['better-sqlite3', '@dolthub/doltlite']) {
      const want = lockedVersion(lock, name);
      const file = path.join(installed, 'node_modules', name, 'package.json');
      const got = fs.existsSync(file) ? readJson(file).version : null;
      if (got !== want) fail(`pack-release: the installed ${name} is ${got ?? 'missing'}, the lock pins ${want}`);
      passed(`installed ${name} ${got} equals the lock's`);
    }

    // 8. What was made, and how a person publishes it.
    say('');
    say(`tarball  ${tarball}`);
    say(`size     ${bytes.length} bytes`);
    say(`sha256   ${sha}  (${shaFile})`);
    say('');
    say('To publish, a person runs (this script never does):');
    for (const cmd of publishCommands(releasePkg.version, tarball, nexusCommit)) say(`  ${cmd}`);
    packed = false;
  } finally {
    // A failed release leaves no tarball behind.
    if (packed) {
      fs.rmSync(tarball, { force: true });
      fs.rmSync(shaFile, { force: true });
    }
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Refusal ? err.message : `pack-release: ${err?.stack ?? err}`}\n`);
  process.exit(1);
});
