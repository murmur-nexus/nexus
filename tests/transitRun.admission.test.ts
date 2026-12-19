// Admission in the tick engine: cards pushed through a real board by the fake
// launcher, each rule holding a card and then releasing it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { checkRule, formatWait } from "../src/transit/admission/index.js";
import { openBoard, type BoardService } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  createTickEngine,
  explainAdmission,
  gatherAdmissionFacts,
  WorkspaceHolders,
  type TickEngine,
  type TickEntry,
  type TickReport,
} from "../src/transit/run/index.js";
import { createWorkspaceProvider } from "../src/transit/workspace/index.js";
import { fakeLauncher, type FakeLaunch, type FakeLauncher } from "./support/fakeLauncher.js";
import { fakeClock } from "./support/transitBoard.js";
import {
  dmn,
  loadTestPreset,
  makeRunProject,
  makeTracksProject,
  rosterExec,
  seedCards,
  type RunProjectSpec,
  type SeedCard,
  type TracksProjectSpec,
} from "./support/transitRun.js";
import { produce } from "./support/intervene.js";
import { makeReportStore, NO_REPORT_STORE, type ReportStoreFixture } from "./support/reportStore.js";

const T0 = 1_800_000_000_000;

interface Setup {
  dir: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: TickEngine;
  workspaceRoot: string;
  ids: string[];
}

async function setup(spec: RunProjectSpec | TracksProjectSpec, cards: SeedCard[], store?: ReportStoreFixture): Promise<Setup> {
  const project = "manifests" in spec ? makeTracksProject(spec) : makeRunProject(spec);
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(T0) });
  const preset = await loadTestPreset(project.presetFile);
  const ids = (await seedCards(board, cards)).map((c) => c.cardId);
  const launcher = fakeLauncher();
  const reports = store?.reader ?? NO_REPORT_STORE;
  const engine = await createTickEngine({ reports, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1), clock: () => T0 });
  return { dir: project.dir, board, preset, launcher, engine, workspaceRoot: project.workspaceRoot, ids };
}

function kinds(report: TickReport): string[] {
  return report.entries.map((e) => e.kind);
}

function entriesFor(report: TickReport, number: number): TickEntry[] {
  return report.entries.filter((e) => "number" in e && e.number === number);
}

function find<K extends TickEntry["kind"]>(report: TickReport, kind: K, number: number): Extract<TickEntry, { kind: K }> {
  const entry = report.entries.find((e) => e.kind === kind && "number" in e && e.number === number);
  assert.ok(entry, `no ${kind} entry for card ${number} in ${JSON.stringify(report.entries, null, 2)}`);
  return entry as Extract<TickEntry, { kind: K }>;
}

function waiting(report: TickReport, number: number): Extract<TickEntry, { kind: "waiting" }> {
  const all = entriesFor(report, number).filter((e) => e.kind === "waiting");
  assert.equal(all.length, 1, `exactly one waiting entry for card ${number}: ${JSON.stringify(report.entries, null, 2)}`);
  return all[0] as Extract<TickEntry, { kind: "waiting" }>;
}

function cardOf(launch: FakeLaunch): number {
  const text = launch.kind === "single" ? launch.request.briefing : "";
  return Number(/Card (\d+):/.exec(text)?.[1]);
}

async function eventKinds(board: BoardService, cardId: string): Promise<string[]> {
  return (await board.listEvents({ cardId })).map((e) => e.kind);
}

test("(a) dependencies: a card waits until the card it depends on has cleared the stage", async () => {
  const s = await setup({ stages: [{ name: "Build" }, { name: "Check" }] }, [
    { title: "First", stage: "Build" },
    { title: "Second", stage: "Build", dependsOn: [0] },
  ]);
  try {
    const t1 = await s.engine.tick();
    find(t1, "dispatched", 1);
    const w = waiting(t1, 2);
    assert.equal(w.rule, "dependencies");
    assert.equal(w.point, "dispatch");
    assert.equal(w.to, null);
    assert.deepEqual(w.wait.heldBy.map((c) => c.number), [1]);

    s.launcher.end(0);
    const t2 = await s.engine.tick();
    assert.deepEqual(kinds(t2), ["ended", "advanced", "dispatched", "dispatched"]);
    assert.equal(find(t2, "dispatched", 1).stage, "Check");
    assert.equal(find(t2, "dispatched", 2).stage, "Build");
  } finally {
    await s.board.close();
  }
});

