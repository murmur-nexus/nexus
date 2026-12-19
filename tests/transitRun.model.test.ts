// A preset's executor.model, effort and thinking through the tick engine (d3497c63, 6a489f68):
// the run launches a copy of its manifest beside it that differs only in its inference settings, the original is never
// written, every capsule start records the model and where it came from, a copy that
// cannot be prepared stalls the card before anything starts, and a judge's to_chosen exit
// picks the model with the track. The fake launcher stands in for mur.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";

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
  ids: string[];
}

async function setup(spec: TracksProjectSpec, cards: SeedCard[]): Promise<Setup> {
  const project = makeTracksProject(spec);
  made.push(project.dir, project.workspaceRoot);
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
  return { dir: project.dir, board, launcher, store, engine, manifests: project.manifests, ids };
}

/** Plan runs the writer with haiku, Check runs it as the manifest says (sonnet), Same names the manifest's own model. */
function stagesBoard(): TracksProjectSpec {
  return {
    manifests: ["writer", "nomodel"],
    manifestText: { writer: WRITER, nomodel: "name: local/nomodel\nversion: 0.1.0\ninference:\n  transport: process\n" },
    stages: [
      { name: "Plan", executor: rosterExec("writer", { model: "haiku" }), advance_on: "executor_success" },
      { name: "Check", executor: rosterExec("writer"), advance_on: "executor_success" },
      { name: "Same", executor: rosterExec("writer", { model: "sonnet" }), advance_on: "executor_success" },
      { name: "Bare", executor: rosterExec("nomodel"), advance_on: "executor_success" },
      {
        name: "Installed",
        executor: { type: "roster", roster: { capsule: "local/writer", version: "0.1.0" }, template: "../../templates/brief.md", stage_intent: "x" },
        advance_on: "executor_success",
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  };
}

function manifestOf(s: Setup, i: number): string {
  const launch = s.launcher.launches[i];
  assert.equal(launch.kind, "single");
  return launch.kind === "single" ? launch.request.manifestPath! : "";
}

async function finish(s: Setup, i: number, deliverables: { name: string; kind: string; uri: string }[] = [], files: Record<string, string> = {}): Promise<TickReport> {
  const launch = s.launcher.launches[i];
  const ws = launch.kind === "single" ? launch.request.workdir! : "";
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
const copiesIn = (dir: string) => fs.readdirSync(dir).filter((n) => n.includes(".nexus-model-")).sort();

function find<K extends TickEntry["kind"]>(report: TickReport, kind: K, number = 1): Extract<TickEntry, { kind: K }> {
  const entry = report.entries.find((e) => e.kind === kind && "number" in e && e.number === number);
  assert.ok(entry, `no ${kind} entry for card ${number} in ${report.entries.map(formatEntry).join("\n")}`);
  return entry as Extract<TickEntry, { kind: K }>;
}

// ── S3: the copy ────────────────────────────────────────────────────────────

test("S3: a stage with model: haiku launches a sibling copy that differs only in inference.model; the original is never written", async () => {
  const s = await setup(stagesBoard(), [{ title: "One", stage: "Plan" }]);
  try {
    const original = s.manifests.writer;
    const before = sha(original);
    await s.engine.tick();
    const copy = manifestOf(s, 0);
    assert.equal(path.dirname(copy), path.dirname(original));
    assert.match(path.basename(copy), /^writer\.nexus-model-[0-9a-f]{12}\.yaml$/);
    assert.deepEqual(copiesIn(path.dirname(original)), [path.basename(copy)]);
    const text = fs.readFileSync(copy, "utf8");
    assert.equal(text, WRITER.replace("  model: sonnet # what", "  model: haiku # what"));
    const parsedOriginal = parse(WRITER) as { inference: Record<string, unknown> };
    assert.deepEqual(parse(text), { ...parsedOriginal, inference: { ...parsedOriginal.inference, model: "haiku" } });
    assert.equal((fs.statSync(copy).mode & 0o777).toString(8), "644");
    assert.equal(sha(original), before);
    // No temporary file is left beside it.
    assert.deepEqual(fs.readdirSync(path.dirname(original)).filter((n) => n.endsWith(".tmp")), []);

    // Check runs the same manifest as written.
    await finish(s, 0);
    assert.equal(s.launcher.launches.length, 2);
    assert.equal(manifestOf(s, 1), original);
    assert.equal(sha(original), before);
  } finally {
    await s.board.close();
  }
});

test("S3: a second run of the same manifest and model reuses the copy; a copy whose text differs is written again", async () => {
  const s = await setup(stagesBoard(), [
    { title: "One", stage: "Plan" },
    { title: "Two", stage: "Plan" },
  ]);
  try {
    await s.engine.tick();
    assert.equal(s.launcher.launches.length, 2);
    const copy = manifestOf(s, 0);
    assert.equal(manifestOf(s, 1), copy);
    assert.equal(copiesIn(path.dirname(copy)).length, 1);
    const text = fs.readFileSync(copy, "utf8");

    // Something clobbered the copy: the next run of it writes it back.
    fs.writeFileSync(copy, "garbage\n");
    await finish(s, 0);
    assert.equal(manifestOf(s, 2), s.manifests.writer, "card 1 went on to Check, which runs the original");
    assert.equal(fs.readFileSync(copy, "utf8"), "garbage\n", "Check does not touch the copy");
    await seedCards(s.board, [{ title: "Three", stage: "Plan" }]);
    await s.engine.tick();
    const three = s.launcher.launches.findIndex((l, i) => i > 2 && l.kind === "single" && l.request.manifestPath === copy);
    assert.ok(three > 2, "card 3 runs Plan from the copy");
    assert.equal(fs.readFileSync(copy, "utf8"), text);
    assert.equal(copiesIn(path.dirname(copy)).length, 1);
  } finally {
    await s.board.close();
  }
});

// ── S4: what each start records ─────────────────────────────────────────────

test("S4: capsule-starting and capsule-spawned record model, modelFrom and, for a copy, modelManifest", async () => {
  const s = await setup(stagesBoard(), [{ title: "One", stage: "Plan" }]);
  try {
    const [cardId] = s.ids;
    const original = s.manifests.writer;
    await s.engine.tick();
    const copy = manifestOf(s, 0);
    for (const next of ["Check", "Same", "Bare", "Installed", "Done"]) {
      const t = await finish(s, s.launcher.launches.length - 1);
      assert.equal(find(t, "advanced").to, next);
    }
    const pick = (p: Record<string, unknown>) => ({
      track: p.track,
      manifest: p.manifest,
      capsule: p.capsule,
      model: p.model,
      modelFrom: p.modelFrom,
      modelManifest: p.modelManifest,
      hasModelManifest: "modelManifest" in p,
      // The writer sets no effort or thinking, and no stage here does: all null (6a489f68).
      settings: [p.effort, p.effortFrom, p.thinking, p.thinkingFrom],
    });
    const none = [null, null, null, null];
    const expected = [
      { track: "Plan", manifest: original, capsule: undefined, model: "haiku", modelFrom: "preset", modelManifest: copy, hasModelManifest: true, settings: none },
      { track: "Check", manifest: original, capsule: undefined, model: "sonnet", modelFrom: "manifest", modelManifest: undefined, hasModelManifest: false, settings: none },
      // The preset names the manifest's own model: the original launches, and the model is still the preset's.
      { track: "Same", manifest: original, capsule: undefined, model: "sonnet", modelFrom: "preset", modelManifest: undefined, hasModelManifest: false, settings: none },
      { track: "Bare", manifest: s.manifests.nomodel, capsule: undefined, model: null, modelFrom: null, modelManifest: undefined, hasModelManifest: false, settings: none },
      { track: "Installed", manifest: undefined, capsule: "local/writer", model: null, modelFrom: null, modelManifest: undefined, hasModelManifest: false, settings: none },
    ];
    assert.deepEqual((await payloads(s, cardId, "capsule-starting")).map(pick), expected);
    assert.deepEqual((await payloads(s, cardId, "capsule-spawned")).map(pick), expected);
    assert.deepEqual(
      s.launcher.launches.map((l) => (l.kind === "single" ? (l.request.manifestPath ?? null) : null)),
      [copy, original, original, s.manifests.nomodel, null],
    );
  } finally {
    await s.board.close();
  }
});

// ── S4 (6a489f68): effort and thinking per stage ────────────────────────────

const EFFORT_WRITER = `# One manifest, run cheap and careful.
name: local/writer
version: 0.1.0
inference:
  model: sonnet
  transport: process
  effort: medium
`;

test("S4: Draft sets effort, Check sets model and thinking, Plain sets nothing; each start records the six settings and the original is never written", async () => {
  const s = await setup(
    {
      manifests: ["writer"],
      manifestText: { writer: EFFORT_WRITER },
      stages: [
        { name: "Draft", executor: rosterExec("writer", { effort: "low" }), advance_on: "executor_success" },
        { name: "Check", executor: rosterExec("writer", { model: "haiku", thinking: "enabled" }), advance_on: "executor_success" },
        { name: "Plain", executor: rosterExec("writer"), advance_on: "executor_success" },
        { name: "Done", executor: null, advance_on: "manual" },
      ],
    },
    [{ title: "One", stage: "Draft" }],
  );
  try {
    const [cardId] = s.ids;
    const original = s.manifests.writer;
    const sha = crypto.createHash("sha256").update(fs.readFileSync(original)).digest("hex");
    await s.engine.tick();
    for (const next of ["Check", "Plain", "Done"]) {
      const t = await finish(s, s.launcher.launches.length - 1);
      assert.equal(find(t, "advanced").to, next);
    }
    const [draft, check, plain] = [0, 1, 2].map((i) => manifestOf(s, i));
    assert.equal(plain, original);
    for (const copy of [draft, check]) assert.match(path.basename(copy), /^writer\.nexus-model-[0-9a-f]{12}\.yaml$/);
    assert.notEqual(draft, check);
    const inference = (file: string) => (parse(fs.readFileSync(file, "utf8")) as { inference: Record<string, unknown> }).inference;
    assert.deepEqual(inference(draft), { model: "sonnet", transport: "process", effort: "low" });
    assert.deepEqual(inference(check), { model: "haiku", transport: "process", thinking: "enabled" });
    assert.equal(crypto.createHash("sha256").update(fs.readFileSync(original)).digest("hex"), sha, "the original's bytes are unchanged");

    const six = (p: Record<string, unknown>) => [p.track, p.model, p.modelFrom, p.effort, p.effortFrom, p.thinking, p.thinkingFrom, p.modelManifest];
    const expected = [
      ["Draft", "sonnet", "manifest", "low", "preset", null, null, draft],
      ["Check", "haiku", "preset", null, null, "enabled", "preset", check],
      ["Plain", "sonnet", "manifest", "medium", "manifest", null, null, undefined],
    ];
    assert.deepEqual((await payloads(s, cardId, "capsule-starting")).map(six), expected);
    assert.deepEqual((await payloads(s, cardId, "capsule-spawned")).map(six), expected);
  } finally {
    await s.board.close();
  }
});

test("S4: a track's executor sets effort and thinking as a stage's does", async () => {
  const s = await setup(
    {
      manifests: ["writer"],
      manifestText: { writer: EFFORT_WRITER },
      stages: [
        {
          name: "Prove",
          mode: "fan_out",
          tracks: [
            { name: "quick", executor: rosterExec("writer", { effort: "low", thinking: "disabled" }) },
            { name: "careful", executor: rosterExec("writer", { effort: "high" }) },
          ],
          advance_on: "executor_success",
        },
        { name: "Done", join: "all", executor: null, advance_on: "manual" },
      ],
    },
    [{ title: "One", stage: "Prove" }],
  );
  try {
    const [cardId] = s.ids;
    await s.engine.tick();
    const byTrack = Object.fromEntries(
      (await payloads(s, cardId, "capsule-starting")).map((p) => [p.track, [p.model, p.modelFrom, p.effort, p.effortFrom, p.thinking, p.thinkingFrom]]),
    );
    assert.deepEqual(byTrack, {
      "Prove.quick": ["sonnet", "manifest", "low", "preset", "disabled", "preset"],
      "Prove.careful": ["sonnet", "manifest", "high", "preset", null, null],
    });
  } finally {
    await s.board.close();
  }
});

// ── S5: a copy that cannot be prepared ──────────────────────────────────────

test("S5: a manifest that no longer has an inference block stalls the card before anything starts", async () => {
  const s = await setup(stagesBoard(), [{ title: "One", stage: "Plan" }]);
  try {
    const [cardId] = s.ids;
    const original = s.manifests.writer;
    // Loaded with an inference block; edited since.
    fs.writeFileSync(original, "name: local/writer\nversion: 0.1.0\n");
    const t = await s.engine.tick();
    const stalled = find(t, "stalled");
    const expected = `the manifest with the preset's inference settings could not be prepared: ${original}: manifest has no inference: block, so it runs no model`;
    assert.equal(stalled.reason, expected);
    assert.equal(s.launcher.launches.length, 0);
    assert.deepEqual(await eventsOf(s, cardId, "capsule-starting"), []);
    const [event] = await eventsOf(s, cardId, "card-stalled");
    assert.equal((event.payload as { reason?: string }).reason, expected);
    assert.deepEqual(copiesIn(path.dirname(original)), []);
    assert.equal(fs.readFileSync(original, "utf8"), "name: local/writer\nversion: 0.1.0\n");
  } finally {
    await s.board.close();
  }
});

test("S5: a file system error writing the copy stalls the card with the error, and leaves no temporary file", async () => {
  const s = await setup(stagesBoard(), [{ title: "One", stage: "Plan" }]);
  try {
    const [cardId] = s.ids;
    const dir = path.dirname(s.manifests.writer);
    // A directory where the copy goes: the rename over it fails.
    const { modelManifestPath, applyInferenceOverride } = await import("../src/manifestOverlay.js");
    const target = modelManifestPath(s.manifests.writer, applyInferenceOverride(WRITER, { model: "haiku", effort: null, thinking: null }).text);
    fs.mkdirSync(path.join(target, "inside"), { recursive: true });
    const t = await s.engine.tick();
    const stalled = find(t, "stalled");
    assert.ok(stalled.reason.startsWith(`the manifest with the preset's inference settings could not be prepared: ${s.manifests.writer}: `), stalled.reason);
    assert.equal(s.launcher.launches.length, 0);
    assert.deepEqual(await eventsOf(s, cardId, "capsule-starting"), []);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")), []);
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
          { name: "careful", executor: rosterExec("writer", { model: "opus" }) },
          { name: "quick", executor: rosterExec("writer", { model: "haiku" }) },
        ],
        advance_on: "executor_success",
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  };
  for (const [track, model] of [
    ["careful", "opus"],
    ["quick", "haiku"],
  ] as const) {
    const s = await setup(board, [{ title: "Risky", stage: "Judge" }]);
    try {
      const [cardId] = s.ids;
      await s.engine.tick();
      assert.equal(manifestOf(s, 0), s.manifests.judge);
      const t = await finish(s, 0, [{ name: "plan", kind: "plan", uri: "plan.md" }], { "plan.md": `Track: Prove.${track}\n` });
      assert.equal(find(t, "routed").to, `Prove.${track}`);
      const launched = manifestOf(s, 1);
      assert.notEqual(launched, s.manifests.writer);
      assert.equal((parse(fs.readFileSync(launched, "utf8")) as { inference: { model: string } }).inference.model, model);
      const [spawned] = (await payloads(s, cardId, "capsule-spawned")).filter((p) => p.track === `Prove.${track}`);
      assert.deepEqual([spawned.model, spawned.modelFrom, spawned.modelManifest, spawned.manifest], [model, "preset", launched, s.manifests.writer]);
    } finally {
      await s.board.close();
    }
  }
});
