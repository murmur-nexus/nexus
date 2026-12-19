// S7 (61290de0): every command that changes the board takes --reason, and the
// reason lands on every event that invocation writes, with its actor. A blank
// reason is a usage error; commands that write nothing (and daemon) refuse it.
import { test, after } from "node:test";
import assert from "node:assert/strict";

import { interventionActor } from "../src/transit/actor.js";
import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import { cardsDir } from "../src/transit/cards/index.js";
import { createTickEngine, daemonIdFor } from "../src/transit/run/index.js";
import { writeCardFile } from "./support/cardFiles.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli, machineWith, stopCapsuleReporting, type CliOptions } from "./support/intervene.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { doltLog } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

const boards: BoardService[] = [];
after(async () => {
  for (const b of boards) await b.close();
});
async function reader(dir: string): Promise<BoardService> {
  const board = await openBoard({ projectDir: dir });
  boards.push(board);
  return board;
}

/** Runs one command and returns the events it wrote: every event after the last one before it. */
async function written(board: BoardService, dir: string, argv: string[], opts: CliOptions = {}): Promise<BoardEvent[]> {
  const last = (await board.listEvents()).at(-1)?.eventId;
  const run = await cli(dir, argv, opts);
  assert.equal(run.code, 0, `${argv.join(" ")}: ${run.err}`);
  return board.listEvents(last === undefined ? {} : { after: last });
}

function assertStamped(events: BoardEvent[], command: string, actor: string): void {
  assert.ok(events.length > 0, `${command} wrote no event`);
  for (const e of events) {
    assert.equal(e.actorReason, `r-${command}`, `${command}: ${e.kind}`);
    assert.equal(e.actor, actor, `${command}: ${e.kind}`);
  }
}

test("S7: each board-writing command stores its --reason, with its actor, on every event it writes", async () => {
  const p = makeRunProject({
    // Three cards fail in Build in the one tick, so Build is uncapped (a script stage runs 2 at once by default).
    stages: [{ name: "Build", script: { apply: "exit 1" }, concurrency: "unlimited" }, { name: "Review", roster: null }, { name: "Done", roster: null }],
    workspace: "none",
  });
  const seed = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(seed, [
      { title: "retry me", stage: "Build" },
      { title: "rerun me", stage: "Build" },
      { title: "resolve me", stage: "Build" },
      { title: "park me", stage: "Review" },
      { title: "skip me", stage: "Review" },
      { title: "clear me", stage: "Review" },
      { title: "delete me", stage: "Review" },
      { title: "move me", stage: "Review" },
      { title: "event me", stage: "Review" },
      { title: "log me", stage: "Review" },
    ]);
  } finally {
    await seed.close();
  }
  const board = await reader(p.dir);
  const driver = (command: string, pid: number) => `${command} ${daemonIdFor(p.dir)} pid ${pid}`;

  assertStamped(await written(board, p.dir, ["tick", "--reason", "r-tick"], { pid: 4242 }), "tick", driver("tick", 4242));
  assertStamped(await written(board, p.dir, ["retry", "1", "--yes", "--reason", "r-retry"]), "retry", interventionActor("retry"));
  assertStamped(await written(board, p.dir, ["rerun", "2", "--yes", "--reason", "r-rerun"]), "rerun", interventionActor("rerun"));
  assertStamped(await written(board, p.dir, ["resolve", "3", "--reason", "r-resolve"]), "resolve", interventionActor("resolve"));
  assertStamped(await written(board, p.dir, ["park", "4", "--reason", "r-park"]), "park", interventionActor("park"));
  assertStamped(await written(board, p.dir, ["delete", "7", "--yes", "--reason", "r-delete"]), "delete", interventionActor("delete"));
  assertStamped(await written(board, p.dir, ["mv", "8", "Done", "--yes", "--reason", "r-mv"]), "mv", interventionActor("mv"));
  assertStamped(await written(board, p.dir, ["event", "ping", "--card", "9", "--reason", "r-event"]), "event", interventionActor("event"));
  assertStamped(
    await written(board, p.dir, ["log", "add", "looked at it", "--card", "10", "--reason", "r-log add"]),
    "log add",
    interventionActor("log add"),
  );
  writeCardFile(cardsDir(p.dir), "crd_019a0000010170008000000000000777", 'id = "crd_019a0000010170008000000000000777"\ntitle = "imported"\nstage = "Review"\n');
  const imported = await written(board, p.dir, ["import", "--reason", "r-import"]);
  assert.ok(imported.some((e) => e.kind === "card-created"), JSON.stringify(imported));
  assertStamped(imported, "import", interventionActor("import"));
  // Cards 1, 2 and 6 wait in Build again; run dispatches them and they stall.
  assertStamped(await written(board, p.dir, ["run", "--reason", "r-run"], { pid: 5120 }), "run", driver("run", 5120));
});