test("(b) epic slots: a same-epic card waits until the one ahead reaches a terminal stage", async () => {
  const s = await setup({ stages: [{ name: "Build", epicSlots: 1 }, { name: "Check" }, { name: "Done", roster: null }] }, [
    { title: "One", stage: "Build", epic: "E" },
    { title: "Two", stage: "Build", epic: "E" },
    { title: "Three", stage: "Build", epic: "E" },
  ]);
  try {
    const t1 = await s.engine.tick();
    find(t1, "dispatched", 1);
    assert.equal(waiting(t1, 2).rule, "epic-slots");
    assert.deepEqual(waiting(t1, 2).wait.heldBy.map((c) => c.number), [1]);
    assert.deepEqual(waiting(t1, 3).wait.heldBy.map((c) => c.number), [1, 2]);

    s.launcher.end(0);
    const t2 = await s.engine.tick();
    assert.equal(find(t2, "dispatched", 1).stage, "Check");
    assert.equal(
      waiting(t2, 2).reason,
      'epic-slots: epic "E" has 1 of 1 slots taken in Build or a later stage; held by #1 "One" (Check); released when one of them reaches a terminal stage or is archived',
    );

    s.launcher.end(1);
    const t3 = await s.engine.tick();
    assert.equal(find(t3, "advanced", 1).to, "Done");
    assert.equal(find(t3, "dispatched", 2).stage, "Build");
    assert.deepEqual(waiting(t3, 3).wait.heldBy.map((c) => c.number), [2]);

    s.launcher.end(2);
    const t4 = await s.engine.tick();
    assert.equal(find(t4, "dispatched", 2).stage, "Check");
    assert.equal(waiting(t4, 3).wait.heldBy[0].stage, "Check");

    s.launcher.end(3);
    const t5 = await s.engine.tick();
    assert.equal(find(t5, "dispatched", 3).stage, "Build");
    assert.deepEqual(s.launcher.launches.map(cardOf), [1, 1, 2, 2, 3]);
  } finally {
    await s.board.close();
  }
});

test("(c) stage slots: a finished card waits complete in its stage, then is promoted when the stage frees", async () => {
  const s = await setup(
    { stages: [{ name: "Build" }, { name: "Check", roster: null, stageSlots: 1 }, { name: "Done", roster: null }] },
    [
      { title: "One", stage: "Build" },
      { title: "Two", stage: "Build" },
    ],
  );
  try {
    const [c1, c2] = s.ids;
    assert.deepEqual(kinds(await s.engine.tick()), ["dispatched", "dispatched"]);
    s.launcher.end(0);
    s.launcher.end(1);
    const t2 = await s.engine.tick();
    assert.equal(find(t2, "advanced", 1).to, "Check");
    const w = waiting(t2, 2);
    assert.equal(w.rule, "stage-slots");
    assert.equal(w.point, "enter");
    assert.equal(w.to, "Check");

    const card2 = await s.board.getCard(c2);
    assert.deepEqual([card2.stage, card2.status], ["Build", "complete"]);
    assert.deepEqual(await s.board.listTransitions(c2), []);
    const waits = (await s.board.listEvents({ cardId: c2 })).filter((e) => e.kind === "card-waiting");
    assert.equal(waits.length, 1);
    const payload = waits[0].payload as { to: string; rule: string; reason: string };
    assert.deepEqual([payload.to, payload.rule], ["Check", "stage-slots"]);
    assert.equal(
      payload.reason,
      'stage-slots: Check holds 1 of 1 cards (stage_slots); held by #1 "One" (Check); released when a card leaves Check',
    );
    assert.equal(waits[0].needsHuman, false);

    // Still full: the card keeps waiting, and is never run again where it is.
    const t3 = await s.engine.tick();
    assert.equal(waiting(t3, 2).rule, "stage-slots");
    assert.equal(s.launcher.launches.length, 2);
    assert.equal(t3.idle, true);

    await s.board.write((tx) => tx.moveCard(c1, { stage: "Done" }));
    const t4 = await s.engine.tick();
    assert.equal(find(t4, "advanced", 2).to, "Check");
    assert.equal(t4.idle, false);
    const moved = await s.board.getCard(c2);
    assert.deepEqual([moved.stage, moved.status], ["Check", "idle"]);
    const transitions = await s.board.listTransitions(c2);
    assert.deepEqual(transitions.map((t) => [t.fromStage, t.toStage, t.outcome, t.actor, t.sessionId]), [["Build", "Check", "advanced", dmn(1), null]]);
    const advanced = (await s.board.listEvents({ cardId: c2 })).filter((e) => e.kind === "card-advanced");
    assert.deepEqual(advanced.map((e) => e.payload), [{ from: "Build", to: "Check", afterWaiting: true }]);
    assert.equal(await s.engine.tick().then((t) => t.idle), true);
  } finally {
    await s.board.close();
  }
});

