// A lease left by a dead daemon or a dead person's command (0f3a7491): the
// card it sits on keeps what it says, no one reads it as running, and its
// expiry never reruns the card with nobody deciding.
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { defaultInterventionDeps, interventionDaemonId, INTERVENTION_TTL_MS } from "../src/transit/intervene/context.js";
import { planRetry } from "../src/transit/intervene/plan.js";
import { createTickEngine, formatEntry, RECONCILE_TTL_MS, transitContextId, type TickEntry, type TickReport } from "../src/transit/run/index.js";
import { DEAD_T0, NO_STOPS, reconciledNotReleased } from "./support/deadDaemon.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli, machineWith } from "./support/intervene.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { fakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, makeTracksProject, rosterExec, seedCards } from "./support/transitRun.js";

type Expired = Extract<TickEntry, { kind: "expired" }>;
type Reconciled = Extract<TickEntry, { kind: "reconciled" }>;

function only<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }> {
  const found = report.entries.filter((e): e is Extract<TickEntry, { kind: K }> => e.kind === kind);
  assert.equal(found.length, 1, JSON.stringify(report.entries));
  return found[0];
}

function kinds(report: TickReport): string[] {
  return report.entries.map((e) => e.kind);
}

async function engineOn(s: { board: BoardService; project: { dir: string }; preset: Awaited<ReturnType<typeof loadTestPreset>> }, daemon: number, stops = NO_STOPS) {
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board: s.board, preset: s.preset, projectDir: s.project.dir, launcher, daemonId: dmn(daemon), stops });
  return { engine, launcher };
}

async function stalledEvents(board: BoardService, cardId: string) {
  return (await board.listEvents({ cardId })).filter((e) => e.kind === "card-stalled");
}

test("S1: a daemon killed between its reconcile's stall and its release leaves a stalled card that is not running, and retry plans to take the lease over", async () => {
  const s = await reconciledNotReleased();
  try {
    const entry = only(s.reconcile, "reconciled");
    assert.equal(entry.stalled, true);
    assert.equal(formatEntry(entry).includes(`stalled: the transit driver restarted while run ${s.runId} was in flight (fence 1); transit stopped it`), true);

    const card = await s.board.getCard(s.cardId);
    assert.equal(card.status, "stalled");
    assert.equal(card.running, false);
    const items = await s.board.needsHuman({ cardId: s.cardId });
    assert.equal(items.length, 1);
    const [stall] = await stalledEvents(s.board, s.cardId);
    assert.equal(items[0].eventId, stall.eventId);
    assert.equal(items[0].card.running, false);

    const lease = (await s.board.getLease(s.cardId, "Build"))!;
    assert.deepEqual([lease.daemonId, lease.fence, lease.seized], [dmn(7), 1, false]);
    assert.ok(lease.expiresAt! >= s.clock(), "the leftover lease is live");
    assert.equal(await s.board.isRunning(s.cardId), false);

    // A team's run is read from mur ps: the machine lists none of its members.
    const show = await cli(s.project.dir, ["show", String(s.number)], { interventions: { readMachine: async () => machineWith() } });
    assert.equal(show.code, 0, show.err);
    assert.ok(show.out.includes("\nstage    Build · stalled · visit 1\n"), show.out);
    assert.ok(!show.out.includes("· running"), show.out);
    assert.ok(show.out.includes(`team ${s.runId} · not running on this machine`), show.out);

    const outcome = await planRetry(
      {
        board: s.board,
        preset: s.preset,
        projectDir: s.project.dir,
        command: "retry",
        actor: "tester via nexus transit retry",
        deps: { ...defaultInterventionDeps(), getConversation: async () => ({ messages: [] }) },
      },
      { card },
    );
    assert.equal(outcome.kind, "plan", JSON.stringify(outcome));
    if (outcome.kind !== "plan") return;
    assert.ok(outcome.plan.keys.includes("Build"), JSON.stringify(outcome.plan.keys));
    assert.deepEqual(outcome.plan.stops.map((st) => [st.address, st.runId]), [["Build", s.runId]]);
    assert.equal(s.launcherB.launches.length, 0);
  } finally {
    await s.board.close();
  }
});

