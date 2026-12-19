// Branch, fan-out, join, exit routing, visits and the result fence, through
// the tick engine on a real board with the fake launcher standing in for mur.
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type BoardService, type RunToken } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  createTickEngine,
  LEASE_GRACE_MS,
  transitContextId,
  type RunLauncher,
  type TickEngine,
  type TickEntry,
  type TickReport,
} from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLaunch, type FakeLauncher } from "./support/fakeLauncher.js";
import { fakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeTracksProject, rosterExec, seedCards, type TracksProjectSpec } from "./support/transitRun.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";

interface Setup {
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: TickEngine;
  boardId: string;
  manifests: Record<string, string>;
  workspaceRoot: string;
  cardId: string;
}

async function setup(
  spec: TracksProjectSpec,
  stage: string,
  opts: { clock?: () => number; launcher?: (fake: FakeLauncher) => RunLauncher } = {},
): Promise<Setup> {
  const project = makeTracksProject(spec);
  const board = await openBoard({ projectDir: project.dir, ...(opts.clock ? { clock: opts.clock } : {}) });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: "The card", stage }]);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({
    reports: NO_REPORT_STORE,
    board,
    preset,
    projectDir: project.dir,
    launcher: opts.launcher ? opts.launcher(launcher) : launcher,
    daemonId: dmn(1),
  });
  const { boardId } = await board.info();
  return { board, preset, launcher, engine, boardId, manifests: project.manifests, workspaceRoot: project.workspaceRoot, cardId: card.cardId };
}

function kinds(report: TickReport): string[] {
  return report.entries.map((e) => e.kind);
}

function find<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }> {
  const entry = report.entries.find((e) => e.kind === kind);
  assert.ok(entry, `no ${kind} entry in ${JSON.stringify(report.entries, null, 2)}`);
  return entry as Extract<TickEntry, { kind: K }>;
}

