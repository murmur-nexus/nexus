// 3ff5c639: a preset install leaves each machine placeholder (a `type: path` parameter's)
// as written in the tracked preset file, and every read fills it in from this machine's
// `.preset-install.local.json`. Fill on read, the missing-value issue, no record (text
// unchanged), line numbers that still point into the file, and a digest that moves with a
// machine value alone.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { fillPresetMachineValues, loadPreset, loadPresetCardFields, PresetLoadError } from "../src/transit/preset/index.js";
import { presetDigest, presetReloader } from "../src/transit/run/index.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-load-machine-test-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let counter = 0;

const PRESET = `version: 2
name: "Demo"
card_fields:
  - { name: note, type: text }
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Verify
    workspace_provider: { type: tmpdir, config: { root: "{{ param.work_dir }}/work" } }
    executor:
      type: script
      apply: |
        Read {{ param.work_dir }}/bundles first. {{ card }} stays as written.
      reverse: "true"
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`;

interface Board {
  transit: string;
  project: string;
  preset: string;
}

/** `<project>/.nexus/transit/` with `PRESET`, a tracked record naming `work_dir` as a machine parameter, and (unless null) a machine record holding `local`. */
function board(local: Record<string, string> | null, opts: { preset?: string; machineParameters?: string[] } = {}): Board {
  const project = path.join(TMP, `project-${++counter}`);
  const transit = path.join(project, ".nexus", "transit");
  fs.mkdirSync(transit, { recursive: true });
  const preset = path.join(transit, "preset.yaml");
  fs.writeFileSync(preset, opts.preset ?? PRESET);
  const tracked = {
    presetInstall: 1,
    package: { name: "demo", version: "0.1.0" },
    preset: "preset.yaml",
    values: {},
    credentials: {},
    files: {},
    machineParameters: opts.machineParameters ?? ["work_dir"],
    machineFiles: [],
  };
  fs.writeFileSync(path.join(transit, ".preset-install.json"), `${JSON.stringify(tracked)}\n`);
  if (local !== null) writeLocal(transit, local);
  return { transit, project, preset };
}

function writeLocal(transit: string, values: Record<string, string>): void {
  const record = { presetInstallLocal: 1, package: { name: "demo", version: "0.1.0" }, source: "/pkg", home: "/home/someone", values, files: {} };
  fs.writeFileSync(path.join(transit, ".preset-install.local.json"), `${JSON.stringify(record)}\n`);
}

function verifyStage(preset: Awaited<ReturnType<typeof loadPreset>>["preset"]) {
  return preset.stages.find((s) => s.name === "Verify")!;
}

test("fill on read: loadPreset fills each machine placeholder from this machine's record and leaves every other {{ … }}", async () => {
  const b = board({ work_dir: "/srv/a b/verify" });
  const { preset } = await loadPreset(b.preset);
  const verify = verifyStage(preset);
  assert.equal(verify.workspaceProvider?.config.root, "/srv/a b/verify/work");
  // The file on disk keeps its placeholders.
  assert.equal(fs.readFileSync(b.preset, "utf8"), PRESET);
  const filled = fillPresetMachineValues(PRESET, b.preset);
  assert.match(filled.text, /root: "\/srv\/a b\/verify\/work"/);
  assert.match(filled.text, /Read \/srv\/a b\/verify\/bundles first\. \{\{ card \}\} stays as written\./);
  assert.deepEqual(filled.missing, []);
  assert.match(filled.machineDigest ?? "", /^sha256:[0-9a-f]{64}$/);
  assert.equal(filled.text.split("\n").length, PRESET.split("\n").length, "every filled scalar stays on its line");
  // loadPresetCardFields (what add reads) fills too, and loads.
  const fields = await loadPresetCardFields(b.preset);
  assert.equal(fields.firstStage, "Backlog");
});

test("a machine parameter the text uses with no value on this machine is a load issue naming it and the install command", async () => {
  for (const local of [null, {}]) {
    const b = board(local);
    for (const load of [() => loadPreset(b.preset), () => loadPresetCardFields(b.preset)]) {
      await assert.rejects(load(), (err: unknown) => {
        assert.ok(err instanceof PresetLoadError);
        assert.equal(err.issues.length, 1, err.message);
        assert.equal(err.issues[0].field, "(machine)");
        assert.equal(err.issues[0].message, `this machine has no value for work_dir; run nexus transit preset install demo --project ${b.project}`);
        return true;
      });
    }
    assert.deepEqual(fillPresetMachineValues(PRESET, b.preset).missing, ["work_dir"]);
  }
});

