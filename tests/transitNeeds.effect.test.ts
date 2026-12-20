// e7ecae34: a missed or unmeasurable effect in the needs list. The raise is an
// item of kind `effect`, listed right after `needs-person` within one since;
// its why is the raise reason's first line, and its commands are the preset's
// `effect.unblock` commands, filled in for the card, then `nexus transit
// resolve <n>` unless hidden. Pure `needsFrom` facts first, then a real board
// through `readNeeds` and the CLI, where `resolve` closes the item.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { openBoard, type Card, type NeedsHumanItem } from "../src/transit/board/index.js";
import { formatNeeds, NEED_KINDS, needsFrom, needsJson, readNeeds, type NeedsFacts } from "../src/transit/needs.js";
import type { Preset } from "../src/transit/preset/index.js";
import { createTickEngine, formatEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const T = Date.UTC(2026, 11, 5, 9, 0, 0);
const MISSED =
  "card 2's effect was missed at Observe: expected below 900 ms, measured 912 ms (measure slow, exit 1); the card went on as its stage decided, and a person decides what follows";
const NOT_MEASURABLE =
  "card 3's effect could not be measured at Observe: exit 2: no timeline found (measure broken); the card went on as its stage decided, and a person decides what follows";

function card(number: number, over: Partial<Card> = {}): Card {
  return {
    cardId: `crd_${String(number).padStart(4, "0")}`,
    number,
    boardId: "brd_x",
    title: `Card ${number}`,
    stage: "Done",
    status: "idle",
    position: number,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: T,
    updatedAt: T,
    dependsOn: [],
    touches: [],
    running: false,
    ...over,
  };
}

function item(c: Card, kind: string, reason: string, over: Partial<NeedsHumanItem> = {}): NeedsHumanItem {
  return {
    cardId: c.cardId,
    eventId: `evt_${c.number}`,
    sinceEventId: `evt_${c.number}`,
    kind,
    name: null,
    reason,
    raisedAt: T,
    since: T,
    card: c,
    ...over,
  } as NeedsHumanItem;
}

/** A loaded preset: Ship, Observe (measure_effect), Done, with `effect` as given. */
async function preset(effect: Record<string, unknown>): Promise<Preset> {
  const p = makeRunProject({
    stages: [
      { name: "Ship", script: true },
      { name: "Observe", script: true, measureEffect: true },
      { name: "Done", roster: null },
    ],
    workspace: "none",
    effect,
  });
  made.push(p.dir, p.workspaceRoot);
  return loadTestPreset(p.presetFile);
}

function facts(p: Preset | null, items: NeedsHumanItem[]): NeedsFacts {
  return { now: T, items, resolved: [], waiting: [], created: [], preset: p === null ? null : { ok: true, preset: p }, protect: new Map() };
}

const MEASURES = { measures: { slow: "exit 1", broken: "exit 2" } };

test("NEED_KINDS lists effect right after needs-person", () => {
  assert.deepEqual(NEED_KINDS, ["stalled", "needs-person", "effect", "confirm", "manual", "protected", "unready"]);
});

test("missed and not measurable are effect items: the reason's first line, then resolve", async () => {
  const p = await preset(MEASURES);
  const view = needsFrom(facts(p, [item(card(2), "effect-missed", `${MISSED}\nsecond line`), item(card(3), "effect-not-measurable", NOT_MEASURABLE)]));
  assert.deepEqual(
    view.items.map((i) => [i.kind, i.card!.number, i.why, i.commands]),
    [
      ["effect", 2, MISSED, ["nexus transit resolve 2"]],
      ["effect", 3, NOT_MEASURABLE, ["nexus transit resolve 3"]],
    ],
  );
  assert.equal(
    formatNeeds(view),
    [
      "needs you",
      "card 2  Done  effect  since 2026-12-05 09:00 UTC  Card 2",
      `    ${MISSED}`,
      "    $ nexus transit resolve 2",
      "      drops nothing: ends the needs-a-person item; the card stays where it is",
      "card 3  Done  effect  since 2026-12-05 09:00 UTC  Card 3",
      `    ${NOT_MEASURABLE}`,
      "    $ nexus transit resolve 3",
      "      drops nothing: ends the needs-a-person item; the card stays where it is",
      "",
    ].join("\n"),
  );
  const json = needsJson(view);
  assert.deepEqual(
    json.needs.map((n) => [n.kind, n.card?.number, n.eventId, n.commands]),
    [
      ["effect", 2, "evt_2", ["nexus transit resolve 2"]],
      ["effect", 3, "evt_3", ["nexus transit resolve 3"]],
    ],
  );
});

test("effect.unblock commands come first, filled in for the card; hide: [resolve] leaves only them", async () => {
  const offer = await preset({ ...MEASURES, unblock: { commands: ["nexus transit add 'Follow up card {{ card.number }}' --stage Ship", "echo {{ card.id }}"] } });
  const [shown] = needsFrom(facts(offer, [item(card(2), "effect-missed", MISSED)])).items;
  assert.deepEqual(shown.commands, ["nexus transit add 'Follow up card 2' --stage Ship", "echo crd_0002", "nexus transit resolve 2"]);

  const hidden = await preset({ ...MEASURES, unblock: { commands: ["echo {{ card.number }}"], hide: ["resolve"] } });
  const [only] = needsFrom(facts(hidden, [item(card(3), "effect-not-measurable", NOT_MEASURABLE)])).items;
  assert.deepEqual(only.commands, ["echo 3"]);
});

test("with no preset the item still offers resolve", () => {
  const [shown] = needsFrom(facts(null, [item(card(2), "effect-missed", MISSED)])).items;
  assert.equal(shown.kind, "effect");
  assert.deepEqual(shown.commands, ["nexus transit resolve 2"]);
});

test("within one since, an effect item comes after needs-person and before confirm", async () => {
  const p = await preset(MEASURES);
  const view = needsFrom(
    facts(p, [
      item(card(1, { status: "awaiting" }), "error", "waiting"),
      item(card(5), "effect-missed", MISSED),
      item(card(9), "card-stopped", "stopped"),
    ]),
  );
  assert.deepEqual(view.items.map((i) => i.kind), ["needs-person", "effect", "confirm"]);
});

test("a real board: readNeeds lists both effect items with the preset's command; resolve closes one", async () => {
  const p = makeRunProject({
    stages: [
      { name: "Ship", script: true, concurrency: "unlimited" },
      { name: "Observe", script: true, measureEffect: true, concurrency: "unlimited" },
      { name: "Done", roster: null },
    ],
    effect: {
      measures: { good: 'echo "812 ms"', slow: 'echo "912 ms"; exit 1', broken: 'echo "no timeline found" >&2; exit 2' },
      timeout_secs: 30,
      unblock: { commands: ["nexus transit log add 'looked at the effect of card {{ card.number }}' --card {{ card.number }}"] },
    },
  });
  made.push(p.dir, p.workspaceRoot);
  const board = await openBoard({ projectDir: p.dir });
  const loaded = await loadTestPreset(p.presetFile);
  const engine = await createTickEngine({
    board,
    preset: loaded,
    projectDir: p.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: dmn(1),
    preflight: PASSING_PREFLIGHT,
  });
  const cards = await seedCards(board, ["good", "slow", "broken"].map((m) => ({ title: `Effect ${m}`, stage: "Ship" })));
  await board.write((tx) => {
    for (const [i, m] of ["good", "slow", "broken"].entries()) {
      tx.setField(cards[i].cardId, { name: "effect_claim", type: "text", value: "launch is faster" });
      tx.setField(cards[i].cardId, { name: "effect_expected", type: "text", value: "below 900 ms" });
      tx.setField(cards[i].cardId, { name: "effect_measure", type: "select", value: m });
    }
  });
  const all = [];
  for (let i = 0; i < 30; i++) {
    const report = await engine.tick();
    all.push(...report.entries, ...(await engine.drain()).entries);
    if (report.idle) break;
  }
  assert.equal(all.filter((e) => e.kind === "measured").length, 3, all.map(formatEntry).join("\n"));

  const view = await readNeeds(board, { projectDir: p.dir, presetFile: p.presetFile, now: Date.now() });
  const effects = view.items.filter((i) => i.kind === "effect");
  assert.deepEqual(
    effects.map((i) => [i.card!.number, i.commands]),
    [
      [2, ["nexus transit log add 'looked at the effect of card 2' --card 2", "nexus transit resolve 2"]],
      [3, ["nexus transit log add 'looked at the effect of card 3' --card 3", "nexus transit resolve 3"]],
    ],
  );
  assert.match(effects[1].why, /^card 3's effect could not be measured at Observe: exit 2: no timeline found \(measure broken\)/u);
  await board.close();

  const needs = await cli(p.dir, ["needs"]);
  assert.equal(needs.code, 0, needs.err);
  assert.match(needs.out, /^card 2  Done  effect  since .* UTC  Effect slow$/mu);
  assert.match(needs.out, /^card 3  Done  effect  since .* UTC  Effect broken$/mu);
  const resolved = await cli(p.dir, ["resolve", "2"]);
  assert.equal(resolved.code, 0, resolved.err);

  const again = await openBoard({ projectDir: p.dir, mustExist: true });
  try {
    const after = await readNeeds(again, { projectDir: p.dir, presetFile: p.presetFile, now: Date.now() });
    assert.deepEqual(after.items.filter((i) => i.kind === "effect").map((i) => i.card!.number), [3]);
  } finally {
    await again.close();
  }
});
