// Restart is reconciliation, not resumption (spec §7): a driver that comes back
// with the same daemon id stops the runs its predecessor left in flight, then
// stalls their cards, saying whether the stop ended the run. Every model stage runs
// as a team (ADR 0022), stopped through `mur stop <frm_id>`; a lease holding a
// single capsule's session, left by a nexus before it, is stopped through mur ps.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import type { CapsuleRecord, MachineCapsules } from "../src/capsuleRegistry.js";
import { stopFormation } from "../src/formationStop.js";
import { openBoard, type BoardService } from "../src/transit/board/index.js";
import type { RunStopDeps } from "../src/transit/intervene/stop.js";
import { createTickEngine, RECONCILE_TTL_MS, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { machineWith, stopCapsuleReporting } from "./support/intervene.js";
import { installMurStub } from "./support/murStub.js";
import { fakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { READY } from "./fixtures/murDoctorJson.js";

type Reconciled = Extract<TickEntry, { kind: "reconciled" }>;

function forbidden(name: string): () => never {
  return () => assert.fail(`stop dependency ${name} was called`);
}

/** Every stop fails the test; a case replaces the ones it expects. */
const NO_STOPS: Partial<RunStopDeps> = {
  readMachine: forbidden("readMachine"),
  stopCapsule: forbidden("stopCapsule"),
  stopFormation: forbidden("stopFormation"),
  stopScript: forbidden("stopScript"),
};

function reconciledOf(entries: TickEntry[]): Reconciled[] {
  return entries.filter((e): e is Reconciled => e.kind === "reconciled");
}

async function dispatchedThenDropped(clock: ReturnType<typeof fakeClock>, titles = ["In flight"]) {
  const project = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }] });
  const board = await openBoard({ projectDir: project.dir, clock });
  const preset = await loadTestPreset(project.presetFile);
  const cards = await seedCards(board, titles.map((title) => ({ title, stage: "Build" })));
  const launcherA = fakeLauncher();
  const a = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher: launcherA, daemonId: dmn(7) });
  await a.tick();
  const runIds = launcherA.launches.map((l) => l.runId.formationId!);
  // Engine A is dropped here: its runs are never reaped.
  return { project, board, preset, card: cards[0], cards, runId: runIds[0], runIds };
}

/**
 * Cards at Build whose leases dmn(7) holds with a single capsule's session as the run id: what
 * a nexus before ADR 0022 left in flight. Seeded on the board, as no stage launches one now.
 */
async function sessionsThenDropped(clock: ReturnType<typeof fakeClock>, titles = ["In flight"]) {
  const project = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }] });
  const board = await openBoard({ projectDir: project.dir, clock });
  const preset = await loadTestPreset(project.presetFile);
  const cards = await seedCards(board, titles.map((title) => ({ title, stage: "Build" })));
  const sessionIds: string[] = [];
  for (const [i, card] of cards.entries()) {
    const claim = await board.claim({ cardId: card.cardId, track: "Build", daemonId: dmn(7), ttlMs: 600_000, capsules: 1 });
    assert.ok(claim.claimed);
    const sessionId = `ses_${(i + 1).toString(16).padStart(32, "0")}`;
    assert.ok((await board.recordRun(claim.run, { sessionId })).recorded);
    sessionIds.push(sessionId);
  }
  return { project, board, preset, card: cards[0], cards, sessionId: sessionIds[0], sessionIds };
}

/** A `stopFormation` whose `mur stop` stopped the team, or refused; `asked` records each id. */
function stopFormationReporting(kind: "stopped" | "not-running" | "refused", asked: string[] = []) {
  return async (formationId: string) => {
    asked.push(formationId);
    if (kind === "stopped") return { stopped: true, lines: [`stopped ${formationId}`] };
    if (kind === "not-running") return { stopped: false, notRunning: true, lines: [`E-RUN-022: no member of ${formationId} is running`] };
    return { stopped: false, lines: [`mur stop ${formationId} failed: boom`] };
  };
}

async function restarted(
  setup: { project: { dir: string }; board: BoardService; preset: Awaited<ReturnType<typeof loadTestPreset>> },
  stops: Partial<RunStopDeps>,
) {
  const launcher = fakeLauncher();
  const engine = await createTickEngine({
    reports: NO_REPORT_STORE,
    board: setup.board,
    preset: setup.preset,
    projectDir: setup.project.dir,
    launcher,
    daemonId: dmn(7),
    stops: { ...NO_STOPS, ...stops },
  });
  return { engine, launcher };
}

