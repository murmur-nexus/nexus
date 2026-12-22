// The tick engine against a real board in a temp project, with the fake
// launcher standing in for mur.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardService, type ClaimRequest } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import { WorkspaceError } from "../src/transit/workspace/index.js";
import {
  createTickEngine,
  LEASE_GRACE_MS,
  transitContextId,
  type TickEngine,
  type TickEntry,
  type TickReport,
} from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLaunch, type FakeLauncher } from "./support/fakeLauncher.js";
import { fakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec } from "./support/transitRun.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { holdCardForChat } from "../src/transit/run/chatHold.js";

interface Setup {
  dir: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: TickEngine;
  workspaceRoot: string;
}

async function setup(
  spec: RunProjectSpec,
  cards: { title: string; stage: string }[],
  opts: { clock?: () => number; daemonId?: string; mutate?: (preset: Preset) => void; workspace?: typeof import("../src/transit/workspace/index.js").createWorkspaceProvider } = {},
): Promise<Setup> {
  const project = makeRunProject(spec);
  const board = await openBoard({ projectDir: project.dir, ...(opts.clock ? { clock: opts.clock } : {}) });
  const preset = await loadTestPreset(project.presetFile);
  opts.mutate?.(preset);
  await seedCards(board, cards);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({
    reports: NO_REPORT_STORE,
    board,
    preset,
    projectDir: project.dir,
    launcher,
    daemonId: opts.daemonId ?? dmn(1),
    ...(opts.workspace ? { workspace: opts.workspace } : {}),
  });
  return { dir: project.dir, board, preset, launcher, engine, workspaceRoot: project.workspaceRoot };
}

function kinds(report: TickReport): string[] {
  return report.entries.map((e) => e.kind);
}

function find<K extends TickEntry["kind"]>(report: TickReport, kind: K, number?: number): Extract<TickEntry, { kind: K }> {
  const entry = report.entries.find((e) => e.kind === kind && (number === undefined || ("number" in e && e.number === number)));
  assert.ok(entry, `no ${kind} entry${number === undefined ? "" : ` for card ${number}`} in ${JSON.stringify(report.entries, null, 2)}`);
  return entry as Extract<TickEntry, { kind: K }>;
}

function briefingOf(launch: FakeLaunch): string {
  return launch.kind === "single" ? launch.request.briefing : fs.readFileSync(launch.request.briefingFile, "utf8");
}

function cardOf(launch: FakeLaunch): number {
  return Number(/Card (\d+):/.exec(briefingOf(launch))?.[1]);
}

async function cardEvents(board: BoardService, cardId: string): Promise<string[]> {
  return (await board.listEvents({ cardId })).map((e) => e.kind);
}

const TWO_STAGES: RunProjectSpec = { maxConcurrentCapsules: 1, stages: [{ name: "Build" }, { name: "Check" }] };

