// The preset's optional `min_nexus_version`: a quoted MAJOR.MINOR.PATCH, null when absent.
// Loading never compares it with the running nexus; only the drivers do.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { PresetLoadError, loadPreset, type PresetIssue } from "../src/transit/preset/index.js";
import { makeRunProject } from "./support/transitRun.js";

function project() {
  return makeRunProject({ stages: [{ name: "Build", script: { apply: "exit 0" } }, { name: "Done", roster: null }], workspace: "none" });
}

/** The preset file with `min_nexus_version: <raw>` appended, written as YAML source. */
function withMin(file: string, raw: string): void {
  const text = fs.readFileSync(file, "utf8").replace(/^min_nexus_version:.*\n/m, "");
  fs.writeFileSync(file, `${text}min_nexus_version: ${raw}\n`);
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

test("absent, the preset's minNexusVersion is null", async () => {
  const p = project();
  assert.equal((await loadPreset(p.presetFile)).preset.minNexusVersion, null);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('"1.2.3" is kept as written, whatever nexus is running', async () => {
  const p = project();
  withMin(p.presetFile, '"1.2.3"');
  assert.equal((await loadPreset(p.presetFile)).preset.minNexusVersion, "1.2.3");
  withMin(p.presetFile, '"99.0.0"');
  assert.equal((await loadPreset(p.presetFile)).preset.minNexusVersion, "99.0.0");
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test("an unquoted number is one issue asking for a quoted string, on the key's line", async () => {
  const p = project();
  for (const [raw, got] of [["0.2", "0.2"], ["1", "1"]]) {
    withMin(p.presetFile, raw);
    const found = await issues(p.presetFile);
    assert.equal(found.length, 1, found.map((i) => i.message).join("\n"));
    assert.equal(found[0].field, "min_nexus_version");
    assert.equal(found[0].message, `must be a version written as a quoted string, such as "0.2.0"; got ${got}`);
    const lines = fs.readFileSync(p.presetFile, "utf8").split("\n");
    assert.equal(found[0].line, lines.findIndex((l) => l.startsWith("min_nexus_version:")) + 1);
  }
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test("a string not of the form MAJOR.MINOR.PATCH is one issue quoting it", async () => {
  const p = project();
  for (const bad of ["1.2", "v1.2.3", "latest", "01.2.3", "1.2.3-rc.1"]) {
    withMin(p.presetFile, JSON.stringify(bad));
    const found = await issues(p.presetFile);
    assert.equal(found.length, 1, found.map((i) => i.message).join("\n"));
    assert.equal(found[0].field, "min_nexus_version");
    assert.equal(found[0].message, `must be MAJOR.MINOR.PATCH, such as "0.2.0"; got "${bad}"`);
    assert.equal(typeof found[0].line, "number");
  }
  fs.rmSync(p.dir, { recursive: true, force: true });
});