test("(d) workspace budget: a card waits while another holds the only workspace, even after it advances", async () => {
  const s = await setup({ workspaceBudget: 1, stages: [{ name: "Build" }, { name: "Check" }] }, [
    { title: "One", stage: "Build" },
    { title: "Two", stage: "Build" },
  ]);
  try {
    const [c1] = s.ids;
    const t1 = await s.engine.tick();
    find(t1, "dispatched", 1);
    assert.equal(
      waiting(t1, 2).reason,
      'workspace-budget: the tmpdir workspace provider holds 1 of 1 workspaces (budget); held by #1 "One" (Build); released when one of those workspaces is torn down',
    );
    s.launcher.end(0);
    const t2 = await s.engine.tick();
    assert.equal(find(t2, "advanced", 1).to, "Check");
    assert.equal(find(t2, "dispatched", 1).stage, "Check");
    assert.equal(waiting(t2, 2).rule, "workspace-budget");
    s.launcher.end(1);
    const t3 = await s.engine.tick();
    find(t3, "completed", 1);
    assert.equal(waiting(t3, 2).rule, "workspace-budget");

    const provider = (await createWorkspaceProvider({ type: "tmpdir", config: { root: s.workspaceRoot } }, { projectDir: s.dir }))!;
    assert.equal((await provider.teardown(provider.locate({ cardId: c1, stage: "Check" }))).outcome, "removed");
    const t4 = await s.engine.tick();
    assert.equal(find(t4, "dispatched", 2).stage, "Build");
  } finally {
    await s.board.close();
  }
});

test("(e) dependencies, stage slots and capacity at once: one waiting entry, dependencies", async () => {
  const s = await setup({ stages: [{ name: "Build", concurrency: 1, stageSlots: 1 }, { name: "Check" }] }, [
    { title: "Blocker", stage: "Build" },
    { title: "Blocked", stage: "Build", dependsOn: [0] },
  ]);
  try {
    const t1 = await s.engine.tick();
    find(t1, "dispatched", 1);
    const w = waiting(t1, 2);
    assert.equal(w.rule, "dependencies");
    assert.deepEqual(entriesFor(t1, 2).map((e) => e.kind), ["waiting"]);

    // The other two would refuse as well, each on its own.
    const card = await s.board.getCard(s.ids[1]);
    const build = s.preset.stages[0];
    const facts = await gatherAdmissionFacts({ board: s.board, preset: s.preset, machine: null, holders: new WorkspaceHolders(async () => null) });
    assert.equal(checkRule("capacity", { card, destination: build, point: "dispatch", capsules: 1 }, facts)?.ceiling, "stage");
    assert.equal(checkRule("stage-slots", { card: { ...card, stage: "Backlog" }, destination: build, point: "enter", capsules: 0 }, facts)?.rule, "stage-slots");

    const explained = await explainAdmission({ board: s.board, preset: s.preset, cardId: s.ids[1] });
    assert.ok(explained && !explained.decision.admitted);
    assert.equal(explained.point, "dispatch");
    assert.equal(formatWait(explained.decision.wait), w.reason);
  } finally {
    await s.board.close();
  }
});

