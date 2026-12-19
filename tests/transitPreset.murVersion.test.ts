// The preset's optional `mur_version`: a quoted MAJOR.MINOR.PATCH, null when absent.
// It is validated when the preset loads, and nothing reads the value.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { runTransitCli } from "../src/transit/cli.js";
import { PresetLoadError, loadPreset, type PresetIssue } from "../src/transit/preset/index.js";
function sink(): { stream: NodeJS.WritableStream; text: () => string } {
  let text = "";
  const stream = { write(s: string | Uint8Array) { text += typeof s === "string" ? s : Buffer.from(s).toString("utf8"); return true; } } as unknown as NodeJS.WritableStream;
  return { stream, text: () => text };
}
import { makeRunProject } from "./support/transitRun.js";

function project() {
  return makeRunProject({ stages: [{ name: "Build", script: { apply: "exit 0" } }, { name: "Done", roster: null }], workspace: "none" });
}

function withPin(file: string, raw: string): void {
  const text = fs.readFileSync(file, "utf8").replace(/^mur_version:.*\n/m, "");
  fs.writeFileSync(file, `${text}mur_version: ${raw}\n`);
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

test("absent, the preset's murVersion is null", async () => {
  const p = project();
  assert.equal((await loadPreset(p.presetFile)).preset.murVersion, null);
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test('"0.11.0" is kept as written', async () => {
  const p = project();
  withPin(p.presetFile, '"0.11.0"');
  assert.equal((await loadPreset(p.presetFile)).preset.murVersion, "0.11.0");
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test("an unquoted number is one issue naming the field, on the key's line", async () => {
  const p = project();
  for (const [raw, got] of [["0.11", "0.11"], ["1", "1"]]) {
    withPin(p.presetFile, raw);
    const found = await issues(p.presetFile);
    assert.equal(found.length, 1, found.map((i) => i.message).join("\n"));
    assert.equal(found[0].field, "mur_version");
    assert.equal(found[0].message, `must be a version written as a quoted string, such as "0.11.0"; got ${got}`);
    const lines = fs.readFileSync(p.presetFile, "utf8").split("\n");
    assert.equal(found[0].line, lines.findIndex((l) => l.startsWith("mur_version:")) + 1);
  }
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test("a string not of the form MAJOR.MINOR.PATCH, or a pre-release, is one issue quoting it", async () => {
  const p = project();
  for (const bad of ["0.11", "v1.2.3", "latest", "0.11.0-dev"]) {
    withPin(p.presetFile, JSON.stringify(bad));
    const found = await issues(p.presetFile);
    assert.equal(found.length, 1, found.map((i) => i.message).join("\n"));
    assert.equal(found[0].field, "mur_version");
    assert.equal(found[0].message, `must be MAJOR.MINOR.PATCH, such as "0.11.0"; got "${bad}"`);
    const lines = fs.readFileSync(p.presetFile, "utf8").split("\n");
    assert.equal(found[0].line, lines.findIndex((l) => l.startsWith("mur_version:")) + 1);
  }
  fs.rmSync(p.dir, { recursive: true, force: true });
});

test("tick is unchanged by the field: a pin no mur on this host matches still ticks", async () => {
  const p = project();
  const runTick = async () => {
    const out = sink();
    const err = sink();
    const code = await runTransitCli(["tick", "--project", p.dir], { cwd: p.dir, stdout: out.stream, stderr: err.stream, host: null, cgroups: null });
    return { code, out: out.text(), err: err.text() };
  };
  const before = await runTick();
  withPin(p.presetFile, '"99.0.0"');
  const after = await runTick();
  assert.equal(after.code, before.code, after.err);
  assert.equal(after.out, before.out);
  assert.ok(!after.err.includes("mur_version"), after.err);
  fs.rmSync(p.dir, { recursive: true, force: true });
});
