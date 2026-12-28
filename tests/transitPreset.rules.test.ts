// Every other structural rule of a version 2 preset, the messages that turn a version 1
// preset into a version 2 one, YAML problems, the roster reference and the forms the roster change removed, and how problems are
// reported: collected, placed, sorted, and with the user's text escaped.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  DEFAULT_SCRIPT_CONCURRENCY,
  FIELD_TYPES,
  formatIssue,
  isScriptStage,
  loadPreset,
  loadPresetText,
  PresetLoadError,
  REPORT_OUTCOMES,
  type FieldType,
  type PresetIssue,
  type ReportOutcome,
} from "../src/transit/preset/index.js";
import { cappedExits } from "../src/transit/run/rounds.js";

const DIR = realpathSync(mkdtempSync(path.join(tmpdir(), "nexus-preset-rules-")));
after(() => rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");
mkdirSync(path.join(DIR, "capsule"));
writeFileSync(path.join(DIR, "capsule", "murmur.yaml"), "name: local/fixture\nversion: 0.1.0\n");
mkdirSync(path.join(DIR, "rosters", "design"), { recursive: true });
writeFileSync(
  path.join(DIR, "rosters", "design", "roster.yaml"),
  "roster_version: 1\nmembers:\n  - name: fixture\n    source: ../../capsule\n    entry: true\n",
);
writeFileSync(path.join(DIR, "brief.md"), "{{card}}\n{{stage_intent}}\n");
mkdirSync(path.join(DIR, "empty-roster"));
mkdirSync(path.join(DIR, "panel"));
writeFileSync(path.join(DIR, "panel", "members.yaml"), "roster_version: 1\nmembers: []\n");


const BASE =
  'version: 2\nname: "Rules"\ndeliverable_kinds:\n  - { name: specification }\nstages:\n' +
  "  - name: Backlog\n    executor: null\n    advance_on: manual\n" +
  "  - name: Design\n    executor:\n      type: roster\n      roster: { path: rosters/design }\n" +
  '      template: brief.md\n      stage_intent: "Cut a slice."\n    advance_on: executor_success\n    produces: [specification]\n' +
  '  - name: Ship\n    executor:\n      type: script\n      apply: "echo apply"\n      reverse: "echo reverse"\n' +
  "    advance_on: executor_success\n    requires: [specification]\n" +
  "  - name: Done\n    executor: null\n    advance_on: manual\n";

/** BASE with each `[from, to]` replaced once. */
function edit(...changes: [string, string][]): string {
  let text = BASE;
  for (const [from, to] of changes) {
    assert.ok(text.includes(from), `BASE holds ${JSON.stringify(from)}`);
    text = text.replace(from, to);
  }
  return text;
}
/** BASE with `lines` added to stage `stage`, right under its name. */
function onStage(stage: string, lines: string): string {
  return edit([`  - name: ${stage}\n`, `  - name: ${stage}\n${lines}`]);
}
/** BASE with `lines` added at the top level. */
function onTop(lines: string): string {
  return edit(['name: "Rules"\n', `name: "Rules"\n${lines}`]);
}

function load(text: string) {
  return loadPresetText(text, { file: FILE, baseDir: DIR });
}

async function allIssues(text: string): Promise<readonly PresetIssue[]> {
  try {
    await load(text);
  } catch (error) {
    assert.ok(error instanceof PresetLoadError, String(error));
    return error.issues;
  }
  assert.fail("the preset loaded");
}

type Expect = { stage?: string; track?: string; field: string; message?: string; includes?: string };

/** Exactly one issue, matching `want`. */
async function only(text: string, want: Expect): Promise<PresetIssue> {
  const all = await allIssues(text);
  assert.equal(all.length, 1, all.map(formatIssue).join("\n"));
  return check(all[0], want);
}

/** One of the issues matches `want`. */
async function some(text: string, want: Expect): Promise<PresetIssue> {
  const all = await allIssues(text);
  const found = all.find((i) => i.field === want.field && i.stage === want.stage && i.track === want.track);
  assert.ok(found, `an issue on ${JSON.stringify(want)} among:\n${all.map(formatIssue).join("\n")}`);
  return check(found, want);
}

function check(issue: PresetIssue, want: Expect): PresetIssue {
  assert.equal(issue.field, want.field, formatIssue(issue));
  assert.equal(issue.stage, want.stage, formatIssue(issue));
  assert.equal(issue.track, want.track, formatIssue(issue));
  if (want.message !== undefined) assert.equal(issue.message, want.message);
  if (want.includes !== undefined) assert.ok(issue.message.includes(want.includes), `${want.includes} in: ${issue.message}`);
  return issue;
}

test("control: BASE loads, with defaults filled in", async () => {
  const { preset } = await load(BASE);
  assert.equal(preset.file, FILE);
  assert.equal(preset.baseDir, DIR);
  assert.equal(preset.description, null);
  assert.equal(preset.workspaceProvider, null);
  assert.deepEqual(preset.domainEvents, { needsHuman: [] });
  const design = preset.stages[1];
  assert.deepEqual(design.effectiveWorkspaceProvider, { type: "none", budget: null, config: {} });
  assert.equal(design.newCardPosition, "bottom");
  assert.equal(design.requireReport, false);
  assert.deepEqual(design.onOutcome, {});
  const ship = preset.stages[2].work;
  assert.deepEqual(ship, { kind: "single", executor: { type: "script", apply: "echo apply", reverse: "echo reverse", timeoutSecs: null } });
});

test("FIELD_TYPES and REPORT_OUTCOMES cover their unions", () => {
  type MissingField = Exclude<FieldType, (typeof FIELD_TYPES)[number]>;
  type MissingOutcome = Exclude<ReportOutcome, (typeof REPORT_OUTCOMES)[number]>;
  const fieldsCovered: [MissingField] extends [never] ? true : false = true;
  const outcomesCovered: [MissingOutcome] extends [never] ? true : false = true;
  assert.ok(fieldsCovered && outcomesCovered);
  assert.deepEqual([...FIELD_TYPES].sort(), ["date", "file", "number", "select", "text", "url"]);
  assert.deepEqual([...REPORT_OUTCOMES].sort(), ["blocked", "failed", "rejected", "success"]);
});

// ── Version 1 and its renamed keys ──────────────────────────────────────────

test("version 1 is refused, alone, with how to rewrite it", async () => {
  const v1 = "version: 1\nname: Old\ncolumns:\n  - name: Backlog\n    pass_mode: false\n";
  await only(v1, {
    field: "version",
    message:
      "version 1 presets are not read. Rewrite as version 2: rename columns to stages; executor type capsule with manifest " +
      "becomes type roster with roster: { path: <roster folder> }, whose roster.yaml has one member with source: <the " +
      "manifest's folder, relative to the roster folder> and entry: true; type formation with blueprint becomes type roster " +
      "with roster: { path: … }; pass_mode: true becomes advance_on: executor_success and pass_mode: false becomes advance_on: manual",
  });
});

test("version missing, or not 2", async () => {
  await only(edit(["version: 2\n", ""]), { field: "version", message: "version is missing; write version: 2" });
  await only(edit(["version: 2\n", "version: 3\n"]), { field: "version", message: "version must be 2; got 3" });
  await only(edit(["version: 2\n", 'version: "2"\n']), { field: "version", message: 'version must be 2; got "2"' });
  await load(edit(["version: 2\n", "version: 2.0\n"]));
});

test("columns, pass_mode, blueprint and executor type capsule in a version 2 file", async () => {
  await some(onTop("columns: []\n"), { field: "columns", message: "columns was renamed stages in version 2" });
  await only(onStage("Done", "    pass_mode: true\n"), {
    stage: "Done",
    field: "pass_mode",
    message: "pass_mode is not accepted in version 2; use advance_on: executor_success | external_confirmation | manual",
  });
  await some(edit(["      roster: { path: rosters/design }\n", "      blueprint: formations/x\n"]), {
    stage: "Design",
    field: "executor.blueprint",
    message: "use roster: { path: … }",
  });
  await only(edit(["      type: roster\n", "      type: capsule\n"]), {
    stage: "Design",
    field: "executor.type",
    message: "executor types capsule and formation were collapsed into roster; use type: roster with roster: { path: <roster folder> }",
  });
  await only(edit(["      type: roster\n", "      type: formation\n"]), { stage: "Design", field: "executor.type", includes: "were collapsed into roster" });
});

// ── Top level ───────────────────────────────────────────────────────────────

test("top level: unknown keys, name, description, mode, stages", async () => {
  await only(onTop("colour: blue\n"), {
    field: "colour",
    message:
      'unknown key "colour" (allowed: version, name, description, mode, workspace_provider, max_concurrent_capsules, capacity, card_fields, deliverable_kinds, uncommitted_deliverables, effect, domain_events, notify, operator, touch_lock, on_dropped_dependency, queue_order, parent_reset, min_nexus_version, mur_version, commit_identity, board_files, start_command, host_check, stages)',
  });
  await only(edit(['name: "Rules"\n', ""]), { field: "name", includes: "needs a name" });
  await only(edit(['name: "Rules"\n', 'name: "  "\n']), { field: "name", includes: "needs a name" });
  await only(onTop("description: 3\n"), { field: "description", message: "must be a string; got 3" });
  await only(onTop("mode: kanban\n"), { field: "mode", message: 'mode must be transit; got "kanban"' });
  await load(onTop("mode: transit\ndescription: A board.\n"));
  const noStages = BASE.slice(0, BASE.indexOf("stages:\n"));
  await only(noStages, { field: "stages", includes: "a non-empty list" });
  await only(`${noStages}stages: []\n`, { field: "stages", includes: "a non-empty list" });
});

test("workspace_provider: types, dolt-branch, budget, config, and null on a stage inherits", async () => {
  await only(onTop("workspace_provider: { type: dolt-branch }\n"), {
    field: "workspace_provider.type",
    message: "dolt-branch has no supplier in Transit 4a",
  });
  await only(onTop("workspace_provider: { type: s3 }\n"), {
    field: "workspace_provider.type",
    message: 'must be one of git-worktree, git-clone, tmpdir, object-prefix, none; got "s3"',
  });
  await only(onTop("workspace_provider: { budget: 2 }\n"), { field: "workspace_provider.type", includes: "needs type" });
  await only(onTop("workspace_provider: { type: tmpdir, budget: 0 }\n"), {
    field: "workspace_provider.budget",
    message: "must be a positive integer or null; got 0",
  });
  await only(onTop("workspace_provider: { type: tmpdir, config: [a] }\n"), { field: "workspace_provider.config", includes: "a mapping" });
  await only(onTop("workspace_provider: { type: tmpdir, size: 3 }\n"), { field: "workspace_provider.size", includes: 'unknown key "size"' });
  const { preset } = await load(
    edit(['name: "Rules"\n', 'name: "Rules"\nworkspace_provider: { type: tmpdir, budget: 3, config: { root: /x } }\n'], [
      "    advance_on: executor_success\n    produces",
      "    workspace_provider: null\n    advance_on: executor_success\n    produces",
    ]),
  );
  assert.equal(preset.stages[1].workspaceProvider, null);
  assert.deepEqual(preset.stages[1].effectiveWorkspaceProvider, { type: "tmpdir", budget: 3, config: { root: "/x" } });
});

test("workspace_provider: git-clone loads, its config read by the provider, not the validator", async () => {
  const { preset } = await load(onTop("workspace_provider: { type: git-clone, config: { depth: 1 } }\n"));
  assert.equal(preset.stages[1].effectiveWorkspaceProvider.type, "git-clone");
  assert.deepEqual(preset.stages[1].effectiveWorkspaceProvider, { type: "git-clone", budget: null, config: { depth: 1 } });
});

test("max_concurrent_capsules is a positive integer or null; 1.0 reads as 1", async () => {
  await only(onTop("max_concurrent_capsules: 0\n"), { field: "max_concurrent_capsules", includes: "positive integer" });
  await only(onTop("max_concurrent_capsules: 1.5\n"), { field: "max_concurrent_capsules", includes: "got 1.5" });
  assert.equal((await load(onTop("max_concurrent_capsules: 4.0\n"))).preset.maxConcurrentCapsules, 4);
  assert.equal((await load(onTop("max_concurrent_capsules: null\n"))).preset.maxConcurrentCapsules, null);
});

test("card_fields", async () => {
  const fields = (body: string) => onTop(`card_fields:\n${body}`);
  await only(fields("  - { name: Source, type: text }\n"), { field: "card_fields[0].name", includes: "lowercase letters" });
  await only(fields("  - { name: status, type: text }\n"), {
    field: "card_fields[0].name",
    message: '"status" is a universal field every card has; pick another name',
  });
  await only(fields("  - { name: a, type: text }\n  - { name: a, type: url }\n"), {
    field: "card_fields[1].name",
    message: 'card field "a" is declared twice',
  });
  await only(fields("  - { name: a, type: integer }\n"), {
    field: "card_fields[0].type",
    message: 'must be one of text, url, file, number, date, select; got "integer"',
  });
  await only(fields("  - { name: a, type: select }\n"), { field: "card_fields[0].options", includes: "needs options" });
  await only(fields("  - { name: a, type: select, options: [] }\n"), { field: "card_fields[0].options", includes: "needs options" });
  await only(fields("  - { name: a, type: select, options: [x, x] }\n"), { field: "card_fields[0].options", message: 'option "x" is listed twice' });
  await only(fields("  - { name: a, type: text, options: [x] }\n"), { field: "card_fields[0].options", message: "options is only for type: select" });
  await only(fields("  - { name: a, type: text, label: 3 }\n"), { field: "card_fields[0].label", includes: "must be a string" });
  await only(fields("  - { name: a, type: text, required: true }\n"), { field: "card_fields[0].required", includes: "unknown key" });
  const { preset } = await load(fields('  - { name: due, type: date }\n  - { name: kind, type: select, options: [a, b], label: "Kind" }\n'));
  assert.deepEqual(preset.cardFields, [
    { name: "due", type: "date", options: null, label: null },
    { name: "kind", type: "select", options: ["a", "b"], label: "Kind" },
  ]);
});

test("deliverable_kinds and domain_events", async () => {
  await some(edit(["  - { name: specification }\n", "  - { name: Spec }\n"]), {
    field: "deliverable_kinds[0].name",
    includes: "lowercase letters, digits and -",
  });
  await only(edit(["  - { name: specification }\n", "  - { name: specification }\n  - { name: specification }\n"]), {
    field: "deliverable_kinds[1].name",
    message: 'deliverable kind "specification" is declared twice',
  });
  await only(onTop("domain_events:\n  needs_human: [CI_failed]\n"), { field: "domain_events.needs_human[0]", includes: "an event name" });
  await only(onTop("domain_events:\n  raise: [x]\n"), { field: "domain_events.raise", includes: 'unknown key "raise" (allowed: needs_human)' });
  const { preset } = await load(onTop("domain_events:\n  needs_human: [ci-failed, deploy-failed]\n"));
  assert.deepEqual(preset.domainEvents.needsHuman, ["ci-failed", "deploy-failed"]);
});

test("S13: notify: a command, and the states it watches", async () => {
  assert.equal((await load(BASE)).preset.notify, null);
  assert.deepEqual((await load(onTop('notify: { command: "x" }\n'))).preset.notify, { command: "x", on: ["needs_human"] });
  assert.deepEqual((await load(onTop('notify:\n  command: "x"\n  on: [done, waiting]\n'))).preset.notify, { command: "x", on: ["done", "waiting"] });

  const mapping = await only(onTop('notify: "notify-send hi"\n'), { field: "notify", message: 'must be a mapping { command, on? }; got "notify-send hi"' });
  assert.equal(mapping.line, 3);
  const missing = await only(onTop("notify:\n  on: [done]\n"), { field: "notify.command", message: "notify needs a command: a shell line run on the host" });
  assert.ok(missing.line !== undefined);
  const blank = await only(onTop('notify:\n  command: "  "\n'), { field: "notify.command", message: "notify needs a command: a shell line run on the host" });
  assert.equal(blank.line, 4);
  const empty = await only(onTop("notify:\n  command: x\n  on: []\n"), {
    field: "notify.on",
    message: "on lists at least one of needs_human, waiting, done; leave it out for needs_human",
  });
  assert.equal(empty.line, 5);
  const unknown = await only(onTop("notify:\n  command: x\n  on: [stalled]\n"), {
    field: "notify.on[0]",
    message: '"stalled" is not a state notify watches (allowed: needs_human, waiting, done)',
  });
  assert.equal(unknown.line, 5);
  const twice = await only(onTop("notify:\n  command: x\n  on:\n    - done\n    - done\n"), { field: "notify.on[1]", message: '"done" is listed twice' });
  assert.equal(twice.line, 7);
  const key = await only(onTop("notify:\n  command: x\n  when: y\n"), { field: "notify.when", message: 'unknown key "when" (allowed: command, on)' });
  assert.equal(key.line, 5);
});

// ── Stage names ─────────────────────────────────────────────────────────────

test("stage names", async () => {
  const rename = (name: string) => edit(["  - name: Done\n", `  - name: ${name}\n`]);
  await only(rename("Do.ne"), { stage: "Do.ne", field: "name", includes: 'holds "."' });
  await only(rename("Do@ne"), { stage: "Do@ne", field: "name", includes: 'holds "@"' });
  await only(rename('" Done"'), { stage: " Done", field: "name", includes: "starts or ends with whitespace" });
  await only(rename('"42"'), { stage: "42", field: "name", includes: "all digits" });
  await only(rename("D".repeat(65)), { stage: "D".repeat(65), field: "name", includes: "longer than 64" });
  await only(rename('""'), { stage: "stages[3]", field: "name", message: "a stage needs a name: a non-empty string" });
  const dup = await only(rename("design"), { stage: "design", field: "name" });
  assert.equal(dup.message, 'stage name "design" collides with "Design" (stage names are compared ignoring case) on line 9');
  assert.equal(dup.line, BASE.split("\n").indexOf("  - name: Done") + 1);
  await only(rename("Design"), { stage: "Design", field: "name", message: 'stage name "Design" is already used on line 9' });
});

// ── Stage settings ──────────────────────────────────────────────────────────

test("unknown stage keys list the allowed keys", async () => {
  const issue = await only(onStage("Done", "    colour: red\n"), { stage: "Done", field: "colour" });
  assert.ok(issue.message.startsWith('unknown key "colour" (allowed: name, executor, tracks, mode, default_track, join, '), issue.message);
});

test("advance_on, confirmed_by and confirmation_timeout", async () => {
  await only(edit(["    advance_on: manual\n  - name: Design", "    advance_on: soon\n  - name: Design"]), {
    stage: "Backlog",
    field: "advance_on",
    message: 'must be one of executor_success, external_confirmation, manual; got "soon"',
  });
  await only(edit(["    advance_on: manual\n  - name: Design", "\n  - name: Design"]), {
    stage: "Backlog",
    field: "advance_on",
    message: "advance_on is required: executor_success, external_confirmation, manual",
  });
  const external = (extra: string) =>
    edit(["    advance_on: executor_success\n    requires", `    advance_on: external_confirmation\n${extra}    requires`]);
  await only(external(""), { stage: "Ship", field: "confirmed_by", includes: "needs confirmed_by" });
  await only(external("    confirmed_by: PR_merged\n"), { stage: "Ship", field: "confirmed_by", includes: "needs confirmed_by" });
  await only(external("    confirmed_by: pr-merged\n    confirmation_timeout: 7w\n"), {
    stage: "Ship",
    field: "confirmation_timeout",
    includes: "positive duration",
  });
  await only(external("    confirmed_by: pr-merged\n    confirmation_timeout: 0d\n"), { stage: "Ship", field: "confirmation_timeout", includes: "got \"0d\"" });
  const { preset } = await load(external("    confirmed_by: pr-merged\n    confirmation_timeout: 12h\n"));
  assert.deepEqual([preset.stages[2].confirmedBy, preset.stages[2].confirmationTimeoutSecs], ["pr-merged", 43200]);
  await only(onStage("Ship", "    confirmed_by: pr-merged\n"), {
    stage: "Ship",
    field: "confirmed_by",
    message: "confirmed_by is only for advance_on: external_confirmation",
  });
  await only(onStage("Ship", "    confirmation_timeout: 1d\n"), {
    stage: "Ship",
    field: "confirmation_timeout",
    message: "confirmation_timeout is only for advance_on: external_confirmation",
  });
});

test("confirm_check: only on an external_confirmation stage; command required; every and timeout_secs default to 5m and 60", async () => {
  const external = (extra: string) =>
    edit(["    advance_on: executor_success\n    requires", `    advance_on: external_confirmation\n    confirmed_by: pr-merged\n${extra}    requires`]);
  const ship = async (extra: string) => (await load(external(extra))).preset.stages[2].confirmCheck;
  assert.equal(await ship(""), null);
  assert.equal(await ship("    confirm_check: null\n"), null);
  assert.deepEqual(await ship("    confirm_check: { command: x }\n"), { command: "x", everySecs: 300, timeoutSecs: 60, onFailure: null });
  assert.deepEqual(await ship("    confirm_check: { command: x, every: 30s, timeout_secs: 10 }\n"), { command: "x", everySecs: 30, timeoutSecs: 10, onFailure: null });
  assert.deepEqual(await ship("    confirm_check:\n      command: |\n        gh pr list\n        exit 1\n"), {
    command: "gh pr list\nexit 1\n",
    everySecs: 300,
    timeoutSecs: 60,
    onFailure: null,
  });
  assert.equal((await load(BASE)).preset.stages[1].confirmCheck, null, "an executor_success stage has none");

  await only(onStage("Ship", "    confirm_check: { command: x }\n"), {
    stage: "Ship",
    field: "confirm_check",
    message: "confirm_check is only for advance_on: external_confirmation",
  });
  await only(external("    confirm_check: { every: 5m }\n"), {
    stage: "Ship",
    field: "confirm_check.command",
    message: "confirm_check needs command: <shell line>",
  });
  await only(external('    confirm_check: { command: "  \\n " }\n'), {
    stage: "Ship",
    field: "confirm_check.command",
    message: "confirm_check needs command: <shell line>",
  });
  await only(external("    confirm_check: { command: x, every: 0m }\n"), {
    stage: "Ship",
    field: "confirm_check.every",
    message: 'must be a positive duration such as 30m, 12h or 7d (units s, m, h, d), or null; got "0m"',
  });
  await only(external("    confirm_check: { command: x, timeout_secs: 0 }\n"), {
    stage: "Ship",
    field: "confirm_check.timeout_secs",
    message: "must be a positive integer or null; got 0",
  });
  await only(external("    confirm_check: { command: x, interval: 5m }\n"), {
    stage: "Ship",
    field: "confirm_check.interval",
    message: 'unknown key "interval" (allowed: command, every, timeout_secs, on_failure)',
  });
  await only(external("    confirm_check: gh pr list\n"), { stage: "Ship", field: "confirm_check", includes: "must be a mapping" });

  // A track takes no confirm_check: it is the stage's.
  const tracked = (extra: string) =>
    edit([
      '  - name: Ship\n    executor:\n      type: script\n      apply: "echo apply"\n      reverse: "echo reverse"\n    advance_on: executor_success\n',
      "  - name: Ship\n    mode: branch\n    default_track: a\n    tracks:\n" +
        `      - name: a\n        executor: { type: script, apply: x, reverse: y }\n${extra}` +
        "      - name: b\n        executor: { type: script, apply: x, reverse: y }\n" +
        "    advance_on: external_confirmation\n    confirmed_by: pr-merged\n",
    ]);
  await load(tracked(""));
  await only(tracked("        confirm_check: { command: x }\n"), { stage: "Ship", track: "a", field: "confirm_check", includes: 'unknown key "confirm_check"' });
});

test("counts, booleans and new_card_position", async () => {
  await only(onStage("Design", "    concurrency: -1\n"), { stage: "Design", field: "concurrency", includes: "positive integer" });
  await only(onStage("Design", '    stage_slots: "2"\n'), { stage: "Design", field: "stage_slots", includes: 'got "2"' });
  await only(onStage("Design", "    deps_must_reach_terminal: yes\n"), {
    stage: "Design",
    field: "deps_must_reach_terminal",
    message: 'must be true or false; got "yes"',
  });
  await only(onStage("Done", "    new_card_position: middle\n"), { stage: "Done", field: "new_card_position", includes: "top, bottom" });
  const { preset } = await load(onStage("Design", "    epic_slots: 1.0\n    concurrency: 2\n    stage_slots: null\n    reverse_unattended: true\n"));
  const design = preset.stages[1];
  assert.deepEqual([design.epicSlots, design.concurrency, design.stageSlots, design.reverseUnattended], [1, 2, null, true]);
});

test("max_visits: a positive integer or null, on any stage, executor: null included", async () => {
  const { preset } = await load(onStage("Design", "    max_visits: 3\n"));
  assert.deepEqual(preset.stages.map((s) => s.maxVisits), [null, 3, null, null]);
  assert.equal((await load(onStage("Design", "    max_visits: null\n"))).preset.stages[1].maxVisits, null);
  assert.equal((await load(onStage("Done", "    max_visits: 1\n"))).preset.stages[3].maxVisits, 1);
  for (const bad of ["0", "-1", "1.5", '"3"']) {
    await only(onStage("Design", `    max_visits: ${bad}\n`), {
      stage: "Design",
      field: "max_visits",
      includes: "max_visits takes a positive integer, the most times a card may enter this stage, or null; got",
    });
  }
});

test("requires, produces, post_conditions and preflight", async () => {
  await only(onStage("Done", "    requires: [artifact]\n"), {
    stage: "Done",
    field: "requires[0]",
    message: '"artifact" is not a declared deliverable kind (deliverable_kinds: specification)',
  });
  await only(edit(["    produces: [specification]\n", ""]), {
    stage: "Ship",
    field: "requires[0]",
    message: 'requires "specification" but no earlier stage produces it',
  });
  await only(onStage("Ship", "    post_conditions:\n      - { deliverable_kind: specification }\n"), {
    stage: "Ship",
    field: "post_conditions[0].deliverable_kind",
    message: 'post-condition on kind "specification", which this stage does not list in produces',
  });
  await only(onStage("Design", "    post_conditions:\n      - { deliverable_kind: specification, min_words: 3 }\n"), {
    stage: "Design",
    field: "post_conditions[0].min_words",
    includes: "unknown key",
  });
  await only(onStage("Design", "    preflight: [network, dns]\n"), {
    stage: "Design",
    field: "preflight[1]",
    message: 'unknown probe "dns" (probes: network, credentials, registry)',
  });
  const { preset } = await load(onStage("Design", "    post_conditions:\n      - { deliverable_kind: specification, non_empty: true, sections: [Scope] }\n"));
  assert.deepEqual(preset.stages[1].postConditions, [{ deliverableKind: "specification", nonEmpty: true, sections: ["Scope"] }]);
});

test("post_conditions[].unless: the three keys, each problem at its own key, and the parsed value", async () => {
  /** BASE whose Design also produces `plan`, with one post-condition carrying `unless`. */
  const withUnless = (unless: string, kind = "specification") =>
    edit(
      ["  - { name: specification }\n", "  - { name: specification }\n  - { name: plan }\n"],
      ["    produces: [specification]\n", `    produces: [specification, plan]\n    post_conditions:\n      - { deliverable_kind: ${kind}, unless: ${unless} }\n`],
    );
  const at = (key: string, message: string) => ({ stage: "Design", field: `post_conditions[0].unless${key}`, message });
  const good = { deliverable_kind: "plan", line: "Split: yes", needs_files: ".transit/split/*.md" };
  /** `good` with `change`, a key given undefined left out, as YAML flow. */
  const entry = (change: Record<string, unknown>) => withUnless(JSON.stringify({ ...good, ...change }));

  const { preset } = await load(entry({}));
  assert.deepEqual(preset.stages[1].postConditions, [
    { deliverableKind: "specification", nonEmpty: false, sections: [], unless: { deliverableKind: "plan", line: "Split: yes", needsFiles: ".transit/split/*.md" } },
  ]);
  const none = await load(withUnless("null"));
  assert.deepEqual(none.preset.stages[1].postConditions, [{ deliverableKind: "specification", nonEmpty: false, sections: [] }], "null is no unless");

  await only(withUnless("[plan]"), at("", "unless is a mapping { deliverable_kind, line, needs_files }; got a list"));
  await only(withUnless("plan"), at("", 'unless is a mapping { deliverable_kind, line, needs_files }; got "plan"'));
  await only(entry({ sections: ["Scope"] }), at(".sections", 'unknown key "sections" (allowed: deliverable_kind, line, needs_files)'));

  await only(entry({ deliverable_kind: undefined }), at(".deliverable_kind", "unless needs deliverable_kind; got nothing"));
  await only(entry({ deliverable_kind: 3 }), at(".deliverable_kind", "unless needs deliverable_kind; got 3"));
  await only(entry({ deliverable_kind: "contract" }), at(".deliverable_kind", 'unless on kind "contract", which this stage does not list in produces'));
  await only(entry({ deliverable_kind: "specification" }), at(".deliverable_kind", 'unless names another kind than the post-condition\'s own "specification"'));

  const LINE = "unless needs line, the text one line starts with, with no space around it; got ";
  await only(entry({ line: undefined }), at(".line", `${LINE}nothing`));
  await only(entry({ line: true }), at(".line", `${LINE}true`));
  for (const line of ["", " Split: yes", "Split: yes ", "Split: yes\n", "Split:\nyes", "\tSplit"]) await only(entry({ line }), at(".line", LINE + JSON.stringify(line)));

  await only(entry({ needs_files: undefined }), at(".needs_files", "unless needs needs_files, a path in the card's workspace; got nothing"));
  await only(entry({ needs_files: "" }), at(".needs_files", 'unless needs needs_files, a path in the card\'s workspace; got ""'));
  for (const files of ["/etc/x.md", "~/x.md", "~x", "a//x.md", "a/", "./x.md", "a/./x.md", "../x.md", "a/.."]) {
    await only(entry({ needs_files: files }), at(".needs_files", `needs_files is a path inside the card's workspace, relative to it; got ${JSON.stringify(files)}`));
  }
  for (const files of ["*/x.md", "a/b*/x.md", "**/x.md"]) {
    await only(entry({ needs_files: files }), at(".needs_files", `needs_files takes * in its last part only; got ${JSON.stringify(files)}`));
  }

  const all = await allIssues(withUnless("{}"));
  assert.deepEqual(all.map((i) => i.field).sort(), ["deliverable_kind", "line", "needs_files"].map((k) => `post_conditions[0].unless.${k}`));
});

test("requires_fields: declared card_fields names, each once, on any stage", async () => {
  const FIELDS = "card_fields:\n  - { name: commit_type, type: select, options: [feat, fix] }\n  - { name: source_doc, type: file }\n";
  /** BASE with FIELDS declared and `lines` on stage `stage`. */
  const withFields = (stage: string, lines: string) =>
    onStage(stage, lines).replace('name: "Rules"\n', `name: "Rules"\n${FIELDS}`);

  const { preset } = await load(withFields("Ship", "    requires_fields: [source_doc, commit_type]\n"));
  assert.deepEqual(preset.stages[2].requiresFields, ["source_doc", "commit_type"]);
  assert.deepEqual(preset.stages[1].requiresFields, [], "the default is []");
  const nothingRuns = await load(withFields("Done", "    requires_fields: [commit_type]\n"));
  assert.deepEqual(nothingRuns.preset.stages[3].requiresFields, ["commit_type"], "allowed where nothing runs");

  await only(withFields("Ship", "    requires_fields: [commit_type, ticket]\n"), {
    stage: "Ship",
    field: "requires_fields[1]",
    message: '"ticket" is not a declared card field (card_fields: commit_type, source_doc)',
  });
  await only(onStage("Ship", "    requires_fields: [ticket]\n"), {
    stage: "Ship",
    field: "requires_fields[0]",
    message: '"ticket" is not a declared card field (none are declared)',
  });
  await only(withFields("Ship", "    requires_fields: [title]\n"), {
    stage: "Ship",
    field: "requires_fields[0]",
    message: '"title" is a universal field every card has; requires_fields names a card_fields entry',
  });
  await only(withFields("Ship", "    requires_fields: [commit_type, source_doc, commit_type]\n"), {
    stage: "Ship",
    field: "requires_fields[2]",
    message: 'field "commit_type" is listed twice',
  });
  await only(withFields("Ship", "    requires_fields: commit_type\n"), {
    stage: "Ship",
    field: "requires_fields",
    message: 'must be a list; got "commit_type"',
  });
});

test("a stage where nothing runs advances by hand and refuses what needs a run", async () => {
  await only(edit(["    advance_on: manual\n  - name: Design", "    advance_on: executor_success\n  - name: Design"]), {
    stage: "Backlog",
    field: "advance_on",
    message: "nothing runs in this stage, so it advances only by hand: advance_on: manual",
  });
  const refused: [string, string][] = [
    ["produces", "    produces: [specification]\n"],
    ["require_report", "    require_report: true\n"],
    ["on_outcome", "    on_outcome: { failed: { stall: true } }\n"],
    ["post_conditions", "    post_conditions: []\n"],
    ["preflight", "    preflight: [network]\n"],
    ["concurrency", "    concurrency: 1\n"],
    ["workspace_provider", "    workspace_provider: { type: tmpdir }\n"],
  ];
  for (const [field, line] of refused) {
    await some(onStage("Done", line), { stage: "Done", field, message: "nothing runs in this stage" });
  }
  await load(onStage("Done", "    requires: [specification]\n    stage_slots: 3\n    epic_slots: 1\n    deps_must_reach_terminal: true\n    new_card_position: top\n"));
});

const RELEASE_NEEDS_SCRIPTS =
  "release_workspace on a stage that runs something is only for a stage whose every executor is a script: " +
  "a capsule or team run provisions the card's workspace when it dispatches";
const RELEASE_NOTHING_TO_GIVE_BACK =
  "release_workspace on a stage that runs something gives back the card's workspaces under the preset's other providers, " +
  "and this stage works in every workspace provider the preset uses, so there is nothing to give back; " +
  "give it a workspace_provider of its own";

test("release_workspace: where nothing runs, or on a script stage with a provider of its own; a boolean, and not a track key", async () => {
  const { preset } = await load(onStage("Done", "    release_workspace: true\n"));
  assert.deepEqual(
    preset.stages.map((s) => [s.name, s.releaseWorkspace]),
    [["Backlog", false], ["Design", false], ["Ship", false], ["Done", true]],
  );
  await only(onStage("Design", "    release_workspace: true\n"), { stage: "Design", field: "release_workspace", message: RELEASE_NEEDS_SCRIPTS });
  // BASE has no workspace provider at all: a script stage has nothing to give back.
  await only(onStage("Ship", "    release_workspace: true\n"), { stage: "Ship", field: "release_workspace", message: RELEASE_NOTHING_TO_GIVE_BACK });
  const fork = (stageLines: string, trackLines = "") =>
    edit([
      "  - name: Done\n",
      "  - name: Fork\n    mode: branch\n    default_track: left\n    tracks:\n" +
        `      - name: left\n        executor: { type: script, apply: x, reverse: x }\n${trackLines}` +
        "      - name: right\n        executor: { type: script, apply: y, reverse: y }\n" +
        `    advance_on: executor_success\n${stageLines}  - name: Done\n`,
    ]);
  await load(fork(""));
  await only(fork("    release_workspace: true\n"), { stage: "Fork", field: "release_workspace", message: RELEASE_NOTHING_TO_GIVE_BACK });
  const onTrack = await only(fork("", "        release_workspace: true\n"), { stage: "Fork", track: "left", field: "release_workspace" });
  assert.ok(onTrack.message.startsWith('unknown key "release_workspace"'), onTrack.message);
  await only(onStage("Done", "    release_workspace: yes please\n"), {
    stage: "Done",
    field: "release_workspace",
    message: 'must be true, false, or { keep_branch: source }; got "yes please"',
  });
});

test("release_workspace: true, false, or { keep_branch: source }; keep_branch needs a git-clone provider", async () => {
  const GIT_CLONE = "workspace_provider: { type: git-clone }\n";
  const withClone = (text: string) => text.replace('name: "Rules"\n', `name: "Rules"\n${GIT_CLONE}`);
  const at = (stage: string, lines: string) => withClone(onStage(stage, lines));

  for (const [lines, release] of [["    release_workspace: true\n", true], ["    release_workspace: false\n", false], ["", false]] as const) {
    const { preset } = await load(at("Done", lines));
    assert.deepEqual([preset.stages[3].releaseWorkspace, preset.stages[3].keepBranch], [release, null], lines);
  }
  const { preset } = await load(at("Done", "    release_workspace: { keep_branch: source }\n"));
  assert.deepEqual(
    preset.stages.map((s) => [s.name, s.releaseWorkspace, s.keepBranch]),
    [["Backlog", false, null], ["Design", false, null], ["Ship", false, null], ["Done", true, "source"]],
  );
  // Block style reads the same.
  const block = await load(at("Done", "    release_workspace:\n      keep_branch: source\n"));
  assert.equal(block.preset.stages[3].keepBranch, "source");

  const KEEP = { stage: "Done", field: "release_workspace.keep_branch" };
  await only(at("Done", "    release_workspace: { keep_branch: origin }\n"), { ...KEEP, message: 'keep_branch must be source (the board\'s source checkout); got "origin"' });
  await only(at("Done", "    release_workspace: { keep_branch: true }\n"), { ...KEEP, message: "keep_branch must be source (the board's source checkout); got true" });
  await only(at("Done", "    release_workspace: { keep_branch: null }\n"), { ...KEEP, message: "keep_branch must be source (the board's source checkout); got null" });
  await only(at("Done", "    release_workspace: {}\n"), { ...KEEP, message: "keep_branch must be source (the board's source checkout); got undefined" });
  await only(at("Done", "    release_workspace: { keep_branch: source, push: yes }\n"), {
    stage: "Done",
    field: "release_workspace.push",
    message: 'unknown key "push"; the only key is keep_branch',
  });
  for (const [value, shown] of [["3", "3"], ["[source]", '["source"]'], ["source", '"source"']] as const) {
    await only(at("Done", `    release_workspace: ${value}\n`), {
      stage: "Done",
      field: "release_workspace",
      message: `must be true, false, or { keep_branch: source }; got ${shown}`,
    });
  }

  // The stage-with-work rule holds for the mapping form: Ship works in the board's git-clone, the only provider.
  await only(at("Ship", "    release_workspace: { keep_branch: source }\n"), { stage: "Ship", field: "release_workspace", message: RELEASE_NOTHING_TO_GIVE_BACK });
  await only(at("Design", "    release_workspace: { keep_branch: source }\n"), { stage: "Design", field: "release_workspace", message: RELEASE_NEEDS_SCRIPTS });

  // No git-clone provider anywhere: refused on each stage that sets it.
  const NO_CLONE =
    "keep_branch keeps a git-clone workspace's branch in its source checkout, and no stage or track of this preset uses a git-clone workspace provider";
  await only(onStage("Done", "    release_workspace: { keep_branch: source }\n"), { ...KEEP, message: NO_CLONE });
  await only(onTop("workspace_provider: { type: tmpdir }\n").replace("  - name: Done\n", "  - name: Done\n    release_workspace: { keep_branch: source }\n"), {
    ...KEEP,
    message: NO_CLONE,
  });
  const twice = await allIssues(
    edit(
      ["  - name: Backlog\n", "  - name: Backlog\n    release_workspace: { keep_branch: source }\n"],
      ["  - name: Done\n", "  - name: Done\n    release_workspace: { keep_branch: source }\n"],
    ),
  );
  assert.deepEqual(
    twice.map((i) => [i.stage, i.field, i.message]),
    [["Backlog", "release_workspace.keep_branch", NO_CLONE], ["Done", "release_workspace.keep_branch", NO_CLONE]],
  );
  // A git-clone provider on one stage alone (Ship's) is enough for Done.
  const onShip = edit(
    ["    advance_on: executor_success\n    requires", "    workspace_provider: { type: git-clone }\n    advance_on: executor_success\n    requires"],
    ["  - name: Done\n", "  - name: Done\n    release_workspace: { keep_branch: source }\n"],
  );
  assert.equal((await load(onShip)).preset.stages[3].keepBranch, "source");
  // …and so is one on a track.
  const onTrackClone = edit([
    "  - name: Done\n",
    "  - name: Fork\n    mode: branch\n    default_track: left\n    tracks:\n" +
      "      - name: left\n        executor: { type: script, apply: x, reverse: x }\n        workspace_provider: { type: git-clone }\n" +
      "      - name: right\n        executor: { type: script, apply: y, reverse: y }\n" +
      "    advance_on: executor_success\n  - name: Done\n    release_workspace: { keep_branch: source }\n",
  ]);
  assert.equal((await load(onTrackClone)).preset.stages[4].keepBranch, "source");
});

test("roster and script executors", async () => {
  await only(edit(['      stage_intent: "Cut a slice."\n', '      stage_intent: "Cut a slice."\n      reasoning_effort: high\n']), {
    stage: "Design",
    field: "executor.reasoning_effort",
    message: 'unknown key "reasoning_effort" (allowed: type, roster, template, stage_intent, config, timeout_secs)',
  });
  await only(edit(['      stage_intent: "Cut a slice."\n', "      stage_intent: 3\n"]), { stage: "Design", field: "executor.stage_intent", message: "must be a string; got 3" });
  await only(edit(['      stage_intent: "Cut a slice."\n', '      stage_intent: "Cut a slice."\n      config: [a]\n']), {
    stage: "Design",
    field: "executor.config",
    includes: "a mapping",
  });
  await only(edit(['      stage_intent: "Cut a slice."\n', '      stage_intent: "Cut a slice."\n      timeout_secs: 0\n']), {
    stage: "Design",
    field: "executor.timeout_secs",
    includes: "positive integer",
  });
  await only(edit(["      type: roster\n", "      type: agent\n"]), { stage: "Design", field: "executor.type", message: 'executor type must be roster, script or merge_queue; got "agent"' });
  await only(edit(['      reverse: "echo reverse"\n', ""]), {
    stage: "Ship",
    field: "executor.reverse",
    message: "a script executor needs both apply and reverse",
  });
  await only(edit(['      apply: "echo apply"\n', '      apply: "  "\n']), { stage: "Ship", field: "executor.apply", message: "a script executor needs both apply and reverse" });
  await only(onStage("Ship", "    require_report: true\n"), { stage: "Ship", field: "require_report", message: "a script executor files no task report" });
  await only(onStage("Ship", "    on_outcome: { failed: { to: Backlog } }\n"), {
    stage: "Ship",
    field: "on_outcome.failed",
    message: "a script stage routes only rejected, its refusal (exit 99); its success follows advance_on and any other end stalls the card",
  });
  const { preset } = await load(
    edit(['      stage_intent: "Cut a slice."\n', '      stage_intent: "Cut a slice."\n      timeout_secs: 1800.0\n      config: { depth: 2 }\n']),
  );
  const work = preset.stages[1].work;
  assert.ok(work.kind === "single" && work.executor.type === "roster");
  assert.deepEqual([work.executor.timeoutSecs, work.executor.config], [1800, { depth: 2 }]);
});

test("outcome entries", async () => {
  const exit = (body: string) => onStage("Design", `    on_outcome:\n${body}`);
  await only(exit("      refused: { stall: true }\n"), {
    stage: "Design",
    field: "on_outcome.refused",
    message: 'unknown outcome "refused" (outcomes: success, rejected, blocked, failed)',
  });
  await only(exit("      failed: { stall: false }\n"), {
    stage: "Design",
    field: "on_outcome.failed.stall",
    message: "omit the outcome instead; an outcome with no entry stalls",
  });
  await only(exit("      failed: { to: Done, stall: true }\n"), {
    stage: "Design",
    field: "on_outcome.failed",
    message: "an outcome takes exactly one of to: <address>, return_to: <address>, to_chosen: { by, allowed } or stall: true",
  });
  await only(exit("      failed: Done\n"), { stage: "Design", field: "on_outcome.failed", includes: "exactly one of" });
  await only(exit("      failed: { goto: Done }\n"), { stage: "Design", field: "on_outcome.failed.goto", includes: 'unknown key "goto"' });
  const { preset } = await load(exit("      failed: { to: Design }\n      rejected: { return_to: Backlog }\n      success: { to: Done }\n"));
  const design = preset.stages[1].onOutcome;
  assert.deepEqual(design.failed, {
    kind: "route",
    to: { stage: "Design", stageIndex: 1, track: null, address: "Design" },
    direction: "self",
    written: "to",
    keepTrack: false,
    maxRounds: null,
    owner: "Design",
  });
  assert.equal(design.rejected?.kind === "route" && design.rejected.direction, "back");
  assert.equal(design.success?.kind === "route" && design.success.direction, "forward");
});

// ── max_rounds: an exit's cap on a judge's loop ─────────────────────────────

const ROUNDS_TYPE = (got: string) =>
  `max_rounds takes a positive integer, the most times this exit may send the card back on one trip, or null; got ${got}`;

test("max_rounds on a back or self route loads, with its owner; null is no cap", async () => {
  const exit = (body: string) => onStage("Design", `    on_outcome:\n${body}`);
  const { preset } = await load(
    exit("      rejected: { return_to: Backlog, max_rounds: 3 }\n      failed: { to: Design, max_rounds: 1 }\n      blocked: { to: Backlog, max_rounds: null }\n"),
  );
  const design = preset.stages[1].onOutcome;
  assert.deepEqual(design.rejected, {
    kind: "route",
    to: { stage: "Backlog", stageIndex: 0, track: null, address: "Backlog" },
    direction: "back",
    written: "return_to",
    keepTrack: false,
    maxRounds: 3,
    owner: "Design",
  });
  assert.deepEqual(design.failed?.kind === "route" && [design.failed.direction, design.failed.maxRounds, design.failed.owner], ["self", 1, "Design"]);
  assert.deepEqual(design.blocked?.kind === "route" && [design.blocked.direction, design.blocked.maxRounds], ["back", null]);
});

test("max_rounds takes a positive integer or null", async () => {
  const exit = (value: string) => onStage("Design", `    on_outcome:\n      rejected: { return_to: Backlog, max_rounds: ${value} }\n`);
  for (const [value, got] of [["0", "0"], ["-2", "-2"], ["1.5", "1.5"], ['"3"', '"3"'], ["true", "true"]]) {
    await only(exit(value), { stage: "Design", field: "on_outcome.rejected.max_rounds", message: ROUNDS_TYPE(got) });
  }
  // A bad value on a stall entry gets the value's refusal alone.
  await only(onStage("Design", "    on_outcome:\n      failed: { stall: true, max_rounds: 0 }\n"), {
    stage: "Design",
    field: "on_outcome.failed.max_rounds",
    message: ROUNDS_TYPE("0"),
  });
  // max_rounds is no form: an entry with it alone still needs one.
  await only(onStage("Design", "    on_outcome:\n      failed: { max_rounds: 2 }\n"), {
    stage: "Design",
    field: "on_outcome.failed",
    message: "an outcome takes exactly one of to: <address>, return_to: <address>, to_chosen: { by, allowed } or stall: true",
  });
  await only(onStage("Design", "    on_outcome:\n      failed: { to: Design, max_round: 2 }\n"), {
    stage: "Design",
    field: "on_outcome.failed.max_round",
    includes: 'unknown key "max_round"',
  });
});

test("max_rounds is refused on a stall exit, on success, and on a route forward", async () => {
  const exit = (body: string) => onStage("Design", `    on_outcome:\n${body}`);
  await only(exit("      blocked: { stall: true, max_rounds: 2 }\n"), {
    stage: "Design",
    field: "on_outcome.blocked.max_rounds",
    message: "max_rounds caps an exit that sends the card back; a stall exit sends it nowhere, so it has no rounds to count",
  });
  const success = "max_rounds caps a judge's loop, the exit an outcome other than success takes; success is not a round";
  await only(exit("      success: { to: Done, max_rounds: 2 }\n"), { stage: "Design", field: "on_outcome.success.max_rounds", message: success });
  await only(exit("      success: { return_to: Backlog, max_rounds: 2 }\n"), { stage: "Design", field: "on_outcome.success.max_rounds", message: success });
  await some(exit("      success: { stall: true, max_rounds: 2 }\n"), { stage: "Design", field: "on_outcome.success.max_rounds", message: success });
  await only(exit("      rejected: { to: Done, max_rounds: 2 }\n"), {
    stage: "Design",
    field: "on_outcome.rejected.max_rounds",
    message:
      'max_rounds caps an exit that sends the card back or to its own stage; this one sends it forward to "Done", so it never loops (use max_visits on a stage the loop enters)',
  });
});

// ── Roster references ──────────────────────────────────────────

const ROSTER = "      roster: { path: rosters/design }\n";
const FORMS =
  "roster takes { path: <directory holding roster.yaml, or that roster.yaml> }: every model stage binds a roster folder";

test("a roster written as a string, or with no path, gets the one form", async () => {
  const issue = await only(edit([ROSTER, '      roster: "murmur-lang/coding-agent@1.2.0"\n']), { stage: "Design", field: "executor.roster" });
  assert.equal(issue.message, `roster: "murmur-lang/coding-agent@1.2.0" is not a roster. ${FORMS}`);
  await only(edit([ROSTER, "      roster: {}\n"]), { stage: "Design", field: "executor.roster", message: FORMS });
  await only(edit([ROSTER, ""]), { stage: "Design", field: "executor.roster", message: `a roster executor needs roster: ${FORMS}` });
  await only(edit([ROSTER, "      roster: { path: rosters/design, entry: lead }\n"]), {
    stage: "Design",
    field: "executor.roster.entry",
    message: 'unknown key "entry" (allowed: path)',
  });
});

test("{ path } must be a directory holding roster.yaml, or a file named roster.yaml", async () => {
  await only(edit([ROSTER, "      roster: { path: empty-roster }\n"]), {
    stage: "Design",
    field: "executor.roster.path",
    message: `${JSON.stringify(path.join(DIR, "empty-roster"))} holds no roster.yaml; a mur roster is the directory holding roster.yaml`,
  });
  await only(edit([ROSTER, "      roster: { path: panel/members.yaml }\n"]), {
    stage: "Design",
    field: "executor.roster.path",
    message:
      `a mur roster file is named roster.yaml, and ${JSON.stringify(path.join(DIR, "panel", "members.yaml"))} is not; ` +
      "a single capsule is a roster folder whose roster.yaml has one source: member with entry: true",
  });
  await only(edit([ROSTER, "      roster: { path: capsule/murmur.yaml }\n"]), {
    stage: "Design",
    field: "executor.roster.path",
    includes: "a single capsule is a roster folder whose roster.yaml has one source: member with entry: true",
  });
  await only(edit([ROSTER, "      roster: { path: nowhere }\n"]), {
    stage: "Design",
    field: "executor.roster.path",
    message: `no file or directory at ${JSON.stringify(path.join(DIR, "nowhere"))}`,
  });
  await only(edit([ROSTER, "      roster: { path: ~/rosters/panel }\n"]), {
    stage: "Design",
    field: "executor.roster.path",
    message: "`~` is not expanded; write an absolute path",
  });
});

test("{ path } to roster.yaml itself, or to its directory, normalises to both", async () => {
  mkdirSync(path.join(DIR, "real-roster"), { recursive: true });
  writeFileSync(
    path.join(DIR, "real-roster", "roster.yaml"),
    "roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/lead\n    version: 0.1.0\n    entry: true\n",
  );
  const text = edit([ROSTER, "      roster: { path: real-roster/roster.yaml }\n"]).replace(
    "  - name: Done\n    executor: null\n    advance_on: manual\n",
    "  - name: Done\n    executor:\n      type: roster\n      roster: { path: ./real-roster/ }\n      template: brief.md\n" +
      '      stage_intent: "Check."\n    advance_on: executor_success\n',
  );
  const { preset } = await load(text);
  const roster = { kind: "roster", dir: path.join(DIR, "real-roster"), file: path.join(DIR, "real-roster", "roster.yaml") };
  for (const index of [1, 3]) {
    const work = preset.stages[index].work;
    assert.ok(work.kind === "single" && work.executor.type === "roster");
    assert.deepEqual(work.executor.roster, roster);
  }
});

test("{ manifest } and { capsule, version } are refused with the roster to write instead", async () => {
  const manifest = await only(edit([ROSTER, "      roster: { manifest: capsule/murmur.yaml }\n"]), { stage: "Design", field: "executor.roster.manifest" });
  assert.equal(
    manifest.message,
    "roster: { manifest: … } is removed: every model stage binds a roster folder. Write a roster.yaml with one member, " +
      'source: <that manifest\'s folder "capsule", relative to the roster folder> and entry: true, and bind it by roster: { path: <roster folder> }',
  );
  const installed =
    "roster: { capsule, version } is removed: every model stage binds a roster folder. Write a roster.yaml with one member " +
    "that names capsule: <scope>/<name> and version: <exact version>, with entry: true, and bind it by roster: { path: <roster folder> }; " +
    "a preset cannot use a published roster yet";
  await only(edit([ROSTER, "      roster: { capsule: local/judge, version: 0.1.0 }\n"]), { stage: "Design", field: "executor.roster.capsule", message: installed });
  await only(edit([ROSTER, "      roster: { version: 0.1.0 }\n"]), { stage: "Design", field: "executor.roster.version", message: installed });
});

// ── YAML and the file ───────────────────────────────────────────────────────

test("a YAML syntax error is a (yaml) issue with its line, and nothing else is checked", async () => {
  const issue = await only('version: 2\nname: "Rules"\nstages: [\n  colour: 1\n', { field: "(yaml)" });
  assert.equal(typeof issue.line, "number");
  assert.equal(typeof issue.column, "number");
  assert.equal(issue.file, FILE);
});

test("a duplicate key is a (yaml) issue at the second key's line", async () => {
  const issue = await only(edit(['name: "Rules"\n', 'name: "Rules"\nname: "Again"\n']), { field: "(yaml)" });
  assert.equal(issue.line, 3);
  assert.ok(issue.message.includes("unique"), issue.message);
});

test("an empty file, a file of comments, several documents, and a root that is not a mapping", async () => {
  await only("", { field: "(yaml)", message: "the file is empty; a preset is a mapping that starts with version: 2" });
  await only("# nothing yet\n", { field: "(yaml)", includes: "the file is empty" });
  const docs = await only(`${BASE}---\n${BASE}`, { field: "(yaml)", message: "the file holds 2 YAML documents; a preset is one document" });
  assert.equal(docs.line, BASE.split("\n").length);
  await only("- version: 2\n", { field: "(yaml)", includes: "top level is not a mapping" });
});

test("a preset file that cannot be read is one (file) issue", async () => {
  const missing = path.join(DIR, "absent.yaml");
  await assert.rejects(loadPreset(missing), (error: unknown) => {
    assert.ok(error instanceof PresetLoadError);
    assert.equal(error.file, missing);
    assert.equal(error.issues.length, 1);
    assert.equal(error.issues[0].field, "(file)");
    assert.ok(error.issues[0].message.includes("ENOENT"), error.issues[0].message);
    return true;
  });
});

// ── How problems are reported ───────────────────────────────────────────────

test("many faults: every problem is collected, placed, sorted, formatted, and escaped", async () => {
  const text =
    'version: 2\nname: "Faults"\ncolour: blue\ncard_fields:\n  - { name: status, type: text }\nstages:\n' +
    '  - name: "Back\u001b[31mlog"\n    executor: null\n    advance_on: sometimes\n' +
    "  - name: Fork\n    mode: fan_out\n    tracks:\n" +
    "      - name: Left\n        executor: { type: script, apply: x }\n" +
    "      - name: right\n        executor:\n          type: roster\n          roster: { manifest: nowhere.yaml }\n" +
    "        on_outcome: { failed: { stall: true } }\n" +
    "    advance_on: executor_success\n" +
    "  - name: Work\n    executor:\n      type: roster\n      roster: { capsule: local/x, version: edge }\n" +
    "    advance_on: executor_success\n    on_outcome:\n      rejected: { return_to: Nowhere }\n";
  let error: PresetLoadError | undefined;
  try {
    await load(text);
  } catch (e) {
    error = e as PresetLoadError;
  }
  assert.ok(error instanceof PresetLoadError);
  const issues = error.issues;
  const lines = issues.map(formatIssue);
  assert.ok(issues.length >= 10, lines.join("\n"));

  for (const issue of issues) {
    assert.equal(issue.file, FILE);
    assert.ok(issue.field.length > 0 && issue.message.length > 0, formatIssue(issue));
    assert.equal(typeof issue.line, "number", formatIssue(issue));
  }
  // Each stage-level problem names its stage, and each track problem its track.
  const at = (field: string, stage?: string, track?: string) =>
    issues.find((i) => i.field === field && i.stage === stage && i.track === track);
  assert.ok(at("colour"), "top level: unknown key");
  assert.ok(at("card_fields[0].name"), "top level: universal field");
  assert.ok(at("advance_on", "Back\u001b[31mlog"), "the escaped stage's advance_on");
  assert.ok(at("name", "Back\u001b[31mlog"), "the escaped stage's name");
  assert.ok(at("tracks[0].name", "Fork"), "a bad track name is on the stage, at the track's index");
  assert.ok(at("executor.reverse", "Fork", "tracks[0]"), "the unnamed track's executor");
  assert.ok(at("executor.template", "Fork", "right"), "the named track's missing template");
  assert.ok(at("on_outcome", "Fork", "right"), "on_outcome on a fan_out track");
  assert.ok(at("join", "Work"), "Work follows a fan_out without join");
  assert.ok(at("executor.roster.capsule", "Work"));
  assert.ok(at("executor.roster.manifest", "Fork", "right"));
  assert.ok(at("executor.template", "Work"));
  assert.ok(at("on_outcome.rejected.return_to", "Work"));

  // Sorted by file, then line, then field.
  const sorted = [...issues].sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || (a.field < b.field ? -1 : a.field > b.field ? 1 : 0));
  assert.deepEqual(issues, sorted);

  // The shape of a formatted issue, and the error's header.
  const ret = at("on_outcome.rejected.return_to", "Work")!;
  assert.equal(formatIssue(ret), `${FILE}:${ret.line}: stage "Work", on_outcome.rejected.return_to: ${ret.message}`);
  const track = at("executor.template", "Fork", "right")!;
  assert.ok(formatIssue(track).startsWith(`${FILE}:${track.line}: stage "Fork", track "right", executor.template: `));
  assert.equal(formatIssue(at("colour")!), `${FILE}:3: colour: unknown key "colour" (allowed: version, name, description, mode, workspace_provider, max_concurrent_capsules, capacity, card_fields, deliverable_kinds, uncommitted_deliverables, effect, domain_events, notify, operator, touch_lock, on_dropped_dependency, queue_order, parent_reset, min_nexus_version, mur_version, commit_identity, board_files, start_command, host_check, stages)`);
  assert.equal(formatIssue({ file: "/p.yaml", field: "(file)", message: "gone" }), "/p.yaml: (file): gone");
  assert.equal(error.message, [`Preset ${FILE} did not load: ${issues.length} problems`, ...lines].join("\n"));

  // The user's control characters never reach a message or a formatted line raw.
  for (const line of lines) assert.ok(!line.includes("\u001b"), line);
  assert.ok(lines.some((l) => l.includes('stage "Back\\u001b[31mlog"')), lines.join("\n"));
  assert.ok(at("name", "Back\u001b[31mlog")!.message.includes('"Back\\u001b[31mlog"'));
});