async function assertStalledAndReleased(board: BoardService, cardId: string, reason: string, track = "Build"): Promise<void> {
  const now = await board.getCard(cardId);
  assert.equal(now.status, "stalled");
  assert.equal(now.running, false);
  const stalled = (await board.listEvents({ cardId })).filter((e) => e.kind === "card-stalled");
  assert.equal(stalled.length, 1);
  assert.equal(stalled[0].needsHuman, true);
  assert.equal((stalled[0].payload as { reason: string }).reason, reason);
  const lease = await board.getLease(cardId, track);
  assert.equal(lease?.daemonId, null);
  assert.equal(lease?.fence, 1);
}

test("a restarted driver stops its predecessor's run, stalls the card, releases the lease, and never relaunches it", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const setup = await dispatchedThenDropped(clock);
  const { board, card, runId } = setup;
  const before = await board.getLease(card.cardId, "Build");
  assert.equal(before?.formationId, runId);

  clock.advance(5000);
  const { engine: b, launcher: launcherB } = await restarted(setup, { stopFormation: stopFormationReporting("stopped") });
  const t = await b.tick();
  assert.equal(t.entries.length, 1);
  const entry = t.entries[0];
  assert.equal(entry.kind, "reconciled");
  if (entry.kind !== "reconciled") return;
  assert.equal(entry.cardId, card.cardId);
  assert.equal(entry.runId, runId);
  assert.equal(entry.fence, 1);
  for (const part of ["restarted", runId, "transit stopped it", "not resumed"]) assert.ok(entry.reason.includes(part), entry.reason);

  const now = await board.getCard(card.cardId);
  assert.equal(now.status, "stalled");
  assert.equal(now.running, false);
  const stalled = (await board.listEvents({ cardId: card.cardId })).filter((e) => e.kind === "card-stalled");
  assert.equal(stalled.length, 1);
  assert.equal(stalled[0].needsHuman, true);
  assert.match((stalled[0].payload as { reason: string }).reason, /restarted.*not resumed/);
  const transitions = await board.listTransitions(card.cardId);
  assert.deepEqual(transitions.map((tr) => [tr.fromStage, tr.toStage, tr.outcome, tr.formationId]), [["Build", "Build", "stalled", runId]]);

  const lease = await board.getLease(card.cardId, "Build");
  assert.equal(lease?.daemonId, null);
  assert.equal(lease?.fence, 1);

  for (let i = 0; i < 3; i++) await b.tick();
  assert.equal(launcherB.launches.length, 0);
  assert.ok(RECONCILE_TTL_MS > 0);
  await board.close();
});

test("control: another daemon id reconciles nothing, stops nothing, and the card stalls through expiry", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const { project, board, preset, card } = await dispatchedThenDropped(clock);
  const launcherE = fakeLauncher();
  const e = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher: launcherE, daemonId: dmn(8), stops: NO_STOPS });
  e.stopDispatching();
  assert.deepEqual((await e.tick()).entries, []);
  assert.equal((await board.getCard(card.cardId)).running, true);

  clock.advance(300 * 1000 + 60_000 + 1);
  const t = await e.tick();
  assert.deepEqual(t.entries.map((x) => x.kind), ["expired"]);
  assert.equal((t.entries[0] as Extract<TickEntry, { kind: "expired" }>).effect, "stalled");
  // The run never reported an end: expiry stalls the card for a person, and nothing runs it again.
  const now = await board.getCard(card.cardId);
  assert.equal(now.status, "stalled");
  assert.equal(now.running, false);
  const raised = await board.listEvents({ cardId: card.cardId, needsHuman: true });
  assert.deepEqual(raised.map((ev) => [ev.kind, (ev.payload as { cause?: string }).cause]), [["card-stalled", "lease-expired"]]);
  await board.close();
});

