// The comments of preset-runtime-rust-sdlc's scripts and preset.yaml (card aa817b6e). 0.34.4 changed only comments there, 0.34.5 only gave Ship's
// merge queue a `purpose`, and 0.34.3 no script, so its code is compared with nexus release 0.17.0, which holds 0.34.2. bash prints a parsed function
// without its comments (`declare -f`), but with every comment inside a string or a here-document: those are part of the code.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parse as parseYaml } from "yaml";

const ROOT = path.resolve(import.meta.dirname, "..");
const PACKAGE = "presets/transit/preset-runtime-rust-sdlc";
const BEFORE = "v" + "0.17.0"; // nexus's tag, split so noHardcodedVersions does not read it as a mur version
const COMPARED = "0.34.5";

const SCRIPTS = fs.readdirSync(path.join(ROOT, PACKAGE, "scripts")).filter((f) => f.endsWith(".sh")).sort();
const now = (file: string): string => fs.readFileSync(path.join(ROOT, PACKAGE, file), "utf8");
const git = (...args: string[]): string =>
  execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
const before = (file: string): string => git("show", `${BEFORE}:${PACKAGE}/${file}`);

/** A script as bash parses it, without its comments. Nothing in it runs. */
function code(script: string): string {
  const r = spawnSync("bash", ["--norc", "--noprofile", "-c", 'eval "whole() {\n$(cat)\n}" && declare -f whole'], { input: script, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^whole \(\)/);
  return r.stdout;
}

const directives = (script: string): string[] => script.split("\n").filter((l) => /^\s*#(!| shellcheck )/.test(l));

/** Why the comparison with BEFORE cannot be made, or false. */
function notCompared(): string | false {
  const version = now("VERSION").trim();
  if (version !== COMPARED) return `the package is ${version}: only ${COMPARED} promises the code of ${BEFORE}`;
  const tag = spawnSync("git", ["-C", ROOT, "rev-parse", "-q", "--verify", `${BEFORE}^{commit}`]);
  return tag.status === 0 ? false : `this checkout has no tag ${BEFORE}: run git fetch --tags`;
}
const skip = notCompared();

test("bash can parse every script of the package", () => {
  assert.ok(SCRIPTS.length > 0);
  for (const f of SCRIPTS) {
    const r = spawnSync("bash", ["-n", path.join(ROOT, PACKAGE, "scripts", f)], { encoding: "utf8" });
    assert.equal(r.status, 0, `${f}: ${r.stderr}`);
  }
});

test("the comparison sees a change of code or of a string, and not one of a comment", () => {
  const script = "#!/bin/bash\n# one\nf() { echo a; }   # two\ncat <<X\n# text\nX\nawk '\n  # inside\n  { print }'\n";
  assert.equal(code(script.replace("# one\n", "").replace("   # two", "   # 2")), code(script));
  for (const [from, to] of [["echo a", "echo b"], ["# text", "# other"], ["# inside", "# outside"]]) {
    assert.notEqual(code(script.replace(from!, to!)), code(script), from);
  }
});

test(`the scripts of ${COMPARED} are the code of ${BEFORE}, with the same directives`, { skip }, () => {
  const listed = git("ls-tree", "--name-only", `${BEFORE}:${PACKAGE}/scripts`).split("\n").filter((f) => f.endsWith(".sh")).sort();
  assert.deepEqual(SCRIPTS, listed);
  for (const f of SCRIPTS) {
    assert.equal(code(now(`scripts/${f}`)), code(before(`scripts/${f}`)), f);
    assert.deepEqual(directives(now(`scripts/${f}`)), directives(before(`scripts/${f}`)), f);
  }
});

test(`preset.yaml of ${COMPARED} holds the values of ${BEFORE}, and the purpose of Ship's merge queue`, { skip }, () => {
  const current = parseYaml(now("preset.yaml")) as { stages: { name: string; executor?: { purpose?: unknown } }[] };
  const ship = current.stages.find((s) => s.name === "Ship");
  assert.equal(typeof ship?.executor?.purpose, "string", "Ship's queue says what it does");
  delete ship?.executor?.purpose;
  assert.deepEqual(current, parseYaml(before("preset.yaml")));
});

test("a comment is at most two lines, and names no version, card or round", () => {
  const found: string[] = [];
  for (const f of [...SCRIPTS.map((s) => `scripts/${s}`), "preset.yaml"]) {
    let block = 0;
    now(f).split("\n").forEach((line, i) => {
      if (f === "preset.yaml" && i === 0) return; // it names the package's version
      const comment = /^\s*#(?!!| shellcheck )/.test(line);
      block = comment ? block + 1 : 0;
      if (block === 3) found.push(`${f}:${i + 1} a comment of more than two lines`);
      if (comment && /\b0\.\d+\.\d+\b|\bround \d|\bcard [0-9a-f]{8}\b/i.test(line)) found.push(`${f}:${i + 1} ${line.trim()}`);
    });
  }
  assert.deepEqual(found, []);
});