test("two cards through Build and Check under max_concurrent_capsules: 1, furthest along first", async () => {
  const s = await setup(TWO_STAGES, [
    { title: "First", stage: "Build" },
    { title: "Second", stage: "Build" },
  ]);
  const [c1, c2] = await s.board.listCards();
  const { boardId } = await s.board.info();
  const ctx = (c: { cardId: string }, address: string) => transitContextId(boardId, c.cardId, address);
  let maxLive = 0;
  const tick = async () => {
    const report = await s.engine.tick();
    maxLive = Math.max(maxLive, (await s.board.liveLeases()).length);
    return report;
  };

  const t1 = await tick();
  assert.equal(find(t1, "dispatched", 1).stage, "Build");
  assert.equal(
    find(t1, "waiting", 2).reason,
    'capacity: the project has 1 of 1 capsules in use (max_concurrent_capsules) and this run needs 1; held by #1 "First" (Build); released when runs on this board end',
  );
  assert.equal(s.launcher.launches.length, 1);

  s.launcher.end(0);
  const t2 = await tick();
  assert.deepEqual(kinds(t2), ["ended", "advanced", "dispatched", "waiting"]);
  assert.equal(find(t2, "advanced", 1).to, "Check");
  assert.equal(find(t2, "dispatched", 1).stage, "Check");
  assert.equal(find(t2, "waiting", 2).stage, "Build");

  s.launcher.end(1);
  const t3 = await tick();
  find(t3, "completed", 1);
  assert.equal(find(t3, "dispatched", 2).stage, "Build");
  assert.equal((await s.board.getCard(c1.cardId)).status, "complete");

  s.launcher.end(2);
  const t4 = await tick();
  assert.equal(find(t4, "advanced", 2).to, "Check");
  assert.equal(find(t4, "dispatched", 2).stage, "Check");

  s.launcher.end(3);
  const t5 = await tick();
  find(t5, "completed", 2);
  assert.equal(t5.idle, false);
  const t6 = await tick();
  assert.deepEqual(t6, { entries: [], idle: true });

  assert.equal(maxLive, 1);
  assert.deepEqual(
    s.launcher.launches.map((l) => [cardOf(l), l.kind === "single" ? l.request.contextId : null]),
    [
      [1, ctx(c1, "Build")],
      [1, ctx(c1, "Check")],
      [2, ctx(c2, "Build")],
      [2, ctx(c2, "Check")],
    ],
  );
  assert.notEqual(ctx(c1, "Build"), ctx(c1, "Check"));
  // Each card has its own conversation at a stage, never another card's.
  assert.notEqual(ctx(c1, "Build"), ctx(c2, "Build"));
  const order = [
    "capsule-starting", "capsule-spawned", "card-claimed", "capsule-done", "card-reported", "card-advanced",
    "capsule-starting", "capsule-spawned", "card-claimed", "capsule-done", "card-reported", "card-completed",
  ];
  assert.deepEqual(await cardEvents(s.board, c1.cardId), order);
  assert.deepEqual(await cardEvents(s.board, c2.cardId), order);

  const transitions = await s.board.listTransitions(c1.cardId);
  assert.deepEqual(
    transitions.map((t) => [t.fromStage, t.toStage, t.outcome, t.actor]),
    [["Build", "Check", "advanced", dmn(1)]],
  );
  assert.equal(transitions[0].sessionId, s.launcher.launches[0].runId.sessionId);
  const reports = await s.board.listReports(c1.cardId);
  assert.deepEqual(reports.map((r) => [r.stage, r.outcome]), [["Build", "success"], ["Check", "success"]]);

  // The workspace is the card's, in the provider's root, and the briefing names it.
  const single = s.launcher.launches[0];
  assert.equal(single.kind, "single");
  assert.equal(single.kind === "single" && single.request.workdir, path.join(s.workspaceRoot, c1.cardId));
  assert.match(briefingOf(single), new RegExp(`Workspace: ${path.join(s.workspaceRoot, c1.cardId)}`));
  const [starting, spawned, claimed, done] = await s.board.listEvents({ cardId: c1.cardId });
  const manifest = path.join(s.dir, "capsule", "murmur.yaml");
  assert.deepEqual(starting.payload, { track: "Build", fence: 1, visit: 1, manifest, model: "stub", modelFrom: "manifest", effort: null, effortFrom: null, thinking: null, thinkingFrom: null, memoryLimit: { bytes: 4 * 1024 ** 3, source: "default" } });
  const { startedAt, readyAt, launchMs, ...ready } = spawned.payload as Record<string, number>;
  assert.deepEqual(ready, { track: "Build", fence: 1, sessionId: single.runId.sessionId, manifest, model: "stub", modelFrom: "manifest", effort: null, effortFrom: null, thinking: null, thinkingFrom: null, memoryLimit: { bytes: 4 * 1024 ** 3, source: "default" }, sessions: single.sessions });
  assert.equal(launchMs, readyAt - startedAt);
  const { endedAt, ...ended } = done.payload as Record<string, unknown>;
  assert.equal(typeof endedAt, "number");
  assert.deepEqual(ended, { track: "Build", fence: 1, sessionId: single.runId.sessionId, exitCode: 0, signal: null, stoppedByTransit: null, memoryLimit: { bytes: 4 * 1024 ** 3, source: "default", reached: null } });
  assert.ok([spawned, claimed, done].every((e) => !e.needsHuman && e.reason === null));
  assert.deepEqual(claimed.payload, {
    track: "Build",
    fence: 1,
    visit: 1,
    daemonId: dmn(1),
    sessionId: single.runId.sessionId,
    taskId: "tsk_fake0",
    contextId: ctx(c1, "Build"),
    deadlineSecs: 300,
    deadlineEnforcedBy: "mur",
    workspace: path.join(s.workspaceRoot, c1.cardId),
    report: { sessionId: single.runId.sessionId, stateDir: null, problem: "no report store in this test" },
  });
  await s.board.close();
});