test("S1: reconcile stops the orphaned team before it stalls the card, and says transit stopped it", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const setup = await dispatchedThenDropped(clock);
  const { board, card, runId } = setup;
  clock.advance(5000);
  const asked: string[] = [];
  const statusAtStop: string[] = [];
  const stopped = stopFormationReporting("stopped", asked);
  const { engine: b, launcher } = await restarted(setup, {
    stopFormation: async (id: string) => {
      statusAtStop.push((await board.getCard(card.cardId)).status);
      return stopped(id);
    },
  });
  const t = await b.tick();
  assert.deepEqual(asked, [runId]);
  assert.equal(statusAtStop.length, 1);
  assert.notEqual(statusAtStop[0], "stalled", "the run is stopped before the stall is written");

  const reason = `the transit driver restarted while run ${runId} was in flight (fence 1); transit stopped it, and it was not resumed.`;
  assert.equal(t.entries.length, 1);
  assert.deepEqual(t.entries[0], { kind: "reconciled", cardId: card.cardId, number: card.number, stage: "Build", runId, fence: 1, reason, stop: "stopped", stalled: true });
  await assertStalledAndReleased(board, card.cardId, reason);
  const transitions = await board.listTransitions(card.cardId);
  assert.deepEqual(transitions.map((tr) => tr.formationId), [runId]);

  for (let i = 0; i < 3; i++) await b.tick();
  assert.equal(launcher.launches.length, 0);
  await board.close();
});

test("S1: a lease left holding a single capsule's session is stopped through mur ps before the card stalls", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const setup = await sessionsThenDropped(clock);
  const { board, card, sessionId } = setup;
  clock.advance(5000);
  const asked: string[] = [];
  const statusAtStop: string[] = [];
  const ended = stopCapsuleReporting("ended", asked);
  const { engine: b, launcher } = await restarted(setup, {
    readMachine: async () => machineWith(sessionId),
    stopCapsule: async (r: CapsuleRecord) => {
      statusAtStop.push((await board.getCard(card.cardId)).status);
      return ended(r);
    },
  });
  b.stopDispatching();
  const t = await b.tick();
  assert.deepEqual(asked, [sessionId]);
  assert.equal(statusAtStop.length, 1);
  assert.notEqual(statusAtStop[0], "stalled", "the run is stopped before the stall is written");
  const reason = `the transit driver restarted while run ${sessionId} was in flight (fence 1); transit stopped it, and it was not resumed.`;
  assert.deepEqual(t.entries, [{ kind: "reconciled", cardId: card.cardId, number: card.number, stage: "Build", runId: sessionId, fence: 1, reason, stop: "stopped", stalled: true }]);
  await assertStalledAndReleased(board, card.cardId, reason);
  assert.deepEqual((await board.listTransitions(card.cardId)).map((tr) => tr.sessionId), [sessionId]);
  assert.equal(launcher.launches.length, 0);
  await board.close();
});

test("S2: control, already ended: mur stop says no member of the team is running", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const setup = await dispatchedThenDropped(clock);
  const { board, card, runId } = setup;
  const { engine: b } = await restarted(setup, { stopFormation: stopFormationReporting("not-running") });
  const [entry] = reconciledOf((await b.tick()).entries);
  assert.equal(entry.stop, "already-ended");
  assert.equal(entry.reason, `the transit driver restarted while run ${runId} was in flight (fence 1); it had already ended, and it was not resumed.`);
  await assertStalledAndReleased(board, card.cardId, entry.reason);
  await board.close();
});

for (const [name, machine, stopCapsule] of [
  ["mur no longer lists the session", () => machineWith(), undefined],
  ["the process was already gone", (ses: string) => machineWith(ses), stopCapsuleReporting("already-gone")],
] as const) {
  test(`S2: control, already ended, a single capsule's session: ${name}`, async () => {
    const clock = fakeClock(1_800_000_000_000);
    const setup = await sessionsThenDropped(clock);
    const { board, card, sessionId } = setup;
    const { engine: b } = await restarted(setup, {
      readMachine: async () => machine(sessionId),
      ...(stopCapsule === undefined ? {} : { stopCapsule }),
    });
    const [entry] = reconciledOf((await b.tick()).entries);
    assert.equal(entry.stop, "already-ended");
    assert.equal(entry.reason, `the transit driver restarted while run ${sessionId} was in flight (fence 1); it had already ended, and it was not resumed.`);
    await assertStalledAndReleased(board, card.cardId, entry.reason);
    await board.close();
  });
}

test("S3: not stopped: mur stop refused the team; the card is still stalled and the tick resolves", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const setup = await dispatchedThenDropped(clock);
  const { board, card, runId } = setup;
  const { engine: b } = await restarted(setup, { stopFormation: stopFormationReporting("refused") });
  const [entry] = reconciledOf((await b.tick()).entries);
  assert.equal(entry.stop, "not-stopped");
  assert.equal(
    entry.reason,
    `the transit driver restarted while run ${runId} was in flight (fence 1); transit could not stop it (mur stop ${runId} failed: boom), and it was not resumed. ` +
      `It may still be running: mur ps lists it, and mur stop ${runId} ends it.`,
  );
  await assertStalledAndReleased(board, card.cardId, entry.reason);
  await board.close();
});