test("no record, a record for another preset file, a record with no machine parameters, or a text with none: the text unchanged", async () => {
  const bare = path.join(TMP, `bare-${++counter}`);
  fs.mkdirSync(bare);
  const plain = path.join(bare, "preset.yaml");
  fs.writeFileSync(plain, PRESET);
  assert.deepEqual(fillPresetMachineValues(PRESET, plain), { text: PRESET, machineDigest: null, missing: [], problems: [], install: null });
  assert.equal(presetDigest(plain), `sha256:${(await import("node:crypto")).createHash("sha256").update(PRESET).digest("hex")}`, "the digest of the bytes alone");

  const other = board({ work_dir: "/srv/x" });
  const elsewhere = path.join(other.transit, "other.yaml");
  fs.writeFileSync(elsewhere, PRESET);
  assert.equal(fillPresetMachineValues(PRESET, elsewhere).text, PRESET, "the record's preset is another file");

  const none = board({ work_dir: "/srv/x" }, { machineParameters: [] });
  assert.equal(fillPresetMachineValues(PRESET, none.preset).machineDigest, null);

  const literal = PRESET.replaceAll("{{ param.work_dir }}", "/fixed");
  const noPlaceholder = board(null, { preset: literal });
  const r = fillPresetMachineValues(literal, noPlaceholder.preset);
  assert.equal(r.text, literal);
  assert.equal(r.machineDigest, null);
  await loadPreset(noPlaceholder.preset);
});

test("an issue's line number still points into the file on disk after a fill", async () => {
  const broken = PRESET.replace("advance_on: executor_success\n  - name: Done", "advance_on: sometimes\n  - name: Done");
  const b = board({ work_dir: "/srv/a-much-longer-folder-name/that/is/deep/verify" }, { preset: broken });
  const line = broken.split("\n").findIndex((l) => l.includes("sometimes")) + 1;
  await assert.rejects(loadPreset(b.preset), (err: unknown) => {
    assert.ok(err instanceof PresetLoadError);
    assert.ok(err.issues.some((i) => i.line === line && /advance_on/.test(i.field)), err.message);
    return true;
  });
});

test("a value the text rule refuses in a block scalar is a load issue, never a silent splice", async () => {
  const b = board({ work_dir: "/srv/it's" });
  await assert.rejects(loadPreset(b.preset), (err: unknown) => {
    assert.ok(err instanceof PresetLoadError);
    assert.ok(err.issues.some((i) => i.field === "(machine)" && /parameter work_dir: its value holds '/.test(i.message)), err.message);
    return true;
  });
});

test("the digest changes when only a machine value changes, and the reloader reloads with the new value", async () => {
  const b = board({ work_dir: "/srv/one" });
  const first = presetDigest(b.preset);
  assert.equal(presetDigest(b.preset), first, "stable");
  const reloader = presetReloader({ file: b.preset, seen: first });
  assert.deepEqual(await reloader.check(), { kind: "unchanged" });
  writeLocal(b.transit, { work_dir: "/srv/two" });
  const second = presetDigest(b.preset);
  assert.notEqual(second, first);
  const check = await reloader.check();
  assert.equal(check.kind, "reloaded");
  if (check.kind === "reloaded") assert.equal(verifyStage(check.preset).workspaceProvider?.config.root, "/srv/two/work");
  assert.equal(reloader.examined(), second);
  assert.deepEqual(await reloader.check(), { kind: "unchanged" });
});

test("a machine placeholder a person wrote unquoted at the start of a value is a load issue, never left unfilled", async () => {
  const b = board({ work_dir: "/srv/x" }, { preset: PRESET.replace('root: "{{ param.work_dir }}/work"', "root: {{ param.work_dir }}") });
  await assert.rejects(loadPreset(b.preset), (err: unknown) => {
    assert.ok(err instanceof PresetLoadError);
    assert.ok(err.issues.some((i) => i.field === "(machine)" && /\{\{ param\.work_dir \}\} stands outside any scalar value/.test(i.message)), err.message);
    return true;
  });
});
