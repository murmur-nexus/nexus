// A proving run works from a copy of the preset's folder with every workspace budget
// removed, so the preset's budget never holds a canary back (S7). withoutWorkspaceBudgets
// is the pure rewrite of the copy's preset text (S8).
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { loadPreset, type Preset } from "../src/transit/preset/index.js";
import { hasNoWorkspaceBudget, withoutWorkspaceBudgets } from "../src/transit/prove/source.js";
import { capsule, freshDir, listAll, makeProveFixture, prove, removeMade, restoreTmp, section, useEmptyTmp } from "./support/prove.js";
import { AGENT_MANIFEST, sourceRosterYaml, TEMPLATE } from "./support/transitRun.js";

after(removeMade);
afterEach(restoreTmp);

const canary = (n: number) => `title = "Canary ${n}"

[canary]
kind = "steered"

[canary.expect]
stage = "Done"
status = "idle"

[[canary.person]]
at = "Inbox"
move = "Draft"

[[canary.steer]]
at = "Draft"
outcome = "success"

[[canary.steer]]
at = "Review"
outcome = "success"
`;

test("S7: budgets of 1 at board and stage level hold none of three canaries moved in by mv; no budget gate row; the preset is unchanged", async () => {
  const tmp = useEmptyTmp();
  const fx = makeProveFixture({
    top: { workspace_provider: { type: "tmpdir", budget: 1 } },
    stages: [
      { name: "Inbox", executor: null, advance_on: "manual" },
      { name: "Draft", executor: capsule("Draft it."), advance_on: "executor_success", workspace_provider: { type: "tmpdir", budget: 1 } },
      { name: "Review", executor: capsule("Review it."), advance_on: "executor_success" },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
    cards: { one: canary(1), two: canary(2), three: canary(3) },
  });
  const presetBefore = fs.readFileSync(fx.presetFile, "utf8");
  // The fixture as written has its budgets.
  const original = (await loadPreset(fx.presetFile)).preset;
  assert.equal(original.workspaceProvider?.budget, 1);
  assert.equal(original.stages[1].workspaceProvider?.budget, 1);

  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 0, run.out + run.err);
  const rows = section(run.out, "canaries");
  assert.equal(rows.filter((l) => /^ {2}met {6}\S+ +card \d {2}ended Done idle$/.test(l)).length, 3, rows.join("\n"));
  assert.ok(section(run.out, "handovers").includes("  never   workspace budgets and this machine's capacity (--max-capsules, memory, CPU) hold no canary back"), run.out);
  assert.ok(section(run.out, "handovers").some((l) => /^ {2}person {2}Inbox: moves cards 1, 2, 3 to Draft$/.test(l)), run.out);
  assert.ok(!run.out.includes("workspace budget "), run.out);

  const json = await prove(fx.dir, [".", "--json"]);
  assert.equal(json.code, 0, json.out + json.err);
  const doc = JSON.parse(json.out);
  assert.equal(doc.package, null);
  assert.ok(!doc.coverage.gates.some((g: { gate: string }) => g.gate.startsWith("workspace budget")), JSON.stringify(doc.coverage.gates));
  assert.ok(doc.coverage.gates.every((g: { stage: unknown }) => typeof g.stage === "string"));

  assert.equal(fs.readFileSync(fx.presetFile, "utf8"), presetBefore, "the fixture's own preset.yaml is unchanged");
  assert.deepEqual(listAll(tmp), []);
});

// ── S8: withoutWorkspaceBudgets ──

