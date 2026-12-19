// `nexus transit event <name> --card <card>`: one domain event onto a card,
// what it does for that card, and the refusals that write nothing. The event
// moves no card itself; the next tick's settleAwaiting does.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { interventionActor } from "../src/transit/actor.js";
import { boardPaths, openBoard, type BoardService, type Card, type CardStatus } from "../src/transit/board/index.js";
import { TRANSIT_USAGE, TRANSIT_USAGE_HINT } from "../src/transit/usage.js";
import { eventEffect, formatEventOutcome } from "../src/transit/domainEvent.js";
import type { Preset } from "../src/transit/preset/index.js";
import { createTickEngine, type TickEngine, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { makeProject } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type StageSpec } from "./support/transitRun.js";

const WAITING: StageSpec[] = [
  { name: "Build" },
  { name: "Test", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmationTimeout: "7d" },
  { name: "Done", roster: null },
];

const ACTOR = interventionActor("event");

interface Setup {
  dir: string;
  presetFile: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: TickEngine;
  cardId: string;
}

async function setup(spec: RunProjectSpec, card: { title: string; stage: string }): Promise<Setup> {
  const project = makeRunProject(spec);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const [seeded] = await seedCards(board, [card]);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  return { dir: project.dir, presetFile: project.presetFile, board, preset, launcher, engine, cardId: seeded.cardId };
}

/** The waiting preset, card 1 seeded at Test and run until it is Test/awaiting. */
async function awaitingCard(): Promise<Setup> {
  const s = await setup({ stages: WAITING }, { title: "Ship it", stage: "Test" });
  await s.engine.tick();
  s.launcher.end(0);
  await s.engine.tick();
  await assertAt(s, "Test", "awaiting");
  return s;
}

async function assertAt(s: Setup, stage: string, status: CardStatus): Promise<void> {
  const card = await s.board.getCard(s.cardId);
  assert.deepEqual([card.stage, card.status], [stage, status]);
}

async function eventCount(board: BoardService): Promise<number> {
  return (await board.listEvents()).length;
}

/** The events written since `before` events existed. */
async function newEvents(board: BoardService, before: number) {
  return (await board.listEvents()).slice(before);
}

function confirmedEntries(entries: TickEntry[]): TickEntry[] {
  return entries.filter((e) => e.kind === "confirmed");
}

function usageErr(first: string): string {
  return `${first}\n${TRANSIT_USAGE_HINT}\n`;
}

test("S1: an awaiting card's event is recorded, the card stays put, and the next tick confirms it to Done", async () => {
  const s = await awaitingCard();
  try {
    const before = await eventCount(s.board);
    const run = await cli(s.dir, ["event", "pr-merged", "--card", "1"]);
    const added = await newEvents(s.board, before);
    assert.equal(added.length, 1);
    const [event] = added;
    assert.deepEqual(run, {
      code: 0,
      out: `recorded "pr-merged" on card 1 (${event.eventId})\ncard 1 was waiting for it in Test; the next tick confirms it and moves it on to Done\n`,
      err: "",
    });
    assert.deepEqual(
      { kind: event.kind, name: event.name, cardId: event.cardId, payload: event.payload, needsHuman: event.needsHuman },
      { kind: "domain", name: "pr-merged", cardId: s.cardId, payload: { note: null, actor: ACTOR }, needsHuman: false },
    );
    await assertAt(s, "Test", "awaiting");

    const { entries } = await s.engine.tick();
    assert.deepEqual(confirmedEntries(entries), [
      { kind: "confirmed", cardId: s.cardId, number: 1, stage: "Test", to: "Done", eventId: event.eventId },
    ]);
    await assertAt(s, "Done", "idle");
    assert.deepEqual(await s.board.needsHuman(), []);
  } finally {
    await s.board.close();
  }
});

