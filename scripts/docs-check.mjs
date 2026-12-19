// npm run check:docs: follows every link in the live docs, the ADRs and the archive, and checks
// every `nexus transit <command>` the live docs name against the commands nexus has. Offline.
// Exits 0 when nothing is broken, 1 when something is or when it read no file or followed no link.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { hasTransitCommand } from '../src/transit/usage.js';
import { checkCommandNames, checkLinks, docFileSets, formatReport } from './docs-check-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sets = docFileSets(root);
const links = checkLinks(root, [...sets.live, ...sets.records, ...sets.archive]);
const names = checkCommandNames(sets.live, hasTransitCommand);
process.stdout.write(formatReport({ root, sets, links, names }));
const empty = links.files === 0 || links.links === 0;
if (empty) process.stderr.write('docs check: read no file or followed no link\n');
process.exitCode = empty || links.broken.length + names.unknown.length > 0 ? 1 : 0;
