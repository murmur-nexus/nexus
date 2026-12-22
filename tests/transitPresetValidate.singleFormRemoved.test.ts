// d565e242 (ADR 0022 step 3): every model stage binds a roster folder, and the single capsule
// forms are removed. The preset reader refuses roster: { manifest } (S1) and roster: { capsule,
// version } (S2), each naming the one member roster.yaml to write instead, and executor.model,
// effort and thinking on every executor (S3), naming inference.<key> in the manifest and
// members[].<key> in roster.yaml. No other refusal text points at a refused form (S4). The texts
// are pinned word for word here; nothing runs but the preset reader.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { formatIssue, loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";
import { INSTALLED_FORM_MESSAGE, inferenceKeyMessage, manifestFormMessage } from "../src/transit/preset/validate.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-single-form-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");
mkdirSync(path.join(DIR, "capsules", "builder"), { recursive: true });
writeFileSync(path.join(DIR, "capsules", "builder", "murmur.yaml"), "name: local/builder\nversion: 0.1.0\n");
mkdirSync(path.join(DIR, "rosters", "build"), { recursive: true });
writeFileSync(
  path.join(DIR, "rosters", "build", "roster.yaml"),
  "roster_version: 1\nmembers:\n  - name: builder\n    source: ../../capsules/builder\n    entry: true\n",
);
writeFileSync(path.join(DIR, "brief.md"), "{{card}}\n");

const ROSTER = "      roster: { path: rosters/build }\n";
const BASE =
  'version: 2\nname: "Single form"\nstages:\n' +
  "  - name: Backlog\n    executor: null\n    advance_on: manual\n" +
  `  - name: Build\n    executor:\n      type: roster\n${ROSTER}      template: brief.md\n    advance_on: executor_success\n` +
  '  - name: Review\n    mode: fan_out\n    tracks:\n      - name: quick\n        executor:\n          type: roster\n          roster: { path: rosters/build }\n          template: brief.md\n' +
  '      - name: slow\n        executor:\n          type: roster\n          roster: { path: rosters/build }\n          template: brief.md\n' +
  "    advance_on: executor_success\n" +
  '  - name: Ship\n    join: all\n    executor:\n      type: script\n      apply: "echo apply"\n      reverse: "echo reverse"\n    advance_on: executor_success\n' +
  "  - name: Done\n    executor: null\n    advance_on: manual\n";

/** BASE with `from` replaced once by `to`. */
function edit(from: string, to: string): string {
  assert.ok(BASE.includes(from), `BASE holds ${JSON.stringify(from)}`);
  return BASE.replace(from, to);
}

async function issues(text: string): Promise<readonly PresetIssue[]> {
  try {
    await loadPresetText(text, { file: FILE, baseDir: DIR });
  } catch (error) {
    assert.ok(error instanceof PresetLoadError, String(error));
    return error.issues;
  }
  assert.fail("the preset loaded");
}

/** The one issue of `text`, as { stage, track, field, message }. */
async function only(text: string): Promise<{ stage?: string; track?: string; field: string; message: string }> {
  const all = await issues(text);
  assert.equal(all.length, 1, all.map(formatIssue).join("\n"));
  const { stage, track, field, message } = all[0];
  return { ...(stage !== undefined ? { stage } : {}), ...(track !== undefined ? { track } : {}), field, message };
}