test("S2: an event the card does not wait for is recorded, says what it waits for, warns of an unnamed event and confirms nothing", async () => {
  const s = await awaitingCard();
  try {
    const before = await eventCount(s.board);
    const run = await cli(s.dir, ["event", "ci-green", "--card", "1"]);
    const [event] = await newEvents(s.board, before);
    assert.deepEqual(run, {
      code: 0,
      out: `recorded "ci-green" on card 1 (${event.eventId})\nnothing was waiting on it: card 1 waits in Test for "pr-merged", not "ci-green"\n`,
      err: `warning: nothing in the preset ${s.presetFile} names "ci-green": no stage's confirmed_by and no domain_events.needs_human entry\n`,
    });
    assert.deepEqual(confirmedEntries((await s.engine.tick()).entries), []);
    await assertAt(s, "Test", "awaiting");

    const merged = await cli(s.dir, ["event", "pr-merged", "--card", "1"]);
    assert.equal(merged.code, 0);
    assert.equal(merged.err, "");
    assert.equal(merged.out.split("\n")[1], "card 1 was waiting for it in Test; the next tick confirms it and moves it on to Done");
    const confirmed = confirmedEntries((await s.engine.tick()).entries);
    assert.equal(confirmed.length, 1);
    await assertAt(s, "Done", "idle");
  } finally {
    await s.board.close();
  }
});

test("S3: a listed name raises a person with the note on its own line; status shows both, and the next tick dispatches nothing", async () => {
  const s = await setup(
    { stages: [{ name: "Build" }, { name: "Check" }], domainEvents: { needsHuman: ["security-review"] } },
    { title: "Guard the door", stage: "Build" },
  );
  try {
    const before = await eventCount(s.board);
    const run = await cli(s.dir, ["event", "security-review", "--card", "1", "--note", "touches the auth middleware"]);
    const added = await newEvents(s.board, before);
    assert.equal(added.length, 1);
    const [event] = added;
    assert.deepEqual(run, {
      code: 0,
      out:
        `recorded "security-review" on card 1 (${event.eventId})\n` +
        "nothing was waiting on it: card 1 is idle in Build\n" +
        'card 1 needs a person: the preset lists "security-review" under domain_events.needs_human\n',
      err: "",
    });
    const reason = 'domain event "security-review" arrived, and the preset lists it under domain_events.needs_human';
    assert.equal(event.needsHuman, true);
    assert.deepEqual(event.payload, { note: "touches the auth middleware", actor: ACTOR });
    assert.equal(event.reason, `${reason}\nnote: touches the auth middleware`);

    // status's needs list says the reason's first line and the command; status --json keeps the note on its own line.
    const since = new Date(event.at).toISOString().slice(0, 16).replace("T", " ");
    assert.deepEqual(await cli(s.dir, ["status"]), {
      code: 0,
      out: `needs you\ncard 1  Build  needs-person  since ${since} UTC  Guard the door\n    ${reason}\n    $ nexus transit resolve 1\n      drops nothing: ends the needs-a-person item; the card stays where it is\n`,
      err: "",
    });
    const doc = JSON.parse((await cli(s.dir, ["status", "--json"])).out) as { needsPerson: { reason: string }[] };
    assert.equal(doc.needsPerson[0].reason, `${reason}\nnote: touches the auth middleware`);
    const { entries } = await s.engine.tick();
    assert.deepEqual(entries.filter((e) => e.kind === "dispatched"), []);
    assert.equal(s.launcher.launches.length, 0);
  } finally {
    await s.board.close();
  }
});

test("S3b: with no --note the raise reason is today's one line", async () => {
  const s = await setup(
    { stages: [{ name: "Build" }, { name: "Check" }], domainEvents: { needsHuman: ["security-review"] } },
    { title: "Guard the door", stage: "Build" },
  );
  try {
    const before = await eventCount(s.board);
    const run = await cli(s.dir, ["event", "security-review", "--card", "1"]);
    assert.equal(run.code, 0, run.err);
    const [event] = await newEvents(s.board, before);
    assert.equal(event.reason, 'domain event "security-review" arrived, and the preset lists it under domain_events.needs_human');
    assert.deepEqual(event.payload, { note: null, actor: ACTOR });
  } finally {
    await s.board.close();
  }
});

