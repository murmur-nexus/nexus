// `nexus transit prove` neither waits for this machine nor reads it: with the machine file's
// only capsule slot held by another board's driver and the host reporting no free memory,
// three steered canaries through two capsule stages are all met. No mur runs, the live
// launcher is never called, the machine file gains no board, and the other driver's slot
// is still the only one in use.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { MACHINE_FILE_ENV, openBoard, openMachineBudget } from "../src/transit/board/index.js";
import { HOST_FACTS_ENV } from "../src/transit/resources/host.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { capsule, freshDir, listAll, makeProveFixture, prove, removeMade, restoreTmp, section, useEmptyTmp } from "./support/prove.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

const SAVED = { ...process.env };
let mur: InstalledMurStub;

before(() => {
  mur = installMurStub();
  process.env.PATH = `${path.dirname(mur.bin)}:/usr/bin:/bin`;
});
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in SAVED)) delete process.env[key];
  Object.assign(process.env, SAVED);
  mur.restore();
  restoreTmp();
  removeMade();
});

const canary = (n: number) => `title = "Canary ${n}"
stage = "Draft"

[canary]
kind = "steered"

[canary.expect]
stage = "Done"
status = "idle"

[[canary.steer]]
at = "Draft"
outcome = "success"

[[canary.steer]]
at = "Review"
outcome = "success"
`;

test("S6: a full machine and a host with no free memory hold no steered canary back, and prove never touches the machine file", async () => {
  // Another board's driver holds the machine's only capsule slot.
  const machineFile = path.join(freshDir("nexus-prove-machine-"), "machine.sqlite");
  process.env[MACHINE_FILE_ENV] = machineFile;
  const factsFile = path.join(freshDir("nexus-prove-facts-"), "host.json");
  fs.writeFileSync(factsFile, JSON.stringify({ memAvailableBytes: 0, memTotalBytes: 8 * 2 ** 30, vcpus: 2 }));
  process.env[HOST_FACTS_ENV] = factsFile;

  const other = makeRunProject({ stages: [{ name: "Run" }, { name: "Done", roster: null }] });
  const otherBoard = await openBoard({ projectDir: other.dir });
  const otherMachine = await openMachineBudget({ file: machineFile, daemonId: dmn(7), maxConcurrentCapsules: 1 });
  const otherLauncher = fakeLauncher();
  const otherEngine = await createTickEngine({
    reports: NO_REPORT_STORE,
    board: otherBoard,
    preset: await loadTestPreset(other.presetFile),
    projectDir: other.dir,
    launcher: otherLauncher,
    daemonId: dmn(7),
    machine: otherMachine,
  });
  try {
    await seedCards(otherBoard, [{ title: "holds the slot", stage: "Run" }]);
    const tick = await otherEngine.tick();
    assert.deepEqual(tick.entries.map((e) => e.kind), ["dispatched"]);
    assert.equal((await otherMachine.usage()).inUse, 1, "the machine is full");

    const tmp = useEmptyTmp();
    const live = fakeLauncher();
    const fx = makeProveFixture({
      top: { max_concurrent_capsules: 1 },
      stages: [
        { name: "Draft", executor: capsule("Draft it."), advance_on: "executor_success", expected_memory: "1GiB" },
        { name: "Review", executor: capsule("Review it."), advance_on: "executor_success", expected_memory: "1GiB" },
        { name: "Done", executor: null, advance_on: "manual" },
      ],
      cards: { one: canary(1), two: canary(2), three: canary(3) },
    });
    const run = await prove(fx.dir, ["."], { proveLauncher: live });
    assert.equal(run.code, 0, run.out + run.err);
    const rows = section(run.out, "canaries");
    assert.equal(rows.filter((l) => /^ {2}met {6}\S+ +card \d {2}ended Done idle$/.test(l)).length, 3, rows.join("\n"));
    assert.ok(section(run.out, "handovers").includes("  never   workspace budgets and this machine's capacity (--max-capsules, memory, CPU) hold no canary back"));
    assert.deepEqual(mur.calls(), [], "no mur was run");
    assert.equal(live.launches.length, 0, "the live launcher was never called");
    assert.deepEqual(listAll(tmp), []);

    const db = new Database(machineFile, { readonly: true });
    try {
      assert.deepEqual(
        db.prepare("SELECT daemon_id FROM boards").all().map((r) => (r as { daemon_id: string }).daemon_id),
        [dmn(7)],
        "only the other driver's board is in the machine file",
      );
    } finally {
      db.close();
    }
    assert.equal((await otherMachine.usage()).inUse, 1, "the other driver's slot is still the only one in use");
  } finally {
    otherLauncher.endAll();
    await otherEngine.drain();
    await otherMachine.close();
    await otherBoard.close();
  }
});