test("one problem says 1 problem", async () => {
  await assert.rejects(load(onTop("colour: blue\n")), (error: unknown) => {
    assert.ok(error instanceof PresetLoadError);
    assert.ok(error.message.startsWith(`Preset ${FILE} did not load: 1 problem\n${FILE}:3: colour: `), error.message);
    return true;
  });
});

// ── require_report on a stage whose runs file no readable report: warnings, never errors ──

mkdirSync(path.join(DIR, "capsule-reporting"));
writeFileSync(path.join(DIR, "capsule-reporting", "murmur.yaml"), "name: local/reporting\nversion: 0.1.0\nartifacts:\n  - name: murmur/tool-report\n    runtime: tool\n    capabilities: { state: {} }\n");
mkdirSync(path.join(DIR, "rosters", "reporting"));
writeFileSync(
  path.join(DIR, "rosters", "reporting", "roster.yaml"),
  "roster_version: 1\nmembers:\n  - name: reporting\n    source: ../../capsule-reporting\n    entry: true\n",
);
mkdirSync(path.join(DIR, "real-panel"));
writeFileSync(path.join(DIR, "real-panel", "roster.yaml"), "roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/lead\n    version: 0.1.0\n    entry: true\n");

test("require_report on a roster whose lead declares no tool-report artifact warns that every run will end failed", async () => {
  const { warnings } = await load(onStage("Design", "    require_report: true\n"));
  assert.equal(warnings.length, 1, warnings.map(formatIssue).join("\n"));
  const [w] = warnings;
  assert.equal(w.field, "require_report");
  assert.equal(w.stage, "Design");
  assert.equal(
    w.message,
    `require_report is set, but ${path.join(DIR, "capsule", "murmur.yaml")} declares no tool-report artifact, so every run of this stage will end failed`,
  );
  assert.equal(typeof w.line, "number");
});

