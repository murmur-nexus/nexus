import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Proves src/resumeResolution.ts (and everything it imports at runtime) never
// pulls in src/tui/ or src/components/, directly or transitively — the coupling
// this slice exists to remove. Statically walks import/export specifiers rather
// than importing the module, so a side-effecting transitive import can't hide.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, "..", "src");
const ENTRY = path.join(SRC, "resumeResolution.ts");

/** Relative `import`/`export ... from` specifiers in a file, skipping type-only lines. */
function relativeImportSpecifiers(filePath: string): string[] {
  const text = readFileSync(filePath, "utf8");
  const specifiers: string[] = [];
  const importExportRe = /^\s*(import|export)\s+(type\s+)?[^;]*?from\s+["']([^"']+)["']/gm;
  let match: RegExpExecArray | null;
  while ((match = importExportRe.exec(text)) !== null) {
    const [, , isTypeOnly, specifier] = match;
    if (isTypeOnly) continue;
    if (specifier.startsWith("./") || specifier.startsWith("../")) specifiers.push(specifier);
  }
  return specifiers;
}

function resolveSpecifier(fromFile: string, specifier: string): string {
  const resolved = path.join(path.dirname(fromFile), specifier);
  return resolved.endsWith(".js") ? resolved.slice(0, -3) + ".ts" : resolved;
}

test("resumeResolution.ts has no runtime import of src/tui/ or src/components/", () => {
  const visited = new Set<string>();
  const queue = [ENTRY];
  const offenders: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);

    const relToSrc = path.relative(SRC, current);
    if (current !== ENTRY && (relToSrc.startsWith(`tui${path.sep}`) || relToSrc.startsWith(`components${path.sep}`))) {
      offenders.push(relToSrc);
      continue;
    }

    for (const specifier of relativeImportSpecifiers(current)) {
      queue.push(resolveSpecifier(current, specifier));
    }
  }

  assert.deepEqual(offenders, [], `resumeResolution.ts transitively imports: ${offenders.join(", ")}`);
  // Sanity check the walk actually inspected more than the entry file.
  assert.ok(visited.size > 1, "import walk should have followed at least one relative import");
});