test("a failed run stalls its card with the reason; a sibling advances; the stalled card is never run again", async () => {
  const s = await setup({ stages: [{ name: "Build", concurrency: 2 }, { name: "Check" }] }, [
    { title: "Fails", stage: "Build" },
    { title: "Passes", stage: "Build" },
  ]);
  const [c1, c2] = await s.board.listCards();
  const t1 = await s.engine.tick();
  assert.deepEqual(kinds(t1), ["dispatched", "dispatched"]);
  s.launcher.end(0, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
  s.launcher.end(1);
  const t2 = await s.engine.tick();
  const stalled = find(t2, "stalled", 1);
  assert.match(stalled.reason, /exit code 1: error\[E-RUN-040\]/);
  assert.equal(find(t2, "advanced", 2).to, "Check");
  assert.equal(find(t2, "dispatched", 2).stage, "Check");

  const card = await s.board.getCard(c1.cardId);
  assert.equal(card.status, "stalled");
  assert.equal(card.stage, "Build");
  assert.equal(card.running, false);
  const transitions = await s.board.listTransitions(c1.cardId);
  assert.deepEqual(transitions.map((t) => [t.fromStage, t.toStage, t.outcome]), [["Build", "Build", "stalled"]]);
  const human = await s.board.listEvents({ cardId: c1.cardId, needsHuman: true });
  assert.equal(human.length, 1);
  assert.equal(human[0].kind, "card-stalled");
  assert.match((human[0].payload as { reason: string }).reason, /exit code 1: error\[E-RUN-040\]/);
  const [report] = await s.board.listReports(c1.cardId);
  assert.equal(report.outcome, "failed");
  assert.deepEqual(report.extra, {
    source: "exit-code",
    exitCode: 1,
    signal: null,
    firstError: "error[E-RUN-040]: the task failed",
    stoppedByTransit: null,
    report: { state: "no-store", sessionId: s.launcher.launches[0].runId.sessionId, path: null, problem: "no report store in this test" },
    progress: null,
    postConditions: null,
    dropped: [],
    attached: [],
    notes: [],
  });

  s.launcher.end(2);
  await s.engine.tick();
  assert.deepEqual((await s.engine.tick()).idle, true);
  assert.deepEqual(s.launcher.launches.map(cardOf), [1, 2, 2]);
  assert.equal((await s.board.getCard(c2.cardId)).status, "complete");
  await s.board.close();
});

test("stage concurrency caps the cards running at a stage", async () => {
  const s = await setup({ stages: [{ name: "Build", concurrency: 1 }] }, [
    { title: "A", stage: "Build" },
    { title: "B", stage: "Build" },
    { title: "C", stage: "Build" },
  ]);
  const t1 = await s.engine.tick();
  assert.deepEqual(kinds(t1), ["dispatched", "waiting", "waiting"]);
  assert.equal(
    find(t1, "waiting", 2).reason,
    'capacity: Build is running 1 of 1 cards (concurrency); held by #1 "A" (Build); released when a run in Build ends',
  );
  // A tick while the run is in flight: its card is not a candidate.
  const t2 = await s.engine.tick();
  assert.deepEqual(kinds(t2), ["waiting", "waiting"]);
  for (let i = 0; i < 3; i++) {
    assert.equal((await s.board.liveLeases()).length, 1);
    s.launcher.end(i);
    await s.engine.tick();
  }
  assert.deepEqual(s.launcher.launches.map(cardOf), [1, 2, 3]);
  await s.board.close();
});

test("advance_on: manual holds the card complete for a person", async () => {
  const s = await setup({ stages: [{ name: "Sign", advanceOn: "manual" }, { name: "After" }] }, [{ title: "Sign me", stage: "Sign" }]);
  const [c] = await s.board.listCards();
  await s.engine.tick();
  s.launcher.end(0);
  const t = await s.engine.tick();
  find(t, "held", 1);
  const card = await s.board.getCard(c.cardId);
  assert.equal(card.status, "complete");
  assert.equal(card.stage, "Sign");
  const held = (await s.board.listEvents({ cardId: c.cardId })).find((e) => e.kind === "card-held");
  assert.equal(held?.needsHuman, true);
  await s.board.close();
});

test("advance_on: external_confirmation waits in awaiting until its card's domain event", async () => {
  const s = await setup(
    { stages: [{ name: "Merge", advanceOn: "external_confirmation", confirmedBy: "pr-merged" }, { name: "Done", roster: null }] },
    [{ title: "Merge me", stage: "Merge" }],
  );
  const [c] = await s.board.listCards();
  await s.engine.tick();
  s.launcher.end(0);
  const t = await s.engine.tick();
  assert.deepEqual(find(t, "awaiting", 1), {
    kind: "awaiting",
    cardId: c.cardId,
    number: 1,
    stage: "Merge",
    confirmedBy: "pr-merged",
    confirmationTimeoutSecs: null,
  });
  assert.equal((await s.board.getCard(c.cardId)).status, "awaiting");
  const awaiting = (await s.board.listEvents({ cardId: c.cardId })).find((e) => e.kind === "card-awaiting");
  assert.equal(awaiting?.needsHuman, false);

  // A domain event naming no card releases nothing.
  await s.board.write((tx) => tx.appendEvent({ kind: "domain", name: "pr-merged", payload: { pr: 1 } }));
  assert.deepEqual(await s.engine.tick(), { entries: [], idle: true });
  assert.equal((await s.board.getCard(c.cardId)).status, "awaiting");
  assert.deepEqual(await s.board.listEvents({ cardId: c.cardId, needsHuman: true }), []);

  const domain = await s.board.write((tx) => tx.appendEvent({ cardId: c.cardId, kind: "domain", name: "pr-merged" }));
  const confirmed = await s.engine.tick();
  assert.deepEqual(confirmed.entries, [{ kind: "confirmed", cardId: c.cardId, number: 1, stage: "Merge", to: "Done", eventId: domain.eventId }]);
  const card = await s.board.getCard(c.cardId);
  assert.equal(card.stage, "Done");
  assert.equal(card.status, "idle");
  const advanced = (await s.board.listEvents({ cardId: c.cardId })).filter((e) => e.kind === "card-advanced");
  assert.deepEqual(advanced.map((e) => e.payload), [{ from: "Merge", to: "Done", confirmedBy: "pr-merged", confirmationEventId: domain.eventId }]);
  assert.deepEqual(await s.board.listEvents({ cardId: c.cardId, needsHuman: true }), []);
  await s.board.close();
});

test("a confirmation that would pass the next stage's max_visits stalls the card in place (capped)", async () => {
  const s = await setup(
    {
      stages: [
        { name: "Merge", advanceOn: "external_confirmation", confirmedBy: "pr-merged" },
        { name: "Done", roster: null, maxVisits: 1 },
      ],
    },
    [{ title: "Been there", stage: "Done" }],
  );
  const [c] = await s.board.listCards();
  // The card was in Done once, then a person moved it back to Merge to wait for its event.
  await s.board.write((tx) => {
    tx.moveCard(c.cardId, { stage: "Merge" });
    tx.recordTransition({ cardId: c.cardId, fromStage: "Done", toStage: "Merge", outcome: "manual", actor: "someone" });
    tx.setCardStatus(c.cardId, "awaiting");
  });
  await s.board.write((tx) => tx.appendEvent({ cardId: c.cardId, kind: "domain", name: "pr-merged" }));
  const settled = await s.board.settleAwaiting(
    [{ stage: "Merge", confirmedBy: "pr-merged", timeoutSecs: null, next: { stage: "Done", position: "bottom", maxVisits: 1 } }],
    dmn(9),
  );
  const reason = 'max_visits: entering "Done" again would be visit 2; its max_visits is 1. The run\'s result: confirmed by "pr-merged"';
  assert.deepEqual(settled, [
    { kind: "capped", cardId: c.cardId, number: 1, stage: "Merge", to: "Done", visits: 1, maxVisits: 1, reason },
  ]);
  const card = await s.board.getCard(c.cardId);
  assert.deepEqual([card.stage, card.status], ["Merge", "stalled"]);
  const stalled = (await s.board.listEvents({ cardId: c.cardId })).filter((e) => e.kind === "card-stalled");
  assert.deepEqual(stalled.map((e) => [e.payload, e.needsHuman]), [
    [{ reason, cap: { stage: "Done", visits: 1, maxVisits: 1, to: "Done" } }, true],
  ]);
  const last = (await s.board.listTransitions(c.cardId)).at(-1)!;
  assert.deepEqual([last.outcome, last.fromStage, last.toStage, last.resultSummary], ["stalled", "Merge", "Merge", reason]);

  // The engine fills the rule's cap from the preset and reports the cap as a stall.
  await s.board.write((tx) => tx.setCardStatus(c.cardId, "awaiting"));
  const t = await s.engine.tick();
  assert.deepEqual(t.entries, [{ kind: "stalled", cardId: c.cardId, number: 1, stage: "Merge", reason }]);
  assert.equal((await s.board.getCard(c.cardId)).stage, "Merge");
  await s.board.close();
});

test("an awaiting card stalls only once its confirmation_timeout has passed", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const s = await setup(
    {
      stages: [
        { name: "Merge", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmationTimeout: "1s" },
        { name: "Done", roster: null },
      ],
    },
    [{ title: "Merge me", stage: "Merge" }],
    { clock },
  );
  const [c] = await s.board.listCards();
  await s.engine.tick();
  s.launcher.end(0);
  find(await s.engine.tick(), "awaiting", 1);
  clock.advance(1000);
  assert.deepEqual((await s.engine.tick()).entries, []);
  assert.deepEqual(await s.board.listEvents({ cardId: c.cardId, needsHuman: true }), []);

  clock.advance(1);
  const t = await s.engine.tick();
  const timedOut = find(t, "timed-out", 1);
  assert.equal(timedOut.reason, 'no "pr-merged" event in 1s');
  assert.equal(timedOut.waitedMs, 1001);
  assert.equal((await s.board.getCard(c.cardId)).status, "stalled");
  const human = await s.board.listEvents({ cardId: c.cardId, needsHuman: true });
  assert.deepEqual(human.map((e) => [e.kind, e.payload]), [["card-stalled", { reason: 'no "pr-merged" event in 1s' }]]);
  assert.deepEqual(
    (await s.board.listTransitions(c.cardId)).map((t) => [t.fromStage, t.toStage, t.outcome]),
    [["Merge", "Merge", "stalled"]],
  );
  await s.board.close();
});