test("require_report on a roster whose lead lists murmur/tool-report does not warn; neither does a stage without it", async () => {
  const { warnings } = await load(
    edit(["roster: { path: rosters/design }", "roster: { path: rosters/reporting }"], ["  - name: Design\n", "  - name: Design\n    require_report: true\n"]),
  );
  assert.deepEqual(warnings, []);
  assert.deepEqual((await load(BASE)).warnings, []);
});

test("require_report on a roster with an installed lead loads with no warning", async () => {
  const { warnings } = await load(
    edit(["roster: { path: rosters/design }", "roster: { path: real-panel }"], ["  - name: Design\n", "  - name: Design\n    require_report: true\n"]),
  );
  assert.equal(warnings.length, 0, warnings.map(formatIssue).join("\n"));
});

// ── to_chosen and keep_track ────────────────────────────────────────────────

const RUN = '      type: roster\n      roster: { path: rosters/design }\n      template: brief.md\n      stage_intent: "Do it."\n';
const TRACK_RUN = (name: string) =>
  `      - name: ${name}\n        executor:\n          type: roster\n          roster: { path: rosters/design }\n          template: brief.md\n          stage_intent: "${name}"\n`;
const CHOSEN = "{ to_chosen: { by: plan, allowed: [Design, Build.standard, Build.frontier] } }";

