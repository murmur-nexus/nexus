// 287ebc25: the needs list names the forward move and what it keeps. On a
// stalled card the list offers `mv <n> <next stage>` only when `mv` would
// accept it (src/transit/forwardMove.ts runs the board-only admission rules),
// says the move skips the stage's post_conditions, and otherwise prints a
// `not offered:` line with the refusal `mv` itself prints, or why it cannot
// name the move (no preset). The PBP board: Plan → Build (post_conditions) →
// Prove (requires seal) → Done, through the CLI, `show` and the board tool.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { FORWARD_RULES, forwardRefusal, readForwardFacts } from "../src/transit/forwardMove.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { serve, type Served } from "./support/boardTool.js";
import { cli, produce, setStageKeys } from "./support/intervene.js";
import { makeRunProject, seedCards, type SeedCard, type StageSpec } from "./support/transitRun.js";

const servers: Served[] = [];
const dirs: string[] = [];
after(async () => {
  for (const s of servers) await s.close();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

const R = 'post_conditions failed: the build-record deliverable "build" has no "Summary" section. The run reported: done';

const PBP: StageSpec[] = [
  { name: "Plan", produces: ["seal"] },
  { name: "Build", produces: ["build-record"], postConditions: [{ deliverable_kind: "build-record", non_empty: true, sections: ["Summary"] }] },
  { name: "Prove", requires: ["seal"] },
  { name: "Done", roster: null },
];

const ACCEPTED_EFFECT =
  "drops nothing: keeps every commit, deliverable and Build's conversation; skips Build's failed post_conditions, which nothing checks again; Prove runs next";
const REFUSED_WHY = 'card 2 cannot enter Prove: requires: Prove requires a deliverable kind the card does not hold: "seal"; released when a run of Plan attaches one';

interface NeedLike {
  kind: string;
  card: { number: number } | null;
  eventId: string | null;
  why: string;
  commands: string[];
  effects: (string | null)[];
  notOffered: { what: string; why: string }[];
}

interface Stall {
  /** Index into `cards`. */
  card: number;
  reason?: string;
  /** Attach a `seal` produced by Plan first. */
  seal?: boolean;
}

async function board(opts: { stages?: StageSpec[]; cards: SeedCard[]; stalls: Stall[]; cardFields?: string[] }): Promise<{ dir: string; presetFile: string; ids: string[] }> {
  const project = makeRunProject({
    stages: opts.stages ?? PBP,
    deliverableKinds: ["seal", "build-record"],
    workspace: "none",
    ...(opts.cardFields === undefined ? {} : { cardFields: opts.cardFields }),
  });
  dirs.push(project.dir, project.workspaceRoot);
  const b: BoardService = await openBoard({ projectDir: project.dir });
  try {
    const made = await seedCards(b, opts.cards);
    for (const s of opts.stalls) {
      const { cardId } = made[s.card];
      if (s.seal === true) await produce(b, cardId, "Plan", [{ name: "seal", kind: "seal" }]);
      await b.write((tx) => {
        tx.setCardStatus(cardId, "stalled");
        tx.appendEvent({ cardId, kind: "card-stalled", payload: { reason: s.reason ?? R }, needsHuman: true, reason: s.reason ?? R });
      });
    }
    return { dir: project.dir, presetFile: project.presetFile, ids: made.map((c) => c.cardId) };
  } finally {
    await b.close();
  }
}

/** Card 1 in Build holding a seal, card 2 in Build without one; both stalled by Build's post_conditions. */
function pbpBoard() {
  return board({
    cards: [
      { title: "Sealed", stage: "Build" },
      { title: "Unsealed", stage: "Build" },
    ],
    stalls: [{ card: 0, seal: true }, { card: 1 }],
  });
}

async function needs(dir: string, extra: string[] = []): Promise<NeedLike[]> {
  const r = await cli(dir, ["needs", "--json", ...extra]);
  assert.equal(r.code, 0, r.err);
  return (JSON.parse(r.out) as { needs: NeedLike[] }).needs;
}

function itemFor(list: NeedLike[], n: number): NeedLike {
  const found = list.find((i) => i.card?.number === n);
  assert.ok(found !== undefined, `card ${n} in ${JSON.stringify(list)}`);
  return found;
}

/** The text block of card `n` in `needs`/`status` text: its header line up to the next item or the end of the list. */
function blockOf(text: string, n: number): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`card ${n}  `));
  assert.notEqual(start, -1, text);
  let end = start + 1;
  while (end < lines.length && lines[end].startsWith("    ")) end++;
  return lines.slice(start, end).join("\n") + "\n";
}