test("S2: once the leftover lease expires another daemon reports it kept; the card stays stalled with its item and nothing runs", async () => {
  const s = await reconciledNotReleased();
  try {
    const [item] = await s.board.needsHuman({ cardId: s.cardId });
    s.clock.advance(RECONCILE_TTL_MS + 1);
    const { engine: c, launcher } = await engineOn(s, 8);
    const first = await c.tick();
    const expired = only(first, "expired");
    assert.deepEqual([expired.effect, expired.status, expired.fence, expired.daemonId], ["kept", "stalled", 1, dmn(7)]);
    assert.ok(formatEntry(expired).endsWith(`lease on Build (fence 1, ${s.runId}) expired; the card stays stalled`), formatEntry(expired));
    const second = await c.tick();
    assert.deepEqual(kinds(second), []);

    const card = await s.board.getCard(s.cardId);
    assert.equal(card.status, "stalled");
    const items = await s.board.needsHuman({ cardId: s.cardId });
    assert.deepEqual(items.map((i) => i.eventId), [item.eventId]);
    const events = await s.board.listEvents({ cardId: s.cardId });
    assert.deepEqual(events.slice(-2).map((e) => e.kind), ["card-stalled", "lease-expired"]);
    const payload = events.at(-1)!.payload as { effect: string; seized: boolean };
    assert.deepEqual([payload.effect, payload.seized], ["kept", false]);
    assert.equal(events.filter((e) => e.kind === "needs-human-cleared").length, 0);

    assert.equal(launcher.launches.length, 0);
    const lease = (await s.board.getLease(s.cardId, "Build"))!;
    assert.deepEqual([lease.daemonId, lease.fence], [null, 1]);
  } finally {
    await s.board.close();
  }
});

test("S3: the same daemon id restarted inside the TTL releases the leftover lease without a second stall", async () => {
  const s = await reconciledNotReleased();
  try {
    s.clock.advance(1000);
    const { engine: d, launcher } = await engineOn(s, 7, { ...NO_STOPS, stopFormation: async () => ({ stopped: false, notRunning: true, lines: ["error[E-RUN-022]: no member of the team is running"] }) });
    const report = await d.tick();
    const entry: Reconciled = only(report, "reconciled");
    assert.equal(entry.stalled, false);
    assert.equal(entry.stop, "already-ended");
    assert.ok(entry.reason.includes(s.runId) && entry.reason.includes("fence 1") && entry.reason.includes("already ended"), entry.reason);
    assert.ok(entry.reason.endsWith("the card was already stalled in Build, so it was left as it was."), entry.reason);
    assert.match(formatEntry(entry), /^reconciled card 1 {2}Build {2}released: /);

    assert.equal((await stalledEvents(s.board, s.cardId)).length, 1);
    assert.equal((await s.board.getCard(s.cardId)).status, "stalled");
    const lease = (await s.board.getLease(s.cardId, "Build"))!;
    assert.deepEqual([lease.daemonId, lease.fence], [null, 1]);
    await d.tick();
    assert.equal(launcher.launches.length, 0);
  } finally {
    await s.board.close();
  }
});

/** A stalled card with an open item, and a person's lease on it that was never released (N5). */
async function personLeaseLeft() {
  const clock = fakeClock(DEAD_T0);
  const project = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
  const board = await openBoard({ projectDir: project.dir, clock });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: "Stalled by reconcile", stage: "Work" }]);
  await board.write((tx) => {
    tx.setCardStatus(card.cardId, "stalled");
    tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", needsHuman: true, reason: "transit stopped it, and it was not resumed." });
  });
  const seized = await board.seize({ cardId: card.cardId, track: "Work", daemonId: interventionDaemonId(project.dir), ttlMs: INTERVENTION_TTL_MS });
  return { clock, project, board, preset, card, seized };
}