for (const [name, stops, said] of [
  [
    "(a) the stop was refused",
    (ses: string): Partial<RunStopDeps> => ({ readMachine: async () => machineWith(ses), stopCapsule: stopCapsuleReporting("refused") }),
    (ses: string) => `could not stop ${ses}: its pid names another process`,
  ],
  [
    "(b) mur ps could not be read",
    (): Partial<RunStopDeps> => ({
      readMachine: async (): Promise<MachineCapsules> => {
        throw new Error("mur ps failed: boom");
      },
    }),
    () => "mur ps failed: boom",
  ],
  [
    "(c) the capsule stop threw",
    (ses: string): Partial<RunStopDeps> => ({
      readMachine: async () => machineWith(ses),
      stopCapsule: async () => {
        throw new Error("door exploded");
      },
    }),
    () => "door exploded",
  ],
] as const) {
  test(`S3: not stopped, a single capsule's session: ${name}; the card is still stalled and the tick resolves`, async () => {
    const clock = fakeClock(1_800_000_000_000);
    const setup = await sessionsThenDropped(clock);
    const { board, card, sessionId } = setup;
    const { engine: b } = await restarted(setup, stops(sessionId));
    b.stopDispatching();
    const [entry] = reconciledOf((await b.tick()).entries);
    assert.equal(entry.stop, "not-stopped");
    assert.equal(
      entry.reason,
      `the transit driver restarted while run ${sessionId} was in flight (fence 1); transit could not stop it (${said(sessionId)}), and it was not resumed. ` +
        `It may still be running: mur ps lists it, and mur stop ${sessionId} ends it.`,
    );
    await assertStalledAndReleased(board, card.cardId, entry.reason);
    await board.close();
  });
}

test("S4: a lease with no run id stops nothing and stalls the card as before", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const project = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }] });
  const board = await openBoard({ projectDir: project.dir, clock });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: "Claimed only", stage: "Build" }]);
  const claim = await board.claim({ cardId: card.cardId, track: "Build", daemonId: dmn(7), ttlMs: 600_000, capsules: 1 });
  assert.equal(claim.claimed, true);

  const { engine: b } = await restarted({ project, board, preset }, {});
  b.stopDispatching();
  const [entry] = reconciledOf((await b.tick()).entries);
  assert.equal(entry.stop, "no-run-id");
  assert.equal(entry.runId, null);
  assert.equal(
    entry.reason,
    "the transit driver restarted while a run was in flight (fence 1; no run id was recorded, so it could not be stopped); it was not resumed. The run ends by its deadline at the latest.",
  );
  await assertStalledAndReleased(board, card.cardId, entry.reason);
  await board.close();
});

for (const [name, stopAnswer, expected] of [
  ["(a) mur stop ends it", { exit: 0, stdout: "stopped:  the team\n" }, "stopped"],
  ["(b) mur stop says E-RUN-022", undefined, "already-ended"],
] as const) {
  test(`S5: a team is stopped only through mur stop <frm_id>: ${name}`, async () => {
    const stub = installMurStub(stopAnswer === undefined ? {} : { commands: { stop: stopAnswer } });
    try {
      const project = makeRunProject({ stages: [{ name: "Team", roster: { path: "../../rosters/panel" }, workspace: "none" }, { name: "Done", roster: null }] });
      stub.setDoctor(path.join(project.dir, "rosters", "panel"), { exit: 0, stdout: READY });
      const board = await openBoard({ projectDir: project.dir });
      try {
        const preset = await loadTestPreset(project.presetFile);
        const [card] = await seedCards(board, [{ title: "Team work", stage: "Team" }]);
        const launcherA = fakeLauncher();
        const a = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher: launcherA, daemonId: dmn(7) });
        await a.tick();
        const frm = launcherA.launches[0].runId.formationId!;
        assert.match(frm, /^frm_/);

        const { engine: b } = await restarted({ project, board, preset }, { stopFormation: (id: string) => stopFormation(id) });
        const [entry] = reconciledOf((await b.tick()).entries);
        assert.equal(entry.stop, expected);
        assert.equal(entry.runId, frm);
        assert.deepEqual(stub.calls().filter((c) => c[0] === "stop"), [["stop", frm]]);
        const transitions = await board.listTransitions(card.cardId);
        assert.deepEqual(transitions.map((tr) => [tr.outcome, tr.formationId]), [["stalled", frm]]);
        await assertStalledAndReleased(board, card.cardId, entry.reason, "Team");
      } finally {
        await board.close();
      }
    } finally {
      stub.restore();
    }
  });
}

