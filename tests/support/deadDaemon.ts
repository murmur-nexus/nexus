// A board a dead transit driver left behind (0f3a7491 S1): a restarted driver
// reconciled the card, stalling it, and died before it released the lease. The
// card is stalled with the reconcile's item, and the lease is still live,
// held by the driver's daemon id at the claim's fence.
import assert from "node:assert/strict";

import { openBoard, type BoardService } from "../../src/transit/board/index.js";
import type { RunStopDeps } from "../../src/transit/intervene/stop.js";
import type { Preset } from "../../src/transit/preset/index.js";
import { createTickEngine, type TickReport } from "../../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./fakeLauncher.js";
import { machineWith, stopCapsuleReporting } from "./intervene.js";
import { NO_REPORT_STORE } from "./reportStore.js";
import { fakeClock, type FakeClock } from "./transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, THREADED_AGENT_MANIFEST, type RunProject } from "./transitRun.js";

export const DEAD_T0 = 1_800_000_000_000;

function forbidden(name: string): () => never {
  return () => assert.fail(`stop dependency ${name} was called`);
}

/** Every stop fails the test; a case replaces the ones it expects. */
export const NO_STOPS: Partial<RunStopDeps> = {
  readMachine: forbidden("readMachine"),
  stopCapsule: forbidden("stopCapsule"),
  stopFormation: forbidden("stopFormation"),
  stopScript: forbidden("stopScript"),
};

/** `board` whose `release` reports `released: false` and does nothing: a driver killed just before it released. */
export function withoutRelease(board: BoardService): BoardService {
  return new Proxy(board, {
    get(target, prop) {
      if (prop === "release") return async () => ({ released: false });
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

export interface DeadDaemonBoard {
  project: RunProject;
  board: BoardService;
  preset: Preset;
  clock: FakeClock;
  cardId: string;
  number: number;
  /** The run engine A launched and engine B stopped. */
  sessionId: string;
  /** Engine B's one tick: the reconcile. */
  reconcile: TickReport;
  /** Engine B's launcher; it never launches. */
  launcherB: FakeLauncher;
}

/**
 * Engine A (`dmn(7)`) dispatches one card at Build and is dropped. Engine B,
 * the same daemon id restarted 5 s later, reconciles it: stops the run (mur
 * lists it, the stop ends it) and stalls the card, but its release never runs.
 */
export async function reconciledNotReleased(): Promise<DeadDaemonBoard> {
  const clock = fakeClock(DEAD_T0);
  const project = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }], manifest: THREADED_AGENT_MANIFEST });
  const board = await openBoard({ projectDir: project.dir, clock });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: "In flight", stage: "Build" }]);
  const launcherA = fakeLauncher();
  const a = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher: launcherA, daemonId: dmn(7) });
  await a.tick();
  const sessionId = launcherA.launches[0].runId.sessionId!;

  clock.advance(5000);
  const launcherB = fakeLauncher();
  const b = await createTickEngine({
    reports: NO_REPORT_STORE,
    board: withoutRelease(board),
    preset,
    projectDir: project.dir,
    launcher: launcherB,
    daemonId: dmn(7),
    stops: { ...NO_STOPS, readMachine: async () => machineWith(sessionId), stopCapsule: stopCapsuleReporting("ended") },
  });
  const reconcile = await b.tick();
  return { project, board, preset, clock, cardId: card.cardId, number: card.number, sessionId, reconcile, launcherB };
}
