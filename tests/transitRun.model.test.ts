// What each member of a stage's roster runs with, through the tick engine (ADR 0022): a
// member's model, effort and thinking are its manifest's `inference:` values unless roster.yaml
// sets them for that member, key by key. `capsule-starting` and `formation-start` record every
// member's six settings in roster order; the roster launches as written, with nothing copied
// or written; a roster.yaml that no longer reads stalls the card before anything starts; and a
// judge's to_chosen exit picks the model with the track. The fake launcher stands in for mur.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import { createTickEngine, formatEntry, type TickEngine, type TickEntry, type TickReport } from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { makeReportStore, PASSING_PREFLIGHT, type ReportStoreFixture } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeTracksProject, rosterExec, seedCards, type SeedCard, type TracksProjectSpec } from "./support/transitRun.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const WRITER = `# The writer: one manifest, run at several stages.
name: local/writer
version: 0.1.0
inference:
  model: sonnet # what the manifest says
  transport: process
  compaction:
    model: sonnet
`;

interface Setup {
  dir: string;
  board: BoardService;
  launcher: FakeLauncher;
  store: ReportStoreFixture;
  engine: TickEngine;
  manifests: Record<string, string>;
  /** Every roster folder by name: makeTracksProject's one per manifest, and the test's own. */
  rosters: Record<string, string>;
  ids: string[];
}

/** A member of a roster under `<project>/rosters/<name>/`, its capsule `<project>/capsule/<capsule>/`. */
function sourceMember(name: string, capsule: string, settings: Record<string, string> = {}, entry = true): string {
  return `  - name: ${name}\n    source: ../../capsule/${capsule}\n${entry ? "    entry: true\n" : ""}${settingsYaml(settings)}`;
}

function installedMember(name: string, capsule: string, version: string, settings: Record<string, string> = {}, entry = true): string {
  return `  - name: ${name}\n    capsule: ${capsule}\n    version: "${version}"\n${entry ? "    entry: true\n" : ""}${settingsYaml(settings)}`;
}

function settingsYaml(settings: Record<string, string>): string {
  return Object.entries(settings)
    .map(([k, v]) => `    ${k}: ${v}\n`)
    .join("");
}

function rosterYaml(...members: string[]): string {
  return `roster_version: 1\nmembers:\n${members.join("")}`;
}

/** `rosters`: roster.yaml text by folder name, written under `<project>/rosters/` before the preset loads. */
async function setup(spec: TracksProjectSpec, cards: SeedCard[], rosters: Record<string, string> = {}): Promise<Setup> {
  const project = makeTracksProject(spec);
  made.push(project.dir, project.workspaceRoot);
  const all = { ...project.rosters };
  for (const [name, text] of Object.entries(rosters)) {
    const dir = path.join(project.dir, "rosters", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "roster.yaml"), text);
    all[name] = dir;
  }
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const ids = (await seedCards(board, cards)).map((c) => c.cardId);
  const launcher = fakeLauncher();
  const store = makeReportStore();
  made.push(store.stateDir);
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher,
    daemonId: dmn(1),
    reports: store.reader,
    preflight: PASSING_PREFLIGHT,
  });
  return { dir: project.dir, board, launcher, store, engine, manifests: project.manifests, rosters: all, ids };
}

/** The rosters of stagesBoard: Plan's lead sets model haiku, Same's sets the manifest's own model, Installed's lead is installed. */
const STAGE_ROSTERS = {
  "writer-haiku": rosterYaml(sourceMember("lead", "writer", { model: "haiku" })),
  "writer-same": rosterYaml(sourceMember("lead", "writer", { model: "sonnet" })),
  installed: rosterYaml(installedMember("lead", "local/writer", "0.1.0")),
};

/** Plan runs the writer with haiku, Check runs it as the manifest says (sonnet), Same names the manifest's own model. */
function stagesBoard(): TracksProjectSpec {
  return {
    manifests: ["writer", "nomodel"],
    manifestText: { writer: WRITER, nomodel: "name: local/nomodel\nversion: 0.1.0\ninference:\n  transport: process\n" },
    stages: [
      { name: "Plan", executor: rosterExec("writer-haiku"), advance_on: "executor_success" },
      { name: "Check", executor: rosterExec("writer"), advance_on: "executor_success" },
      { name: "Same", executor: rosterExec("writer-same"), advance_on: "executor_success" },
      { name: "Bare", executor: rosterExec("nomodel"), advance_on: "executor_success" },
      { name: "Installed", executor: rosterExec("installed"), advance_on: "executor_success" },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  };
}

function rosterOf(s: Setup, i: number): string {
  return s.launcher.launches[i].request.rosterDir;
}

async function finish(s: Setup, i: number, deliverables: { name: string; kind: string; uri: string }[] = [], files: Record<string, string> = {}): Promise<TickReport> {
  const launch = s.launcher.launches[i];
  const ws = launch.request.workdir!;
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(ws, name), text);
  s.store.write(launch.reportSessionId, { outcome: "success", summary: "Done.", deliverables });
  s.launcher.end(i);
  return await s.engine.tick();
}

async function eventsOf(s: Setup, cardId: string, kind: string): Promise<BoardEvent[]> {
  return (await s.board.listEvents({ cardId })).filter((e) => e.kind === kind);
}

const payloads = async (s: Setup, cardId: string, kind: string) => (await eventsOf(s, cardId, kind)).map((e) => e.payload as Record<string, unknown>);
const sha = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** Every file under `dir`, relative and sorted. */
function filesUnder(dir: string): string[] {
  return (fs.readdirSync(dir, { recursive: true }) as string[]).filter((n) => fs.statSync(path.join(dir, n)).isFile()).sort();
}

function find<K extends TickEntry["kind"]>(report: TickReport, kind: K, number = 1): Extract<TickEntry, { kind: K }> {
  const entry = report.entries.find((e) => e.kind === kind && "number" in e && e.number === number);
  assert.ok(entry, `no ${kind} entry for card ${number} in ${report.entries.map(formatEntry).join("\n")}`);
  return entry as Extract<TickEntry, { kind: K }>;
}

type Settings = [model: string | null, modelFrom: string | null, effort: string | null, effortFrom: string | null, thinking: string | null, thinkingFrom: string | null];

/** One member's entry in `memberSettings`. */
function member(name: string, entry: boolean, [model, modelFrom, effort, effortFrom, thinking, thinkingFrom]: Settings) {
  return { name, entry, model, modelFrom, effort, effortFrom, thinking, thinkingFrom };
}

const NONE: Settings = [null, null, null, null, null, null];

// ── S3: the roster launches as written ──────────────────────────────────────

test("S3: a member's model in roster.yaml launches the roster as written; no manifest or roster is written or copied", async () => {
  const s = await setup(stagesBoard(), [{ title: "One", stage: "Plan" }], STAGE_ROSTERS);
  try {
    const original = s.manifests.writer;
    const capsuleDir = path.dirname(original);
    const rosterFile = path.join(s.rosters["writer-haiku"], "roster.yaml");
    const before = { manifest: sha(original), roster: sha(rosterFile), capsule: filesUnder(capsuleDir), roster_dir: filesUnder(s.rosters["writer-haiku"]) };
    await s.engine.tick();
    assert.equal(rosterOf(s, 0), s.rosters["writer-haiku"]);

    // Check runs the writer's own roster.
    await finish(s, 0);
    assert.equal(s.launcher.launches.length, 2);
    assert.equal(rosterOf(s, 1), s.rosters.writer);
    assert.deepEqual(
      { manifest: sha(original), roster: sha(rosterFile), capsule: filesUnder(capsuleDir), roster_dir: filesUnder(s.rosters["writer-haiku"]) },
      before,
    );
    for (const p of await payloads(s, s.ids[0], "capsule-starting")) assert.equal("launchCopy" in p, false, "no launch copy without a learned memory limit");
  } finally {
    await s.board.close();
  }
});

// ── S4: what each start records ─────────────────────────────────────────────

test("S4: capsule-starting and formation-start record each member's model and where it came from", async () => {
  const s = await setup(stagesBoard(), [{ title: "One", stage: "Plan" }], STAGE_ROSTERS);
  try {
    const [cardId] = s.ids;
    await s.engine.tick();
    for (const next of ["Check", "Same", "Bare", "Installed", "Done"]) {
      const t = await finish(s, s.launcher.launches.length - 1);
      assert.equal(find(t, "advanced").to, next);
    }
    const pick = (p: Record<string, unknown>) => ({ track: p.track, roster: p.roster, members: p.members, memberSettings: p.memberSettings });
    // The writer sets no effort or thinking, and no roster here does: all null (6a489f68).
    const expected = [
      { track: "Plan", roster: s.rosters["writer-haiku"], members: 1, memberSettings: [member("lead", true, ["haiku", "roster", null, null, null, null])] },
      { track: "Check", roster: s.rosters.writer, members: 1, memberSettings: [member("lead", true, ["sonnet", "manifest", null, null, null, null])] },
      // roster.yaml names the manifest's own model: the model is still roster.yaml's.
      { track: "Same", roster: s.rosters["writer-same"], members: 1, memberSettings: [member("lead", true, ["sonnet", "roster", null, null, null, null])] },
      { track: "Bare", roster: s.rosters.nomodel, members: 1, memberSettings: [member("lead", true, NONE)] },
      // An installed member's manifest is inside its artifact: what roster.yaml leaves unset is unknown.
      { track: "Installed", roster: s.rosters.installed, members: 1, memberSettings: [member("lead", true, NONE)] },
    ];
    assert.deepEqual((await payloads(s, cardId, "capsule-starting")).map(pick), expected);
    assert.deepEqual((await payloads(s, cardId, "formation-start")).map(pick), expected);
    assert.deepEqual(
      s.launcher.launches.map((l) => l.request.rosterDir),
      expected.map((e) => e.roster),
    );
    assert.deepEqual(await eventsOf(s, cardId, "capsule-spawned"), [], "no single capsule start");
  } finally {
    await s.board.close();
  }
});

// ── S4 (6a489f68): effort and thinking per member ───────────────────────────

const EFFORT_WRITER = `# One manifest, run cheap and careful.
name: local/writer
version: 0.1.0
inference:
  model: sonnet
  transport: process
  effort: medium