test("no template, no dispatch: a template emptied after load stalls the card and launches nothing", async () => {
  const s = await setup({ stages: [{ name: "Build" }] }, [{ title: "Card", stage: "Build" }], {
    mutate: (preset) => {
      const work = preset.stages[0].work;
      if (work.kind === "single" && work.executor.type === "roster") work.executor.template.text = "  \n";
    },
  });
  const [c] = await s.board.listCards();
  const t = await s.engine.tick();
  assert.deepEqual(kinds(t), ["stalled"]);
  assert.equal(find(t, "stalled", 1).reason, 'stage "Build" has no briefing template; there is no fallback prompt');
  assert.equal(s.launcher.launches.length, 0);
  assert.equal((await s.board.getCard(c.cardId)).status, "stalled");
  const lease = await s.board.getLease(c.cardId, "Build");
  assert.equal(lease?.daemonId, null);
  assert.equal(lease?.fence, 1);
  await s.board.close();
});

test("a launch that fails stalls the card with mur's first error line, and releases it", async () => {
  const s = await setup({ stages: [{ name: "Build" }] }, [{ title: "Card", stage: "Build" }]);
  const [c] = await s.board.listCards();
  s.launcher.failNext(
    new Error("spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\nCaptured stderr:\nerror[E-CAP-011]: bad context"),
  );
  const t = await s.engine.tick();
  assert.equal(find(t, "stalled", 1).reason, "the run did not start: error[E-CAP-011]: bad context");
  assert.equal((await s.board.getLease(c.cardId, "Build"))?.daemonId, null);
  const events = await s.board.listEvents({ cardId: c.cardId });
  assert.deepEqual(events.map((e) => e.kind), ["capsule-starting", "error", "card-stalled"]);
  assert.deepEqual(events[1].payload, { stage: "Build", track: "Build", fence: 1, message: "the run did not start: error[E-CAP-011]: bad context" });
  assert.equal(events[1].needsHuman, false);
  assert.equal(events[2].reason, "the run did not start: error[E-CAP-011]: bad context");
  assert.equal((await s.engine.tick()).idle, true);
  assert.equal(s.launcher.launches.length, 1);
  await s.board.close();
});

