// Pure logic for scripts/sync-sdk.mjs, kept free of subprocess access so it can be
// unit tested directly. Only defaultSdkPath reads the disk: one `.git` file.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where the SDK checkout is by default: `murmur-sdk-ts` beside the nexus checkout at
 * `root`. A linked git worktree uses the one beside its main checkout, which its `.git`
 * file names (`gitdir: <main>/.git/worktrees/<name>`).
 */
export function defaultSdkPath(root) {
  let main = root;
  try {
    const linked = /^gitdir: (.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/.exec(readFileSync(path.join(root, '.git'), 'utf8'));
    if (linked) main = path.resolve(root, linked[1]);
  } catch {
    // A plain checkout: `.git` is a directory, or absent in a source archive.
  }
  return path.join(path.dirname(main), 'murmur-sdk-ts');
}

export const CANONICAL_SDK_PATH = defaultSdkPath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
export const OVERRIDE_ENV_VAR = 'MURMUR_NEXUS_SDK_PATH';

/**
 * Resolves which SDK checkout to use from an env-like object.
 * Returns { sdkPath, isOverride }.
 */
export function resolveSdkPath(env, canonicalPath = CANONICAL_SDK_PATH) {
  const override = env[OVERRIDE_ENV_VAR];
  if (override) {
    return { sdkPath: override, isOverride: true };
  }
  return { sdkPath: canonicalPath, isOverride: false };
}

/**
 * Classifies whatever currently sits at node_modules/murmur-sdk-ts from a
 * stat-shaped object (an fs.Stats/fs.Dirent, or null if lstat threw ENOENT).
 * Returns one of: 'absent' | 'symlink' | 'directory' | 'other'.
 */
export function classifyExistingEntry(stat) {
  if (stat === null) {
    return 'absent';
  }
  if (stat.isSymbolicLink()) {
    return 'symlink';
  }
  if (stat.isDirectory()) {
    return 'directory';
  }
  return 'other';
}

/**
 * The message printed when no SDK checkout is found at the resolved path.
 */
export function missingSdkMessage(path) {
  return (
    `\nnexus: SDK checkout not found at ${path}\n` +
    `Set ${OVERRIDE_ENV_VAR}=/path/to/murmur-sdk-ts to point at a different checkout.\n`
  );
}