test("S6: a stop that outlasts the reconcile lease still stalls the card, and nothing expires", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const setup = await dispatchedThenDropped(clock);
  const { board, card } = setup;
  const stopped = stopFormationReporting("stopped");
  const { engine: b } = await restarted(setup, {
    stopFormation: async (id: string) => {
      clock.advance(RECONCILE_TTL_MS + 1);
      return stopped(id);
    },
  });
  b.stopDispatching();
  const t = await b.tick();
  const reconciled = reconciledOf(t.entries);
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].stop, "stopped");
  assert.ok(!t.entries.some((e) => e.kind === "expired" && e.cardId === card.cardId), JSON.stringify(t.entries));
  await assertStalledAndReleased(board, card.cardId, reconciled[0].reason);
  await board.close();
});

test("S7: several orphans are stopped in lease order; another daemon's lease is untouched", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const setup = await dispatchedThenDropped(clock, ["First", "Second"]);
  const { board, cards, runIds } = setup;
  assert.equal(runIds.length, 2);
  const [other] = await seedCards(board, [{ title: "Someone else's", stage: "Build" }]);
  const claim = await board.claim({ cardId: other.cardId, track: "Build", daemonId: dmn(8), ttlMs: 600_000, capsules: 1 });
  assert.ok(claim.claimed);
  const otherTeam = `frm_${"8".repeat(32)}`;
  await board.recordRun(claim.run, { formationId: otherTeam });
  const otherBefore = await board.getLease(other.cardId, "Build");

  const asked: string[] = [];
  const { engine: b } = await restarted(setup, { stopFormation: stopFormationReporting("stopped", asked) });
  b.stopDispatching();
  const reconciled = reconciledOf((await b.tick()).entries);
  const leaseOrder = (await board.listLeases()).filter((l) => l.cardId !== other.cardId).map((l) => l.cardId);
  assert.deepEqual(reconciled.map((e) => e.cardId), leaseOrder);
  assert.deepEqual(new Set(leaseOrder), new Set(cards.map((c) => c.cardId)));
  assert.deepEqual(reconciled.map((e) => e.stop), ["stopped", "stopped"]);
  const byCard = new Map(cards.map((c, i) => [c.cardId, runIds[i]]));
  assert.deepEqual(asked, leaseOrder.map((id) => byCard.get(id)));
  assert.deepEqual(await board.getLease(other.cardId, "Build"), otherBefore);
  assert.equal((await board.getCard(other.cardId)).running, true);
  await board.close();
});

test("S7: several orphans holding single capsule sessions are stopped with one mur ps, in lease order", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const setup = await sessionsThenDropped(clock, ["First", "Second"]);
  const { board, cards, sessionIds } = setup;
  assert.equal(sessionIds.length, 2);
  const [other] = await seedCards(board, [{ title: "Someone else's", stage: "Build" }]);
  const claim = await board.claim({ cardId: other.cardId, track: "Build", daemonId: dmn(8), ttlMs: 600_000, capsules: 1 });
  assert.ok(claim.claimed);
  const otherSession = `ses_${"8".repeat(32)}`;
  await board.recordRun(claim.run, { sessionId: otherSession });
  const otherBefore = await board.getLease(other.cardId, "Build");

  let reads = 0;
  const asked: string[] = [];
  const { engine: b } = await restarted(setup, {
    readMachine: async () => {
      reads++;
      return machineWith(...sessionIds, otherSession);
    },
    stopCapsule: stopCapsuleReporting("ended", asked),
  });
  b.stopDispatching();
  const reconciled = reconciledOf((await b.tick()).entries);
  const leaseOrder = (await board.listLeases()).filter((l) => l.cardId !== other.cardId).map((l) => l.cardId);
  assert.deepEqual(reconciled.map((e) => e.cardId), leaseOrder);
  assert.deepEqual(new Set(leaseOrder), new Set(cards.map((c) => c.cardId)));
  assert.deepEqual(reconciled.map((e) => e.stop), ["stopped", "stopped"]);
  assert.equal(reads, 1);
  assert.deepEqual([...asked].sort(), [...sessionIds].sort());
  assert.deepEqual(await board.getLease(other.cardId, "Build"), otherBefore);
  assert.equal((await board.getCard(other.cardId)).running, true);
  await board.close();
});
