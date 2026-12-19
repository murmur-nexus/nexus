// --max-capsules across drivers: two tick engines, each on its own board with
// its own daemon id and launcher, sharing one machine file.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { openBoard, openMachineBudget, type BoardService, type MachineCapsuleBudget } from "../src/transit/board/index.js";
import { createTickEngine, type TickEngine, type TickEntry, type TickReport } from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { makeProject } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";

interface Driver {
  board: BoardService;
  machine: MachineCapsuleBudget;
  launcher: FakeLauncher;
  engine: TickEngine;
}

async function driver(n: number, machineFile: string, max: number | null): Promise<Driver> {
  const project = makeRunProject({ stages: [{ name: "Run" }, { name: "Done", roster: null }] });
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  await seedCards(board, [{ title: `card on board ${n}`, stage: "Run" }]);
  const daemonId = dmn(n);
  const machine = await openMachineBudget({ file: machineFile, daemonId, maxConcurrentCapsules: max });
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId, machine });
  return { board, machine, launcher, engine };
}

async function close(...drivers: Driver[]): Promise<void> {
  for (const d of drivers) {
    d.launcher.endAll();
    await d.engine.drain();
    await d.machine.close();
    await d.board.close();
  }
}

function sharedMachineFile(): string {
  return path.join(makeProject("machine-ceiling"), "machine.sqlite");
}

function running(...drivers: Driver[]): number {
  return drivers.reduce((n, d) => n + d.launcher.running().length, 0);
}

function launches(...drivers: Driver[]): number {
  return drivers.reduce((n, d) => n + d.launcher.launches.length, 0);
}

function waiting(report: TickReport): Extract<TickEntry, { kind: "waiting" }>[] {
  return report.entries.filter((e): e is Extract<TickEntry, { kind: "waiting" }> => e.kind === "waiting");
}

test("two drivers on two boards with --max-capsules 1 run one capsule at a time between them", async () => {
  const file = sharedMachineFile();
  const a = await driver(1, file, 1);
  const b = await driver(2, file, 1);
  try {
    const ta = await a.engine.tick();
    assert.deepEqual(ta.entries.map((e) => e.kind), ["dispatched"]);
    const tb = await b.engine.tick();
    assert.equal(launches(a, b), 1, "exactly one launch across both launchers");
    assert.equal(running(a, b), 1);
    const [wait] = waiting(tb);
    assert.ok(wait, JSON.stringify(tb.entries, null, 2));
    assert.equal(wait.rule, "capacity");
    assert.equal(wait.wait.ceiling, "machine");
    assert.match(wait.reason, /machine capacity: --max-capsules 1 in use across 1 board;/);
    assert.equal(
      wait.reason,
      "capacity: machine capacity: --max-capsules 1 in use across 1 board; released when a run on this machine ends",
    );

    await b.engine.tick();
    assert.equal(running(a, b), 1, "a second pass still waits");

    a.launcher.end(0);
    await a.engine.tick();
    assert.ok(running(a, b) <= 1);
    const tb2 = await b.engine.tick();
    assert.ok(tb2.entries.some((e) => e.kind === "dispatched"), JSON.stringify(tb2.entries, null, 2));
    assert.equal(b.launcher.launches.length, 1, "B launched once A's run ended");
    assert.equal(running(a, b), 1);
  } finally {
    await close(a, b);
  }
});

test("control: two uncapped drivers on two boards run two capsules at once", async () => {
  const file = sharedMachineFile();
  const a = await driver(1, file, null);
  const b = await driver(2, file, null);
  try {
    const ta = await a.engine.tick();
    const tb = await b.engine.tick();
    assert.equal(launches(a, b), 2);
    assert.equal(running(a, b), 2);
    assert.equal(waiting(ta).length + waiting(tb).length, 0);
    assert.deepEqual(await a.machine.usage(), { inUse: 2, boards: 2, max: null }, "uncapped drivers still count");
  } finally {
    await close(a, b);
  }
});

test("an uncapped driver's capsules count against a capped one on another board", async () => {
  const file = sharedMachineFile();
  const a = await driver(1, file, null);
  const b = await driver(2, file, 1);
  try {
    await a.engine.tick();
    const tb = await b.engine.tick();
    assert.equal(launches(a, b), 1);
    assert.equal(waiting(tb)[0]?.wait.ceiling, "machine");
  } finally {
    await close(a, b);
  }
});
