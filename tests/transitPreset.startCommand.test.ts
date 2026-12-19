// e0ba4e59 S14: the preset's optional top-level `start_command`, the board's own start:
// a non-empty string carried as `startCommand`, null when absent.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { PresetLoadError, loadPreset, type PresetIssue } from "../src/transit/preset/index.js";
import { makeRunProject } from "./support/transitRun.js";

function project() {
  return makeRunProject({ stages: [{ name: "Build", script: { apply: "exit 0" } }, { name: "Done", roster: null }], workspace: "none" });
}

/** The preset file with `start_command: <raw>` appended, written as YAML source. */
function withStart(file: string, raw: string): void {
  const text = fs.readFileSync(file, "utf8").replace(/^start_command:.*\n/m, "");
  fs.writeFileSync(file, `${text}start_command: ${raw}\n`);
}

async function issues(file: string): Promise<PresetIssue[]> {
  try {
    await loadPreset(file);
  } catch (err) {
    if (err instanceof PresetLoadError) return [...err.issues];
    throw err;
  }
  assert.fail("the preset loaded");
}

test("absent, the preset's startCommand is null", async () => {
  const p = project();
  assert.equal((await loadPreset(p.presetFile)).preset.startCommand, null);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test("a command is kept as written", async () => {
  const p = project();
  withStart(p.presetFile, '"bash x.sh start"');
  assert.equal((await loadPreset(p.presetFile)).preset.startCommand, "bash x.sh start");
  withStart(p.presetFile, "bash .nexus/transit/scripts/board.sh start");
  assert.equal((await loadPreset(p.presetFile)).preset.startCommand, "bash .nexus/transit/scripts/board.sh start");
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test("an empty string, a number or a list is one issue naming start_command, on its line", async () => {
  const p = project();
  for (const raw of ['""', '"  "', "3", "[a]"]) {
    withStart(p.presetFile, raw);
    const found = await issues(p.presetFile);
    assert.equal(found.length, 1, `${raw}: ${found.map((i) => i.message).join("\n")}`);
    assert.equal(found[0].field, "start_command");
    assert.match(found[0].message, /^must be a non-empty string, a shell command run in the board's folder/);
    const lines = fs.readFileSync(p.presetFile, "utf8").split("\n");
    assert.equal(found[0].line, lines.findIndex((l) => l.startsWith("start_command:")) + 1);
  }
  fs.rmSync(p.dir, { recursive: true, force: true });
});