/** Triage chooses; Build is a branch stage; Review returns. `triage` and `review` are each stage's on_outcome flow mappings. */
function chosenText(opts: { triage?: string; review?: string; triageExtra?: string; buildDefault?: string | null } = {}): string {
  const buildDefault = opts.buildDefault === undefined ? "frontier" : opts.buildDefault;
  return (
    'version: 2\nname: "Chosen"\ndeliverable_kinds:\n  - { name: plan }\n  - { name: notes }\nstages:\n' +
    `  - name: Triage\n    executor:\n${RUN}    advance_on: executor_success\n    produces: [plan]\n` +
    (opts.triageExtra ?? "") +
    `    on_outcome: ${opts.triage ?? `{ success: ${CHOSEN} }`}\n` +
    `  - name: Design\n    executor:\n${RUN}    advance_on: executor_success\n` +
    (buildDefault === null ? "    on_outcome: { success: { to: Build.standard } }\n" : "") +
    "  - name: Build\n    mode: branch\n" +
    (buildDefault === null ? "" : `    default_track: ${buildDefault}\n`) +
    `    tracks:\n${TRACK_RUN("standard")}${TRACK_RUN("frontier")}    advance_on: executor_success\n` +
    `  - name: Review\n    executor:\n${RUN}    advance_on: executor_success\n` +
    (opts.review === undefined ? "" : `    on_outcome: ${opts.review}\n`) +
    "  - name: Done\n    executor: null\n    advance_on: manual\n"
  );
}