function all<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }>[] {
  return report.entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

function manifestOf(launch: FakeLaunch): string | null {
  return launch.kind === "single" ? (launch.request.manifestPath ?? null) : null;
}

/** Index of the launch whose context id is the card's own at `address`, the `nth` such (0-based). */
function launchAt(s: Setup, address: string, nth = 0): number {
  const ctx = transitContextId(s.boardId, s.cardId, address);
  const found = s.launcher.launches.flatMap((l, i) => (l.kind === "single" && l.request.contextId === ctx ? [i] : []));
  assert.ok(found.length > nth, `no launch ${nth} at ${address}`);
  return found[nth];
}

async function events(s: Setup, kind?: string) {
  const list = await s.board.listEvents({ cardId: s.cardId });
  return kind === undefined ? list : list.filter((e) => e.kind === kind);
}

async function snapshot(s: Setup) {
  const card = await s.board.getCard(s.cardId);
  return {
    stage: card.stage,
    status: card.status,
    position: card.position,
    updatedAt: card.updatedAt,
    transitions: await s.board.listTransitions(s.cardId),
    reports: await s.board.listReports(s.cardId),
    events: await s.board.listEvents({ cardId: s.cardId }),
  };
}

// ── Branch ──────────────────────────────────────────────────────────────────

const BRANCH: TracksProjectSpec = {
  manifests: ["triage", "keep", "revert"],
  stages: [
    { name: "Triage", executor: rosterExec("triage"), advance_on: "executor_success", on_outcome: { failed: { to: "Settle.revert" } } },
    {
      name: "Settle",
      mode: "branch",
      default_track: "keep",
      tracks: [
        { name: "keep", executor: rosterExec("keep") },
        { name: "revert", executor: rosterExec("revert") },
      ],
      advance_on: "executor_success",
    },
    { name: "Done", executor: null, advance_on: "manual" },
  ],
};

test("S2a: a branch stage runs exactly its default track after a plain advance", async () => {
  const s = await setup(BRANCH, "Triage");
  await s.engine.tick();
  s.launcher.end(0);
  const t2 = await s.engine.tick();
  assert.deepEqual(kinds(t2), ["ended", "advanced", "dispatched"]);
  assert.equal(find(t2, "advanced").to, "Settle.keep");
  const dispatched = find(t2, "dispatched");
  assert.equal(dispatched.address, "Settle.keep");
  assert.equal(dispatched.contextId, transitContextId(s.boardId, s.cardId, "Settle.keep"));

  const settle = s.launcher.launches.slice(1);
  assert.equal(settle.length, 1);
  assert.equal(manifestOf(settle[0]), s.manifests.keep);
  assert.equal(settle[0].kind === "single" && settle[0].request.contextId, transitContextId(s.boardId, s.cardId, "Settle.keep"));
  assert.equal((await s.board.getLease(s.cardId, "Settle.keep"))?.fence, 1);
  assert.equal(await s.board.getLease(s.cardId, "Settle.revert"), null);
  assert.equal(await s.board.getLease(s.cardId, "Settle"), null);

  const [into] = await s.board.listTransitions(s.cardId);
  assert.deepEqual([into.fromStage, into.fromTrack, into.toStage, into.toTrack, into.outcome], ["Triage", null, "Settle", "keep", "advanced"]);
  assert.ok(into.reportId !== null);

  s.launcher.end(1);
  const t3 = await s.engine.tick();
  assert.equal(find(t3, "advanced").to, "Done");
  const card = await s.board.getCard(s.cardId);
  assert.deepEqual([card.stage, card.status], ["Done", "idle"]);
  const [, second] = await s.board.listTransitions(s.cardId);
  assert.deepEqual([second.fromStage, second.fromTrack, second.toStage, second.toTrack], ["Settle", "keep", "Done", null]);
  const reports = await s.board.listReports(s.cardId);
  assert.deepEqual(reports.map((r) => [r.stage, r.track, r.visit]), [["Triage", null, 1], ["Settle", "keep", 1]]);
  await s.board.close();
});

test("S2b: a failed exit routed to Settle.revert runs only revert", async () => {
  const s = await setup(BRANCH, "Triage");
  await s.engine.tick();
  s.launcher.end(0, { exitCode: 1 });
  const t2 = await s.engine.tick();
  assert.deepEqual(kinds(t2), ["ended", "routed", "dispatched"]);
  assert.deepEqual(
    { ...find(t2, "routed") },
    { kind: "routed", cardId: s.cardId, number: 1, stage: "Triage", to: "Settle.revert", exit: "to", direction: "forward", chosenBy: null },
  );
  const [routed] = await s.board.listTransitions(s.cardId);
  const [report] = await s.board.listReports(s.cardId);
  assert.deepEqual(
    [routed.outcome, routed.exit, routed.fromStage, routed.toStage, routed.toTrack, routed.reportId, routed.sessionId],
    ["routed", "to", "Triage", "Settle", "revert", report.reportId, s.launcher.launches[0].runId.sessionId],
  );
  const [event] = await events(s, "card-routed");
  assert.deepEqual(event.payload, {
    from: "Triage",
    to: "Settle.revert",
    exit: "to",
    direction: "forward",
    outcome: "failed",
    reportId: report.reportId,
    visit: 1,
  });
  assert.equal(event.needsHuman, false);
  const settle = s.launcher.launches.slice(1);
  assert.equal(settle.length, 1);
  assert.equal(manifestOf(settle[0]), s.manifests.revert);
  assert.equal(await s.board.getLease(s.cardId, "Settle.keep"), null);
  await s.board.close();
});

// ── Fan-out and join ────────────────────────────────────────────────────────

function fanOut(join: "all" | "any", extra: { panel?: Record<string, unknown>; maxConcurrentCapsules?: number; tracks?: string[]; build?: boolean } = {}): TracksProjectSpec {
  const tracks = extra.tracks ?? ["a", "b", "c"];
  return {
    manifests: ["build", ...tracks],
    ...(extra.maxConcurrentCapsules === undefined ? {} : { maxConcurrentCapsules: extra.maxConcurrentCapsules }),
    stages: [
      ...(extra.build ? [{ name: "Build", executor: rosterExec("build"), advance_on: "executor_success" }] : []),
      {
        name: "Panel",
        mode: "fan_out",
        tracks: tracks.map((name) => ({ name, executor: rosterExec(name, { timeout_secs: 10 }) })),
        advance_on: "executor_success",
        ...extra.panel,
      },
      { name: "Merge", join, executor: null, advance_on: "manual" },
    ],
  };
}

test("S3: a fan-out of three under max_concurrent_capsules 2 joins only after all three", async () => {
  const s = await setup(fanOut("all", { maxConcurrentCapsules: 2 }), "Panel");
  const t1 = await s.engine.tick();
  assert.deepEqual(kinds(t1), ["dispatched", "dispatched", "waiting"]);
  assert.deepEqual(all(t1, "dispatched").map((d) => [d.address, d.visit]), [["Panel.a", 1], ["Panel.b", 1]]);
  // Each track has the card's own conversation at its address.
  assert.deepEqual(
    all(t1, "dispatched").map((d) => d.contextId),
    [transitContextId(s.boardId, s.cardId, "Panel.a"), transitContextId(s.boardId, s.cardId, "Panel.b")],
  );
  assert.notEqual(transitContextId(s.boardId, s.cardId, "Panel.a"), transitContextId(s.boardId, s.cardId, "Panel.b"));
  assert.deepEqual(
    { address: find(t1, "waiting").address, reason: find(t1, "waiting").reason },
    {
      address: "Panel.c",
      reason:
        'capacity: the project has 2 of 2 capsules in use (max_concurrent_capsules) and this run needs 1; held by #1 "The card" (Panel); released when runs on this board end',
    },
  );

  s.launcher.end(launchAt(s, "Panel.a"));
  const t2 = await s.engine.tick();
  assert.deepEqual(kinds(t2), ["ended", "joining", "dispatched"]);
  assert.deepEqual(find(t2, "joining").waitingOn, ["b", "c"]);
  assert.equal(find(t2, "dispatched").address, "Panel.c");
  let card = await s.board.getCard(s.cardId);
  assert.deepEqual([card.stage, card.status], ["Panel", "idle"]);

  const leases = await s.board.listLeases({ cardId: s.cardId });
  assert.deepEqual(leases.map((l) => [l.track, l.fence]).sort(), [["Panel.a", 1], ["Panel.b", 1], ["Panel.c", 1]]);

  s.launcher.end(launchAt(s, "Panel.b"));
  const t3 = await s.engine.tick();
  assert.deepEqual(kinds(t3), ["ended", "joining"]);
  assert.deepEqual(find(t3, "joining").waitingOn, ["c"]);

  s.launcher.end(launchAt(s, "Panel.c"));
  const t4 = await s.engine.tick();
  assert.deepEqual(kinds(t4), ["ended", "joined", "advanced"]);
  assert.deepEqual(find(t4, "joined").tracks, [
    { track: "a", outcome: "success" },
    { track: "b", outcome: "success" },
    { track: "c", outcome: "success" },
  ]);
  assert.equal(find(t4, "advanced").to, "Merge");
  card = await s.board.getCard(s.cardId);
  assert.deepEqual([card.stage, card.status], ["Merge", "idle"]);

  const joined = await events(s, "card-joined");
  assert.equal(joined.length, 1);
  const reports = await s.board.listReports(s.cardId);
  assert.deepEqual(reports.map((r) => [r.track, r.visit, r.outcome]), [["a", 1, "success"], ["b", 1, "success"], ["c", 1, "success"]]);
  assert.deepEqual(joined[0].payload, {
    stage: "Panel",
    join: "all",
    visit: 1,
    passed: true,
    outcome: "success",
    tracks: reports.map((r) => ({ track: r.track, outcome: "success", reportId: r.reportId })),
  });
  const [advanced] = await s.board.listTransitions(s.cardId);
  assert.deepEqual([advanced.outcome, advanced.reportId, advanced.sessionId, advanced.formationId], ["advanced", null, null, null]);
  await s.board.close();
});

test("S4a: one failed track under join all waits for the others, then stalls the card", async () => {
  const s = await setup(fanOut("all"), "Panel");
  await s.engine.tick();
  s.launcher.end(launchAt(s, "Panel.b"), { exitCode: 1 });
  const t2 = await s.engine.tick();
  assert.deepEqual(kinds(t2), ["ended", "joining"]);
  assert.deepEqual(find(t2, "joining").waitingOn, ["a", "c"]);
  assert.equal((await s.board.getCard(s.cardId)).status, "idle");
  assert.deepEqual(await events(s, "card-stalled"), []);

  s.launcher.end(launchAt(s, "Panel.a"));
  await s.engine.tick();
  assert.equal((await s.board.getCard(s.cardId)).status, "idle");
  s.launcher.end(launchAt(s, "Panel.c"));
  const t4 = await s.engine.tick();
  assert.deepEqual(kinds(t4), ["ended", "joined", "stalled"]);
  assert.equal(find(t4, "joined").passed, false);
  const card = await s.board.getCard(s.cardId);
  assert.deepEqual([card.stage, card.status], ["Panel", "stalled"]);
  const [stalled] = await events(s, "card-stalled");
  assert.equal(stalled.needsHuman, true);
  const reason = (stalled.payload as { reason: string }).reason;
  assert.ok(reason.startsWith('join all at "Panel": '), reason);
  assert.match(reason, /b failed \(run ses_[0-9a-f]+ ended with exit code 1\)/);
  const [joined] = await events(s, "card-joined");
  assert.deepEqual((joined.payload as { passed: boolean; outcome: string }).outcome, "failed");
  await s.board.close();
});

test("S4b: a failed join routes through the fan-out stage's on_outcome", async () => {
  const s = await setup(fanOut("all", { build: true, panel: { on_outcome: { failed: { return_to: "Build" } } } }), "Panel");
  await s.engine.tick();
  s.launcher.end(launchAt(s, "Panel.b"), { exitCode: 1 });
  s.launcher.end(launchAt(s, "Panel.a"));
  s.launcher.end(launchAt(s, "Panel.c"));
  const t2 = await s.engine.tick();
  assert.deepEqual(kinds(t2), ["ended", "joining", "ended", "joining", "ended", "joined", "routed", "dispatched"]);
  const routed = find(t2, "routed");
  assert.deepEqual([routed.to, routed.exit, routed.direction], ["Build", "return_to", "back"]);
  assert.equal(find(t2, "dispatched").address, "Build");
  assert.equal((await s.board.getCard(s.cardId)).stage, "Build");
  const [transition] = await s.board.listTransitions(s.cardId);
  assert.deepEqual(
    [transition.outcome, transition.exit, transition.toStage, transition.reportId, transition.sessionId],
    ["routed", "return_to", "Build", null, null],
  );
  const [event] = await events(s, "card-routed");
  assert.deepEqual(event.payload, { from: "Panel", to: "Build", exit: "return_to", direction: "back", outcome: "failed", reportId: null, visit: 1, superseded: 0 });
  await s.board.close();
});

test("S4c: join any passes with one failed track", async () => {
  const s = await setup(fanOut("any"), "Panel");
  await s.engine.tick();
  s.launcher.end(launchAt(s, "Panel.b"), { exitCode: 1 });
  s.launcher.end(launchAt(s, "Panel.a"));
  s.launcher.end(launchAt(s, "Panel.c"));
  const t2 = await s.engine.tick();
  assert.equal(find(t2, "advanced").to, "Merge");
  assert.equal((await s.board.getCard(s.cardId)).stage, "Merge");
  const [joined] = await events(s, "card-joined");
  const payload = joined.payload as { passed: boolean; tracks: { track: string; outcome: string }[] };
  assert.equal(payload.passed, true);
  assert.deepEqual(payload.tracks.map((t) => [t.track, t.outcome]), [["a", "success"], ["b", "failed"], ["c", "success"]]);
  await s.board.close();
});

test("S4d: join any stalls when every track failed", async () => {
  const s = await setup(fanOut("any"), "Panel");
  await s.engine.tick();
  s.launcher.endAll({ exitCode: 1 });
  const t2 = await s.engine.tick();
  assert.equal(find(t2, "stalled").stage, "Panel");
  const card = await s.board.getCard(s.cardId);
  assert.deepEqual([card.stage, card.status], ["Panel", "stalled"]);
  await s.board.close();
});

// ── Exit routing ────────────────────────────────────────────────────────────

test("S5: a failed exit forward over two stages lands where it names", async () => {
  const s = await setup(
    {
      manifests: ["a", "b", "c"],
      stages: [
        { name: "A", executor: rosterExec("a"), advance_on: "executor_success", on_outcome: { failed: { to: "Ship" } } },
        { name: "B", executor: rosterExec("b"), advance_on: "executor_success" },
        { name: "C", executor: rosterExec("c"), advance_on: "executor_success" },
        { name: "Ship", executor: null, advance_on: "manual" },
      ],
    },
    "A",
  );
  await s.engine.tick();
  s.launcher.end(0, { exitCode: 1 });
  const t2 = await s.engine.tick();
  const routed = find(t2, "routed");
  assert.deepEqual([routed.to, routed.exit, routed.direction], ["Ship", "to", "forward"]);
  assert.equal((await s.board.getCard(s.cardId)).stage, "Ship");
  assert.equal(s.launcher.launches.length, 1);
  await s.board.close();
});

test("S5: a self-route re-runs the stage as visit 2, and the next success advances", async () => {
  const s = await setup(
    {
      manifests: ["check"],
      stages: [
        { name: "Check", executor: rosterExec("check"), advance_on: "executor_success", on_outcome: { failed: { to: "Check" } } },
        { name: "Done", executor: null, advance_on: "manual" },
      ],
    },
    "Check",
  );
  await s.engine.tick();
  s.launcher.end(0, { exitCode: 1 });
  const t2 = await s.engine.tick();
  assert.deepEqual(kinds(t2), ["ended", "routed", "dispatched"]);
  assert.equal(find(t2, "routed").direction, "self");
  assert.equal(find(t2, "dispatched").visit, 2);
  const claimed = await events(s, "card-claimed");
  assert.deepEqual(claimed.map((e) => (e.payload as { visit: number }).visit), [1, 2]);
  s.launcher.end(1);
  const t3 = await s.engine.tick();
  assert.equal(find(t3, "advanced").to, "Done");
  const reports = await s.board.listReports(s.cardId);
  assert.deepEqual(reports.map((r) => [r.outcome, r.visit]), [["failed", 1], ["success", 2]]);
  await s.board.close();
});

// ── Visits and max_visits ───────────────────────────────────────────────────

function loop(maxVisits: number | null): TracksProjectSpec {
  return {
    manifests: ["work", "review"],
    stages: [
      { name: "Work", executor: rosterExec("work"), advance_on: "executor_success", ...(maxVisits === null ? {} : { max_visits: maxVisits }) },
      { name: "Review", executor: rosterExec("review"), advance_on: "executor_success", on_outcome: { failed: { return_to: "Work" } } },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  };
}

/** Ends the one run in flight: Work exits 0, Review exits `reviewExit`. */
async function step(s: Setup, reviewExit = 1): Promise<TickReport> {
  const [index] = s.launcher.running();
  const launch = s.launcher.launches[index];
  s.launcher.end(index, { exitCode: manifestOf(launch) === s.manifests.review ? reviewExit : 0 });
  return s.engine.tick();
}

function workLaunches(s: Setup): number {
  return s.launcher.launches.filter((l) => manifestOf(l) === s.manifests.work).length;
}

test("S6a: a loop runs until Work's max_visits, then stalls in Review for a person", async () => {
  const s = await setup(loop(2), "Work");
  await s.engine.tick(); // Work v1
  await step(s); // → Review v1
  const back = await step(s); // → Work v2
  assert.equal(find(back, "routed").to, "Work");
  await step(s); // → Review v2
  const capped = await step(s); // Review v2 fails: Work would be visit 3
  assert.deepEqual(kinds(capped), ["ended", "stalled"]);
  assert.equal(workLaunches(s), 2);
  assert.deepEqual(s.launcher.running(), []);

  const card = await s.board.getCard(s.cardId);
  assert.deepEqual([card.stage, card.status], ["Review", "stalled"]);
  const [stalled] = await events(s, "card-stalled");
  const payload = stalled.payload as { reason: string; cap: unknown };
  assert.deepEqual(payload.cap, { stage: "Work", visits: 2, maxVisits: 2, to: "Work" });
  assert.ok(payload.reason.startsWith('max_visits: entering "Work" again would be visit 3'), payload.reason);
  assert.match(payload.reason, /its max_visits is 2\. The run's result: run ses_[0-9a-f]+ ended with exit code 1$/);
  assert.equal(stalled.needsHuman, true);
  const last = (await s.board.listTransitions(s.cardId)).at(-1)!;
  const lastReport = (await s.board.listReports(s.cardId)).at(-1)!;
  assert.deepEqual([last.outcome, last.fromStage, last.toStage, last.reportId], ["stalled", "Review", "Review", lastReport.reportId]);

  assert.deepEqual(await s.board.visitCounts(s.cardId), {
    byStage: { Work: 2, Review: 2 },
    current: { stage: "Review", track: null, visit: 2 },
  });
  // Stalled cards are not run again.
  assert.equal(all(await s.engine.tick(), "dispatched").length, 0);
  await s.board.close();
});

test("S6b/c: without a cap the loop runs a third time, and a passing Review leaves for Done", async () => {
  const s = await setup(loop(null), "Work");
  await s.engine.tick();
  await step(s);
  await step(s);
  await step(s);
  const third = await step(s); // Review v2 fails: Work v3
  assert.equal(find(third, "dispatched").visit, 3);
  assert.equal(workLaunches(s), 3);
  const claimed = (await events(s, "card-claimed")).filter((e) => (e.payload as { track: string }).track === "Work");
  assert.deepEqual(claimed.map((e) => (e.payload as { visit: number }).visit), [1, 2, 3]);

  await step(s); // → Review v3
  const done = await step(s, 0); // Review v3 passes
  assert.equal(find(done, "advanced").to, "Done");
  assert.equal((await s.board.getCard(s.cardId)).stage, "Done");
  assert.deepEqual((await s.board.visitCounts(s.cardId)).byStage, { Work: 3, Review: 3, Done: 1 });
  await s.board.close();
});

// ── The result fence ────────────────────────────────────────────────────────

test("S8a: a fan-out card moved mid-run drops the result: card-moved, nothing written, the lease released", async () => {
  const s = await setup(fanOut("all", { tracks: ["a", "b"] }), "Panel");
  await s.engine.tick();
  await s.board.write((tx) => {
    tx.moveCard(s.cardId, { stage: "Merge" });
    tx.recordTransition({ cardId: s.cardId, fromStage: "Panel", toStage: "Merge", outcome: "manual", actor: "someone" });
  });
  const before = await snapshot(s);
  s.launcher.end(launchAt(s, "Panel.a"));
  const t = await s.engine.tick();
  assert.deepEqual(kinds(t), ["ended", "fenced-out"]);
  assert.deepEqual(
    { address: find(t, "fenced-out").address, reason: find(t, "fenced-out").reason },
    { address: "Panel.a", reason: "card-moved" },
  );
  assert.deepEqual(await snapshot(s), before);
  const lease = await s.board.getLease(s.cardId, "Panel.a");
  assert.deepEqual([lease?.daemonId, lease?.fence], [null, 1]);
  assert.equal((await s.board.getLease(s.cardId, "Panel.b"))?.daemonId, dmn(1));
  s.launcher.end(launchAt(s, "Panel.b"));
  await s.engine.drain();
  await s.board.close();
});

test("S8b: a branch card re-pointed to another track mid-run drops the result: card-moved", async () => {
  const s = await setup(
    {
      manifests: ["keep", "revert"],
      stages: [BRANCH.stages[1], BRANCH.stages[2]],
    },
    "Settle",
  );
  const t1 = await s.engine.tick();
  assert.equal(find(t1, "dispatched").address, "Settle.keep");
  await s.board.write((tx) =>
    tx.recordTransition({ cardId: s.cardId, fromStage: "Settle", fromTrack: "keep", toStage: "Settle", toTrack: "revert", outcome: "manual", actor: "someone" }),
  );
  const before = await snapshot(s);
  s.launcher.end(0);
  const drained = await s.engine.drain();
  assert.deepEqual(kinds(drained), ["ended", "fenced-out"]);
  assert.equal(find(drained, "fenced-out").reason, "card-moved");
  assert.deepEqual(await snapshot(s), before);
  assert.equal((await s.board.getLease(s.cardId, "Settle.keep"))?.daemonId, null);
  // The next tick runs the track the card is on now.
  const t2 = await s.engine.tick();
  assert.deepEqual([find(t2, "dispatched").address, find(t2, "dispatched").visit], ["Settle.revert", 2]);
  s.launcher.end(1);
  await s.engine.drain();
  await s.board.close();
});

test("S8c: one fan-out key expires before its run ends; the card stalls, nothing is re-dispatched, and the sibling's end is card-changed", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const s = await setup(fanOut("all", { tracks: ["a", "b"] }), "Panel", { clock });
  await s.engine.tick();
  const b: RunToken = { cardId: s.cardId, track: "Panel.b", daemonId: dmn(1), fence: 1 };
  clock.advance(5_000);
  assert.equal((await s.board.heartbeat(b, 600_000)).held, true);
  clock.advance(10 * 1000 + LEASE_GRACE_MS);

  const t2 = await s.engine.tick();
  assert.deepEqual(kinds(t2), ["expired"]);
  assert.deepEqual([find(t2, "expired").track, find(t2, "expired").effect], ["Panel.a", "stalled"]);
  assert.equal((await s.board.getCard(s.cardId)).status, "stalled");
  assert.equal(s.launcher.launches.length, 2);

  // The card is no longer idle, so b's result is fenced out as for any stalled card (S8d).
  s.launcher.end(launchAt(s, "Panel.b"));
  const t3 = await s.engine.tick();
  assert.deepEqual(kinds(t3), ["ended", "fenced-out"]);
  assert.equal(find(t3, "fenced-out").reason, "card-changed");

  s.launcher.end(launchAt(s, "Panel.a", 0));
  const t4 = await s.engine.tick();
  assert.deepEqual(kinds(t4), ["ended", "fenced-out"]);
  assert.equal((await s.board.getCard(s.cardId)).status, "stalled");
  assert.equal(s.launcher.launches.length, 2);
  await s.board.close();
});

test("S8d: a fan-out key that fails to launch stalls the card; its sibling's later end is card-changed", async () => {
  let ctxB = "";
  const s = await setup(fanOut("all", { tracks: ["a", "b"] }), "Panel", {
    launcher: (fake) => ({
      launchSingle: (req) =>
        req.contextId === ctxB ? Promise.reject(new Error("error[E-RUN-001]: no such capsule")) : fake.launchSingle(req),
      launchFormation: (req) => fake.launchFormation(req),
    }),
  });
  ctxB = transitContextId(s.boardId, s.cardId, "Panel.b");
  const t1 = await s.engine.tick();
  assert.deepEqual(kinds(t1), ["dispatched", "stalled"]);
  assert.equal(find(t1, "stalled").reason, "the run did not start: error[E-RUN-001]: no such capsule");
  assert.equal((await s.board.getCard(s.cardId)).status, "stalled");
  assert.equal((await s.board.getLease(s.cardId, "Panel.b"))?.daemonId, null);

  s.launcher.end(0);
  const t2 = await s.engine.tick();
  assert.deepEqual(kinds(t2), ["ended", "fenced-out"]);
  assert.deepEqual([find(t2, "fenced-out").address, find(t2, "fenced-out").reason], ["Panel.a", "card-changed"]);
  assert.deepEqual(await s.board.listReports(s.cardId), []);
  assert.equal((await s.board.getLease(s.cardId, "Panel.a"))?.daemonId, null);
  await s.board.close();
});

test("fan-out tracks with one provider share the card's one workspace", async () => {
  const s = await setup(fanOut("all", { tracks: ["a", "b"] }), "Panel");
  const t1 = await s.engine.tick();
  const [a, b] = all(t1, "dispatched");
  assert.equal(a.workspace, b.workspace);
  assert.ok(a.workspace?.startsWith(s.workspaceRoot));
  s.launcher.endAll();
  await s.engine.drain();
  await s.board.close();
});