test("(f) settle: a confirmed card the next stage cannot take waits complete in place, then is promoted", async () => {
  const s = await setup(
    {
      stages: [
        { name: "Merge", advanceOn: "external_confirmation", confirmedBy: "pr-merged" },
        { name: "Check", roster: null, stageSlots: 1 },
        { name: "Done", roster: null },
      ],
    },
    [
      { title: "Resident", stage: "Check" },
      { title: "Merge me", stage: "Merge" },
    ],
  );
  try {
    const [resident, c2] = s.ids;
    await s.engine.tick();
    s.launcher.end(0);
    find(await s.engine.tick(), "awaiting", 2);
    const domain = await s.board.write((tx) => tx.appendEvent({ cardId: c2, kind: "domain", name: "pr-merged" }));

    const t = await s.engine.tick();
    assert.deepEqual(find(t, "confirmed", 2), { kind: "confirmed", cardId: c2, number: 2, stage: "Merge", to: null, eventId: domain.eventId });
    const w = waiting(t, 2);
    assert.deepEqual([w.rule, w.point, w.to], ["stage-slots", "enter", "Check"]);
    const card = await s.board.getCard(c2);
    assert.deepEqual([card.stage, card.status], ["Merge", "complete"]);
    assert.deepEqual(await s.board.listTransitions(c2), []);
    const waits = (await s.board.listEvents({ cardId: c2 })).filter((e) => e.kind === "card-waiting");
    assert.deepEqual(
      waits.map((e) => e.payload),
      [{ from: "Merge", to: "Check", confirmedBy: "pr-merged", confirmationEventId: domain.eventId }],
    );
    assert.equal((await eventKinds(s.board, c2)).includes("card-advanced"), false);

    await s.board.write((tx) => tx.moveCard(resident, { stage: "Done" }));
    const t2 = await s.engine.tick();
    assert.equal(find(t2, "advanced", 2).to, "Check");
    const after = await s.board.getCard(c2);
    assert.deepEqual([after.stage, after.status], ["Check", "idle"]);
    const advanced = (await s.board.listEvents({ cardId: c2 })).filter((e) => e.kind === "card-advanced");
    assert.deepEqual(advanced.map((e) => e.payload), [{ from: "Merge", to: "Check", afterWaiting: true }]);
  } finally {
    await s.board.close();
  }
});

test("(g) no constraints: the two-stage run is unchanged, and nothing waits", async () => {
  const s = await setup({ stages: [{ name: "Build" }, { name: "Check" }] }, [{ title: "First", stage: "Build" }]);
  try {
    assert.deepEqual(kinds(await s.engine.tick()), ["dispatched"]);
    s.launcher.end(0);
    const t2 = await s.engine.tick();
    assert.deepEqual(kinds(t2), ["ended", "advanced", "dispatched"]);
    assert.equal(find(t2, "advanced", 1).to, "Check");
    s.launcher.end(1);
    assert.deepEqual(kinds(await s.engine.tick()), ["ended", "completed"]);
    assert.deepEqual(await s.engine.tick(), { entries: [], idle: true });
    assert.deepEqual(await eventKinds(s.board, s.ids[0]), [
      "capsule-starting",
      "capsule-spawned",
      "card-claimed",
      "capsule-done",
      "card-reported",
      "card-advanced",
      "capsule-starting",
      "capsule-spawned",
      "card-claimed",
      "capsule-done",
      "card-reported",
      "card-completed",
    ]);
    const transitions = await s.board.listTransitions(s.ids[0]);
    assert.deepEqual(transitions.map((t) => [t.fromStage, t.toStage, t.outcome]), [["Build", "Check", "advanced"]]);
  } finally {
    await s.board.close();
  }
});

test("(h) a forward exit admission refuses waits complete, then is promoted to the exit's target, not the next stage", async () => {
  const s = await setup(
    {
      manifests: ["a", "b"],
      stages: [
        { name: "A", executor: rosterExec("a"), advance_on: "executor_success", on_outcome: { failed: { to: "Ship" } } },
        { name: "B", executor: rosterExec("b"), advance_on: "executor_success" },
        { name: "Ship", executor: null, advance_on: "manual", stage_slots: 1 },
      ],
    },
    [
      { title: "Resident", stage: "Ship" },
      { title: "Router", stage: "A" },
    ],
  );
  try {
    const [resident, router] = s.ids;
    await s.engine.tick();
    s.launcher.end(0, { exitCode: 1 });
    const t2 = await s.engine.tick();
    const w = waiting(t2, 2);
    assert.deepEqual([w.rule, w.point, w.to], ["stage-slots", "enter", "Ship"]);
    const card = await s.board.getCard(router);
    assert.deepEqual([card.stage, card.status], ["A", "complete"]);
    assert.deepEqual(await s.board.listTransitions(router), []);
    const [event] = (await s.board.listEvents({ cardId: router })).filter((e) => e.kind === "card-waiting");
    const payload = event.payload as Record<string, unknown>;
    assert.deepEqual([payload.from, payload.to, payload.rule, payload.exit, payload.direction], ["A", "Ship", "stage-slots", "to", "forward"]);

    assert.equal(waiting(await s.engine.tick(), 2).to, "Ship", "still waiting for Ship, not promoted to B");
    await s.board.write((tx) => tx.archiveCard(resident));
    const t4 = await s.engine.tick();
    const routed = find(t4, "routed", 2);
    assert.deepEqual([routed.to, routed.exit, routed.direction], ["Ship", "to", "forward"]);
    const moved = await s.board.getCard(router);
    assert.deepEqual([moved.stage, moved.status], ["Ship", "idle"]);
    const transitions = await s.board.listTransitions(router);
    assert.deepEqual(transitions.map((t) => [t.fromStage, t.toStage, t.outcome, t.exit]), [["A", "Ship", "routed", "to"]]);
    const routedEvent = (await s.board.listEvents({ cardId: router })).find((e) => e.kind === "card-routed");
    assert.deepEqual(routedEvent?.payload, { from: "A", to: "Ship", exit: "to", direction: "forward", visit: 1, afterWaiting: true });
    assert.equal(s.launcher.launches.length, 1);
  } finally {
    await s.board.close();
  }
});

