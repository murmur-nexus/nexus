// c1a4b55f: what a manifest's tool-report accepts (manifestReportKinds) and which produced
// kinds the leads of a preset's rosters cannot file (checkReportKinds), as pure readers.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { checkReportKinds, loadPreset, manifestReportKinds } from "../src/transit/preset/index.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-report-kinds-test-")));

const report = (config: string) => `name: a\nartifacts:\n  - name: murmur/tool-report\n    runtime: tool\n${config}`;

test("manifestReportKinds: unreadable, no tool-report, open, listed and invalid", () => {
  assert.deepEqual(manifestReportKinds("name: [unclosed"), { kind: "unreadable" });
  assert.deepEqual(manifestReportKinds("- a list\n"), { kind: "unreadable" });
  assert.deepEqual(manifestReportKinds("name: a\n"), { kind: "no-report-tool" });
  assert.deepEqual(manifestReportKinds("name: a\nartifacts:\n  - { name: murmur/tool-read }\n"), { kind: "no-report-tool" });
  assert.deepEqual(manifestReportKinds(report("")), { kind: "open" });
  assert.deepEqual(manifestReportKinds(report("    config: 3\n")), { kind: "open" });
  assert.deepEqual(manifestReportKinds(report("    config:\n      config_version: 1\n")), { kind: "open" });
  assert.deepEqual(manifestReportKinds(report("    config:\n      deliverables: null\n")), { kind: "open" });
  assert.deepEqual(manifestReportKinds(report("    config:\n      deliverables:\n        notes: x\n")), { kind: "open" });
  assert.deepEqual(manifestReportKinds(report("    config:\n      deliverables:\n        kinds: [plan, contract]\n")), { kind: "listed", kinds: ["plan", "contract"] });
  assert.deepEqual(
    manifestReportKinds("name: a\nartifacts:\n  - name: local/tool-report\n    config:\n      deliverables:\n        kinds: [verdict]\n"),
    { kind: "listed", kinds: ["verdict"] },
  );
  assert.deepEqual(manifestReportKinds(report("    config:\n      deliverables:\n        kinds: plan\n")), { kind: "invalid" });
  assert.deepEqual(manifestReportKinds(report("    config:\n      deliverables:\n        kinds: []\n")), { kind: "invalid" });
  assert.deepEqual(manifestReportKinds(report('    config:\n      deliverables:\n        kinds: [plan, ""]\n')), { kind: "invalid" });
  assert.deepEqual(manifestReportKinds(report("    config:\n      deliverables:\n        kinds: [plan, 3]\n")), { kind: "invalid" });
  assert.deepEqual(manifestReportKinds(report("    config:\n      deliverables: everything\n")), { kind: "invalid" });
  // The first tool-report entry decides.
  assert.deepEqual(
    manifestReportKinds("name: a\nartifacts:\n  - name: tool-report\n  - name: murmur/tool-report\n    config: { deliverables: { kinds: [x] } }\n"),
    { kind: "open" },
  );
});

test("checkReportKinds: gaps merged by manifest and kind, in first-address then produces order; a roster whose lead is installed is unchecked", async () => {
  const dir = path.join(TMP, "preset");
  const files: Record<string, string> = {
    "preset.yaml": `version: 2
name: "Kinds"
deliverable_kinds:
  - { name: plan, label: "Plan" }
  - { name: touch-list, label: "Touch list" }
  - { name: risk, label: "Risk" }
  - { name: change, label: "Change" }
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Plan
    executor: { type: roster, roster: { path: rosters/planner }, template: briefing.md }
    advance_on: executor_success
    produces: [plan, touch-list, risk]
  - name: Idle
    executor: { type: roster, roster: { path: rosters/bot }, template: briefing.md }
    advance_on: executor_success
  - name: Ship
    mode: branch
    default_track: bot
    tracks:
      - name: bot
        executor: { type: roster, roster: { path: rosters/bot }, template: briefing.md }
      - name: team
        executor: { type: roster, roster: { path: rosters/team }, template: briefing.md }
      - name: crew
        executor: { type: roster, roster: { path: rosters/team }, template: briefing.md }
      - name: roster
        executor: { type: roster, roster: { path: teams/crew }, template: briefing.md }
      - name: script
        executor: { type: script, apply: "true", reverse: "true" }
    advance_on: executor_success
    produces: [change]
  - name: Replan
    executor: { type: roster, roster: { path: rosters/planner }, template: briefing.md }
    advance_on: executor_success
    produces: [touch-list]
  - name: Open
    executor: { type: roster, roster: { path: rosters/open }, template: briefing.md }
    advance_on: executor_success
    produces: [risk]
  - name: Done
    executor: null
    advance_on: manual
`,
    "capsules/planner/murmur.yaml": report("    config:\n      deliverables:\n        kinds: [plan]\n"),
    "capsules/bot/murmur.yaml": "name: bot\nartifacts: []\n",
    "capsules/open/murmur.yaml": report(""),
    "rosters/planner/roster.yaml": "roster_version: 1\nmembers:\n  - name: planner\n    source: ../../capsules/planner\n    entry: true\n",
    "rosters/bot/roster.yaml": "roster_version: 1\nmembers:\n  - name: bot\n    source: ../../capsules/bot\n    entry: true\n",
    "rosters/open/roster.yaml": "roster_version: 1\nmembers:\n  - name: open\n    source: ../../capsules/open\n    entry: true\n",
    "rosters/team/roster.yaml": "roster_version: 1\nmembers:\n  - name: team\n    capsule: demo/team\n    version: \"0.1.0\"\n    entry: true\n",
    "teams/crew/roster.yaml": "roster_version: 1\nmembers:\n  - name: lead\n    capsule: demo/lead\n    version: \"0.1.0\"\n    entry: true\n",
    "briefing.md": "{{ card }}\n",
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  const { preset } = await loadPreset(path.join(dir, "preset.yaml"));
  const planner = path.join(dir, "capsules", "planner", "murmur.yaml");
  const bot = path.join(dir, "capsules", "bot", "murmur.yaml");
  assert.deepEqual(checkReportKinds(preset), {
    gaps: [
      { manifest: planner, kind: "touch-list", addresses: [{ stage: "Plan", track: null }, { stage: "Replan", track: null }], why: { kind: "listed", kinds: ["plan"] } },
      { manifest: planner, kind: "risk", addresses: [{ stage: "Plan", track: null }], why: { kind: "listed", kinds: ["plan"] } },
      { manifest: bot, kind: "change", addresses: [{ stage: "Ship", track: "bot" }], why: { kind: "no-report-tool" } },
    ],
    unchecked: [
      {
        form: "installed",
        capsule: "demo/team@0.1.0",
        addresses: [
          { stage: "Ship", track: "team" },
          { stage: "Ship", track: "crew" },
        ],
      },
      { form: "installed", capsule: "demo/lead@0.1.0", addresses: [{ stage: "Ship", track: "roster" }] },
    ],
  });
});
