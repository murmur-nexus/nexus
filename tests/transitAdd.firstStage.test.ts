// ab12ad13: `nexus transit add` and the board tool's `add`, given no stage, put
// the card in the preset's first stage; given one, there. With no preset there
// is no first stage, and the card goes to Backlog (DEFAULT_NEW_CARD_STAGE), as
// a card file's card does.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { openBoard } from "../src/transit/board/index.js";
import { DEFAULT_NEW_CARD_STAGE } from "../src/transit/cards/index.js";
import { serve, type Served } from "./support/boardTool.js";
import { cli } from "./support/intervene.js";
import { makeRunProject, type StageSpec } from "./support/transitRun.js";

const servers: Served[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

/** A project whose stages run nothing, with an empty board: the board tool serves only a board that exists. */
async function boardWith(stages: string[]) {
  const spec: StageSpec[] = stages.map((name) => ({ name, roster: null }));
  const p = makeRunProject({ stages: spec, workspace: "none" });
  await (await openBoard({ projectDir: p.dir })).close();
  return p;
}

/** The stage of every card by number, read and closed. */
async function stagesOf(dir: string): Promise<Record<number, string>> {
  const board = await openBoard({ projectDir: dir, mustExist: true });
  try {
    return Object.fromEntries((await board.listCards()).map((c) => [c.number, c.stage]));
  } finally {
    await board.close();
  }
}

async function cliAdd(dir: string, argv: string[]): Promise<{ number: number; stage: string; out: string }> {
  const json = argv.includes("--json");
  const r = await cli(dir, ["add", ...argv]);
  assert.equal(r.code, 0, r.err);
  if (json) {
    const doc = JSON.parse(r.out) as { card: { number: number; stage: string } };
    return { number: doc.card.number, stage: doc.card.stage, out: r.out };
  }
  const m = /^created {3}card (\d+) {2}crd_/m.exec(r.out);
  assert.ok(m, r.out);
  const number = Number(m[1]);
  return { number, stage: (await stagesOf(dir))[number], out: r.out };
}

async function toolAdd(s: Served, dir: string, input: Record<string, unknown>, protect?: string[]) {
  const grant = { board: dir, verbs: ["read", "add"], ...(protect === undefined ? {} : { protect }) };
  return s.call(grant, { verb: "add", reason: "propose", ...input });
}

async function servedFor(dir: string): Promise<Served> {
  const s = await serve(dir);
  servers.push(s);
  return s;
}

test("S1: a person's stage-less add lands in the preset's first stage, in JSON and text mode", async () => {
  const p = await boardWith(["Intake", "Work", "Done"]);
  const json = await cliAdd(p.dir, ["one", "--json"]);
  assert.equal(json.stage, "Intake");
  const text = await cliAdd(p.dir, ["two"]);
  assert.equal(text.stage, "Intake");
  assert.match(text.out, /^fields: checked against the card_fields of /m);
});

test("S2: a capsule's stage-less add through the board tool lands in the preset's first stage", async () => {
  const p = await boardWith(["Intake", "Work", "Done"]);
  const s = await servedFor(p.dir);
  const answer = await toolAdd(s, p.dir, { title: "proposed" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.ok(answer.ok);
  const card = (answer.result as { card: { number: number; stage: string } }).card;
  assert.equal(card.stage, "Intake");
  assert.equal((await stagesOf(p.dir))[card.number], "Intake");
});

test("S3: an add that names a stage lands there, for a person and a capsule", async () => {
  const p = await boardWith(["Intake", "Work", "Done"]);
  assert.equal((await cliAdd(p.dir, ["one", "--stage", "Work", "--json"])).stage, "Work");
  assert.equal((await cliAdd(p.dir, ["two", "--stage", "Done"])).stage, "Done");
  const s = await servedFor(p.dir);
  const answer = await toolAdd(s, p.dir, { title: "named", stage: "Work" });
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.equal((answer.result as { card: { stage: string } }).card.stage, "Work");
});

test("S4: a preset that names Backlog keeps working: as first stage it gets stage-less cards; further down only named ones", async () => {
  const first = await boardWith(["Backlog", "Work", "Done"]);
  assert.equal((await cliAdd(first.dir, ["one", "--json"])).stage, "Backlog");
  assert.equal((await cliAdd(first.dir, ["two"])).stage, "Backlog");

  const later = await boardWith(["Intake", "Backlog", "Work", "Done"]);
  assert.equal((await cliAdd(later.dir, ["one", "--json"])).stage, "Intake");
  assert.equal((await cliAdd(later.dir, ["two", "--stage", "Backlog", "--json"])).stage, "Backlog");
  const s = await servedFor(later.dir);
  const plain = await toolAdd(s, later.dir, { title: "three" });
  assert.ok(plain.ok, JSON.stringify(plain));
  assert.equal((plain.result as { card: { stage: string } }).card.stage, "Intake");
  const named = await toolAdd(s, later.dir, { title: "four", stage: "Backlog" });
  assert.ok(named.ok, JSON.stringify(named));
  assert.equal((named.result as { card: { stage: string } }).card.stage, "Backlog");
});

test("S5: with no preset, a stage-less add lands in Backlog and says the fields were not checked", async () => {
  const p = await boardWith(["Intake", "Work", "Done"]);
  fs.rmSync(p.presetFile);
  assert.equal(DEFAULT_NEW_CARD_STAGE, "Backlog");
  const text = await cliAdd(p.dir, ["one"]);
  assert.equal(text.stage, "Backlog");
  assert.ok(text.out.includes(`fields: not checked; no preset at ${p.presetFile} (name one with --preset)`), text.out);
  const json = await cliAdd(p.dir, ["two", "--json"]);
  assert.equal(json.stage, "Backlog");
  assert.equal((JSON.parse(json.out) as { fieldsCheckedAgainst: unknown }).fieldsCheckedAgainst, null);
});

test("S6: under protect: [Intake], a capsule's stage-less add is created in Intake; an add into Work is refused", async () => {
  const p = await boardWith(["Intake", "Work", "Done"]);
  const s = await servedFor(p.dir);
  const made = await toolAdd(s, p.dir, { title: "proposed" }, ["Intake"]);
  assert.ok(made.ok, JSON.stringify(made));
  assert.equal((made.result as { card: { stage: string } }).card.stage, "Intake");

  const refused = await toolAdd(s, p.dir, { title: "skipper", stage: "Work" }, ["Intake"]);
  assert.ok(!refused.ok, JSON.stringify(refused));
  assert.equal(refused.error.code, "protected-stage");
  assert.ok(
    refused.error.message.includes(
      "a new card cannot pass Intake on its way to Work: Intake is a protected stage in this capsule's grant",
    ),
    refused.error.message,
  );
  assert.deepEqual(Object.values(await stagesOf(p.dir)), ["Intake"]);
});
