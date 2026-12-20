#!/usr/bin/env node
// npm run check:presets: a preset package under presets/ cannot change without a new version.
// Compares each package with every release tag v<version> and, given --base <commit>, with that
// commit, wherever the package had the same version. --root <dir> checks another checkout.
// Exits 0 when every package passes, 1 when one fails, 2 when it could not compare (why on stderr).
// It needs git and yaml, never the SDK, so `npm run check:presets` has no `pre` hook.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { CannotCheck, checkPresets, failed, formatReport } from './check-presets-lib.mjs';

try {
  let values;
  try {
    ({ values } = parseArgs({ options: { base: { type: 'string' }, root: { type: 'string' } } }));
  } catch (err) {
    throw new CannotCheck(err.message);
  }
  const root = path.resolve(values.root ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const result = checkPresets(root, values.base ?? null);
  process.stdout.write(formatReport(result));
  process.exitCode = result.packages.some(failed) ? 1 : 0;
} catch (err) {
  if (!(err instanceof CannotCheck)) throw err;
  process.stderr.write(`check:presets: ${err.message}\n`);
  process.exitCode = 2;
}