/** `text` as a loadable preset folder's preset.yaml, loaded. */
async function load(text: string): Promise<Preset> {
  const dir = freshDir("nexus-prove-budget-");
  fs.mkdirSync(path.join(dir, "capsule", "agent"), { recursive: true });
  fs.writeFileSync(path.join(dir, "capsule", "agent", "murmur.yaml"), AGENT_MANIFEST);
  fs.mkdirSync(path.join(dir, "rosters", "agent"), { recursive: true });
  fs.writeFileSync(path.join(dir, "rosters", "agent", "roster.yaml"), sourceRosterYaml("../../capsule/agent"));
  fs.mkdirSync(path.join(dir, "templates"));
  fs.writeFileSync(path.join(dir, "templates", "brief.md"), TEMPLATE);
  fs.writeFileSync(path.join(dir, "preset.yaml"), text);
  return (await loadPreset(path.join(dir, "preset.yaml"))).preset;
}

const EXEC = `{ type: roster, roster: { path: rosters/agent }, template: templates/brief.md, stage_intent: Do it. }`;

/** Everything a budget is not part of, for "nothing else changed". */
function shape(p: Preset): unknown {
  const provider = (w: { type: string; config: unknown } | null) => (w === null ? null : { type: w.type, config: w.config });
  return {
    name: p.name,
    board: provider(p.workspaceProvider),
    stages: p.stages.map((s) => ({
      name: s.name,
      own: provider(s.workspaceProvider),
      effective: provider(s.effectiveWorkspaceProvider),
      advanceOn: s.advanceOn,
      tracks: s.work.kind === "tracks" ? s.work.tracks.map((t) => ({ name: t.name, own: provider(t.workspaceProvider), effective: provider(t.effectiveWorkspaceProvider) })) : null,
    })),
  };
}

async function removes(text: string): Promise<string> {
  const out = withoutWorkspaceBudgets(text);
  const [before, after] = [await load(text), await load(out)];
  assert.equal(hasNoWorkspaceBudget(before), false, "the input has a budget");
  assert.equal(hasNoWorkspaceBudget(after), true, out);
  assert.deepEqual(shape(after), shape(before), "nothing but the budgets changed");
  assert.ok(!/\bbudget\b\s*:/.test(out), out);
  return out;
}

test("S8: block and flow providers lose their budget at board and stage level, comments kept", async () => {
  const text = `# The board.
version: 2
name: Budgets   # a name
mode: transit
workspace_provider:
  type: tmpdir
  budget: 3      # the board's budget
stages:
  - name: Draft
    executor: ${EXEC}
    advance_on: executor_success
    workspace_provider: { type: tmpdir, budget: 1 }
  - name: Done
    executor: null
    advance_on: manual
`;
  const out = await removes(text);
  assert.ok(out.includes("# The board."), out);
  assert.ok(out.includes("name: Budgets # a name") || out.includes("name: Budgets   # a name"), out);
  assert.ok(out.includes("workspace_provider: { type: tmpdir }"), out);
});

test("S8: a track's provider loses its budget", async () => {
  const text = `version: 2
name: Tracks
mode: transit
stages:
  - name: Build
    advance_on: executor_success
    mode: fan_out
    tracks:
      - name: a
        executor: ${EXEC}
        workspace_provider:
          type: tmpdir
          budget: 2
      - name: b
        executor: ${EXEC}
  - name: Done
    executor: null
    advance_on: manual
    join: all
`;
  await removes(text);
});

test("S8: an anchored provider shared by several stages loses its budget once, for every alias", async () => {
  const text = `version: 2
name: Anchors
mode: transit
stages:
  - name: Draft
    executor: ${EXEC}
    advance_on: executor_success
    workspace_provider: &ws
      type: tmpdir
      budget: 2
  - name: Review
    executor: ${EXEC}
    advance_on: executor_success
    workspace_provider: *ws
  - name: Done
    executor: null
    advance_on: manual
`;
  const out = await removes(text);
  assert.ok(out.includes("&ws") && out.includes("*ws"), "the anchor and its alias stay");
});

test("S8: text that does not parse is returned as it is, and a preset with no budget is unchanged", () => {
  assert.equal(withoutWorkspaceBudgets("a: [1\n"), "a: [1\n");
  const none = "version: 2\nname: N\nworkspace_provider: { type: none }\n";
  assert.equal(withoutWorkspaceBudgets(none), none);
});
