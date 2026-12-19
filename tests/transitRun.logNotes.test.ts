// A card's log notes (`nexus transit log add`) reach its next briefing's
// {{notes}}: the engine reads them when it composes a dispatch's briefing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { interventionActor } from "../src/transit/actor.js";
import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { createTickEngine, type TickEngine, type TickReport } from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLaunch, type FakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec } from "./support/transitRun.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";

interface Setup {
  dir: string;
  board: BoardService;
  launcher: FakeLauncher;
  engine: TickEngine;
}

async function setup(spec: RunProjectSpec, cards: { title: string; stage: string }[]): Promise<Setup> {
  const project = makeRunProject(spec);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  await seedCards(board, cards);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  return { dir: project.dir, board, launcher, engine };
}

function briefingOf(launch: FakeLaunch): string {
  return launch.kind === "single" ? launch.request.briefing : fs.readFileSync(launch.request.briefingFile, "utf8");
}

function cardOf(launch: FakeLaunch): number {
  return Number(/Card (\d+):/.exec(briefingOf(launch))?.[1]);
}

function kinds(report: TickReport): string[] {
  return report.entries.map((e) => e.kind);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const CAPSULE_ACTOR = "capsule ops-1 session ses_abc via nexus transit log add";
const TWO_STAGES: RunProjectSpec = { maxConcurrentCapsules: 1, stages: [{ name: "Build" }, { name: "Check" }] };

test("S2: a person's and a capsule's log notes reach the card's next briefing, oldest first, with actor and UTC time", async () => {
  const s = await setup(TWO_STAGES, [{ title: "First", stage: "Build" }]);
  try {
    const person = await cli(s.dir, ["log", "add", "use the v1 schema", "--card", "1"]);
    assert.equal(person.code, 0, person.err);
    const capsule = await cli(s.dir, ["log", "add", "checked with the person", "--card", "1"], { actor: CAPSULE_ACTOR });
    assert.equal(capsule.code, 0, capsule.err);

    await s.engine.tick();
    assert.equal(s.launcher.launches.length, 1);
    const briefing = briefingOf(s.launcher.launches[0]!);

    const head = "Notes from other stages:\nnone\n\nLog notes on this card (nexus transit log add), newest last:\n";
    const headAt = briefing.indexOf(head);
    assert.ok(headAt >= 0, briefing);
    const personLine = new RegExp(`^- \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2} UTC, ${escapeRegExp(interventionActor("log add"))}: use the v1 schema$`, "m");
    const capsuleLine = new RegExp(`^- \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2} UTC, ${escapeRegExp(CAPSULE_ACTOR)}: checked with the person$`, "m");
    const personAt = briefing.search(personLine);
    const capsuleAt = briefing.search(capsuleLine);
    assert.ok(personAt > headAt, briefing);
    assert.ok(capsuleAt > personAt, briefing);
  } finally {
    await s.board.close();
  }
});

test("S4: cardless notes and other cards' notes never reach a card's briefing", async () => {
  const s = await setup({ maxConcurrentCapsules: 2, stages: [{ name: "Build" }, { name: "Check" }] }, [
    { title: "First", stage: "Build" },
    { title: "Second", stage: "Build" },
  ]);
  try {
    const cardless = await cli(s.dir, ["log", "add", "installed jq"]);
    assert.equal(cardless.code, 0, cardless.err);
    const two = await cli(s.dir, ["log", "add", "only for two", "--card", "2"]);
    assert.equal(two.code, 0, two.err);

    await s.engine.tick();
    assert.equal(s.launcher.launches.length, 2);
    const byCard = new Map(s.launcher.launches.map((launch) => [cardOf(launch), briefingOf(launch)]));

    const one = byCard.get(1)!;
    assert.ok(one.includes("Notes from other stages:\nnone\n"), one);
    assert.ok(!one.includes("Log notes"), one);
    assert.ok(!one.includes("installed jq"), one);

    const second = byCard.get(2)!;
    assert.ok(second.includes("only for two"), second);
    assert.ok(!second.includes("installed jq"), second);
  } finally {
    await s.board.close();
  }
});

test("S5: a note written while a run is live reaches the next run, never the current one", async () => {
  const s = await setup(TWO_STAGES, [{ title: "First", stage: "Build" }]);
  try {
    await s.engine.tick();
    assert.equal(s.launcher.launches.length, 1);
    const first = briefingOf(s.launcher.launches[0]!);
    assert.ok(!first.includes("Log notes"), first);

    const mid = await cli(s.dir, ["log", "add", "decided mid-run", "--card", "1"]);
    assert.equal(mid.code, 0, mid.err);
    assert.ok(!briefingOf(s.launcher.launches[0]!).includes("decided mid-run"));

    s.launcher.end(0);
    const next = await s.engine.tick();
    assert.ok(kinds(next).includes("advanced"), JSON.stringify(next.entries));
    assert.equal(s.launcher.launches.length, 2);
    const second = briefingOf(s.launcher.launches[1]!);
    assert.ok(second.includes("Log notes on this card (nexus transit log add), newest last:\n"), second);
    assert.ok(second.includes("decided mid-run"), second);
  } finally {
    await s.board.close();
  }
});
