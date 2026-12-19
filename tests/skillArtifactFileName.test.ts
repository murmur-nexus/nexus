import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// A Murmur skill artifact is a standard Agent Skills folder, and so is every host
// skill source nexus reads: each names the skill's file SKILL.md, in exactly that
// spelling, so no other spelling belongs in nexus's code or user docs.
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKILL_FILE = "SKILL" + ".md";
const ANY_SPELLING = /skill\.md/gi;

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? files(full) : [full];
  });
}

test("src/, README.md and docs/content/ spell the skill file SKILL.md, exactly", () => {
  const scanned = [...files(path.join(ROOT, "src")), path.join(ROOT, "README.md"), ...files(path.join(ROOT, "docs", "content"))];
  const offenders: string[] = [];
  for (const file of scanned) {
    fs.readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if ([...line.matchAll(ANY_SPELLING)].some((m) => m[0] !== SKILL_FILE)) {
          offenders.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
        }
      });
  }
  assert.deepEqual(offenders, []);
});