test("(h2) a to_chosen exit admission refuses waits with its choice, and is promoted to the chosen track, not re-read", async () => {
  const store = makeReportStore();
  const s = await setup(
    {
      manifests: ["a", "keep", "fix"],
      top: { deliverable_kinds: [{ name: "plan" }] },
      stages: [
        {
          name: "A",
          executor: rosterExec("a"),
          produces: ["plan"],
          advance_on: "executor_success",
          on_outcome: { success: { to_chosen: { by: "plan", allowed: ["Ship.keep", "Ship.fix"] } } },
        },
        {
          name: "Ship",
          mode: "branch",
          default_track: "keep",
          tracks: [
            { name: "keep", executor: rosterExec("keep") },
            { name: "fix", executor: rosterExec("fix") },
          ],
          advance_on: "executor_success",
          stage_slots: 1,
        },
      ],
    },
    [
      { title: "Resident", stage: "Ship" },
      { title: "Chooser", stage: "A" },
    ],
    store,
  );
  try {
    const [resident, chooser] = s.ids;
    await s.board.write((tx) => {
      tx.setCardStatus(resident, "stalled");
      tx.appendEvent({ cardId: resident, kind: "card-stalled", payload: {}, needsHuman: true, reason: "held for the test" });
    });
    await s.engine.tick();
    const launched = s.launcher.launches[0];
    const plan = path.join(launched.kind === "single" ? launched.request.workdir! : "", "plan.md");
    fs.writeFileSync(plan, "Track: Ship.fix\n");
    store.write(launched.reportSessionId, { outcome: "success", summary: "Planned.", deliverables: [{ name: "plan", kind: "plan", uri: "plan.md" }] });
    s.launcher.end(0);
    const w = waiting(await s.engine.tick(), 2);
    assert.deepEqual([w.rule, w.to], ["stage-slots", "Ship.fix"]);
    const [row] = await s.board.listDeliverables(chooser);
    const chosenBy = { deliverableId: row.deliverableId, name: "plan", kind: "plan", uri: "plan.md" };
    const [event] = (await s.board.listEvents({ cardId: chooser })).filter((e) => e.kind === "card-waiting");
    const payload = event.payload as Record<string, unknown>;
    assert.deepEqual([payload.to, payload.exit, payload.direction, payload.chosenBy], ["Ship.fix", "to_chosen", "forward", chosenBy]);

    fs.writeFileSync(plan, "Track: Ship.keep\n");
    await s.board.write((tx) => tx.archiveCard(resident));
    const routed = find(await s.engine.tick(), "routed", 2);
    assert.deepEqual([routed.to, routed.exit, routed.chosenBy], ["Ship.fix", "to_chosen", { kind: "plan", name: "plan" }]);
    const [transition] = await s.board.listTransitions(chooser);
    assert.deepEqual([transition.toStage, transition.toTrack, transition.exit, transition.chosenBy], ["Ship", "fix", "to", row.deliverableId]);
    const moved = (await s.board.listEvents({ cardId: chooser })).find((e) => e.kind === "card-routed");
    assert.deepEqual(moved?.payload, { from: "A", to: "Ship.fix", exit: "to_chosen", direction: "forward", chosenBy, visit: 1, afterWaiting: true });
  } finally {
    await s.board.close();
    fs.rmSync(store.stateDir, { recursive: true, force: true });
  }
});