function card(stage: string, status: CardStatus, extra: Partial<Card> = {}): Card {
  return {
    cardId: "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b",
    boardId: "brd_test",
    number: 3,
    title: "A card",
    stage,
    status,
    position: 0,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    dependsOn: [],
    touches: [],
    running: false,
    ...extra,
  };
}

test("S4: eventEffect says what is waiting, or why nothing is", async () => {
  const waiting = await loadTestPreset(makeRunProject({ stages: WAITING }).presetFile);
  const manual = await loadTestPreset(
    makeRunProject({ stages: [{ name: "Build" }, { name: "Test", advanceOn: "manual" }, { name: "Done", roster: null }] }).presetFile,
  );
  const last = await loadTestPreset(
    makeRunProject({ stages: [{ name: "Build" }, { name: "Test", advanceOn: "external_confirmation", confirmedBy: "pr-merged" }] })
      .presetFile,
  );
  const why = (preset: Preset, c: Card, name = "pr-merged") => {
    const effect = eventEffect(preset, c, name);
    assert.equal(effect.kind, "nothing-waiting");
    return effect.kind === "nothing-waiting" ? effect.why : "";
  };

  assert.equal(why(waiting, card("Build", "idle")), "card 3 is idle in Build");
  assert.equal(
    why(waiting, card("Test", "idle", { running: true })),
    "card 3 is running in Test; an event recorded before its run ends does not confirm the wait that follows",
  );
  assert.equal(why(waiting, card("Build", "idle", { running: true })), "card 3 is running in Build");
  assert.equal(why(waiting, card("Test", "stalled")), "card 3 is stalled in Test");
  assert.equal(
    why(manual, card("Test", "awaiting")),
    `card 3 is awaiting in Test, and Test does not advance on external_confirmation in the preset ${manual.file}`,
  );
  assert.equal(why(waiting, card("Gone", "awaiting")), `card 3 is awaiting in Gone, a stage the preset ${waiting.file} does not have`);
  assert.equal(why(waiting, card("Test", "awaiting", { archivedAt: 1 })), "card 3 is archived");
  assert.equal(why(waiting, card("Test", "awaiting"), "ci-green"), 'card 3 waits in Test for "pr-merged", not "ci-green"');

  assert.deepEqual(eventEffect(waiting, card("Test", "awaiting"), "pr-merged"), { kind: "confirms", stage: "Test", to: "Done" });
  const completes = eventEffect(last, card("Test", "awaiting"), "pr-merged");
  assert.deepEqual(completes, { kind: "confirms", stage: "Test", to: null });
  assert.deepEqual(formatEventOutcome({ name: "pr-merged", number: 3, eventId: "evt_x", effect: completes, raised: false }), [
    'recorded "pr-merged" on card 3 (evt_x)',
    "card 3 was waiting for it in Test; the next tick confirms it and completes it there",
  ]);
  assert.deepEqual(
    formatEventOutcome({ name: "pr-merged", number: 3, eventId: "evt_x", effect: { kind: "confirms", stage: "Test", to: "Done" }, raised: true }),
    [
      'recorded "pr-merged" on card 3 (evt_x)',
      "card 3 was waiting for it in Test; the next tick confirms it and moves it on to Done",
      'card 3 needs a person: the preset lists "pr-merged" under domain_events.needs_human',
    ],
    "a listed name that also confirms prints both lines",
  );
});