test("S6: N5 replayed: a person's lease left on a stalled card reads as nothing running, retry takes it over, and its expiry keeps the card", async () => {
  const s = await personLeaseLeft();
  try {
    const [item] = await s.board.needsHuman({ cardId: s.card.cardId });
    assert.equal((await s.board.getCard(s.card.cardId)).running, false);
    const show = await cli(s.project.dir, ["show", "1"]);
    assert.ok(show.out.includes("\nstage    Work · stalled · visit 1\n"), show.out);
    assert.ok(!show.out.includes("running"), show.out);
    const ls = await cli(s.project.dir, ["ls"]);
    assert.equal(ls.code, 0, ls.err);
    assert.ok(!ls.out.includes("running"), ls.out);
    const status = await cli(s.project.dir, ["status"]);
    assert.equal(status.code, 0, status.err);
    assert.ok(!status.out.includes("running"), status.out);
    assert.ok(status.out.includes("card 1"), status.out);

    // Left alone past its TTL: kept, the same item, nothing launched.
    s.clock.advance(INTERVENTION_TTL_MS + 1);
    const { engine, launcher } = await engineOn(s, 1);
    const report = await engine.tick();
    const expired: Expired = only(report, "expired");
    assert.deepEqual([expired.effect, expired.status, expired.fence], ["kept", "stalled", s.seized.run.fence]);
    assert.equal((await s.board.getCard(s.card.cardId)).status, "stalled");
    assert.deepEqual((await s.board.needsHuman({ cardId: s.card.cardId })).map((i) => i.eventId), [item.eventId]);
    const payload = (await s.board.listEvents({ cardId: s.card.cardId })).at(-1)!.payload as { seized: boolean; effect: string };
    assert.deepEqual([payload.seized, payload.effect], [true, "kept"]);
    assert.equal(launcher.launches.length, 0);
  } finally {
    await s.board.close();
  }

  // A copy, before the TTL: retry works at once. The card never ran a session, so it reruns Work, seizing the key as well.
  const r = await personLeaseLeft();
  try {
    const run = await cli(r.project.dir, ["retry", "1", "--yes"]);
    assert.equal(run.code, 0, run.err);
    assert.match(run.out, /card 1 is idle in Work with this stage's work removed; /);
    const lease = (await r.board.getLease(r.card.cardId, "Work"))!;
    assert.deepEqual([lease.daemonId, lease.fence, lease.seized], [null, r.seized.run.fence + 1, true]);
    assert.equal((await r.board.getCard(r.card.cardId)).status, "idle");
    assert.deepEqual(await r.board.needsHuman({ cardId: r.card.cardId }), []);
  } finally {
    await r.board.close();
  }
});

test("S7: control: a person's lease left on an idle card frees it on expiry, and the same tick claims and launches it", async () => {
  const clock = fakeClock(DEAD_T0);
  const project = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
  const board = await openBoard({ projectDir: project.dir, clock });
  try {
    const preset = await loadTestPreset(project.presetFile);
    const [card] = await seedCards(board, [{ title: "Idle", stage: "Work" }]);
    const seized = await board.seize({ cardId: card.cardId, track: "Work", daemonId: interventionDaemonId(project.dir), ttlMs: INTERVENTION_TTL_MS });
    assert.equal((await board.getCard(card.cardId)).running, true, "a held lease on an idle card is running");

    clock.advance(INTERVENTION_TTL_MS + 1);
    const { engine, launcher } = await engineOn({ board, project, preset }, 1);
    const report = await engine.tick();
    const expired = only(report, "expired");
    assert.deepEqual([expired.effect, expired.status], ["freed", "idle"]);
    assert.ok(formatEntry(expired).endsWith("expired; the card is idle again"), formatEntry(expired));
    assert.deepEqual(await stalledEvents(board, card.cardId), []);
    const dispatched = only(report, "dispatched");
    assert.equal(dispatched.fence, seized.run.fence + 1);
    assert.equal(launcher.launches.length, 1);
    launcher.endAll();
    await engine.drain();
  } finally {
    await board.close();
  }
});

test("S8: a run whose lease runs out before it reports an end stalls its card with a reason; it is never dispatched again", async () => {
  const clock = fakeClock(DEAD_T0);
  const project = makeRunProject({ stages: [{ name: "Build", timeoutSecs: 10 }, { name: "Check" }] });
  const board = await openBoard({ projectDir: project.dir, clock });
  try {
    const preset = await loadTestPreset(project.presetFile);
    const [card] = await seedCards(board, [{ title: "Overrun", stage: "Build" }]);
    const launcher = fakeLauncher();
    const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1), leaseGraceMs: 1000 });
    await engine.tick();
    assert.equal(launcher.launches.length, 1);
    const formationId = launcher.launches[0].runId.formationId!;

    clock.advance(10 * 1000 + 1000 + 1);
    const first = await engine.tick();
    const expired = only(first, "expired");
    assert.deepEqual([expired.effect, expired.status], ["stalled", "stalled"]);
    assert.ok(
      formatEntry(expired).endsWith(`lease on Build (fence 1, ${formationId}) expired before its run ended; the card is stalled and needs a person`),
      formatEntry(expired),
    );
    assert.equal((await board.getCard(card.cardId)).status, "stalled");
    const [stall] = await stalledEvents(board, card.cardId);
    assert.equal(stall.needsHuman, true);
    const payload = stall.payload as { cause: string; fence: number; formationId: string; reason: string };
    assert.deepEqual([payload.cause, payload.fence, payload.formationId], ["lease-expired", 1, formationId]);
    assert.ok(stall.reason!.includes(`expired before run ${formationId}`) && stall.reason!.includes(`mur stop ${formationId}`), stall.reason!);
    const transitions = await board.listTransitions(card.cardId);
    assert.deepEqual(transitions.map((t) => [t.outcome, t.fromStage, t.toStage, t.formationId, t.actor]), [["stalled", "Build", "Build", formationId, dmn(1)]]);

    await engine.tick();
    assert.equal(launcher.launches.length, 1);

    launcher.end(0);
    const reaped = await engine.tick();
    assert.deepEqual(kinds(reaped), ["ended", "fenced-out"]);
    assert.equal((await board.getCard(card.cardId)).status, "stalled");
    assert.equal(launcher.launches.length, 1);
  } finally {
    await board.close();
  }
});