test("FORWARD_RULES are the enter rules that need no workspace provider, in admission order", () => {
  assert.deepEqual(FORWARD_RULES, ["requires", "requires-fields", "dependencies", "epic-slots", "touch-lock"]);
});

test("S1: an accepted forward move is offered with the post_conditions clause, and mv takes it", async () => {
  const { dir } = await pbpBoard();
  const text = await cli(dir, ["needs"]);
  assert.equal(text.code, 0, text.err);
  const block = blockOf(text.out, 1);
  assert.ok(block.includes(`    $ nexus transit mv 1 Prove\n      ${ACCEPTED_EFFECT}\n`), block);
  assert.ok(!block.includes("not offered:"), block);
  const one = itemFor(await needs(dir), 1);
  assert.equal(one.kind, "stalled");
  assert.deepEqual(one.commands, ["nexus transit retry 1", "nexus transit mv 1 Prove", "nexus transit park 1"]);
  assert.equal(one.effects.length, one.commands.length);
  assert.equal(one.effects[1], ACCEPTED_EFFECT);
  assert.deepEqual(one.notOffered, []);

  const mv = await cli(dir, ["mv", "1", "Prove", "--yes"]);
  assert.equal(mv.code, 0, mv.err);
  assert.ok(mv.out.includes("card 1 moved from Build to Prove; it is idle there"), mv.out);
});

test("S2: a forward move mv refuses is left out and named with mv's own refusal", async () => {
  const { dir, ids } = await pbpBoard();
  const text = await cli(dir, ["needs"]);
  assert.equal(text.code, 0, text.err);
  const block = blockOf(text.out, 2);
  assert.ok(!block.includes("$ nexus transit mv 2"), block);
  const two = itemFor(await needs(dir), 2);
  assert.deepEqual(two.commands, ["nexus transit retry 2", "nexus transit park 2"]);
  assert.equal(two.effects.length, two.commands.length);
  assert.deepEqual(two.notOffered, [{ what: "nexus transit mv 2 Prove", why: REFUSED_WHY }]);
  assert.ok(
    block.endsWith(`    $ nexus transit park 2\n      ${two.effects[1]}\n    not offered: nexus transit mv 2 Prove: ${REFUSED_WHY}\n`),
    block,
  );

  const mv = await cli(dir, ["mv", "2", "Prove"]);
  assert.equal(mv.code, 1);
  assert.equal(mv.err, `nexus transit mv: ${REFUSED_WHY}\n`);
  const b = await openBoard({ projectDir: dir });
  try {
    assert.equal((await b.getCard(ids[1])).stage, "Build");
  } finally {
    await b.close();
  }
});

