import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// `mur` picks every artifact version, and artifactNames.ts is the only place a
// default artifact's name is spelled — in its scoped form.
const TESTS = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(TESTS, "..", "src");
const SELF = fileURLToPath(import.meta.url);
const FIXTURES = path.join(TESTS, "fixtures");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : [full];
  });
}

test("no file under src/ spells an old murmur- artifact name or a pinned version", () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(SRC)) {
    const text = fs.readFileSync(file, "utf8");
    text.split("\n").forEach((line, i) => {
      if (/murmur-(driver|tool|hook|skill)-/.test(line) || /\bPINNED_/.test(line)) {
        offenders.push(`${path.relative(SRC, file)}:${i + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(offenders, []);
});

test("version discovery is gone", () => {
  assert.equal(fs.existsSync(path.join(SRC, "versionDiscovery.ts")), false);
});

// Nexus judges a mur only by the commands its `mur version --json` says it serves, so no
// murmur version, branch or commit belongs in its code or its tests; the README names the
// release nexus first runs on. The one murmur version nexus compares is the one a preset
// package declares (`requires.mur` in its package.yaml), and that number stays in the
// package: none belongs in src/ or tests/ beside the name. Artifact pins beside `murmur/` names do not match.
// A murmur-artifacts release ("murmur-artifacts v0.33.0", "default artifacts replaced
// in v0.33.0") is not a murmur version: it names the artifact set a manifest is built on,
// which the retired-file-tool refusal must say. Up to three words may sit between the
// two.
// The SDK's retired names are split so that a plain grep for them over src/ and tests/
// finds nothing, this file included; joined, they are the last five alternatives.
const RETIRED_NAMES = ["MIN_MUR_" + "VERSION", "checkMur" + "Version", "MurVersion" + "Error", "OLD_" + "MUR", "RELEASED_" + "MUR"];
const MUR_VERSION_LITERAL = new RegExp(
  [
    "murmur main",
    "at or after",
    String.raw`\b(murmur|mur)(-cli)? v?\d+\.\d+`,
    String.raw`(?<!(?:default|murmur)[- ]artifacts(?: [a-z]+){0,3} )\bv0\.\d+`,
    String.raw`\(commit [0-9a-f]{7,40}\)`,
    ...RETIRED_NAMES,
  ].join("|"),
  "i",
);

test("no line under src/ or tests/ names a murmur version, branch or commit", () => {
  const offenders: string[] = [];
  const files = [...sourceFiles(SRC), ...sourceFiles(TESTS)].filter(
    (file) => file !== SELF && !file.startsWith(FIXTURES + path.sep),
  );
  for (const file of files) {
    fs.readFileSync(file, "utf8")
      .split("\n")
      .forEach((line, i) => {
        if (MUR_VERSION_LITERAL.test(line)) offenders.push(`${path.relative(path.join(TESTS, ".."), file)}:${i + 1}: ${line.trim()}`);
      });
  }
  assert.deepEqual(offenders, []);
});