test("a workspace that cannot be provisioned stalls the card with the provider's message", async () => {
  const s = await setup({ stages: [{ name: "Build" }] }, [{ title: "Card", stage: "Build" }], {
    workspace: async () => {
      throw new WorkspaceError("provider-failed", "the root is read-only");
    },
  });
  const t = await s.engine.tick();
  assert.equal(find(t, "stalled", 1).reason, "the workspace could not be provisioned: the root is read-only");
  assert.equal(s.launcher.launches.length, 0);
  await s.board.close();
});

test("a multi-member stage gets its briefing as a file, reserves its member count, and the card's context id", async () => {
  const s = await setup({ workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }] }, [
    { title: "Panel card", stage: "Panel" },
  ]);
  const [c] = await s.board.listCards();
  const t = await s.engine.tick();
  const dispatched = find(t, "dispatched", 1);
  const contextId = transitContextId((await s.board.info()).boardId, c.cardId, "Panel");
  assert.equal(dispatched.contextId, contextId);
  assert.equal(dispatched.workspace, null);
  const launch = s.launcher.launches[0];
  assert.equal(launch.kind, "formation");
  if (launch.kind !== "formation") return;
  assert.equal(launch.request.rosterDir, path.join(s.dir, "rosters", "panel"));
  assert.equal(launch.request.workdir, null);
  assert.equal(launch.request.contextId, contextId);
  assert.ok(launch.request.briefingFile.startsWith(path.join(os.tmpdir(), "nexus-transit-briefings") + path.sep));
  assert.equal(fs.statSync(launch.request.briefingFile).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(launch.request.briefingFile, "utf8"), /Workspace: none: this stage runs without a workspace/);
  const lease = await s.board.getLease(c.cardId, "Panel");
  assert.equal(lease?.capsules, 2);
  assert.equal(lease?.formationId, launch.runId.formationId);
  s.launcher.end(0);
  await s.engine.tick();
  assert.equal(fs.existsSync(launch.request.briefingFile), false);
  assert.equal((await s.board.listReports(c.cardId))[0].formationId, launch.runId.formationId);
  const events = await s.board.listEvents({ cardId: c.cardId });
  assert.deepEqual(events.map((e) => e.kind), ["capsule-starting", "formation-start", "card-claimed", "formation-stop", "card-reported", "card-completed"]);
  // A team's lead runs under the card's conversation, so its claim records it.
  assert.equal((events[2].payload as Record<string, unknown>).contextId, contextId);
  const { startedAt, readyAt, launchMs, ...start } = events[1].payload as Record<string, unknown>;
  const installed = (name: string, entry: boolean) => ({ name, entry, model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null });
  assert.deepEqual(start, {
    track: "Panel",
    fence: 1,
    formationId: launch.runId.formationId,
    roster: path.join(s.dir, "rosters", "panel"),
    members: 2,
    memberSettings: [installed("lead", true), installed("worker", false)],
    workspace: null,
    contextId,
    sessions: launch.sessions,
  });
  assert.equal(launchMs, (readyAt as number) - (startedAt as number));
  const { endedAt, ...stop } = events[3].payload as Record<string, unknown>;
  assert.equal(typeof endedAt, "number");
  assert.deepEqual(stop, {
    track: "Panel",
    fence: 1,
    formationId: launch.runId.formationId,
    exitCode: 0,
    signal: null,
    stoppedByTransit: null,
  });
  await s.board.close();
});