test("to_chosen loads: by, each allowed entry as written and resolved, each direction; keep_track loads on return_to", async () => {
  const { preset } = await load(
    chosenText({
      triage: `{ success: ${CHOSEN}, failed: { to_chosen: { by: plan, allowed: [Triage, Done] } } }`,
      review: "{ rejected: { return_to: Build, keep_track: true }, failed: { return_to: Build } }",
    }),
  );
  const [triage, , , review] = preset.stages;
  assert.deepEqual(triage.onOutcome.success, {
    kind: "chosen",
    by: "plan",
    allowed: [
      { written: "Design", to: { stage: "Design", stageIndex: 1, track: null, address: "Design" }, direction: "forward" },
      { written: "Build.standard", to: { stage: "Build", stageIndex: 2, track: "standard", address: "Build.standard" }, direction: "forward" },
      { written: "Build.frontier", to: { stage: "Build", stageIndex: 2, track: "frontier", address: "Build.frontier" }, direction: "forward" },
    ],
  });
  const failed = triage.onOutcome.failed;
  assert.deepEqual(failed?.kind === "chosen" && failed.allowed.map((a) => [a.written, a.direction]), [["Triage", "self"], ["Done", "forward"]]);
  assert.deepEqual(review.onOutcome.rejected, {
    kind: "route",
    to: { stage: "Build", stageIndex: 2, track: null, address: "Build" },
    direction: "back",
    written: "return_to",
    keepTrack: true,
    maxRounds: null,
    owner: "Review",
  });
  assert.deepEqual(review.onOutcome.failed, {
    kind: "route",
    to: { stage: "Build", stageIndex: 2, track: "frontier", address: "Build.frontier" },
    direction: "back",
    written: "return_to",
    keepTrack: false,
    maxRounds: null,
    owner: "Review",
  });
  // A bare branch stage in allowed resolves to its default_track, and is listed as written.
  const bare = await load(chosenText({ triage: "{ success: { to_chosen: { by: plan, allowed: [Design, Build] } } }" }));
  const exit = bare.preset.stages[0].onOutcome.success;
  assert.deepEqual(exit?.kind === "chosen" && exit.allowed.map((a) => [a.written, a.to.address]), [["Design", "Design"], ["Build", "Build.frontier"]]);
});

