// The preset load runs no mur: a roster of installed members and one of source members load
// with no mur on $PATH, and only their files are checked. Whether mur would run them on this host is
// readiness's (tests/transitReadiness.*.test.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import * as presetApi from "../src/transit/preset/index.js";
import { loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-mur-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");
const PANEL = path.join(DIR, "panel");
mkdirSync(PANEL);
writeFileSync(
  path.join(PANEL, "roster.yaml"),
  "roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/demo-lead\n    version: 0.1.0\n    entry: true\n",
);
mkdirSync(path.join(DIR, "empty"));
mkdirSync(path.join(DIR, "capsule"));
writeFileSync(path.join(DIR, "capsule", "murmur.yaml"), "name: local/judge\nversion: 1.0.0\n");
const JUDGE = path.join(DIR, "judge");
mkdirSync(JUDGE);
writeFileSync(path.join(JUDGE, "roster.yaml"), "roster_version: 1\nmembers:\n  - name: judge\n    source: ../capsule\n    entry: true\n");
const ADRIFT = path.join(DIR, "adrift");
mkdirSync(ADRIFT);
writeFileSync(path.join(ADRIFT, "roster.yaml"), "roster_version: 1\nmembers:\n  - name: lead\n    source: ../nowhere\n    entry: true\n");
writeFileSync(path.join(DIR, "brief.md"), "{{card}}\n");

/** A preset with one roster stage per `rosters` entry (a flow mapping), each named S1, S2, … */
function preset(...rosters: string[]): string {
  const stages = rosters
    .map(
      (roster, i) =>
        `  - name: S${i + 1}\n    executor:\n      type: roster\n      roster: ${roster}\n      template: brief.md\n    advance_on: executor_success\n`,
    )
    .join("");
  return `version: 2\nname: "Mur"\nstages:\n${stages}  - name: Done\n    executor: null\n    advance_on: manual\n`;
}

function load(text: string) {
  return loadPresetText(text, { file: FILE, baseDir: DIR });
}

async function issues(text: string): Promise<readonly PresetIssue[]> {
  try {
    await load(text);
  } catch (error) {
    assert.ok(error instanceof PresetLoadError, String(error));
    return error.issues;
  }
  assert.fail("the preset loaded");
}

/** Runs `fn` with $PATH holding no mur. */
async function withoutMur<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env.PATH;
  process.env.PATH = path.join(DIR, "no-bin");
  try {
    return await fn();
  } finally {
    process.env.PATH = saved;
  }
}

test("S9: a roster of installed members and one of source members load with no mur on $PATH, with no issue and no warning", async () => {
  const { preset: loaded, warnings } = await withoutMur(() => load(preset("{ path: panel }", "{ path: judge }")));
  assert.deepEqual(warnings, []);
  const [s1, s2] = loaded.stages;
  assert.ok(s1.work.kind === "single" && s1.work.executor.type === "roster");
  assert.deepEqual(s1.work.executor.roster, { kind: "roster", dir: PANEL, file: path.join(PANEL, "roster.yaml") });
  assert.ok(s2.work.kind === "single" && s2.work.executor.type === "roster");
  assert.deepEqual(s2.work.executor.roster, { kind: "roster", dir: JUDGE, file: path.join(JUDGE, "roster.yaml") });
});

test("S9: a missing roster folder, a folder with no roster.yaml, and a member with no manifest are still refused at load", async () => {
  const missing = await withoutMur(() => issues(preset("{ path: gone }")));
  assert.equal(missing.length, 1);
  assert.equal(missing[0].field, "executor.roster.path");
  assert.equal(missing[0].message, `no file or directory at ${JSON.stringify(path.join(DIR, "gone"))}`);

  const empty = await withoutMur(() => issues(preset("{ path: empty }")));
  assert.equal(empty.length, 1);
  assert.equal(
    empty[0].message,
    `${JSON.stringify(path.join(DIR, "empty"))} holds no roster.yaml; a mur roster is the directory holding roster.yaml`,
  );

  const manifest = await withoutMur(() => issues(preset("{ path: adrift }")));
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].field, "executor.roster.path");
  assert.equal(
    manifest[0].message,
    `${path.join(ADRIFT, "roster.yaml")}: member lead: source "../nowhere" holds no murmur.yaml (looked for ${path.join(DIR, "nowhere", "murmur.yaml")})`,
  );
});

test("S9: the preset loader's mur admission surface is gone", () => {
  const names = Object.keys(presetApi);
  // Split so that a plain grep for the removed names over src/ and tests/ finds nothing.
  for (const removed of ["murDoctor" + "Admission", "NO_MUR_" + "ADMISSION", "runMur" + "Doctor", "DEFAULT_DOCTOR_" + "TIMEOUT_MS"]) {
    assert.ok(!names.includes(removed), `${removed} is still exported`);
  }
  // loadPresetText takes the text and where it was read from, and nothing else.
  assert.equal(loadPresetText.length, 2);
});