test("S7: add, edit and dep (b0e44943) store their --reason, with their actor, on every event they write", async () => {
  const p = makeRunProject({ stages: [{ name: "Backlog", roster: null }, { name: "Work", roster: null }], workspace: "none" });
  const add = await cli(p.dir, ["add", "First", "--reason", "r-add"]);
  assert.equal(add.code, 0, add.err);
  const board = await reader(p.dir);
  const first = await board.listEvents();
  assertStamped(first, "add", interventionActor("add"));
  assertStamped(await written(board, p.dir, ["add", "Second", "--reason", "r-add"]), "add", interventionActor("add"));
  assertStamped(await written(board, p.dir, ["edit", "1", "--title", "First, renamed", "--reason", "r-edit"]), "edit", interventionActor("edit"));
  assertStamped(await written(board, p.dir, ["dep", "add", "2", "--on", "1", "--reason", "r-dep add"]), "dep add", interventionActor("dep add"));
  assertStamped(await written(board, p.dir, ["dep", "rm", "2", "--on", "1", "--reason", "r-dep rm"]), "dep rm", interventionActor("dep rm"));
  const message = doltLog(board.paths.contentFile)[0].message;
  assert.match(message, /^dep rm \(.+\): card 2 .*\n\nReason: r-dep rm$/);
});

test("S7: stop and archive store their --reason; stop keeps `stopped by …` in reason and the --reason in actorReason", async () => {
  const p = makeRunProject({ stages: [{ name: "Work" }, { name: "Review", roster: null }], workspace: "none" });
  const board = await reader(p.dir);
  const preset = await loadTestPreset(p.presetFile);
  await seedCards(board, [
    { title: "Running", stage: "Work" },
    { title: "Resting", stage: "Review" },
  ]);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: p.dir, launcher, daemonId: dmn(1) });
  await engine.tick();
  const sessionId = launcher.launches[0].runId.sessionId!;
  const interventions = { readMachine: async () => machineWith(sessionId), stopCapsule: stopCapsuleReporting("ended") };

  const stop = await written(board, p.dir, ["stop", "1", "--yes", "--reason", "r-stop"], { interventions });
  assertStamped(stop, "stop", interventionActor("stop"));
  const stopped = stop.find((e) => e.kind === "card-stopped")!;
  assert.match(stopped.reason ?? "", /^stopped by /);
  assert.equal(stopped.actorReason, "r-stop");

  assertStamped(await written(board, p.dir, ["archive", "2", "--yes", "--reason", "r-archive"], { interventions }), "archive", interventionActor("archive"));
  launcher.endAll();
  await engine.drain();
});

test("S7: a blank --reason is a usage error on every command that takes one, and writes nothing", async () => {
  const p = makeRunProject({ stages: [{ name: "Build", script: { apply: "exit 1" } }, { name: "Done", roster: null }], workspace: "none" });
  const board = await reader(p.dir);
  await seedCards(board, [{ title: "one", stage: "Build" }]);
  const before = (await board.listEvents()).length;
  const commands: string[][] = [
    ["park", "1"],
    ["retry", "1"],
    ["rerun", "1"],
    ["stop", "1"],
    ["resolve", "1"],
    ["archive", "1"],
    ["delete", "1"],
    ["mv", "1", "Done"],
    ["event", "ping", "--card", "1"],
    ["import"],
    ["tick"],
    ["run"],
    ["log", "add", "x"],
    ["add", "t"],
    ["edit", "1", "--title", "t"],
    ["dep", "add", "1", "--on", "1"],
  ];
  for (const argv of commands) {
    for (const blank of ["", "  "]) {
      const run = await cli(p.dir, [...argv, "--reason", blank]);
      assert.equal(run.code, 2, `${argv.join(" ")} --reason ${JSON.stringify(blank)}: ${run.err}`);
      assert.equal(run.out, "");
      assert.match(run.err, /--reason needs text\n/, argv.join(" "));
    }
  }
  assert.equal((await board.listEvents()).length, before);
});

test("S7: daemon and the read commands refuse --reason as an unknown option", async () => {
  const p = makeRunProject({ stages: [{ name: "Build", script: { apply: "exit 1" } }, { name: "Done", roster: null }], workspace: "none" });
  const board = await reader(p.dir);
  await seedCards(board, [{ title: "one", stage: "Build" }]);
  for (const argv of [["daemon"], ["ls"], ["show", "1"], ["status"], ["history"], ["log"]]) {
    const run = await cli(p.dir, [...argv, "--reason", "x"]);
    assert.equal(run.code, 2, `${argv.join(" ")}: ${run.err}`);
    assert.match(run.err, /reason/, argv.join(" "));
  }
});