test("S9: a fan-out track whose lease lapses stalls the card; its sibling's end does not unstall it, and the lapsed track is not re-dispatched", async () => {
  const clock = fakeClock(DEAD_T0);
  const project = makeTracksProject({
    manifests: ["a", "b"],
    stages: [
      {
        name: "Panel",
        mode: "fan_out",
        tracks: ["a", "b"].map((name) => ({ name, executor: rosterExec(name, { timeout_secs: 10 }) })),
        advance_on: "executor_success",
      },
      { name: "Merge", join: "all", executor: null, advance_on: "manual" },
    ],
  });
  const board = await openBoard({ projectDir: project.dir, clock });
  try {
    const preset = await loadTestPreset(project.presetFile);
    const [card] = await seedCards(board, [{ title: "Two tracks", stage: "Panel" }]);
    const launcher = fakeLauncher();
    const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1), leaseGraceMs: 1000 });
    await engine.tick();
    assert.equal(launcher.launches.length, 2);
    // b stays alive past a's expiry; a never ends.
    const b = { cardId: card.cardId, track: "Panel.b", daemonId: dmn(1), fence: 1 };
    clock.advance(5_000);
    assert.equal((await board.heartbeat(b, 600_000)).held, true);
    clock.advance(10 * 1000 + 1000);

    const lapsed = await engine.tick();
    const expired = only(lapsed, "expired");
    assert.deepEqual([expired.track, expired.effect], ["Panel.a", "stalled"]);
    assert.equal((await board.getCard(card.cardId)).status, "stalled");

    const { boardId } = await board.info();
    const bContext = transitContextId(boardId, card.cardId, "Panel.b");
    const bIndex = launcher.launches.findIndex((l) => l.request.contextId === bContext);
    assert.ok(bIndex >= 0);
    launcher.end(bIndex);
    const reaped = await engine.tick();
    assert.deepEqual(kinds(reaped), ["ended", "fenced-out"]);
    assert.equal(only(reaped, "fenced-out").reason, "card-changed");
    assert.equal((await board.getCard(card.cardId)).status, "stalled");
    await engine.tick();
    assert.equal(launcher.launches.length, 2);
  } finally {
    await board.close();
  }
});