test("an unreadable roster.yaml stalls the card with the reason", async () => {
  const s = await setup({ workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }] }, [
    { title: "Panel card", stage: "Panel" },
  ]);
  fs.rmSync(path.join(s.dir, "rosters", "panel", "roster.yaml"));
  const t = await s.engine.tick();
  assert.match(find(t, "stalled", 1).reason, /roster\.yaml: it cannot be read: ENOENT/);
  assert.equal(s.launcher.launches.length, 0);
  await s.board.close();
});

test("a briefing file that cannot be written stalls the card", async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-transit-run-tmp-")));
  fs.writeFileSync(path.join(tmp, "nexus-transit-briefings"), "not a directory");
  const s = await setup({ workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }] }, [
    { title: "Panel card", stage: "Panel" },
  ]);
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = tmp;
  try {
    const t = await s.engine.tick();
    assert.match(find(t, "stalled", 1).reason, /the briefing file .* could not be written/);
    assert.equal(s.launcher.launches.length, 0);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    await s.board.close();
  }
});

test("a card moved between select and claim is released without dispatch", async () => {
  const s = await setup({ stages: [{ name: "Build" }, { name: "Check" }] }, [{ title: "Card", stage: "Build" }]);
  const [c] = await s.board.listCards();
  const board = s.board;
  const racing = new Proxy(board, {
    get(target, prop) {
      if (prop === "claim") {
        return async (req: ClaimRequest) => {
          await target.write((tx) => tx.moveCard(req.cardId, { stage: "Backlog" }));
          return target.claim(req);
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board: racing, preset: s.preset, projectDir: s.dir, launcher: s.launcher, daemonId: dmn(1) });
  const t = await engine.tick();
  assert.deepEqual(t.entries, []);
  assert.equal(s.launcher.launches.length, 0);
  const lease = await board.getLease(c.cardId, "Build");
  assert.equal(lease?.daemonId, null);
  assert.equal(lease?.fence, 1);
  await board.close();
});

test("the claim's TTL is the deadline plus 60 s; a dropped driver's lease expires to another daemon, stalling the card", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const s = await setup({ stages: [{ name: "Build", timeoutSecs: 120 }] }, [{ title: "Card", stage: "Build" }], { clock });
  const [c] = await s.board.listCards();
  await s.engine.tick();
  const lease = await s.board.getLease(c.cardId, "Build");
  assert.equal(lease!.expiresAt! - lease!.acquiredAt!, 120 * 1000 + LEASE_GRACE_MS);

  // The first driver is gone; a second daemon id ticks past the lease's expiry.
  const other = await createTickEngine({ reports: NO_REPORT_STORE, board: s.board, preset: s.preset, projectDir: s.dir, launcher: fakeLauncher(), daemonId: dmn(2) });
  other.stopDispatching();
  clock.advance(120 * 1000 + LEASE_GRACE_MS);
  assert.deepEqual((await other.tick()).entries, []);
  clock.advance(1);
  const t = await other.tick();
  assert.deepEqual(t.entries, [
    {
      kind: "expired",
      cardId: c.cardId,
      number: 1,
      stage: "Build",
      track: "Build",
      fence: 1,
      daemonId: dmn(1),
      runId: s.launcher.launches[0].runId.sessionId,
      effect: "stalled",
      status: "stalled",
    },
  ]);
  // The run never reported an end: the card stalls for a person rather than run again (0f3a7491 D-3).
  assert.equal((await s.board.getCard(c.cardId)).status, "stalled");
  assert.equal((await s.board.getCard(c.cardId)).running, false);
  const abandoned = (await s.board.listEvents({ cardId: c.cardId })).filter((e) => e.kind === "lease-expired");
  assert.equal(abandoned.length, 1);
  assert.equal(abandoned[0].needsHuman, false);
  assert.equal((await s.board.needsHuman({ cardId: c.cardId }))[0]?.kind, "card-stalled");
  await s.board.close();
});

test("a run whose key was re-claimed by another daemon is fenced out and changes nothing", async () => {
  const clock = fakeClock(1_800_000_000_000);
  const s = await setup({ stages: [{ name: "Build", timeoutSecs: 10 }, { name: "Check" }] }, [{ title: "Card", stage: "Build" }], { clock });
  const [c] = await s.board.listCards();
  await s.engine.tick();
  clock.advance(10 * 1000 + LEASE_GRACE_MS + 1);
  const stolen = await s.board.claim({ cardId: c.cardId, track: "Build", daemonId: dmn(2), ttlMs: 600_000, capsules: 1 });
  assert.equal(stolen.claimed, true);

  const before = {
    card: await s.board.getCard(c.cardId),
    transitions: await s.board.listTransitions(c.cardId),
    reports: await s.board.listReports(c.cardId),
    events: await s.board.listEvents({ cardId: c.cardId }),
  };
  s.launcher.end(0);
  const t = await s.engine.tick();
  assert.deepEqual(kinds(t), ["ended", "fenced-out"]);
  assert.equal(find(t, "fenced-out", 1).reason, "fence-advanced");
  assert.deepEqual(
    {
      card: await s.board.getCard(c.cardId),
      transitions: await s.board.listTransitions(c.cardId),
      reports: await s.board.listReports(c.cardId),
      events: await s.board.listEvents({ cardId: c.cardId }),
    },
    before,
  );
  const lease = await s.board.getLease(c.cardId, "Build");
  assert.equal(lease?.daemonId, dmn(2));
  assert.equal(lease?.fence, 2);
  await s.board.close();
});

test("stopDispatching: later ticks still reap and route, and claim nothing", async () => {
  const s = await setup({ stages: [{ name: "Build" }, { name: "Check" }] }, [{ title: "Card", stage: "Build" }]);
  await s.engine.tick();
  s.engine.stopDispatching();
  s.launcher.end(0);
  const drained = await s.engine.drain();
  assert.deepEqual(kinds(drained), ["ended", "advanced"]);
  assert.deepEqual(s.engine.inFlight(), []);
  assert.deepEqual((await s.engine.tick()).entries, []);
  assert.equal(s.launcher.launches.length, 1);
  await s.board.close();
});

test("a card with an open needs_human item is never dispatched, and runs again once a person resolves it", async () => {
  const s = await setup({ stages: [{ name: "Build" }, { name: "Check" }] }, [{ title: "Card", stage: "Build" }]);
  const [c] = await s.board.listCards();
  // A domain event the preset lists raises needs_human on an idle card.
  const { raised } = await s.board.appendDomainEvent({ name: "security-review", cardId: c.cardId }, { needsHumanNames: ["security-review"] });
  assert.equal(raised, true);
  const held = await s.engine.tick();
  assert.deepEqual(held, { entries: [], idle: true }, "skipped silently: no entry, no launch");
  assert.equal(s.launcher.launches.length, 0);

  assert.equal((await s.board.resolveNeedsHuman(c.cardId, { actor: "me" })).resolved, true);
  const t = await s.engine.tick();
  assert.equal(find(t, "dispatched", 1).stage, "Build");
  assert.equal(s.launcher.launches.length, 1);
  s.launcher.endAll();
  await s.engine.drain();
  await s.board.close();
});

test("an idle card held by a chat is skipped, naming the chat's pid, and runs once the chat lets go", async () => {
  const s = await setup({ stages: [{ name: "Build" }, { name: "Check" }] }, [{ title: "Card", stage: "Build" }]);
  const [c] = await s.board.listCards();
  const held = holdCardForChat(s.board, c.cardId);
  assert.equal(held.kind, "held");
  const t1 = await s.engine.tick();
  assert.equal(s.launcher.launches.length, 0);
  const skipped = find(t1, "skipped", 1);
  assert.ok(skipped.reason.startsWith(`in a chat (nexus pid ${process.pid})`), skipped.reason);
  assert.equal((await s.board.getCard(c.cardId)).status, "idle", "the hold writes nothing to the board");

  if (held.kind === "held") held.hold.release();
  const t2 = await s.engine.tick();
  assert.equal(find(t2, "dispatched", 1).stage, "Build");
  assert.equal(s.launcher.launches.length, 1);
  s.launcher.endAll();
  await s.engine.drain();
  await s.board.close();
});