test("S3: requires-fields and dependencies refusals read exactly as mv prints them", async () => {
  const stages: StageSpec[] = [
    { name: "Plan", produces: ["seal"] },
    { name: "Build", produces: ["build-record"], postConditions: [{ deliverable_kind: "build-record", non_empty: true, sections: ["Summary"] }] },
    { name: "Prove", requiresFields: ["commit_type"] },
    { name: "Done", roster: null },
  ];
  const fields = await board({ stages, cardFields: ["commit_type"], cards: [{ title: "No type", stage: "Build" }], stalls: [{ card: 0 }] });
  const one = itemFor(await needs(fields.dir), 1);
  assert.equal(one.notOffered.length, 1);
  assert.equal(one.notOffered[0].what, "nexus transit mv 1 Prove");
  assert.ok(one.notOffered[0].why.startsWith("card 1 cannot enter Prove: requires-fields: "), one.notOffered[0].why);
  const mvFields = await cli(fields.dir, ["mv", "1", "Prove"]);
  assert.equal(mvFields.code, 1);
  assert.equal(mvFields.err, `nexus transit mv: ${one.notOffered[0].why}\n`);

  const deps = await board({
    stages: [
      { name: "Plan", produces: ["seal"] },
      { name: "Build", produces: ["build-record"] },
      { name: "Prove" },
      { name: "Done", roster: null },
    ],
    cards: [
      { title: "Upstream", stage: "Plan" },
      { title: "Downstream", stage: "Build", dependsOn: [0] },
    ],
    stalls: [{ card: 1, reason: "the run failed" }],
  });
  const two = itemFor(await needs(deps.dir), 2);
  assert.equal(two.notOffered.length, 1);
  assert.ok(two.notOffered[0].why.startsWith("card 2 cannot enter Prove: dependencies: "), two.notOffered[0].why);
  assert.ok(!two.commands.some((c) => c.startsWith("nexus transit mv")), two.commands.join(" | "));
  const mvDeps = await cli(deps.dir, ["mv", "2", "Prove"]);
  assert.equal(mvDeps.code, 1);
  assert.equal(mvDeps.err, `nexus transit mv: ${two.notOffered[0].why}\n`);
});

test("S4: with no preset read the list says why it names no forward move; with the project's preset it is S1", async () => {
  const { dir } = await pbpBoard();
  const missing = path.join(dir, "missing.yaml");
  const text = await cli(dir, ["needs", "--preset", missing]);
  assert.equal(text.code, 0, text.err);
  const block = blockOf(text.out, 1);
  for (const c of ["retry 1", "park 1"]) assert.ok(block.includes(`    $ nexus transit ${c}\n`), block);
  assert.ok(!block.includes("$ nexus transit mv"), block);
  assert.ok(block.endsWith(`    not offered: the forward mv: no preset at ${missing}; name one with --preset\n`), block);
  const json = itemFor(await needs(dir, ["--preset", missing]), 1);
  assert.deepEqual(json.notOffered, [{ what: "the forward mv", why: `no preset at ${missing}; name one with --preset` }]);

  const own = itemFor(await needs(dir), 1);
  assert.deepEqual(own.commands, ["nexus transit retry 1", "nexus transit mv 1 Prove", "nexus transit park 1"]);
  assert.deepEqual(own.notOffered, []);
});

test("S6: a refused move the stage's unblock hides gets no line at all", async () => {
  const { dir, presetFile } = await pbpBoard();
  setStageKeys(presetFile, { Build: { unblock: { commands: ["./fix.sh {{ card.number }}"], hide: ["mv"] } } });
  const two = itemFor(await needs(dir), 2);
  assert.deepEqual(two.commands, ["./fix.sh 2", "nexus transit retry 2", "nexus transit park 2"]);
  assert.ok(!two.commands.some((c) => c.startsWith("nexus transit mv")), two.commands.join(" | "));
  assert.deepEqual(two.notOffered, []);
  const text = await cli(dir, ["needs"]);
  assert.ok(!blockOf(text.out, 2).includes("not offered:"), text.out);
});

test("S7: show prints the same ways and not-offered lines as the needs list", async () => {
  const { dir } = await board({
    cards: [
      { title: "Sealed", stage: "Build" },
      { title: "Unsealed", stage: "Build" },
      { title: "Idle", stage: "Plan" },
    ],
    stalls: [{ card: 0, seal: true }, { card: 1 }],
  });
  const one = await cli(dir, ["show", "1"]);
  assert.equal(one.code, 0, one.err);
  assert.ok(one.out.includes(`    $ nexus transit mv 1 Prove\n      ${ACCEPTED_EFFECT}\n`), one.out);
  assert.ok(!one.out.includes("not offered:"), one.out);

  const two = await cli(dir, ["show", "2"]);
  assert.equal(two.code, 0, two.err);
  assert.ok(!two.out.includes("$ nexus transit mv 2"), two.out);
  const list = itemFor(await needs(dir), 2);
  assert.ok(two.out.includes(`    $ nexus transit park 2\n      ${list.effects[1]}\n    not offered: nexus transit mv 2 Prove: ${REFUSED_WHY}\n`), two.out);

  const shown = JSON.parse((await cli(dir, ["show", "2", "--json"])).out) as { ways: { command: string; effect: string }[]; notOffered: unknown };
  assert.deepEqual(shown.notOffered, list.notOffered);
  assert.deepEqual(shown.ways, list.commands.map((command, i) => ({ command, effect: list.effects[i] })));
  const keys = Object.keys(shown);
  assert.equal(keys[keys.indexOf("ways") + 1], "notOffered");

  const idle = JSON.parse((await cli(dir, ["show", "3", "--json"])).out) as { ways: unknown; notOffered: unknown };
  assert.equal(idle.ways, null);
  assert.equal(idle.notOffered, null);
});