test("(i) a backward exit is not admitted: it enters a full stage", async () => {
  const s = await setup(
    {
      manifests: ["work", "review"],
      stages: [
        { name: "Work", executor: rosterExec("work"), advance_on: "executor_success", stage_slots: 1 },
        { name: "Review", executor: rosterExec("review"), advance_on: "executor_success", on_outcome: { failed: { return_to: "Work" } } },
      ],
    },
    [
      { title: "Resident", stage: "Work" },
      { title: "Sent back", stage: "Review" },
    ],
  );
  try {
    const t1 = await s.engine.tick();
    assert.deepEqual(kinds(t1), ["dispatched", "dispatched"]);
    // Furthest along first: the Review run is launch 0.
    s.launcher.end(0, { exitCode: 1 });
    const t2 = await s.engine.tick();
    const routed = find(t2, "routed", 2);
    assert.deepEqual([routed.to, routed.direction], ["Work", "back"]);
    assert.equal((await s.board.getCard(s.ids[1])).stage, "Work");
    assert.equal(entriesFor(t2, 2).some((e) => e.kind === "waiting" && e.point === "enter"), false);
  } finally {
    await s.board.close();
  }
});

// ── Requires: Design produces a specification, Work requires one ────────

const DESIGN_WORK: TracksProjectSpec = {
  manifests: ["design", "work"],
  top: { deliverable_kinds: [{ name: "specification" }] },
  stages: [
    { name: "Design", executor: rosterExec("design"), advance_on: "executor_success", produces: ["specification"] },
    { name: "Work", executor: rosterExec("work"), advance_on: "executor_success", requires: ["specification"] },
  ],
};

const NO_SPEC = 'requires: Work requires a deliverable kind the card does not hold: "specification"; released when a run of Design attaches one';

test("(j) requires: a Design run that attaches a specification advances into Work in the same tick", async () => {
  const store = makeReportStore();
  const s = await setup(DESIGN_WORK, [{ title: "Specced", stage: "Design" }], store);
  try {
    await s.engine.tick();
    // The run writes the file its report attaches: a required kind whose file is gone is not held.
    const launched = s.launcher.launches[0];
    fs.writeFileSync(path.join(launched.kind === "single" ? launched.request.workdir! : "", "spec.md"), "# Spec\n");
    store.write(launched.reportSessionId, {
      outcome: "success",
      summary: "Wrote the spec.",
      deliverables: [{ name: "spec", kind: "specification", uri: "spec.md" }],
    });
    s.launcher.end(0);
    const t2 = await s.engine.tick();
    assert.equal(find(t2, "advanced", 1).to, "Work");
    assert.equal(entriesFor(t2, 1).some((e) => e.kind === "waiting"), false);
    assert.equal((await s.board.getCard(s.ids[0])).stage, "Work");
  } finally {
    await s.board.close();
  }
});

test("(k) requires: a Design run that attaches nothing waits complete in Design, then is promoted once a specification is held", async () => {
  const s = await setup(DESIGN_WORK, [{ title: "Unspecced", stage: "Design" }], makeReportStore());
  try {
    const [id] = s.ids;
    await s.engine.tick();
    s.launcher.end(0);
    const t2 = await s.engine.tick();
    const w = waiting(t2, 1);
    assert.deepEqual([w.rule, w.point, w.to], ["requires", "enter", "Work"]);
    assert.equal(formatWait(w.wait), NO_SPEC);
    const card = await s.board.getCard(id);
    assert.deepEqual([card.stage, card.status], ["Design", "complete"]);
    const [event] = (await s.board.listEvents({ cardId: id })).filter((e) => e.kind === "card-waiting");
    const payload = event.payload as Record<string, unknown>;
    assert.deepEqual([payload.rule, payload.reason], ["requires", NO_SPEC]);
    assert.equal(event.needsHuman, false);

    await produce(s.board, id, "Design", [{ name: "spec", kind: "specification" }]);
    const t3 = await s.engine.tick();
    assert.equal(find(t3, "advanced", 1).to, "Work");
    const moved = await s.board.getCard(id);
    assert.deepEqual([moved.stage, moved.status === "complete"], ["Work", false]);
  } finally {
    await s.board.close();
  }
});

test("(l) requires: a card seeded idle in Work with no specification is not launched, and show explains the same wait", async () => {
  const s = await setup(DESIGN_WORK, [{ title: "Seeded", stage: "Work" }]);
  try {
    const t1 = await s.engine.tick();
    const w = waiting(t1, 1);
    assert.deepEqual([w.rule, w.point, w.to], ["requires", "dispatch", null]);
    assert.equal(formatWait(w.wait), NO_SPEC);
    assert.equal(s.launcher.launches.length, 0);
    const explained = await explainAdmission({ board: s.board, preset: s.preset, cardId: s.ids[0] });
    assert.equal(explained?.point, "dispatch");
    assert.ok(explained && !explained.decision.admitted);
    assert.deepEqual(explained.decision.wait, w.wait);
  } finally {
    await s.board.close();
  }
});
