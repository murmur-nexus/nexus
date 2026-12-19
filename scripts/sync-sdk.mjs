#!/usr/bin/env node
// Resolves murmur-sdk-ts to one unambiguous checkout, builds its dist/, and
// reports what commit/state was used. Runs before install, typecheck, build
// and test so a missing or stale SDK dist/ is never silently trusted.
//
// murmur-sdk-ts is not an npm-managed dependency: it lives at a fixed sibling
// path (or MURMUR_NEXUS_SDK_PATH) and this script symlinks it into
// node_modules/ and builds its dist/ in place, inside that sibling checkout.
// That is deliberate, not an accident — see README.md.
//
// A dirty SDK working tree is reported, never rejected: murmur-nexus and
// murmur-sdk-ts are routinely edited together in the same session, and
// failing the build on uncommitted SDK changes would break that loop.
import { existsSync, lstatSync, unlinkSync, symlinkSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import {
  CANONICAL_SDK_PATH,
  OVERRIDE_ENV_VAR,
  resolveSdkPath,
  classifyExistingEntry,
  missingSdkMessage,
} from './sync-sdk-lib.mjs';

const { sdkPath, isOverride } = resolveSdkPath(process.env, CANONICAL_SDK_PATH);

if (!existsSync(sdkPath)) {
  console.error(missingSdkMessage(sdkPath));
  process.exit(1);
}

if (isOverride) {
  console.log(`murmur-nexus: using non-default SDK path from ${OVERRIDE_ENV_VAR}: ${sdkPath}`);
}

const nodeModulesLink = path.resolve('node_modules/murmur-sdk-ts');
const resolvedSdkPath = realpathSync(sdkPath);

let existingStat = null;
try {
  existingStat = lstatSync(nodeModulesLink);
} catch {
  existingStat = null;
}
const classification = classifyExistingEntry(existingStat);

if (classification === 'directory') {
  console.error(
    `\nmurmur-nexus: ${nodeModulesLink} is a real directory, not the symlink this script manages.\n` +
      `Refusing to delete it. Remove it yourself (e.g. rm -rf ${nodeModulesLink}) and re-run.\n`,
  );
  process.exit(1);
}
if (classification === 'symlink' || classification === 'other') {
  unlinkSync(nodeModulesLink);
}
symlinkSync(resolvedSdkPath, nodeModulesLink, 'dir');

console.log(
  `murmur-nexus: writing/refreshing dist/ inside the SDK sibling checkout at ${sdkPath} ` +
    '(build output lands in that checkout, in place, by design — see README.md)',
);

const build = spawnSync('npm', ['run', 'build'], { cwd: sdkPath, stdio: 'inherit' });
if (build.status !== 0) {
  console.error(`murmur-nexus: failed to build SDK checkout at ${sdkPath}`);
  process.exit(build.status ?? 1);
}

const rev = spawnSync('git', ['-C', sdkPath, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
const sha = rev.status === 0 ? rev.stdout.trim() : '<unknown>';

const status = spawnSync('git', ['-C', sdkPath, 'status', '--porcelain'], { encoding: 'utf8' });
const isDirty = status.status === 0 && status.stdout.trim().length > 0;

console.log(`murmur-nexus: SDK checkout ${sdkPath} @ ${sha} ${isDirty ? '(dirty)' : '(clean)'}`);

if (isDirty) {
  console.log(
    '\n' +
      '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n' +
      `!! UNCOMMITTED CHANGES in SDK checkout at ${sdkPath}\n` +
      '!! This build/typecheck/test ran against a dirty SDK working tree.\n' +
      '!! This is expected when editing murmur-nexus and murmur-sdk-ts together;\n' +
      '!! it does not fail the build. See README.md.\n' +
      '!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n',
  );
}