test("max_rounds is refused on a to_chosen exit; beside keep_track on a back return_to it loads, counted at the target stage", async () => {
  await only(chosenText({ triage: "{ failed: { to_chosen: { by: plan, allowed: [Triage, Done] }, max_rounds: 2 } }" }), {
    stage: "Triage",
    field: "on_outcome.failed.max_rounds",
    message: "max_rounds caps an exit with one target; a to_chosen exit picks its target at run time, so it has no single trip to count",
  });
  const { preset } = await load(chosenText({ review: "{ rejected: { return_to: Build, keep_track: true, max_rounds: 3 } }" }));
  assert.deepEqual(preset.stages[3].onOutcome.rejected, {
    kind: "route",
    to: { stage: "Build", stageIndex: 2, track: null, address: "Build" },
    direction: "back",
    written: "return_to",
    keepTrack: true,
    maxRounds: 3,
    owner: "Review",
  });
  assert.deepEqual(
    cappedExits(preset).map((e) => [e.owner, e.outcome, e.to.address, e.to.stageIndex, e.maxRounds]),
    [["Review", "rejected", "Build", 2, 3]],
  );
});

test("to_chosen counts as routing success: the branch stage after a chooser needs no default_track for that entry", async () => {
  // Design routes its own success to Build.standard and Triage's success is chosen, so neither enters Build without a track.
  const { preset } = await load(chosenText({ buildDefault: null }));
  assert.equal(preset.stages[2].work.kind === "tracks" && preset.stages[2].work.defaultTrack, null);
  // Triage with a chosen success, directly before a branch stage with no default_track.
  const text =
    'version: 2\nname: "Chosen"\ndeliverable_kinds:\n  - { name: plan }\nstages:\n' +
    `  - name: Triage\n    executor:\n${RUN}    advance_on: executor_success\n    produces: [plan]\n` +
    "    on_outcome: { success: { to_chosen: { by: plan, allowed: [Build.standard, Build.frontier] } } }\n" +
    `  - name: Build\n    mode: branch\n    tracks:\n${TRACK_RUN("standard")}${TRACK_RUN("frontier")}    advance_on: executor_success\n` +
    "  - name: Done\n    executor: null\n    advance_on: manual\n";
  await load(text);
  await only(text.replace("{ success: { to_chosen: { by: plan, allowed: [Build.standard, Build.frontier] } } }", "{ failed: { to_chosen: { by: plan, allowed: [Build.standard, Build.frontier] } } }"), {
    stage: "Build",
    field: "default_track",
    includes: "advances into this stage without naming a track",
  });
});

