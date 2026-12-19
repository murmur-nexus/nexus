// The preset's board_files list: the parsed entries, and every refusal, each at
// the entry's from or to (ade67059).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import { loadPresetCardFields, loadPresetText, PresetLoadError, type Preset, type PresetIssue } from "../src/transit/preset/index.js";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-board-files-")));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const dir = path.join(root, "board");
fs.mkdirSync(path.join(dir, "scripts", "sub"), { recursive: true });
fs.writeFileSync(path.join(dir, "scripts", "stack.sh"), "echo stack\n");
fs.writeFileSync(path.join(dir, "scripts", "lib.sh"), "echo lib\n");
fs.writeFileSync(path.join(root, "outside.sh"), "echo outside\n");
fs.symlinkSync(path.join(root, "outside.sh"), path.join(dir, "scripts", "escape.sh"));
fs.symlinkSync(path.join(dir, "scripts", "lib.sh"), path.join(dir, "scripts", "alias.sh"));
const FILE = path.join(dir, "preset.yaml");

const STAGES = [
  { name: "Build", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
  { name: "Done", executor: null, advance_on: "manual" },
];

function text(top: Record<string, unknown>): string {
  return stringify({ version: 2, name: "Board files", ...top, stages: STAGES });
}

async function load(top: Record<string, unknown>): Promise<Preset> {
  return (await loadPresetText(text(top), { file: FILE, baseDir: dir })).preset;
}

async function issues(top: Record<string, unknown>): Promise<PresetIssue[]> {
  try {
    await load(top);
  } catch (err) {
    assert.ok(err instanceof PresetLoadError, String(err));
    return [...err.issues];
  }
  assert.fail("expected the preset to be refused");
}

/** `[field, message]` of each issue under `board_files`. */
async function on(board_files: unknown): Promise<[string, string][]> {
  return (await issues({ board_files })).filter((i) => i.field.startsWith("board_files")).map((i) => [i.field, i.message]);
}

const TO_SHAPE = "to must be a relative path in the card's clone made of letters, digits and . _ - + @ = , between slashes";

test("board_files: absent, null and [] are no board files", async () => {
  assert.deepEqual((await load({})).boardFiles, []);
  assert.deepEqual((await load({ board_files: null })).boardFiles, []);
  assert.deepEqual((await load({ board_files: [] })).boardFiles, []);
});

test("board_files: a good list gives an absolute source and normalised from and to, in order", async () => {
  const preset = await load({
    board_files: [
      { from: "scripts/stack.sh", to: ".transit/stack.sh" },
      { from: "./scripts/sub/../lib.sh", to: ".transit/lib.sh" },
      { from: "scripts/alias.sh", to: "tools/a+b=c,d@e_f-g.sh" },
    ],
  });
  assert.deepEqual(preset.boardFiles, [
    { from: "scripts/stack.sh", source: path.join(dir, "scripts", "stack.sh"), to: ".transit/stack.sh" },
    { from: "scripts/lib.sh", source: path.join(dir, "scripts", "lib.sh"), to: ".transit/lib.sh" },
    { from: "scripts/alias.sh", source: path.join(dir, "scripts", "alias.sh"), to: "tools/a+b=c,d@e_f-g.sh" },
  ]);
});

test("board_files: not a list, or an entry that is not a mapping", async () => {
  assert.deepEqual(await on("scripts/stack.sh"), [["board_files", 'board_files must be a list of { from, to } entries; got "scripts/stack.sh"']]);
  assert.deepEqual(await on({ from: "scripts/stack.sh", to: "x" }), [["board_files", "board_files must be a list of { from, to } entries; got a mapping"]]);
  assert.deepEqual(await on(["scripts/stack.sh"]), [
    [
      "board_files[0]",
      `each board_files entry must be a mapping { from: <file in the board's folder>, to: <path in the card's clone> }; got "scripts/stack.sh"`,
    ],
  ]);
});

test("board_files: an entry takes only from and to", async () => {
  assert.deepEqual(await on([{ from: "scripts/stack.sh", to: ".transit/stack.sh", mode: 755 }]), [
    ["board_files[0].mode", 'unknown key "mode" (allowed: from, to)'],
  ]);
});

test("board_files: from must be a non-empty relative string", async () => {
  assert.deepEqual(await on([{ to: ".transit/a.sh" }]), [["board_files[0].from", `from must name a file in the board's folder ${dir}; got nothing`]]);
  assert.deepEqual(await on([{ from: "", to: ".transit/a.sh" }]), [["board_files[0].from", `from must name a file in the board's folder ${dir}; got ""`]]);
  assert.deepEqual(await on([{ from: 3, to: ".transit/a.sh" }]), [["board_files[0].from", `from must name a file in the board's folder ${dir}; got 3`]]);
  assert.deepEqual(await on([{ from: "/etc/passwd", to: ".transit/a.sh" }]), [
    ["board_files[0].from", `from is relative to the board's folder ${dir}; got "/etc/passwd"`],
  ]);
  assert.deepEqual(await on([{ from: "~/x.sh", to: ".transit/a.sh" }]), [["board_files[0].from", `from is relative to the board's folder ${dir}; got "~/x.sh"`]]);
});

test("board_files: from must stay inside the board's folder, links followed", async () => {
  assert.deepEqual(await on([{ from: "../outside.sh", to: ".transit/a.sh" }]), [
    ["board_files[0].from", `from must stay inside the board's folder ${dir}; "../outside.sh" is ${path.join(root, "outside.sh")}`],
  ]);
  assert.deepEqual(await on([{ from: "../nowhere.sh", to: ".transit/a.sh" }]), [
    ["board_files[0].from", `from must stay inside the board's folder ${dir}; "../nowhere.sh" is ${path.join(root, "nowhere.sh")}`],
  ]);
  assert.deepEqual(await on([{ from: "scripts/escape.sh", to: ".transit/a.sh" }]), [
    ["board_files[0].from", `from must stay inside the board's folder ${dir}; "scripts/escape.sh" is ${path.join(root, "outside.sh")}`],
  ]);
});

test("board_files: from must be a regular file at load", async () => {
  assert.deepEqual(await on([{ from: "scripts/gone.sh", to: ".transit/a.sh" }]), [
    ["board_files[0].from", `from "scripts/gone.sh" is not a file in the board's folder: ${path.join(dir, "scripts", "gone.sh")} is missing`],
  ]);
  assert.deepEqual(await on([{ from: "scripts/sub", to: ".transit/a.sh" }]), [
    ["board_files[0].from", `from "scripts/sub" is not a file in the board's folder: ${path.join(dir, "scripts", "sub")} is not a regular file`],
  ]);
});

test("board_files: to must be a plain relative path", async () => {
  for (const to of [undefined, "", "/abs.sh", ".transit/", "a//b", "./a.sh", "a/../b", "..", "a b.sh", "a*.sh", "a:b", "!x", "a\\b", 7]) {
    const got = to === undefined ? "nothing" : typeof to === "string" ? JSON.stringify(to) : String(to);
    assert.deepEqual(await on([{ from: "scripts/stack.sh", ...(to === undefined ? {} : { to }) }]), [["board_files[0].to", `${TO_SHAPE}; got ${got}`]], String(to));
  }
});

test("board_files: to may not point into .git", async () => {
  assert.deepEqual(await on([{ from: "scripts/stack.sh", to: ".git/hooks/pre-commit" }]), [
    ["board_files[0].to", 'to may not point into .git; got ".git/hooks/pre-commit"'],
  ]);
  assert.deepEqual(await on([{ from: "scripts/stack.sh", to: ".git" }]), [["board_files[0].to", 'to may not point into .git; got ".git"']]);
  // Only the first segment is git's.
  assert.equal((await load({ board_files: [{ from: "scripts/stack.sh", to: "a/.git" }] })).boardFiles.length, 1);
});

test("board_files: a to listed twice, or a folder of another, is refused", async () => {
  assert.deepEqual(
    await on([
      { from: "scripts/stack.sh", to: ".transit/stack.sh" },
      { from: "scripts/lib.sh", to: ".transit/stack.sh" },
    ]),
    [["board_files[1].to", 'to ".transit/stack.sh" is listed twice']],
  );
  assert.deepEqual(
    await on([
      { from: "scripts/stack.sh", to: ".transit" },
      { from: "scripts/lib.sh", to: ".transit/lib.sh" },
    ]),
    [["board_files[1].to", 'to ".transit" is a folder of ".transit/lib.sh"; a board file cannot be both']],
  );
  assert.deepEqual(
    await on([
      { from: "scripts/lib.sh", to: ".transit/lib.sh" },
      { from: "scripts/stack.sh", to: ".transit" },
    ]),
    [["board_files[1].to", 'to ".transit" is a folder of ".transit/lib.sh"; a board file cannot be both']],
  );
  // A shared prefix that is not a folder is fine.
  assert.equal(
    (await load({ board_files: [{ from: "scripts/lib.sh", to: ".transit/lib" }, { from: "scripts/stack.sh", to: ".transit/lib.sh" }] })).boardFiles.length,
    2,
  );
});

test("board_files: every problem is reported at once, at its entry's line", async () => {
  const found = await issues({
    board_files: [
      { from: "/abs", to: ".git/x" },
      { from: "scripts/gone.sh", to: "ok.sh" },
    ],
  });
  assert.deepEqual(
    found.map((i) => i.field).sort(),
    ["board_files[0].from", "board_files[0].to", "board_files[1].from"],
  );
  assert.ok(found.every((i) => typeof i.line === "number"));
});

test("board_files: the card-field read checks no board file", async () => {
  fs.writeFileSync(FILE, text({ board_files: [{ from: "scripts/gone.sh", to: ".transit/a.sh" }] }));
  const fields = await loadPresetCardFields(FILE);
  assert.equal(fields.firstStage, "Build");
});