test("S4b: an event recorded while the card runs does not confirm the wait after the run; one recorded during the wait does", async () => {
  const s = await setup({ stages: WAITING }, { title: "Ship it", stage: "Test" });
  try {
    await s.engine.tick();
    assert.equal(await s.board.isRunning(s.cardId), true);
    const early = await cli(s.dir, ["event", "pr-merged", "--card", "1"]);
    assert.equal(early.code, 0, early.err);
    assert.equal(
      early.out.split("\n")[1],
      "nothing was waiting on it: card 1 is running in Test; an event recorded before its run ends does not confirm the wait that follows",
    );

    s.launcher.end(0);
    await s.engine.tick();
    await assertAt(s, "Test", "awaiting");
    assert.deepEqual(confirmedEntries((await s.engine.tick()).entries), []);
    await assertAt(s, "Test", "awaiting");

    const later = await cli(s.dir, ["event", "pr-merged", "--card", "1"]);
    assert.equal(later.out.split("\n")[1], "card 1 was waiting for it in Test; the next tick confirms it and moves it on to Done");
    const confirmed = confirmedEntries((await s.engine.tick()).entries);
    assert.equal(confirmed.length, 1);
    await assertAt(s, "Done", "idle");
  } finally {
    await s.board.close();
  }
});

test("S5: the command accepts exactly the event names the preset validator accepts", async () => {
  const s = await setup({ stages: WAITING }, { title: "Ship it", stage: "Build" });
  try {
    const accepted: string[] = [];
    for (const name of ["pr-merged", "a", "ci2-green", "PR-merged", "pr_merged", "1merged", "pr merged", ""]) {
      const spec: RunProjectSpec = {
        stages: [{ name: "Test", advanceOn: "external_confirmation", confirmedBy: name }, { name: "Done", roster: null }],
      };
      const presetAccepts = await loadTestPreset(makeRunProject(spec).presetFile).then(
        () => true,
        () => false,
      );
      const before = await eventCount(s.board);
      const run = await cli(s.dir, ["event", name, "--card", "1"]);
      assert.equal(run.code === 0, presetAccepts, `"${name}": cli ${run.code}, preset ${presetAccepts}`);
      if (run.code === 0) {
        accepted.push(name);
        assert.equal(await eventCount(s.board), before + 1);
      } else {
        assert.equal(run.code, 2);
        assert.equal(await eventCount(s.board), before, `"${name}" writes nothing`);
        assert.ok(
          run.err.startsWith(`nexus transit event: an event name is lowercase letters, digits and -, starting with a letter; got "${name}"\n`),
          run.err,
        );
        assert.ok(run.err.endsWith(`\n${TRANSIT_USAGE_HINT}\n`));
        assert.ok(!run.err.includes("Usage"));
      }
    }
    assert.deepEqual(accepted, ["pr-merged", "a", "ci2-green"]);

    const before = await eventCount(s.board);
    const dash = await cli(s.dir, ["event", "-merged", "--card", "1"]);
    assert.equal(dash.code, 2);
    assert.ok(dash.err.startsWith("nexus transit event:"), dash.err);
    assert.equal(await eventCount(s.board), before);
  } finally {
    await s.board.close();
  }
});