`;

test("S4: Draft's member sets effort, Check's sets model and thinking, Plain's sets nothing; each start records the six settings, key by key", async () => {
  const s = await setup(
    {
      manifests: ["writer"],
      manifestText: { writer: EFFORT_WRITER },
      stages: [
        { name: "Draft", executor: rosterExec("draft"), advance_on: "executor_success" },
        { name: "Check", executor: rosterExec("check"), advance_on: "executor_success" },
        { name: "Plain", executor: rosterExec("writer"), advance_on: "executor_success" },
        { name: "Done", executor: null, advance_on: "manual" },
      ],
    },
    [{ title: "One", stage: "Draft" }],
    {
      draft: rosterYaml(sourceMember("lead", "writer", { effort: "low" })),
      check: rosterYaml(sourceMember("lead", "writer", { model: "haiku", thinking: "enabled" })),
    },
  );
  try {
    const [cardId] = s.ids;
    const original = s.manifests.writer;
    const before = sha(original);
    await s.engine.tick();
    for (const next of ["Check", "Plain", "Done"]) {
      const t = await finish(s, s.launcher.launches.length - 1);
      assert.equal(find(t, "advanced").to, next);
    }
    assert.deepEqual([0, 1, 2].map((i) => rosterOf(s, i)), [s.rosters.draft, s.rosters.check, s.rosters.writer]);
    assert.equal(sha(original), before, "the manifest's bytes are unchanged");

    const six = (p: Record<string, unknown>) => [p.track, p.memberSettings];
    // Each key roster.yaml sets replaces only that key: Check still runs the manifest's effort.
    const expected = [
      ["Draft", [member("lead", true, ["sonnet", "manifest", "low", "roster", null, null])]],
      ["Check", [member("lead", true, ["haiku", "roster", "medium", "manifest", "enabled", "roster"])]],
      ["Plain", [member("lead", true, ["sonnet", "manifest", "medium", "manifest", null, null])]],
    ];
    assert.deepEqual((await payloads(s, cardId, "capsule-starting")).map(six), expected);
    assert.deepEqual((await payloads(s, cardId, "formation-start")).map(six), expected);
  } finally {
    await s.board.close();
  }
});

test("S4: a track's roster sets effort and thinking as a stage's does", async () => {
  const s = await setup(
    {
      manifests: ["writer"],
      manifestText: { writer: EFFORT_WRITER },
      stages: [
        {
          name: "Prove",
          mode: "fan_out",
          tracks: [
            { name: "quick", executor: rosterExec("quick") },
            { name: "careful", executor: rosterExec("careful") },
          ],
          advance_on: "executor_success",
        },
        { name: "Done", join: "all", executor: null, advance_on: "manual" },
      ],
    },
    [{ title: "One", stage: "Prove" }],
    {
      quick: rosterYaml(sourceMember("lead", "writer", { effort: "low", thinking: "disabled" })),
      careful: rosterYaml(sourceMember("lead", "writer", { effort: "high" })),
    },
  );
  try {
    const [cardId] = s.ids;
    await s.engine.tick();
    const byTrack = (kind: string) => payloads(s, cardId, kind).then((ps) => Object.fromEntries(ps.map((p) => [p.track, p.memberSettings])));
    const expected = {
      "Prove.quick": [member("lead", true, ["sonnet", "manifest", "low", "roster", "disabled", "roster"])],
      "Prove.careful": [member("lead", true, ["sonnet", "manifest", "high", "roster", null, null])],
    };
    assert.deepEqual(await byTrack("capsule-starting"), expected);
    assert.deepEqual(await byTrack("formation-start"), expected);
  } finally {
    await s.board.close();
  }
});

test("S4: a team's starts record every member in roster order, the entry marked, each with its own settings", async () => {
  const s = await setup(
    {
      manifests: ["writer"],
      manifestText: { writer: EFFORT_WRITER },
      stages: [
        { name: "Panel", executor: rosterExec("panel"), advance_on: "executor_success" },
        { name: "Done", executor: null, advance_on: "manual" },
      ],
    },
    [{ title: "One", stage: "Panel" }],
    {
      panel: rosterYaml(
        sourceMember("reviewer", "writer", { model: "haiku" }, false),
        sourceMember("lead", "writer", { effort: "high", thinking: "enabled" }),
        installedMember("judge", "local/judge", "0.1.0", { model: "opus" }, false),
      ),
    },
  );
  try {
    const [cardId] = s.ids;
    await s.engine.tick();
    const expected = [
      member("reviewer", false, ["haiku", "roster", "medium", "manifest", null, null]),
      member("lead", true, ["sonnet", "manifest", "high", "roster", "enabled", "roster"]),
      member("judge", false, ["opus", "roster", null, null, null, null]),
    ];
    const [starting] = await payloads(s, cardId, "capsule-starting");
    const [start] = await payloads(s, cardId, "formation-start");
    assert.deepEqual([starting.members, starting.memberSettings], [3, expected]);
    assert.deepEqual([start.members, start.memberSettings], [3, expected]);
  } finally {
    await s.board.close();
  }
});

// ── S5: a roster that no longer reads ───────────────────────────────────────

test("S5: a roster.yaml that no longer reads stalls the card before anything starts", async () => {
  const s = await setup(stagesBoard(), [{ title: "One", stage: "Plan" }], STAGE_ROSTERS);
  try {
    const [cardId] = s.ids;
    const rosterFile = path.join(s.rosters["writer-haiku"], "roster.yaml");
    // Loaded with a member's model; edited since to one that is not a model id.
    fs.writeFileSync(rosterFile, rosterYaml(sourceMember("lead", "writer", { model: '"not a model"' })));
    const t = await s.engine.tick();
    const stalled = find(t, "stalled");
    assert.ok(stalled.reason.includes(rosterFile), stalled.reason);
    assert.match(stalled.reason, /model "not a model" is not a model id/);
    assert.equal(s.launcher.launches.length, 0);
    assert.deepEqual(await eventsOf(s, cardId, "capsule-starting"), []);
    const [event] = await eventsOf(s, cardId, "card-stalled");
    assert.equal((event.payload as { reason?: string }).reason, stalled.reason);
  } finally {
    await s.board.close();
  }
});

// ── S6: the judge picks the model with the track ────────────────────────────

test("S6: a judge's to_chosen exit picks Prove.careful (opus) or Prove.quick (haiku), both running one manifest", async () => {
  const board: TracksProjectSpec = {
    manifests: ["judge", "writer"],
    manifestText: { writer: WRITER },
    top: { deliverable_kinds: [{ name: "plan" }] },
    stages: [
      {
        name: "Judge",
        executor: rosterExec("judge"),
        produces: ["plan"],
        advance_on: "executor_success",
        on_outcome: { success: { to_chosen: { by: "plan", allowed: ["Prove.careful", "Prove.quick"] } } },
      },
      {
        name: "Prove",
        mode: "branch",
        default_track: "quick",
        tracks: [
          { name: "careful", executor: rosterExec("careful") },
          { name: "quick", executor: rosterExec("quick") },
        ],
        advance_on: "executor_success",
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  };
  const rosters = {
    careful: rosterYaml(sourceMember("lead", "writer", { model: "opus" })),
    quick: rosterYaml(sourceMember("lead", "writer", { model: "haiku" })),
  };
  for (const [track, model] of [
    ["careful", "opus"],
    ["quick", "haiku"],
  ] as const) {
    const s = await setup(board, [{ title: "Risky", stage: "Judge" }], rosters);
    try {
      const [cardId] = s.ids;
      const before = sha(s.manifests.writer);
      await s.engine.tick();
      assert.equal(rosterOf(s, 0), s.rosters.judge);
      const t = await finish(s, 0, [{ name: "plan", kind: "plan", uri: "plan.md" }], { "plan.md": `Track: Prove.${track}\n` });
      assert.equal(find(t, "routed").to, `Prove.${track}`);
      assert.equal(rosterOf(s, 1), s.rosters[track]);
      const [start] = (await payloads(s, cardId, "formation-start")).filter((p) => p.track === `Prove.${track}`);
      assert.deepEqual(start.memberSettings, [member("lead", true, [model, "roster", null, null, null, null])]);
      assert.equal(sha(s.manifests.writer), before);
    } finally {
      await s.board.close();
    }
  }
});
