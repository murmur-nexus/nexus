// The daemon's preset reload: what a changed preset file does to later ticks,
// what a run already in flight keeps, and what a broken edit leaves in force.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { parse, stringify } from "yaml";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import {
  applyPresetCheck,
  createTickEngine,
  LEASE_GRACE_MS,
  presetDigest,
  presetReloader,
  type TickEngine,
  type TickEntry,
  type TickReport,
} from "../src/transit/run/index.js";
import { formatIssue, type Preset, type PresetIssue } from "../src/transit/preset/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { fakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec } from "./support/transitRun.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";

interface Setup {
  dir: string;
  presetFile: string;
  /** presetDigest of the preset file, taken before its first load. */
  seen: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: TickEngine;
}

async function setup(spec: RunProjectSpec, cards: { title: string; stage: string }[], clock?: () => number): Promise<Setup> {
  const project = makeRunProject(spec);
  const seen = presetDigest(project.presetFile);
  const board = await openBoard({ projectDir: project.dir, ...(clock ? { clock } : {}) });
  const preset = await loadTestPreset(project.presetFile);
  await seedCards(board, cards);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  return { dir: project.dir, presetFile: project.presetFile, seen, board, preset, launcher, engine };
}

/** Rewrites the preset file through `edit` on its parsed YAML. */
function editPreset(file: string, edit: (doc: { stages: Record<string, any>[] } & Record<string, unknown>) => void): void {
  const doc = parse(fs.readFileSync(file, "utf8"));
  edit(doc);
  fs.writeFileSync(file, stringify(doc));
}

function stageOf(doc: { stages: Record<string, any>[] }, name: string): Record<string, any> {
  const stage = doc.stages.find((s) => s.name === name);
  assert.ok(stage, `no stage ${name}`);
  return stage;
}

function kinds(report: TickReport): string[] {
  return report.entries.map((e) => e.kind);
}

function find<K extends TickEntry["kind"]>(report: TickReport, kind: K, number?: number): Extract<TickEntry, { kind: K }> {
  const entry = report.entries.find((e) => e.kind === kind && (number === undefined || ("number" in e && e.number === number)));
  assert.ok(entry, `no ${kind} entry${number === undefined ? "" : ` for card ${number}`} in ${JSON.stringify(report.entries, null, 2)}`);
  return entry as Extract<TickEntry, { kind: K }>;
}

/** An io whose stdout and stderr are kept as text, and an engine that records usePreset. */
function recorder() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const rec = { out: "", err: "", used: [] as Preset[] };
  stdout.on("data", (c) => (rec.out += c));
  stderr.on("data", (c) => (rec.err += c));
  const engine = { usePreset: (p: Preset) => void rec.used.push(p) };
  return { io: { stdout, stderr }, engine, rec };
}

const BUILD_CHECK_900: RunProjectSpec = {
  stages: [
    { name: "Build", timeoutSecs: 900 },
    { name: "Check", timeoutSecs: 900 },
  ],
};

test("S1: after usePreset the next dispatch takes the new timeout; the run in flight keeps its deadline", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const s = await setup(BUILD_CHECK_900, [{ title: "Card", stage: "Build" }], clock);
  const [card] = await s.board.listCards();
  const t1 = await s.engine.tick();
  assert.equal(find(t1, "dispatched", 1).stage, "Build");
  assert.equal(find(t1, "dispatched", 1).deadlineSecs, 900);

  editPreset(s.presetFile, (doc) => {
    stageOf(doc, "Check").executor.timeout_secs = 60;
  });
  const p2 = await loadTestPreset(s.presetFile);
  s.engine.usePreset(p2);
  assert.equal(s.engine.inFlight()[0].deadlineSecs, 900);

  s.launcher.end(0);
  const t2 = await s.engine.tick();
  assert.deepEqual(kinds(t2), ["ended", "advanced", "dispatched"]);
  assert.equal(find(t2, "ended", 1).deadlineSecs, 900);
  assert.equal(find(t2, "advanced", 1).to, "Check");
  const dispatched = find(t2, "dispatched", 1);
  assert.equal(dispatched.stage, "Check");
  assert.equal(dispatched.deadlineSecs, 60);
  const launch = s.launcher.launches[1];
  assert.equal(launch.kind, "single");
  assert.equal(launch.kind === "single" ? launch.request.deadlineSecs : null, 60);
  const lease = await s.board.getLease(card.cardId, "Check");
  assert.equal(lease!.expiresAt! - lease!.acquiredAt!, 60 * 1000 + LEASE_GRACE_MS);
  await s.board.close();
});

