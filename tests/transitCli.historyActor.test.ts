// S13 (0f3a7491 D-6): every driver process on a project shares one daemon id,
// so its board history names the process too. Two CLI ticks with different
// pids give two authors; a person's command keeps its own.
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard } from "../src/transit/board/index.js";
import { interventionActor } from "../src/transit/actor.js";
import { daemonIdFor } from "../src/transit/run/index.js";
import { cli } from "./support/intervene.js";
import { doltLog } from "./support/transitBoard.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

test("S13: two nexus transit tick runs with different pids author their commits apart under one daemon id; park keeps the person", async () => {
  const p = makeRunProject({ stages: [{ name: "Build", script: { apply: "exit 1" } }, { name: "Done", roster: null }], workspace: "none" });
  const seed = async (title: string) => {
    const board = await openBoard({ projectDir: p.dir });
    try {
      await seedCards(board, [{ title, stage: "Build" }]);
      return board.paths.contentFile;
    } finally {
      await board.close();
    }
  };
  const contentFile = await seed("first");
  const daemonId = daemonIdFor(p.dir);

  const first = await cli(p.dir, ["tick"], { pid: 4242 });
  assert.equal(first.code, 0, first.err);
  await seed("second");
  const second = await cli(p.dir, ["tick"], { pid: 5120 });
  assert.equal(second.code, 0, second.err);
  const park = await cli(p.dir, ["park", "2"]);
  assert.equal(park.code, 0, park.err);

  const log = doltLog(contentFile);
  const ticks = log.filter((c) => c.message.startsWith("tick ("));
  assert.deepEqual([...new Set(ticks.map((c) => c.committer))].sort(), [`tick ${daemonId} pid 4242`, `tick ${daemonId} pid 5120`]);
  for (const c of ticks) assert.ok(c.message.startsWith(`tick (${c.committer}): `), c.message);
  const parks = log.filter((c) => c.message.startsWith("park ("));
  assert.equal(parks.length, 1);
  assert.equal(parks[0].committer, interventionActor("park"));

  const history = await cli(p.dir, ["history"]);
  assert.equal(history.code, 0, history.err);
  assert.ok(history.out.includes(`  tick ${daemonId} pid 4242  `), history.out);
  assert.ok(history.out.includes(`  tick ${daemonId} pid 5120  `), history.out);
});
