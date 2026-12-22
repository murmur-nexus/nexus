// A stage bound by `roster: { path }` (b0563b32): it takes any workspace provider, a
// roster.yaml that cannot be run is one issue naming the file and the member, and
// `executor.model`, `effort` and `thinking` point at roster.yaml's own member keys.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { stringify } from "yaml";

import { loadPreset, loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, "fixtures", "transit", "presets", "multi-member-workspace", "preset.yaml");

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-roster-")));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");
fs.writeFileSync(path.join(DIR, "brief.md"), "{{card}}\n");
fs.mkdirSync(path.join(DIR, "capsules", "build"), { recursive: true });
fs.writeFileSync(path.join(DIR, "capsules", "build", "murmur.yaml"), "name: local/build\nversion: 0.1.0\ninference:\n  model: sonnet\n");
fs.mkdirSync(path.join(DIR, "capsules", "empty"), { recursive: true });

let n = 0;
/** A roster folder holding `text` as roster.yaml; returns its path relative to the preset. */
function rosterDir(text: string): { rel: string; file: string } {
  const rel = `rosters/r${++n}`;
  fs.mkdirSync(path.join(DIR, rel), { recursive: true });
  const file = path.join(DIR, rel, "roster.yaml");
  fs.writeFileSync(file, text);
  return { rel, file };
}

function presetText(executor: Record<string, unknown>, top: Record<string, unknown> = { workspace_provider: { type: "none" } }): string {
  return stringify({
    version: 2,
    name: "Roster",
    ...top,
    stages: [
      { name: "Backlog", executor: null, advance_on: "manual" },
      { name: "Team", executor, advance_on: "executor_success" },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
}

const team = (rel: string, extra: Record<string, unknown> = {}) => ({ type: "roster", roster: { path: rel }, template: "brief.md", ...extra });

async function issuesOf(text: string): Promise<PresetIssue[]> {
  try {
    await loadPresetText(text, { file: FILE, baseDir: DIR });
  } catch (err) {
    if (err instanceof PresetLoadError) return [...err.issues];
    throw err;
  }
  assert.fail("the preset loaded");
}

const SOURCE_LEAD = "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/build\n    entry: true\n";

test("S4: multi-member-workspace, a roster on a git-worktree board, loads, and its comment says so", async () => {
  const { preset, warnings } = await loadPreset(FIXTURE);
  assert.deepEqual(warnings, []);
  const panel = preset.stages.find((s) => s.name === "Panel")!;
  assert.equal(panel.effectiveWorkspaceProvider.type, "git-worktree");
  assert.ok(panel.work.kind === "single" && panel.work.executor.type === "roster" && panel.work.executor.roster.kind === "roster");
  const comment = fs.readFileSync(FIXTURE, "utf8").split("\n")[0];
  assert.match(comment, /^# Loads with no problem/);
});

test("a roster with a source: member takes a tmpdir, a git-worktree or a git-clone workspace", async () => {
  const { rel } = rosterDir(SOURCE_LEAD);
  for (const provider of [{ type: "tmpdir" }, { type: "git-worktree" }, { type: "git-clone", config: { repo: ".", start_point: "main" } }]) {
    const { preset } = await loadPresetText(presetText(team(rel), { workspace_provider: provider }), { file: FILE, baseDir: DIR });
    const stage = preset.stages[1];
    assert.equal(stage.effectiveWorkspaceProvider.type, provider.type);
    assert.ok(stage.work.kind === "single" && stage.work.executor.type === "roster");
    assert.deepEqual(stage.work.executor.roster, { kind: "roster", dir: path.join(DIR, rel), file: path.join(DIR, rel, "roster.yaml") });
  }
});

const member = (name: string, body: string) => `  - name: ${name}\n${body}`;
const MALFORMED: [what: string, text: string, member: string | null, why: RegExp][] = [
  ["no entry: true", `members:\n${member("lead", "    source: ../../capsules/build\n")}`, null, /no member is marked entry: true/],
  [
    "two entries",
    `members:\n${member("lead", "    source: ../../capsules/build\n    entry: true\n")}${member("peer", "    capsule: local/p\n    version: 0.1.0\n    entry: true\n")}`,
    null,
    /members lead, peer are each marked entry: true/,
  ],
  ["both source and capsule", `members:\n${member("lead", "    source: ../../capsules/build\n    capsule: local/a\n    version: 0.1.0\n    entry: true\n")}`, "lead", /both source and capsule/],
  ["a source folder with no murmur.yaml", `members:\n${member("lead", "    source: ../../capsules/empty\n    entry: true\n")}`, "lead", /source "\.\.\/\.\.\/capsules\/empty" holds no murmur\.yaml/],
  ["a member model that is not a model id", `members:\n${member("lead", '    source: ../../capsules/build\n    entry: true\n    model: "two words"\n')}`, "lead", /model "two words" is not a model id/],
];

for (const [what, text, who, why] of MALFORMED) {
  test(`S15: a roster with ${what} is one issue at executor.roster.path naming the file${who === null ? "" : " and the member"}`, async () => {
    const { rel, file } = rosterDir(`roster_version: 1\n${text}`);
    const issues = await issuesOf(presetText(team(rel)));
    assert.equal(issues.length, 1, JSON.stringify(issues));
    const [issue] = issues;
    assert.equal(issue.stage, "Team");
    assert.equal(issue.field, "executor.roster.path");
    assert.ok(issue.message.startsWith(`${file}: ${who === null ? "" : `member ${who}: `}`), issue.message);
    assert.match(issue.message, why);
  });
}

test("S15: executor.model, effort and thinking on a { path } executor are removed, and point at the member's keys in roster.yaml", async () => {
  const { rel } = rosterDir(SOURCE_LEAD);
  const issues = await issuesOf(presetText(team(rel, { model: "haiku", effort: "low", thinking: "enabled" })));
  const message = (key: string) =>
    `executor.${key} is removed (ADR 0022): the capsule's manifest holds the default (inference.${key}), and a member overrides it in roster.yaml (members[].${key})`;
  assert.deepEqual(
    issues.map((i) => [i.stage, i.field, i.message]),
    ["model", "effort", "thinking"].map((key) => ["Team", `executor.${key}`, message(key)]),
  );
});

test("S4: no source file holds the old refusal of a roster's workspace", () => {
  const src = path.join(HERE, "..", "src");
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && fs.readFileSync(full, "utf8").includes("which refuses --workdir")) found.push(full);
    }
  };
  walk(src);
  assert.deepEqual(found, []);
});