for (const broken of [
  { name: "bad YAML", write: (file: string) => fs.appendFileSync(file, "stages: [\n") },
  {
    name: "timeout_secs: -1",
    write: (file: string) =>
      editPreset(file, (doc) => {
        stageOf(doc, "Check").executor.timeout_secs = -1;
      }),
  },
]) {
  test(`S2: a broken preset (${broken.name}) is rejected, said on stderr, and the old timeout stays`, async () => {
    const s = await setup(BUILD_CHECK_900, [{ title: "Card", stage: "Build" }]);
    const reloader = presetReloader({ file: s.presetFile, seen: s.seen });
    assert.deepEqual(await reloader.check(), { kind: "unchanged" });
    assert.equal(find(await s.engine.tick(), "dispatched", 1).deadlineSecs, 900);

    broken.write(s.presetFile);
    const check = await reloader.check();
    assert.equal(check.kind, "rejected");
    const issues = check.kind === "rejected" ? check.issues : [];
    assert.ok(issues.length > 0);
    const { io, engine, rec } = recorder();
    applyPresetCheck(check, s.presetFile, engine, io);
    assert.equal(
      rec.err,
      [
        ...issues.map(formatIssue),
        `nexus transit daemon: the preset ${s.presetFile} did not load; the preset loaded before stays in force`,
      ].join("\n") + "\n",
    );
    assert.equal(rec.out, "");
    assert.equal(rec.used.length, 0);

    s.launcher.end(0);
    const t2 = await s.engine.tick();
    const dispatched = find(t2, "dispatched", 1);
    assert.equal(dispatched.stage, "Check");
    assert.equal(dispatched.deadlineSecs, 900);
    await s.board.close();
  });
}

test("S3: only changed bytes are loaded; a touch, or the same broken bytes again, is unchanged", async () => {
  const project = makeRunProject({ workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }] });
  const file = project.presetFile;
  const good = fs.readFileSync(file, "utf8");
  const reloader = presetReloader({ file, seen: presetDigest(file) });
  assert.equal(reloader.file, file);

  // A broken roster path fails the load's file check.
  const brokenRoster = good.replace("../../rosters/panel", "../../rosters/missing");
  assert.notEqual(brokenRoster, good);

  fs.writeFileSync(file, `${good}stages: [\n`);
  assert.equal((await reloader.check()).kind, "rejected");
  assert.deepEqual(await reloader.check(), { kind: "unchanged" });

  fs.writeFileSync(file, brokenRoster);
  assert.equal((await reloader.check()).kind, "rejected");
  assert.deepEqual(await reloader.check(), { kind: "unchanged" });

  fs.writeFileSync(file, good);
  const reloaded = await reloader.check();
  assert.equal(reloaded.kind, "reloaded");
  assert.equal(reloaded.kind === "reloaded" ? reloaded.preset.stages[0].name : null, "Panel");
  assert.deepEqual(reloaded.kind === "reloaded" ? reloaded.warnings : null, []);

  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(file, later, later);
  assert.deepEqual(await reloader.check(), { kind: "unchanged" });
  fs.writeFileSync(file, good);
  assert.deepEqual(await reloader.check(), { kind: "unchanged" });
});

test("3ff5c639: a reinstall that changes only a machine value reloads the preset with the new value", async () => {
  const project = makeRunProject({ stages: [{ name: "Work" }] });
  const file = project.presetFile;
  const transitDir = path.dirname(file);
  // As preset install leaves it: the tmpdir root a machine placeholder, the value in this machine's record.
  const text = fs.readFileSync(file, "utf8").replace(project.workspaceRoot, '"{{ param.work_root }}"');
  assert.match(text, /\{\{ param\.work_root \}\}/);
  fs.writeFileSync(file, text);
  const tracked = { presetInstall: 1, package: { name: "p", version: "0.1.0" }, preset: "preset.yaml", values: {}, credentials: {}, files: {}, machineParameters: ["work_root"], machineFiles: [] };
  fs.writeFileSync(path.join(transitDir, ".preset-install.json"), JSON.stringify(tracked));
  const local = (root: string) =>
    fs.writeFileSync(
      path.join(transitDir, ".preset-install.local.json"),
      JSON.stringify({ presetInstallLocal: 1, package: tracked.package, source: "/pkg", home: null, values: { work_root: root }, files: {} }),
    );
  local(project.workspaceRoot);
  const reloader = presetReloader({ file, seen: presetDigest(file) });
  assert.deepEqual(await reloader.check(), { kind: "unchanged" });

  fs.mkdirSync(project.otherWorkspaceRoot, { recursive: true });
  local(project.otherWorkspaceRoot);
  const reloaded = await reloader.check();
  assert.equal(reloaded.kind, "reloaded", JSON.stringify(reloaded));
  assert.equal(reloaded.kind === "reloaded" ? reloaded.preset.workspaceProvider?.config.root : null, project.otherWorkspaceRoot);
  assert.equal(fs.readFileSync(file, "utf8"), text, "the preset file's bytes never changed");
  assert.deepEqual(await reloader.check(), { kind: "unchanged" });
});

test("S4: a deleted preset is rejected once, then unchanged, then reloaded when written again", async () => {
  const project = makeRunProject(BUILD_CHECK_900);
  const file = project.presetFile;
  const good = fs.readFileSync(file, "utf8");
  const reloader = presetReloader({ file, seen: presetDigest(file) });

  fs.rmSync(file);
  assert.equal(presetDigest(file), "unreadable:ENOENT");
  const gone = await reloader.check();
  assert.equal(gone.kind, "rejected");
  const issues = gone.kind === "rejected" ? gone.issues : [];
  assert.equal(issues.length, 1);
  assert.equal(issues[0].file, file);
  assert.equal(issues[0].field, "(file)");
  assert.match(issues[0].message, /^the preset cannot be read: /);
  assert.deepEqual(await reloader.check(), { kind: "unchanged" });

  fs.writeFileSync(file, good);
  assert.equal((await reloader.check()).kind, "reloaded");
});