/** True when `message` points the reader at a form ADR 0022 removed. */
function pointsAtRefusedForm(message: string): boolean {
  return /roster: \{ ?manifest|roster: \{ ?capsule|executor\.(model|effort|thinking)\b(?! is removed)/.test(message);
}

test("control: BASE loads", async () => {
  const { preset } = await loadPresetText(BASE, { file: FILE, baseDir: DIR });
  assert.equal(preset.stages.length, 5);
});

test("S1: roster: { manifest } is refused, naming the one member source: roster to write and bind by roster: { path }", async () => {
  const want =
    'roster: { manifest: … } is removed (ADR 0022): every model stage binds a roster folder. Write a roster.yaml with one member, source: <that manifest\'s folder "capsules/builder", relative to the roster folder> and entry: true, and bind it by roster: { path: <roster folder> }';
  assert.equal(manifestFormMessage("capsules/builder/murmur.yaml"), want);
  assert.deepEqual(await only(edit(ROSTER, "      roster: { manifest: capsules/builder/murmur.yaml }\n")), {
    stage: "Build",
    field: "executor.roster.manifest",
    message: want,
  });
  // A manifest beside the preset names no folder.
  assert.equal(
    manifestFormMessage("murmur.yaml"),
    "roster: { manifest: … } is removed (ADR 0022): every model stage binds a roster folder. Write a roster.yaml with one member, source: <that manifest's folder, relative to the roster folder> and entry: true, and bind it by roster: { path: <roster folder> }",
  );
  // On a track too, and whether or not the manifest exists: the form is refused before any file is read.
  const track = await only(BASE.replace("          roster: { path: rosters/build }\n", "          roster: { manifest: nowhere/murmur.yaml }\n"));
  assert.deepEqual(track, { stage: "Review", track: "quick", field: "executor.roster.manifest", message: manifestFormMessage("nowhere/murmur.yaml") });
});

test("S2: roster: { capsule, version } is refused, naming a roster member with capsule: and version:; a preset cannot use a published roster yet", async () => {
  const want =
    "roster: { capsule, version } is removed (ADR 0022): every model stage binds a roster folder. Write a roster.yaml with one member that names capsule: <scope>/<name> and version: <exact version>, with entry: true, and bind it by roster: { path: <roster folder> }; a preset cannot use a published roster yet";
  assert.equal(INSTALLED_FORM_MESSAGE, want);
  assert.deepEqual(await only(edit(ROSTER, "      roster: { capsule: local/builder, version: 0.1.0 }\n")), {
    stage: "Build",
    field: "executor.roster.capsule",
    message: want,
  });
  // A version alone is the same form, placed on the key it has.
  assert.deepEqual(await only(edit(ROSTER, "      roster: { version: 0.1.0 }\n")), { stage: "Build", field: "executor.roster.version", message: want });
});

test("S3: executor.model, effort and thinking are refused on a roster stage, a track and a script, naming inference.<key> and members[].<key>", async () => {
  const want = {
    model:
      "executor.model is removed (ADR 0022): the capsule's manifest holds the default (inference.model), and a member overrides it in roster.yaml (members[].model)",
    effort:
      "executor.effort is removed (ADR 0022): the capsule's manifest holds the default (inference.effort), and a member overrides it in roster.yaml (members[].effort)",
    thinking:
      "executor.thinking is removed (ADR 0022): the capsule's manifest holds the default (inference.thinking), and a member overrides it in roster.yaml (members[].thinking)",
  } as const;
  const values = { model: "claude-sonnet-5-5", effort: "medium", thinking: "enabled" } as const;
  for (const key of ["model", "effort", "thinking"] as const) {
    assert.equal(inferenceKeyMessage(key), want[key]);
    assert.deepEqual(await only(edit(ROSTER, `${ROSTER}      ${key}: ${values[key]}\n`)), { stage: "Build", field: `executor.${key}`, message: want[key] });
    assert.deepEqual(
      await only(BASE.replace("          roster: { path: rosters/build }\n", `          roster: { path: rosters/build }\n          ${key}: ${values[key]}\n`)),
      { stage: "Review", track: "quick", field: `executor.${key}`, message: want[key] },
    );
    assert.deepEqual(await only(edit('      reverse: "echo reverse"\n', `      reverse: "echo reverse"\n      ${key}: ${values[key]}\n`)), {
      stage: "Ship",
      field: `executor.${key}`,
      message: want[key],
    });
  }
  // A value that would not have been valid gets the same line: the key itself is what is refused.
  assert.deepEqual(await only(edit(ROSTER, `${ROSTER}      effort: turbo\n`)), { stage: "Build", field: "executor.effort", message: want.effort });
});

test("S4: the version 1, legacy manifest:, collapsed type, missing and string roster texts point at no refused form", async () => {
  const v1 = await only("version: 1\nname: Old\ncolumns:\n  - name: Backlog\n    pass_mode: false\n");
  assert.equal(
    v1.message,
    "version 1 presets are not read. Rewrite as version 2: rename columns to stages; executor type capsule with manifest becomes type roster with roster: { path: <roster folder> }, whose roster.yaml has one member with source: <the manifest's folder, relative to the roster folder> and entry: true; type formation with blueprint becomes type roster with roster: { path: … }; pass_mode: true becomes advance_on: executor_success and pass_mode: false becomes advance_on: manual",
  );

  const legacy = (await issues(edit(ROSTER, `${ROSTER}      manifest: capsules/builder/murmur.yaml\n`))).find((i) => i.field === "executor.manifest");
  assert.ok(legacy, "executor.manifest is refused");
  assert.equal(
    legacy.message,
    "use roster: { path: <roster folder> }, whose roster.yaml has one member with source: <the manifest's folder, relative to the roster folder> and entry: true (ADR 0022)",
  );

  const collapsed = (await issues(edit("      type: roster\n" + ROSTER, "      type: capsule\n" + ROSTER))).find((i) => i.field === "executor.type");
  assert.ok(collapsed, "type capsule is refused");
  assert.equal(
    collapsed.message,
    "executor types capsule and formation were collapsed into roster (ADR 0011); use type: roster with roster: { path: <roster folder> }",
  );

  const missing = await only(edit(ROSTER, ""));
  assert.deepEqual(missing, {
    stage: "Build",
    field: "executor.roster",
    message: "a roster executor needs roster: roster takes { path: <directory holding roster.yaml, or that roster.yaml> } (ADR 0022): every model stage binds a roster folder",
  });

  const text = await only(edit(ROSTER, "      roster: rosters/build\n"));
  assert.deepEqual(text, {
    stage: "Build",
    field: "executor.roster",
    message:
      'roster: "rosters/build" is not a roster. roster takes { path: <directory holding roster.yaml, or that roster.yaml> } (ADR 0022): every model stage binds a roster folder',
  });

  for (const message of [v1.message, legacy.message, collapsed.message, missing.message, text.message]) {
    assert.equal(pointsAtRefusedForm(message), false, message);
  }
  // The check itself catches the forms it looks for.
  assert.equal(pointsAtRefusedForm("use roster: { manifest: <file> }"), true);
  assert.equal(pointsAtRefusedForm("set executor.model on the stage"), true);
});

test("S4: no source file of src/transit tells a reader to write a refused form, outside the refusal texts", () => {
  const validate = readFileSync(path.resolve(import.meta.dirname, "..", "src", "transit", "preset", "validate.ts"), "utf8");
  const quoted = [...validate.matchAll(/"([^"\n]*)"/g)].map((m) => m[1]);
  const offending = quoted.filter((s) => /roster: \{ ?(manifest|capsule)/.test(s) && !/is removed \(ADR 0022\)/.test(s));
  assert.deepEqual(offending, []);
});
