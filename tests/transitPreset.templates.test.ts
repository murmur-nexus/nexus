// Briefing templates (spec §7B.3): every roster stage names a template file, which must exist
// and say something, and use only the placeholders a briefing is composed from.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-templates-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");
mkdirSync(path.join(DIR, "capsule"));
writeFileSync(path.join(DIR, "capsule", "murmur.yaml"), "name: local/fixture\nversion: 0.1.0\n");
mkdirSync(path.join(DIR, "rosters", "fixture"), { recursive: true });
writeFileSync(path.join(DIR, "rosters", "fixture", "roster.yaml"), "roster_version: 1\nmembers:\n  - name: fixture\n    source: ../../capsule\n    entry: true\n");
mkdirSync(path.join(DIR, "a-directory.md"));

/** A preset whose Design stage uses `template` (a line, or none) and `intent` (a line, or none). */
function preset(template: string | null, intent: string | null = '      stage_intent: "Cut a slice."\n'): string {
  return (
    'version: 2\nname: "Templates"\ndeliverable_kinds:\n  - { name: specification }\n  - { name: brief }\nstages:\n' +
    "  - name: Backlog\n    executor: null\n    advance_on: manual\n" +
    "  - name: Design\n    executor:\n      type: roster\n      roster: { path: rosters/fixture }\n" +
    (template === null ? "" : `      template: ${template}\n`) +
    (intent ?? "") +
    "    advance_on: executor_success\n"
  );
}

function template(name: string, text: string): string {
  writeFileSync(path.join(DIR, name), text);
  return name;
}

function load(text: string) {
  return loadPresetText(text, { file: FILE, baseDir: DIR });
}

async function oneIssue(text: string): Promise<PresetIssue> {
  try {
    await load(text);
  } catch (error) {
    assert.ok(error instanceof PresetLoadError, String(error));
    assert.equal(error.issues.length, 1, error.message);
    return error.issues[0];
  }
  assert.fail("the preset loaded");
}

test("no template: refused at the executor, with no fallback", async () => {
  const issue = await oneIssue(preset(null));
  assert.deepEqual([issue.file, issue.stage, issue.field], [FILE, "Design", "executor.template"]);
  assert.equal(issue.message, "a roster stage must name a briefing template file; there is no fallback prompt");
  assert.equal(issue.line, 11, "the line of executor:");
});

test("a template path with no file there", async () => {
  const issue = await oneIssue(preset("briefings/design.md"));
  assert.deepEqual([issue.file, issue.stage, issue.field, issue.line], [FILE, "Design", "executor.template", 14]);
  assert.equal(issue.message, `no template file at ${JSON.stringify(path.join(DIR, "briefings", "design.md"))}`);
});

test("a template path naming a directory", async () => {
  const issue = await oneIssue(preset("a-directory.md"));
  assert.equal(issue.message, `no template file at ${JSON.stringify(path.join(DIR, "a-directory.md"))}`);
});

test("a registry-style template reference says there is no registry", async () => {
  const issue = await oneIssue(preset('"murmur-lang/design-briefing@latest"'));
  assert.equal(issue.field, "executor.template");
  assert.equal(
    issue.message,
    `no template file at ${JSON.stringify(path.join(DIR, "murmur-lang", "design-briefing@latest"))}; there is no template registry, name the file by path`,
  );
});

test("a template path starting with ~ is refused", async () => {
  const issue = await oneIssue(preset("~/design.md"));
  assert.equal(issue.message, "`~` is not expanded; write an absolute path");
});

test("a blank template", async () => {
  const name = template("blank.md", "  \n\n\t\n");
  const issue = await oneIssue(preset(name));
  assert.deepEqual([issue.file, issue.field], [FILE, "executor.template"]);
  assert.equal(issue.message, `template ${JSON.stringify(path.join(DIR, name))} is empty`);
});

test("an unknown placeholder is reported in the template, at its line", async () => {
  const name = template("unknown.md", "# Design\n\nCard: {{card}}\nTitle: {{ title }}\n");
  const issue = await oneIssue(preset(name));
  assert.equal(issue.file, path.join(DIR, name));
  assert.equal(issue.line, 4);
  assert.equal(issue.stage, "Design");
  assert.equal(issue.field, "executor.template");
  assert.equal(
    issue.message,
    "unknown placeholder {{title}} (allowed: card, deliverables, deliverables.<kind> for a declared kind (specification, brief), stage_intent, notes, workspace, commit_identity)",
  );
});

test("a deliverables placeholder for an undeclared kind", async () => {
  const name = template("kind.md", "{{deliverables.specification}}\n{{deliverables.nope}}\n");
  const issue = await oneIssue(preset(name));
  assert.equal(issue.line, 2);
  assert.ok(issue.message.startsWith("unknown placeholder {{deliverables.nope}} (allowed: "), issue.message);
});

test("{{ stage_intent }} with spaces inside, and no stage_intent on the executor", async () => {
  const name = template("intent.md", "{{card}}\n{{ stage_intent }}\n");
  const issue = await oneIssue(preset(name, null));
  assert.deepEqual([issue.file, issue.stage, issue.field], [FILE, "Design", "executor.stage_intent"]);
  assert.equal(issue.message, "template uses {{stage_intent}} but executor.stage_intent is not set");
});

test("control: a template using every allowed placeholder loads, with its text and placeholders", async () => {
  const text =
    "{{card}}\n{{ deliverables }}\n{{deliverables.specification}} {{deliverables.brief}}\n{{stage_intent}}\n{{notes}}\n{{workspace}}\n{{commit_identity}}\n{{card}}\n";
  const name = template("every.md", text);
  const { preset: loaded } = await load(preset(name));
  const work = loaded.stages[1].work;
  assert.ok(work.kind === "single" && work.executor.type === "roster");
  assert.deepEqual(work.executor.template, {
    path: path.join(DIR, name),
    text,
    placeholders: ["card", "deliverables", "deliverables.specification", "deliverables.brief", "stage_intent", "notes", "workspace", "commit_identity"],
  });
  assert.equal(work.executor.stageIntent, "Cut a slice.");
});