test("S5: a run in flight is routed by its own preset's advance_on; a run dispatched after usePreset by the new one", async () => {
  const s = await setup(
    { maxConcurrentCapsules: 1, stages: [{ name: "Build" }, { name: "Check", roster: null }] },
    [
      { title: "First", stage: "Build" },
      { title: "Second", stage: "Build" },
    ],
  );
  assert.equal(find(await s.engine.tick(), "dispatched", 1).stage, "Build");

  editPreset(s.presetFile, (doc) => {
    stageOf(doc, "Build").advance_on = "manual";
  });
  s.engine.usePreset(await loadTestPreset(s.presetFile));

  s.launcher.end(0);
  const t2 = await s.engine.tick();
  assert.equal(find(t2, "advanced", 1).to, "Check");
  assert.ok(!t2.entries.some((e) => e.kind === "held"));
  assert.equal(find(t2, "dispatched", 2).stage, "Build");

  s.launcher.end(1);
  const t3 = await s.engine.tick();
  find(t3, "held", 2);
  assert.ok(!t3.entries.some((e) => e.kind === "advanced"));
  await s.board.close();
});

test("S6: a result whose target stage the reloaded preset lacks stalls the card where it is", async () => {
  const s = await setup({ stages: [{ name: "Build" }, { name: "Check" }, { name: "Ship" }] }, [{ title: "Card", stage: "Build" }]);
  const [card] = await s.board.listCards();
  await s.engine.tick();
  const runId = s.launcher.launches[0].runId.sessionId;

  editPreset(s.presetFile, (doc) => {
    doc.stages = doc.stages.filter((st) => st.name !== "Check");
  });
  s.engine.usePreset(await loadTestPreset(s.presetFile));

  s.launcher.end(0);
  const t2 = await s.engine.tick();
  assert.deepEqual(kinds(t2), ["ended", "stalled"]);
  const stalled = find(t2, "stalled", 1);
  assert.equal(stalled.stage, "Build");
  assert.equal(
    stalled.reason,
    `the preset was reloaded while run ${runId} was in flight, and "Check" — where its result sends the card — is no longer in it`,
  );
  const now = await s.board.getCard(card.cardId);
  assert.equal(now.status, "stalled");
  assert.equal(now.stage, "Build");
  assert.ok((await s.board.needsHuman()).some((item) => item.cardId === card.cardId));
  assert.equal(s.launcher.launches.length, 1);
  assert.ok(!(await s.engine.tick()).entries.some((e) => e.kind === "dispatched"));
  await s.board.close();
});

test("S6: a result whose target branch track the reloaded preset lacks stalls the card, naming Stage.track", async () => {
  const s = await setup({ stages: [{ name: "Build" }, { name: "Fork", tracks: true }] }, [{ title: "Card", stage: "Build" }]);
  await s.engine.tick();
  const runId = s.launcher.launches[0].runId.sessionId;

  editPreset(s.presetFile, (doc) => {
    const fork = stageOf(doc, "Fork");
    const [first] = fork.tracks;
    delete fork.mode;
    delete fork.default_track;
    delete fork.tracks;
    fork.executor = first.executor;
  });
  s.engine.usePreset(await loadTestPreset(s.presetFile));

  s.launcher.end(0);
  const t2 = await s.engine.tick();
  assert.equal(
    find(t2, "stalled", 1).reason,
    `the preset was reloaded while run ${runId} was in flight, and "Fork.a" — where its result sends the card — is no longer in it`,
  );
  await s.board.close();
});

test("S8: applyPresetCheck says a reload on stdout after its warnings, and does nothing for unchanged", async () => {
  const project = makeRunProject(BUILD_CHECK_900);
  const preset = await loadTestPreset(project.presetFile);
  const warning: PresetIssue = { file: project.presetFile, line: 3, field: "executor.roster", message: "mur doctor warned: slow" };

  const reloaded = recorder();
  applyPresetCheck({ kind: "reloaded", preset, warnings: [warning] }, project.presetFile, reloaded.engine, reloaded.io);
  assert.equal(reloaded.rec.err, `warning: ${formatIssue(warning)}\n`);
  assert.equal(reloaded.rec.out, `preset     reloaded from ${project.presetFile}\n`);
  assert.equal(reloaded.rec.used.length, 1);
  assert.equal(reloaded.rec.used[0], preset);

  const unchanged = recorder();
  applyPresetCheck({ kind: "unchanged" }, project.presetFile, unchanged.engine, unchanged.io);
  assert.equal(unchanged.rec.out, "");
  assert.equal(unchanged.rec.err, "");
  assert.equal(unchanged.rec.used.length, 0);
});
