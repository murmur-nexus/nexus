// The sessions a run started go on its start event exactly as the launcher returned
// them (9ec3df39): a single capsule's one session on `capsule-spawned`, a team's entry
// member and every other member on `formation-start`. The fake launcher stands in for mur.
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { cardRunRecords } from "../src/transit/trace/runs.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec } from "./support/transitRun.js";

async function setup(spec: RunProjectSpec, launcher: FakeLauncher): Promise<{ board: BoardService; tick: () => Promise<unknown> }> {
  const project = makeRunProject(spec);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  await seedCards(board, [{ title: "Card", stage: spec.stages[0]!.name }]);
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  return { board, tick: () => engine.tick() };
}

test("a single capsule's capsule-spawned carries exactly the launcher's one session", async () => {
  const launcher = fakeLauncher();
  const s = await setup({ stages: [{ name: "Build" }] }, launcher);
  try {
    await s.tick();
    const [card] = await s.board.listCards();
    const events = await s.board.listEvents({ cardId: card!.cardId });
    const spawned = events.find((e) => e.kind === "capsule-spawned")!;
    const launch = launcher.launches[0]!;
    assert.equal(launch.sessions.length, 1);
    assert.deepEqual((spawned.payload as { sessions: unknown }).sessions, launch.sessions);
    assert.equal(launch.sessions[0]!.sessionId, launch.runId.sessionId);
    // Read back, the run's one session is that one.
    const [run] = cardRunRecords(events, []);
    assert.deepEqual(run!.sessions, launch.sessions);
    assert.equal(run!.run, 1);
  } finally {
    launcher.endAll();
    await s.board.close();
  }
});

test("a team's formation-start carries exactly the launcher's sessions: the lead first, then every member in order", async () => {
  const launcher = fakeLauncher({ members: ["worker-a", "worker-b"] });
  const s = await setup({ workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }] }, launcher);
  try {
    await s.tick();
    const [card] = await s.board.listCards();
    const events = await s.board.listEvents({ cardId: card!.cardId });
    const start = events.find((e) => e.kind === "formation-start")!;
    const launch = launcher.launches[0]!;
    assert.deepEqual(launch.sessions.map((x) => [x.member, x.entry]), [["lead", true], ["worker-a", false], ["worker-b", false]]);
    assert.equal(new Set(launch.sessions.map((x) => x.sessionId)).size, 3, "distinct session ids");
    assert.equal(launch.sessions[0]!.sessionId, launch.reportSessionId);
    assert.deepEqual((start.payload as { sessions: unknown }).sessions, launch.sessions);
    const [run] = cardRunRecords(events, []);
    assert.deepEqual(run!.sessions, launch.sessions);
    assert.equal(run!.kind, "formation");
  } finally {
    launcher.endAll();
    await s.board.close();
  }
});
