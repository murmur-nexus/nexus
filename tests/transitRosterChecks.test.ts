// S9: the checks that read one manifest read every roster member: the merge trailer
// warning, the report-kinds check (the lead's), a roster's caps, and capacity suggestions.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import { GITHUB_TOOL_ARTIFACT } from "../src/artifactNames.js";
import type { RunProfile } from "../src/transit/board/index.js";
import { suggestionLines, type SuggestionInput } from "../src/transit/capacitySuggestions.js";
import { checkReportKinds, loadPresetText } from "../src/transit/preset/index.js";
import { capsOf, DEFAULT_CORES_PER_CAPSULE, MUR_DEFAULT_CGROUP_MEMORY_BYTES } from "../src/transit/resources/caps.js";

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-checks-")));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");
const GiB = 2 ** 30;

function write(rel: string, text: string): string {
  const file = path.join(DIR, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

write("brief.md", "{{card}}\n");

const MERGER = `name: local/merger
version: 0.1.0
artifacts:
  - name: ${GITHUB_TOOL_ARTIFACT}
    runtime: tool
    config:
      allow_merge: true
  - name: murmur/tool-report
    runtime: tool
    config:
      deliverables:
        kinds: [plan]
capabilities:
  resources:
    cgroup_memory_bytes: ${2 * GiB}
    cgroup_cpu_percent: 150
`;
const MERGER_MANIFEST = write("capsules/merger/murmur.yaml", MERGER);
const SOURCE_ROSTER = write(
  "rosters/merge/roster.yaml",
  "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/merger\n    entry: true\n  - name: peer\n    capsule: local/peer\n    version: 0.1.0\n",
);
const ONE_ROSTER = write("rosters/one/roster.yaml", "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/merger\n    entry: true\n");
write(
  "rosters/installed/roster.yaml",
  "roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/lead\n    version: 0.1.0\n    entry: true\n  - name: helper\n    source: ../../capsules/merger\n",
);

function presetText(stages: Record<string, unknown>[], top: Record<string, unknown> = {}): string {
  return stringify({
    version: 2,
    name: "Checks",
    workspace_provider: { type: "none" },
    deliverable_kinds: [
      { name: "plan", label: "Plan" },
      { name: "risk", label: "Risk" },
    ],
    ...top,
    stages: [{ name: "Backlog", executor: null, advance_on: "manual" }, ...stages, { name: "Done", executor: null, advance_on: "manual" }],
  });
}
const team = (name: string, rel: string, produces: string[] = []) => ({
  name,
  executor: { type: "roster", roster: { path: rel }, template: "brief.md" },
  advance_on: "executor_success",
  ...(produces.length === 0 ? {} : { produces }),
});

const load = (text: string) => loadPresetText(text, { file: FILE, baseDir: DIR });

test("S9: a source: member that merges with no merge_trailer warns at the roster's path, naming its murmur.yaml", async () => {
  const text = presetText([team("Ship", "rosters/merge")], { commit_identity: { co_author: "Helper <helper@example.invalid>" } });
  const { warnings } = await load(text);
  const found = warnings.filter((w) => w.field === "commit_identity");
  assert.equal(found.length, 1, JSON.stringify(warnings));
  const [w] = found;
  assert.equal(w.stage, "Ship");
  assert.ok(w.message.startsWith(`${MERGER_MANIFEST} merges pull requests through ${GITHUB_TOOL_ARTIFACT} with no merge_trailer`), w.message);
  const line = text.split("\n").findIndex((l) => l.includes("path: rosters/merge")) + 1;
  assert.equal(w.line, line);
});

test("S9: the report-kinds check reads a source: lead's kinds; an installed lead stays unchecked", async () => {
  const { preset } = await load(presetText([team("Plan", "rosters/merge", ["plan", "risk"]), team("Other", "rosters/installed", ["risk"])]));
  assert.deepEqual(checkReportKinds(preset), {
    gaps: [{ manifest: MERGER_MANIFEST, kind: "risk", addresses: [{ stage: "Plan", track: null }], why: { kind: "listed", kinds: ["plan"] } }],
    unchecked: [{ form: "installed", capsule: "local/lead@0.1.0", addresses: [{ stage: "Other", track: null }] }],
  });
});

test("S9: a roster's caps are the sum of a source: member's declared limits and mur's defaults for an installed one, naming it", () => {
  assert.deepEqual(capsOf({ kind: "roster", dir: path.dirname(SOURCE_ROSTER), file: SOURCE_ROSTER }, 2), {
    memoryBytes: 2 * GiB + MUR_DEFAULT_CGROUP_MEMORY_BYTES,
    cores: 1.5 + DEFAULT_CORES_PER_CAPSULE,
    note: "member peer uses mur's defaults: an installed member's manifest is not readable here (mur prints no installed capsule's manifest), nor is a source: member's that does not read",
  });
  assert.deepEqual(capsOf({ kind: "roster", dir: path.dirname(ONE_ROSTER), file: ONE_ROSTER }, 1), { memoryBytes: 2 * GiB, cores: 1.5 });
});

function profile(address: string, n: number): RunProfile {
  return {
    profileId: `p${n}`,
    cardId: "crd_1",
    stage: address,
    address,
    capsuleKey: "k",
    runId: `run_${n}`,
    fence: 1,
    startedAt: 0,
    endedAt: 60_000,
    memoryPeakBytes: 3 * GiB,
    cpuUsec: 60_000_000,
    rampMs: null,
    unmeasured: null,
    wholeScope: true,
    peakCoresMilli: 1200,
  } as RunProfile;
}

const LIMITS: SuggestionInput["limits"] = {
  source: null,
  upgrade: null,
  of: () => ({ memory: { kind: "edit", why: "no package" }, cpu: { kind: "edit", why: "no package" } }),
};

test("S9: a one member source: roster gets the suggestions of its manifest; two or more members get one line", () => {
  const input = (roster: SuggestionInput["addresses"][number]["roster"]): SuggestionInput => ({
    projectDir: DIR,
    addresses: [{ address: "Build", roster, profiles: [profile("Build", 1)] }],
    vcpus: null,
    limits: LIMITS,
  });
  const oneMember = suggestionLines(input({ kind: "roster", dir: path.dirname(ONE_ROSTER), file: ONE_ROSTER }));
  assert.deepEqual(oneMember.slice(1), [
    "  Build  measured in 1 run: peak 3.2 GB, 1.2 cores",
    "    memory  4608 MiB, based on 1 run (now 2 GiB, reached by a run): set capabilities.resources.cgroup_memory_bytes: 4831838208 in capsules/merger/murmur.yaml; no --set applies it: no package",
    "    cpu  2.0 cores, based on 1 run (now 1.5 cores): set capabilities.resources.cgroup_cpu_percent: 200 in capsules/merger/murmur.yaml; no --set applies it: no package",
  ]);

  const two = suggestionLines(input({ kind: "roster", dir: path.dirname(SOURCE_ROSTER), file: SOURCE_ROSTER }));
  assert.deepEqual(two.slice(2), [
    "    Build: the measured peak is the whole formation's (2 members) and is not split among members; set each member's limits in its own murmur.yaml",
  ]);
  assert.match(two[1], /^ {2}Build {2}measured in 1 run: .*, for the whole team$/);
});