test("S6: usage errors exit 2, write nothing and point at --help; --help prints the usage on stdout", async () => {
  const s = await setup({ stages: WAITING }, { title: "Ship it", stage: "Build" });
  try {
    const before = await eventCount(s.board);
    const cases: [string[], string][] = [
      [["event", "--card", "1"], "nexus transit event: name one event: nexus transit event <name> --card <card>"],
      [["event", "pr-merged"], "nexus transit event: --card <card> is required: an event with no card confirms nothing and raises no one"],
      [["event", "a", "b", "--card", "1"], "nexus transit event: takes one event name, got 2"],
      [["event", "pr-merged", "--card", "one-two"], 'nexus transit event: "one-two" is not a crd_ id, a card number or a legacy id'],
      [["event", "pr-merged", "--card", "1", "--note", ""], "nexus transit event: --note needs text"],
      [["event", "pr-merged", "--card", "1", "--note", "   "], "nexus transit event: --note needs text"],
    ];
    for (const [argv, first] of cases) {
      assert.deepEqual(await cli(s.dir, argv), { code: 2, out: "", err: usageErr(first) }, argv.join(" "));
    }
    const frob = await cli(s.dir, ["event", "pr-merged", "--card", "1", "--frob"]);
    assert.equal(frob.code, 2);
    assert.match(frob.err, /^nexus transit event: .*\n/);
    assert.ok(frob.err.endsWith(`\n${TRANSIT_USAGE_HINT}\n`));
    assert.ok(!frob.err.includes("Usage"));
    assert.equal(await eventCount(s.board), before);

    const help = await cli(s.dir, ["event", "--help"]);
    assert.deepEqual(help, { code: 0, out: TRANSIT_USAGE, err: "" });
    assert.ok(
      TRANSIT_USAGE.includes("    $ nexus transit event        <name> --card <card> [--note <text>] [--project <dir>] [--preset <file>] [--reason <text>]\n"),
    );
  } finally {
    await s.board.close();
  }
});

test("S7: no board, no card, no preset or a broken preset each refuse with exit 1 and write nothing", async () => {
  // (i) no board: none is created.
  const empty = makeProject("transit-event");
  assert.deepEqual(await cli(empty, ["event", "pr-merged", "--card", "1"]), {
    code: 1,
    out: "",
    err: `nexus transit: no board in ${empty}: ${boardPaths(empty).contentFile} does not exist\n`,
  });
  assert.equal(fs.existsSync(path.join(empty, ".nexus")), false);

  const s = await setup({ stages: WAITING }, { title: "Ship it", stage: "Build" });
  try {
    const before = await eventCount(s.board);
    // (ii) no such card.
    assert.deepEqual(await cli(s.dir, ["event", "pr-merged", "--card", "99"]), {
      code: 1,
      out: "",
      err: "nexus transit event: no card 99 on the board\n",
    });
    // (iv) a preset that does not load.
    const text = fs.readFileSync(s.presetFile, "utf8");
    fs.writeFileSync(s.presetFile, "version: 2\nstages: nope\n");
    const broken = await cli(s.dir, ["event", "pr-merged", "--card", "1"]);
    assert.equal(broken.code, 1);
    assert.equal(broken.out, "");
    const lines = broken.err.trimEnd().split("\n");
    assert.ok(lines.length >= 2, broken.err);
    assert.equal(lines.at(-1), `nexus transit event: the preset ${s.presetFile} did not load`);
    // (iii) no preset at all.
    fs.rmSync(s.presetFile);
    assert.deepEqual(await cli(s.dir, ["event", "pr-merged", "--card", "1"]), {
      code: 1,
      out: "",
      err: `nexus transit event: no preset at ${s.dir}/.nexus/transit/preset.yaml; write one there, or name another file with --preset\n`,
    });
    assert.equal(await eventCount(s.board), before);
    fs.writeFileSync(s.presetFile, text);
  } finally {
    await s.board.close();
  }
});

test("S8: the preset loads without mur doctor, so a stage naming an uninstalled capsule does not stop the event", async () => {
  const s = await setup(
    {
      stages: [
        { name: "Ship", roster: { capsule: "local/never-installed", version: "0.0.1" } },
        { name: "Test", advanceOn: "external_confirmation", confirmedBy: "pr-merged" },
        { name: "Done", roster: null },
      ],
    },
    { title: "Ship it", stage: "Ship" },
  );
  try {
    const before = await eventCount(s.board);
    const run = await cli(s.dir, ["event", "pr-merged", "--card", "1"]);
    assert.equal(run.code, 0, run.err);
    const [event] = await newEvents(s.board, before);
    assert.equal(event.name, "pr-merged");
    assert.equal(run.out, `recorded "pr-merged" on card 1 (${event.eventId})\nnothing was waiting on it: card 1 is idle in Ship\n`);
  } finally {
    await s.board.close();
  }
});