test("S8: a resolved stalled card keeps the same not-offered entry", async () => {
  const { dir } = await pbpBoard();
  const before = itemFor(await needs(dir), 2);
  const resolve = await cli(dir, ["resolve", "2"]);
  assert.equal(resolve.code, 0, resolve.err);
  const two = itemFor(await needs(dir), 2);
  assert.equal(two.kind, "stalled");
  assert.equal(two.eventId, null);
  assert.deepEqual(two.notOffered, before.notOffered);
  assert.deepEqual(two.notOffered, [{ what: "nexus transit mv 2 Prove", why: REFUSED_WHY }]);
  // The resolved sentence is not a post_conditions stall: card 1's move (still offered) names the clause without "failed".
  await cli(dir, ["resolve", "1"]);
  const one = itemFor(await needs(dir), 1);
  assert.equal(
    one.effects[one.commands.indexOf("nexus transit mv 1 Prove")],
    "drops nothing: keeps every commit, deliverable and Build's conversation; skips Build's post_conditions, which nothing checks; Prove runs next",
  );
});

test("S9: status, status --json and the board tool's needs verb carry the same entries", async () => {
  const { dir } = await pbpBoard();
  const text = await cli(dir, ["needs"]);
  const status = await cli(dir, ["status"]);
  assert.equal(status.code, 0, status.err);
  assert.equal(blockOf(status.out, 2), blockOf(text.out, 2));

  const list = JSON.parse((await cli(dir, ["needs", "--json"])).out) as { needs: NeedLike[] };
  const statusJson = JSON.parse((await cli(dir, ["status", "--json"])).out) as { needsYou: { needs: NeedLike[] } };
  assert.deepEqual(itemFor(statusJson.needsYou.needs, 2).notOffered, [{ what: "nexus transit mv 2 Prove", why: REFUSED_WHY }]);
  assert.deepEqual(itemFor(statusJson.needsYou.needs, 1).notOffered, []);

  const s = await serve(dir);
  servers.push(s);
  const answer = await s.call({ board: dir, verbs: ["read"] }, { verb: "needs" });
  assert.ok(answer.ok, JSON.stringify(answer));
  const tool = (answer.result as { needs: NeedLike[] }).needs;
  assert.deepEqual(itemFor(tool, 2).notOffered, itemFor(list.needs, 2).notOffered);
  assert.deepEqual(itemFor(tool, 1).notOffered, []);
});

test("forwardRefusal: null for an address that does not resolve, the card's own stage, or a stage behind it", async () => {
  const { dir, presetFile, ids } = await pbpBoard();
  const preset = (await loadPreset(presetFile)).preset;
  const b = await openBoard({ projectDir: dir });
  try {
    const facts = await readForwardFacts(b, preset);
    assert.equal(facts.holdings.size, 2, "a stage has requires: every unarchived card's holding is read");
    const card = await b.getCard(ids[1]);
    assert.equal(forwardRefusal(preset, card, "Prove", facts), REFUSED_WHY);
    assert.equal(forwardRefusal(preset, card, "Nowhere", facts), null);
    assert.equal(forwardRefusal(preset, card, "Build", facts), null);
    assert.equal(forwardRefusal(preset, card, "Plan", facts), null);
    assert.equal(forwardRefusal(preset, card, "Done", facts), null, "Done requires nothing");
  } finally {
    await b.close();
  }
});