test("to_chosen refusals: its shape, by, allowed and each entry", async () => {
  const triage = (exit: string) => chosenText({ triage: `{ success: ${exit} }` });
  const at = "on_outcome.success.to_chosen";
  await only(triage("{ to_chosen: plan }"), {
    stage: "Triage",
    field: at,
    message: 'to_chosen takes { by: <deliverable kind>, allowed: [<address>, …] }; got "plan"',
  });
  await only(triage("{ to_chosen: { by: plan, allowed: [Design, Done], default: Done } }"), {
    stage: "Triage",
    field: `${at}.default`,
    message: 'unknown key "default" (allowed: by, allowed)',
  });
  await only(triage("{ to_chosen: { allowed: [Design, Done] } }"), {
    stage: "Triage",
    field: `${at}.by`,
    message: "to_chosen.by names the deliverable kind whose file holds the choice; got nothing",
  });
  await only(triage('{ to_chosen: { by: "", allowed: [Design, Done] } }'), {
    stage: "Triage",
    field: `${at}.by`,
    message: 'to_chosen.by names the deliverable kind whose file holds the choice; got ""',
  });
  await only(triage("{ to_chosen: { by: notes, allowed: [Design, Done] } }"), {
    stage: "Triage",
    field: `${at}.by`,
    message:
      'to_chosen.by is "notes", which stage "Triage" does not produce; the deliverable that chooses must be one this stage attaches (add it to produces)',
  });
  const fewer = "to_chosen.allowed lists two or more addresses the deliverable may choose from (with one, write to: <address>); got ";
  await only(triage("{ to_chosen: { by: plan, allowed: [Design] } }"), { stage: "Triage", field: `${at}.allowed`, message: `${fewer}a list` });
  await only(triage("{ to_chosen: { by: plan, allowed: Design } }"), { stage: "Triage", field: `${at}.allowed`, message: `${fewer}"Design"` });
  await only(triage("{ to_chosen: { by: plan } }"), { stage: "Triage", field: `${at}.allowed`, message: `${fewer}nothing` });
  await only(triage("{ to_chosen: { by: plan, allowed: [Design, { stage: Done }] } }"), {
    stage: "Triage",
    field: `${at}.allowed[1]`,
    message: "to_chosen.allowed entries are addresses, Stage or Stage.track; got a mapping",
  });
  await only(triage("{ to_chosen: { by: plan, allowed: [Design, Nowhere] } }"), {
    stage: "Triage",
    field: `${at}.allowed[1]`,
    includes: '"Nowhere" is not a stage or track in this preset',
  });
  await only(triage("{ to_chosen: { by: plan, allowed: [Design, 3] } }"), {
    stage: "Triage",
    field: `${at}.allowed[1]`,
    includes: "stage numbers are not accepted in a preset",
  });
  await only(triage("{ to_chosen: { by: plan, allowed: [Design, Build.careful] } }"), {
    stage: "Triage",
    field: `${at}.allowed[1]`,
    includes: 'stage "Build" has no track "careful"',
  });
  await only(triage("{ to_chosen: { by: plan, allowed: [Design, Design] } }"), {
    stage: "Triage",
    field: `${at}.allowed[1]`,
    message: '"Design" is listed twice',
  });
  await only(triage("{ to_chosen: { by: plan, allowed: [Build.frontier, Build] } }"), {
    stage: "Triage",
    field: `${at}.allowed[1]`,
    message: '"Build.frontier" and "Build" are both Build.frontier; list each place once',
  });
  // Combined with another form: the exit shape.
  await only(triage("{ to: Design, to_chosen: { by: plan, allowed: [Design, Done] } }"), {
    stage: "Triage",
    field: "on_outcome.success",
    message: "an outcome takes exactly one of to: <address>, return_to: <address>, to_chosen: { by, allowed } or stall: true",
  });
  // The success checks apply unchanged.
  await only(chosenText({ triage: `{ success: ${CHOSEN} }`, triageExtra: "" }).replace("    advance_on: executor_success\n    produces: [plan]", "    advance_on: manual\n    produces: [plan]"), {
    stage: "Triage",
    field: at,
    message: "success is routed only on a stage that advances on executor_success; this one has advance_on: manual",
  });
});

test("to_chosen is refused on a fan_out stage's own exits, for any outcome", async () => {
  const text =
    'version: 2\nname: "Chosen"\ndeliverable_kinds:\n  - { name: plan }\nstages:\n' +
    `  - name: Panel\n    mode: fan_out\n    tracks:\n${TRACK_RUN("a")}${TRACK_RUN("b")}    advance_on: executor_success\n    produces: [plan]\n` +
    "    on_outcome: { failed: { to_chosen: { by: plan, allowed: [Panel, Done] } } }\n" +
    `  - name: Join\n    join: all\n    executor:\n${RUN}    advance_on: executor_success\n` +
    "  - name: Done\n    executor: null\n    advance_on: manual\n";
  await only(text, {
    stage: "Panel",
    field: "on_outcome.failed.to_chosen",
    message:
      "a fan_out stage's exits are taken by its join, which has no one run's deliverable to choose from; route it with to: or return_to:",
  });
});

test("keep_track refusals", async () => {
  const review = (exit: string) => chosenText({ review: `{ rejected: ${exit} }` });
  await only(review("{ to: Build, keep_track: true }"), {
    stage: "Review",
    field: "on_outcome.rejected.keep_track",
    message: "keep_track goes with return_to: <branch stage>; it keeps the track the card last ran there",
  });
  await only(review("{ stall: true, keep_track: true }"), {
    stage: "Review",
    field: "on_outcome.rejected.keep_track",
    message: "keep_track goes with return_to: <branch stage>; it keeps the track the card last ran there",
  });
  await only(review("{ return_to: Build, keep_track: false }"), {
    stage: "Review",
    field: "on_outcome.rejected.keep_track",
    message: "omit keep_track instead; without it a return to a branch stage takes its default_track",
  });
  await only(review("{ return_to: Build, keep_track: yes please }"), {
    stage: "Review",
    field: "on_outcome.rejected.keep_track",
    message: 'keep_track takes true; got "yes please"',
  });
  await only(review("{ return_to: Build.standard, keep_track: true }"), {
    stage: "Review",
    field: "on_outcome.rejected.return_to",
    message: 'keep_track keeps the track the card last ran in "Build", and "Build.standard" names one; drop one of them',
  });
  await only(review("{ return_to: Design, keep_track: true }"), {
    stage: "Review",
    field: "on_outcome.rejected.return_to",
    message: 'keep_track is for a branch stage; "Design" is not one',
  });
  await only(review("{ keep_track: true }"), {
    stage: "Review",
    field: "on_outcome.rejected",
    message: "an outcome takes exactly one of to: <address>, return_to: <address>, to_chosen: { by, allowed } or stall: true",
  });
  // keep_track needs no default_track; a plain return to the bare stage does.
  const noDefault = chosenText({ buildDefault: null, review: "{ rejected: { return_to: Build, keep_track: true } }" });
  await load(noDefault);
  await only(noDefault.replace("{ return_to: Build, keep_track: true }", "{ return_to: Build }"), {
    stage: "Review",
    field: "on_outcome.rejected.return_to",
    includes: '"Build" is a branch stage; name one of its tracks',
  });
});

// ── concurrency: resolved at load, a default for script stages ──────────────

test("concurrency: resolved at load; a script stage that writes none or null runs at most DEFAULT_SCRIPT_CONCURRENCY", async () => {
  assert.equal(DEFAULT_SCRIPT_CONCURRENCY, 2);
  const resolved = async (text: string) =>
    (await load(text)).preset.stages.map((s) => [s.name, s.concurrency, s.concurrencySource, isScriptStage(s)]);

  // BASE: Backlog and Done run nothing, Design is a capsule stage, Ship a script stage; none writes concurrency.
  assert.deepEqual(await resolved(BASE), [
    ["Backlog", null, "unset", false],
    ["Design", null, "unset", false],
    ["Ship", 2, "default", true],
    ["Done", null, "unset", false],
  ]);
  const ship = async (line: string) => (await resolved(onStage("Ship", line)))[2];
  assert.deepEqual(await ship("    concurrency: null\n"), ["Ship", 2, "default", true]);
  assert.deepEqual(await ship("    concurrency: unlimited\n"), ["Ship", null, "unlimited", true]);
  assert.deepEqual(await ship("    concurrency: 3\n"), ["Ship", 3, "set", true]);
  assert.deepEqual(await ship("    concurrency: 1\n"), ["Ship", 1, "set", true]);
  const design = async (line: string) => (await resolved(onStage("Design", line)))[1];
  assert.deepEqual(await design("    concurrency: 3\n"), ["Design", 3, "set", false]);
  assert.deepEqual(await design("    concurrency: unlimited\n"), ["Design", null, "unlimited", false]);
  assert.deepEqual(await design("    concurrency: null\n"), ["Design", null, "unset", false]);

  const fork = (second: string, stageLines = "") =>
    edit([
      "  - name: Done\n",
      "  - name: Fork\n    mode: branch\n    default_track: left\n    tracks:\n" +
        "      - name: left\n        executor: { type: script, apply: x, reverse: x }\n" +
        `      - name: right\n        executor: ${second}\n` +
        `    advance_on: executor_success\n${stageLines}  - name: Done\n`,
    ]);
  const ROSTER = '{ type: roster, roster: { path: rosters/design }, template: brief.md, stage_intent: "r" }';
  const forkOf = async (text: string) => (await resolved(text)).find(([name]) => name === "Fork");
  assert.deepEqual(await forkOf(fork("{ type: script, apply: y, reverse: y }")), ["Fork", 2, "default", true]);
  assert.deepEqual(await forkOf(fork(ROSTER)), ["Fork", null, "unset", false]);
  assert.deepEqual(await forkOf(fork(ROSTER, "    concurrency: 2\n")), ["Fork", 2, "set", false]);
  assert.deepEqual(await forkOf(fork("{ type: script, apply: y, reverse: y }", "    concurrency: unlimited\n")), ["Fork", null, "unlimited", true]);
});

test("concurrency: anything but a positive integer, unlimited or null is refused, and every value is refused where nothing runs", async () => {
  const MUST = "must be a positive integer, unlimited, or null; got ";
  for (const [value, shown] of [
    ['"3"', '"3"'],
    ["0", "0"],
    ["-1", "-1"],
    ["1.5", "1.5"],
    ["Unlimited", '"Unlimited"'],
    ["none", '"none"'],
    ["true", "true"],
  ] as const) {
    await only(onStage("Ship", `    concurrency: ${value}\n`), { stage: "Ship", field: "concurrency", message: MUST + shown });
    await only(onStage("Design", `    concurrency: ${value}\n`), { stage: "Design", field: "concurrency", message: MUST + shown });
  }
  for (const value of ["unlimited", "2", "null"]) {
    await only(onStage("Done", `    concurrency: ${value}\n`), { stage: "Done", field: "concurrency", includes: "nothing runs in this stage" });
  }
});

test("release_workspace on a stage with work: a script stage with a provider of its own, both forms; refused on a capsule or mixed stage", async () => {
  const BOARD_CLONE = "workspace_provider: { type: git-clone, budget: 8 }\n";
  const BOARD_TMP = "workspace_provider: { type: tmpdir }\n";
  const own = "    workspace_provider: { type: tmpdir }\n";
  const withBoard = (board: string, text: string) => text.replace('name: "Rules"\n', `name: "Rules"\n${board}`);

  // A script stage that works in a tmpdir of its own on a git-clone board: both forms load.
  for (const [lines, keep] of [
    [`${own}    release_workspace: true\n`, null],
    [`${own}    release_workspace: { keep_branch: source }\n`, "source"],
  ] as const) {
    const { preset } = await load(withBoard(BOARD_CLONE, onStage("Ship", lines)));
    const ship = preset.stages[2];
    assert.deepEqual([ship.releaseWorkspace, ship.keepBranch, ship.effectiveWorkspaceProvider.type], [true, keep, "tmpdir"]);
    assert.deepEqual([ship.concurrency, ship.concurrencySource], [2, "default"]);
  }
  // Two tmpdir providers with different config are two providers.
  await load(withBoard(BOARD_TMP, onStage("Ship", "    workspace_provider: { type: tmpdir, config: { root: /tmp/observe } }\n    release_workspace: true\n")));
  // A script stage with no workspace on a board that has one gives that one back.
  await load(withBoard(BOARD_CLONE, onStage("Ship", "    workspace_provider: { type: none }\n    release_workspace: true\n")));
  // Where nothing runs, as before.
  await load(withBoard(BOARD_CLONE, onStage("Done", "    release_workspace: true\n")));

  // Refused: the script stage works only in the board's provider, or in one with the same key.
  await only(withBoard(BOARD_CLONE, onStage("Ship", "    release_workspace: true\n")), {
    stage: "Ship",
    field: "release_workspace",
    message: RELEASE_NOTHING_TO_GIVE_BACK,
  });
  await only(withBoard(BOARD_TMP, onStage("Ship", `${own}    release_workspace: true\n`)), {
    stage: "Ship",
    field: "release_workspace",
    message: RELEASE_NOTHING_TO_GIVE_BACK,
  });
  // Refused: a capsule stage, even with a provider of its own.
  await only(withBoard(BOARD_CLONE, onStage("Design", `${own}    release_workspace: true\n`)), {
    stage: "Design",
    field: "release_workspace",
    message: RELEASE_NEEDS_SCRIPTS,
  });
  // Refused: a track stage with a roster track beside a script track.
  const mixed = edit([
    "  - name: Done\n",
    "  - name: Fork\n    mode: branch\n    default_track: left\n    tracks:\n" +
      "      - name: left\n        executor: { type: script, apply: x, reverse: x }\n" +
      '      - name: right\n        executor: { type: roster, roster: { path: rosters/design }, template: brief.md, stage_intent: "r" }\n' +
      `    advance_on: executor_success\n${own}    release_workspace: true\n  - name: Done\n`,
  ]);
  await only(withBoard(BOARD_CLONE, mixed), { stage: "Fork", field: "release_workspace", message: RELEASE_NEEDS_SCRIPTS });
});
