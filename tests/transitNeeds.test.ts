// 3b81edc6: the needs list. One computation (src/transit/needs.ts) of every
// point where only a person moves a card on, each with its exact commands;
// `needs`, `status`, `status --json` and `triage` print it as it is.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { DEFAULT_ARTIFACTS } from "../src/artifactNames.js";
import { openBoard, type BoardService, type Card, type NeedsHumanItem } from "../src/transit/board/index.js";
import { boardToolActor } from "../src/transit/boardTool/call.js";
import { boardPaths } from "../src/transit/board/index.js";
import {
  CAPSULE_ACTOR,
  forwardMoves,
  formatNeeds,
  needsFrom,
  needsJson,
  NEEDS_HEADER,
  NEEDS_NOT_COMPUTED,
  NOTHING_NEEDS_YOU,
  operatorProtect,
  protectedBy,
  readOperatorProtect,
  type NeedsFacts,
  type NeedsView,
} from "../src/transit/needs.js";
import type { Preset } from "../src/transit/preset/index.js";
import { SES, boardCounts, run, runJson, serve, type Served } from "./support/boardTool.js";
import { cli } from "./support/intervene.js";
import { cid, writeCardFile } from "./support/cardFiles.js";
import { plantLease } from "./support/transitBoard.js";
import { loadTestPreset, makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";

const servers: Served[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

// ── pure ────────────────────────────────────────────────────────────────────

const T = Date.UTC(2026, 10, 1, 9, 0, 0);

function card(over: Partial<Card> & { number: number; stage: string }): Card {
  return {
    cardId: `crd_${String(over.number).padStart(4, "0")}`,
    boardId: "brd_x",
    title: `Card ${over.number}`,
    status: "idle",
    position: over.number,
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

function item(c: Card, over: Partial<NeedsHumanItem> = {}): NeedsHumanItem {
  return {
    cardId: c.cardId,
    eventId: `evt_${c.number}`,
    sinceEventId: `evt_${c.number}`,
    kind: "card-stalled",
    name: null,
    reason: "it broke\nsecond line",
    raisedAt: T,
    since: T,
    card: c,
    ...over,
  } as NeedsHumanItem;
}

function facts(over: Partial<NeedsFacts>): NeedsFacts {
  return { now: T, items: [], resolved: [], waiting: [], created: [], preset: null, protect: new Map(), ...over };
}

/**
 * Intake (nothing) → Build (script) → Pick (branch tracks a, b) → Spread (fan-out) → Done.
 * Without `defaultTrack`, Pick's default_track is dropped from the loaded preset (a
 * preset file would have Build route to a track instead, which forwardMoves never reads).
 */
async function shapes(opts: { defaultTrack: boolean }): Promise<Preset> {
  const p = makeRunProject({
    stages: [{ name: "Intake", roster: null }, { name: "Build", script: true }, { name: "Pick", tracks: true }, { name: "Spread", tracks: true }, { name: "Done", roster: null }],
    workspace: "none",
  });
  const text = fs.readFileSync(p.presetFile, "utf8");
  // Spread is a fan-out; Pick keeps its default_track only when asked.
  const { parse, stringify } = await import("yaml");
  const doc = parse(text) as { stages: Record<string, unknown>[] };
  doc.stages[3].mode = "fan_out";
  delete doc.stages[3].default_track;
  doc.stages[4].join = "all";
  fs.writeFileSync(p.presetFile, stringify(doc));
  const preset = await loadTestPreset(p.presetFile);
  if (opts.defaultTrack) return preset;
  return { ...preset, stages: preset.stages.map((s) => (s.name === "Pick" && s.work.kind === "tracks" ? { ...s, work: { ...s.work, defaultTrack: null } } : s)) };
}

test("forwardMoves: next stage, a branch stage's default_track or each track, a fan-out by name; empty at the last stage, an unknown stage or no preset", async () => {
  const withDefault = await shapes({ defaultTrack: true });
  const noDefault = await shapes({ defaultTrack: false });
  assert.deepEqual(forwardMoves(withDefault, { number: 3, stage: "Intake" }), ["nexus transit mv 3 Build"]);
  assert.deepEqual(forwardMoves(withDefault, { number: 3, stage: "Build" }), ["nexus transit mv 3 Pick.a"]);
  assert.deepEqual(forwardMoves(noDefault, { number: 3, stage: "Build" }), ["nexus transit mv 3 Pick.a", "nexus transit mv 3 Pick.b"]);
  assert.deepEqual(forwardMoves(withDefault, { number: 3, stage: "Pick" }), ["nexus transit mv 3 Spread"]);
  assert.deepEqual(forwardMoves(withDefault, { number: 3, stage: "Spread" }), ["nexus transit mv 3 Done"]);
  assert.deepEqual(forwardMoves(withDefault, { number: 3, stage: "Done" }), []);
  assert.deepEqual(forwardMoves(withDefault, { number: 3, stage: "Gone" }), []);
  assert.deepEqual(forwardMoves(null, { number: 3, stage: "Build" }), []);
});

/** Intake (nothing) → In Review (script) → Pick It (branch tracks a, b) → Done: stage names a validator allows, holding a space. */
const SPACED: StageSpec[] = [
  { name: "Intake", roster: null },
  { name: "In Review", script: true },
  { name: "Pick It", tracks: true },
  { name: "Done", roster: null },
];

/** The words a POSIX shell splits `line` into, as `sh` itself splits them. */
function shellWords(line: string): string[] {
  const split = spawnSync("sh", ["-c", `printf '%s\\0' ${line}`], { encoding: "utf8" });
  assert.equal(split.status, 0, split.stderr);
  return split.stdout.split("\0").slice(0, -1);
}

test("forwardMoves: a stage name with a space is shell-quoted, for a plain stage and a branch stage's track, and the listed command runs as a shell reads it", async () => {
  const p = makeRunProject({ stages: SPACED, workspace: "none" });
  const preset = await loadTestPreset(p.presetFile);
  assert.deepEqual(forwardMoves(preset, { number: 1, stage: "Intake" }), ["nexus transit mv 1 'In Review'"]);
  assert.deepEqual(forwardMoves(preset, { number: 1, stage: "In Review" }), ["nexus transit mv 1 'Pick It.a'"]);
  const noDefault = { ...preset, stages: preset.stages.map((s) => (s.work.kind === "tracks" ? { ...s, work: { ...s.work, defaultTrack: null } } : s)) };
  assert.deepEqual(forwardMoves(noDefault, { number: 1, stage: "In Review" }), ["nexus transit mv 1 'Pick It.a'", "nexus transit mv 1 'Pick It.b'"]);

  await withBoard(p.dir, async (board) => {
    const [one] = await seedCards(board, [{ title: "Spaced", stage: "Intake" }]);
    await board.write((tx) => {
      tx.setCardStatus(one.cardId, "stalled");
      tx.appendEvent({ cardId: one.cardId, kind: "card-stalled", needsHuman: true, reason: "stopped" });
    });
  });
  const [stalled] = (await needs(p.dir)).needs;
  assert.equal(stalled.kind, "stalled");
  assert.deepEqual(stalled.commands, ["nexus transit mv 1 'In Review'", "nexus transit park 1"]);
  const words = shellWords(stalled.commands[0]);
  assert.deepEqual(words, ["nexus", "transit", "mv", "1", "In Review"]);
  const moved = await cli(p.dir, words.slice(2), { interactive: true, confirm: async () => true });
  assert.equal(moved.code, 0, moved.err);
  const shown = (await runJson(p.dir, ["show", "1", "--json"])) as { card: { stage: string } };
  assert.equal(shown.card.stage, "In Review");
  assert.ok(!(await needs(p.dir)).needs.some((n) => n.card?.number === 1 && n.kind === "stalled"));
});

test("operatorProtect: each valid grant's protect stages to sorted operator names; a manifest without a grant is skipped", () => {
  const manifest = (protect: string[]) =>
    `artifacts:\n  - name: ${DEFAULT_ARTIFACTS.toolTransitBoardRelay}\n    runtime: tool\n    config: ${JSON.stringify({ board: "/srv/shop", verbs: ["read"], protect })}\n`;
  const map = operatorProtect([
    { name: "zed", text: manifest(["Review", "Intake"]) },
    { name: "amy", text: manifest(["Review"]) },
    { name: "bad", text: "artifacts: [" },
    { name: "none", text: "artifacts: []\n" },
    { name: "refused", text: `artifacts:\n  - name: ${DEFAULT_ARTIFACTS.toolTransitBoardRelay}\n    config: { verbs: [] }\n` },
  ]);
  assert.deepEqual([...map.entries()], [
    ["Review", ["amy", "zed"]],
    ["Intake", ["zed"]],
  ]);
  assert.deepEqual(readOperatorProtect(path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "nexus-needs-")), "absent")), new Map());
});

test("protectedBy: leaving a protected stage forward, entering one, or a bad grant that protects nothing", async () => {
  const preset = await shapes({ defaultTrack: true });
  assert.deepEqual(protectedBy(preset, { number: 1, stage: "Intake" }, new Map([["Intake", ["ops"]]])), { stage: "Intake", operators: ["ops"] });
  assert.deepEqual(protectedBy(preset, { number: 1, stage: "Intake" }, new Map([["Build", ["b", "a"]]])), { stage: "Build", operators: ["a", "b"] });
  assert.equal(protectedBy(preset, { number: 1, stage: "Build" }, new Map([["Intake", ["ops"]]])), null, "a stage behind the card protects nothing");
  // A grant protecting a stage the preset lacks is a bad grant: it protects nothing, even its real stages.
  assert.equal(protectedBy(preset, { number: 1, stage: "Intake" }, new Map([["Intake", ["ops"]], ["Nowhere", ["ops"]]])), null);
  assert.deepEqual(protectedBy(preset, { number: 1, stage: "Intake" }, new Map([["Intake", ["ops", "good"]], ["Nowhere", ["ops"]]])), { stage: "Intake", operators: ["good"] });
  assert.equal(protectedBy(null, { number: 1, stage: "Intake" }, new Map([["Intake", ["ops"]]])), null);
});

test("needsFrom: kinds, commands and the one order (since, kind, card number with no card last)", async () => {
  const preset = await shapes({ defaultTrack: true });
  const stalled = card({ number: 4, stage: "Build", status: "stalled" });
  const held = card({ number: 2, stage: "Intake", status: "complete" });
  const awaiting = card({ number: 5, stage: "Done", status: "awaiting" });
  const workspace = card({ number: 6, stage: "Build", status: "idle" });
  const resolved = card({ number: 7, stage: "Build", status: "stalled" });
  const view = needsFrom(
    facts({
      preset: { ok: true, preset },
      protect: new Map([["Intake", ["ops"]]]),
      items: [
        item(stalled, { since: T + 1 }),
        item(held, { kind: "card-held", reason: '"Intake" finished and its advance_on is manual', since: T + 1 }),
        item(awaiting, { kind: "error", reason: "the confirm_check failed", since: T + 3 }),
        item(workspace, { kind: "workspace-kept", reason: "", since: T + 4 }),
      ],
      resolved: [{ card: resolved, since: T + 1 }],
    }),
  );
  assert.equal(view.notComputed, null);
  assert.deepEqual(
    view.items.map((i) => [i.kind, i.card?.number ?? null, i.eventId]),
    [
      ["stalled", 4, "evt_4"],
      ["stalled", 7, null],
      ["protected", 2, "evt_2"],
      ["confirm", 5, "evt_5"],
      ["needs-person", 6, "evt_6"],
    ],
  );
  const [s, r, p, c, n] = view.items;
  assert.equal(s.why, "it broke");
  assert.deepEqual(s.commands, ["nexus transit retry 4", "nexus transit mv 4 Pick.a", "nexus transit park 4"]);
  assert.equal(r.why, "its needs-a-person item was resolved, but nothing runs a stalled card until a person moves it on");
  assert.equal(p.why, '"Intake" finished and its advance_on is manual; only a person moves it on: "Intake" is protected in the grant of operator ops');
  assert.deepEqual(p.commands, ["nexus transit mv 2 Build"]);
  assert.deepEqual(c.commands, ["nexus transit resolve 5"], "never empty: an awaiting card at the last stage whose stage confirms nothing");
  assert.equal(n.why, "needs a person at Build");
  assert.deepEqual(n.commands, ["nexus transit resolve 6"]);
  for (const i of view.items) {
    assert.ok(i.commands.length >= 1);
    for (const command of i.commands) assert.doesNotMatch(command, /[<>]/);
    assert.doesNotMatch(i.why, /\n/);
  }
});

test("needsFrom with no preset: stalled moves are retry, park; held items fall back to resolve; waiting cards are not computed", () => {
  const stalled = card({ number: 1, stage: "Build", status: "stalled" });
  const held = card({ number: 2, stage: "Intake", status: "complete" });
  const view = needsFrom(
    facts({
      preset: { ok: false, why: "no preset at /x; name one with --preset" },
      items: [item(stalled), item(held, { kind: "card-held", since: T + 1 })],
      waiting: [{ card: card({ number: 3, stage: "Build" }), transitions: [], events: [] }],
    }),
  );
  assert.deepEqual(view.items[0].commands, ["nexus transit retry 1", "nexus transit park 1"]);
  assert.deepEqual(view.items[0].notOffered, [{ what: "the forward mv", why: "no preset at /x; name one with --preset" }]);
  assert.ok(formatNeeds(view).includes("    not offered: the forward mv: no preset at /x; name one with --preset\n"));
  assert.equal(view.items[1].kind, "manual");
  assert.deepEqual(view.items[1].notOffered, [], "a held item says nothing of a forward move it cannot name");
  assert.deepEqual(view.items[1].commands, ["nexus transit resolve 2"]);
  assert.equal(view.notComputed, "no preset at /x; name one with --preset");
  assert.ok(!formatNeeds(view).includes(NOTHING_NEEDS_YOU));
});

test("formatNeeds and needsJson: exact text", () => {
  assert.equal(NEEDS_HEADER, "needs you");
  assert.equal(NOTHING_NEEDS_YOU, "nothing needs you");
  assert.equal(NEEDS_NOT_COMPUTED, "some waits were not computed");
  assert.equal(formatNeeds({ items: [], notComputed: null }), "nothing needs you\n");
  assert.equal(formatNeeds({ items: [], notComputed: "the preset /p did not load" }), "some waits were not computed: the preset /p did not load\n");
  const c = card({ number: 3, stage: "Build", title: "Fix \x1b[31mit", status: "stalled" });
  const view: NeedsView = {
    items: [
      { kind: "stalled", card: c, eventId: "evt_1", since: T, why: "it broke", commands: ["nexus transit retry 3", "nexus transit park 3"], effects: ["retry keeps", "park keeps"], notOffered: [{ what: "nexus transit mv 3 Ship", why: "card 3 cannot enter \x1b[31mShip: no" }] },
    ],
    notComputed: "why",
  };
  assert.equal(
    formatNeeds(view),
    "needs you\n" +
      "card 3  Build  stalled  since 2026-11-01 09:00 UTC  Fix it\n" +
      "    it broke\n" +
      "    $ nexus transit retry 3\n" +
      "      retry keeps\n" +
      "    $ nexus transit park 3\n" +
      "      park keeps\n" +
      "    not offered: nexus transit mv 3 Ship: card 3 cannot enter Ship: no\n" +
      "some waits were not computed: why\n",
  );
  const json = needsJson(view);
  assert.deepEqual(Object.keys(json), ["needs", "notComputed"]);
  assert.deepEqual(Object.keys(json.needs[0]), ["kind", "card", "eventId", "since", "why", "commands", "effects", "notOffered"]);
  assert.deepEqual(json.needs[0].effects, ["retry keeps", "park keeps"]);
  assert.deepEqual(json.needs[0].notOffered, [{ what: "nexus transit mv 3 Ship", why: "card 3 cannot enter \x1b[31mShip: no" }], "JSON copies stored values whole");
  assert.equal(json.needs[0].card?.title, "Fix \x1b[31mit", "JSON copies stored values whole");
});

test("the capsule actor rule matches a board tool call, never a person or an import", () => {
  assert.match(boardToolActor("ops-1", SES, "add"), CAPSULE_ACTOR);
  assert.match(`${boardToolActor("ops-1", SES, "add")}, approved by ann`, CAPSULE_ACTOR);
  assert.doesNotMatch("ann via nexus transit add", CAPSULE_ACTOR);
  assert.doesNotMatch("ann via nexus transit import", CAPSULE_ACTOR);
});

// ── CLI ─────────────────────────────────────────────────────────────────────

/** Intake → Build → Approve → Ship → Done: Intake and Approve run nothing (manual); Build and Ship are scripts; Ship waits for `shipped`. */
const FIVE: StageSpec[] = [
  { name: "Intake", roster: null },
  { name: "Build", script: true },
  { name: "Approve", roster: null },
  { name: "Ship", script: true, advanceOn: "external_confirmation", confirmedBy: "shipped" },
  { name: "Done", roster: null },
];

function writeOperator(dir: string, name: string, protect: string[]): void {
  const folder = path.join(dir, ".nexus", "transit", "operators", name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(
    path.join(folder, "murmur.yaml"),
    `name: ${name}\nartifacts:\n  - name: ${DEFAULT_ARTIFACTS.toolTransitBoardRelay}\n    runtime: tool\n    config:\n      board: ${JSON.stringify(dir)}\n      verbs: [read, retry]\n      protect: ${JSON.stringify(protect)}\n`,
  );
}

async function withBoard<T>(dir: string, fn: (board: BoardService) => Promise<T>): Promise<T> {
  const board = await openBoard({ projectDir: dir });
  try {
    return await fn(board);
  } finally {
    await board.close();
  }
}

interface NeedJsonLike {
  kind: string;
  card: { number: number; stage: string } | null;
  eventId: string | null;
  why: string;
  commands: string[];
}

async function needs(dir: string): Promise<{ needs: NeedJsonLike[]; notComputed: string | null }> {
  return (await runJson(dir, ["needs", "--json"])) as { needs: NeedJsonLike[]; notComputed: string | null };
}

function byKind(list: NeedJsonLike[]): Record<string, NeedJsonLike> {
  return Object.fromEntries(list.map((n) => [`${n.kind} ${n.card?.number}`, n]));
}

/**
 * S1's board: card 1 stalled in Build, card 2 moved to Approve by a run, card 3 awaiting
 * `shipped` in Ship, card 4 a capsule's direct add into the protected Intake.
 */
async function s1Board(): Promise<{ dir: string; served: Served }> {
  const p = makeRunProject({ stages: FIVE, workspace: "none" });
  writeOperator(p.dir, "ops", ["Intake"]);
  await withBoard(p.dir, async (board) => {
    const [one] = await seedCards(board, [{ title: "Stalled one", stage: "Build" }]);
    await board.write((tx) => {
      tx.setCardStatus(one.cardId, "stalled");
      tx.appendEvent({ cardId: one.cardId, kind: "card-stalled", needsHuman: true, reason: "the Build script failed\nwith more" });
    });
    await seedCards(board, [
      { title: "Ready for approval", stage: "Build" },
      { title: "Being shipped", stage: "Ship" },
    ]);
  });
  const tick = await run(p.dir, ["tick"]);
  assert.equal(tick.code, 0, tick.err);
  const served = await serve(p.dir);
  servers.push(served);
  const direct = await served.call({ board: p.dir, verbs: ["read", "add"], protect: ["Intake"] }, { verb: "add", title: "Added by a capsule", stage: "Intake", reason: "a capsule saw it" });
  assert.ok(direct.ok, JSON.stringify(direct));
  return { dir: p.dir, served };
}

test("S1: a stalled, a manual, and a protected item (plus a confirm wait) on the five-stage board, each with its kind, why and commands", async () => {
  const { dir } = await s1Board();
  const doc = await needs(dir);
  assert.equal(doc.notComputed, null);
  const items = byKind(doc.needs);
  assert.deepEqual(Object.keys(items).sort(), ["confirm 3", "manual 2", "protected 4", "stalled 1"]);
  assert.deepEqual(items["stalled 1"].commands, ["nexus transit retry 1", "nexus transit mv 1 Approve", "nexus transit park 1"]);
  assert.equal(items["stalled 1"].why, "the Build script failed");
  assert.match(items["stalled 1"].eventId ?? "", /^evt_/);
  assert.equal(items["manual 2"].why, '"Approve" runs nothing and moves on by hand');
  assert.deepEqual(items["manual 2"].commands, ["nexus transit mv 2 Ship"]);
  assert.equal(items["manual 2"].eventId, null);
  assert.equal(items["confirm 3"].why, 'waits for a "shipped" event; no confirmation_timeout');
  assert.deepEqual(items["confirm 3"].commands, ["nexus transit event shipped --card 3", "nexus transit mv 3 Done"]);
  assert.equal(items["protected 4"].card?.stage, "Intake");
  assert.equal(
    items["protected 4"].why,
    'a capsule created it in "Intake", which runs nothing; it moves on by hand; only a person moves it on: "Intake" is protected in the grant of operator ops',
  );
  assert.deepEqual(items["protected 4"].commands, ["nexus transit mv 4 Build"]);
  assert.equal(items["protected 4"].eventId, null);

  const text = await run(dir, ["needs"]);
  assert.equal(text.code, 0);
  assert.ok(text.out.startsWith("needs you\n"), text.out);
  assert.match(text.out, /^card 1 {2}Build {2}stalled {2}since \S+ \S+ UTC {2}Stalled one\n {4}the Build script failed\n {4}\$ nexus transit retry 1\n/m);
  assert.ok(!text.out.includes(NOTHING_NEEDS_YOU));
});

test("S2: each item's command clears it", async () => {
  const { dir } = await s1Board();
  const before = boardCounts(dir);
  await needs(dir);
  assert.deepEqual(boardCounts(dir), before, "needs writes nothing");

  assert.equal((await cli(dir, ["park", "1"])).code, 0);
  assert.ok(!(await needs(dir)).needs.some((n) => n.card?.number === 1));
  const mv = await cli(dir, ["mv", "2", "Ship", "--yes"]);
  assert.equal(mv.code, 0, mv.err);
  assert.ok(!(await needs(dir)).needs.some((n) => n.card?.number === 2));
  const event = await cli(dir, ["event", "shipped", "--card", "3"]);
  assert.equal(event.code, 0, event.err);
  assert.ok(!(await needs(dir)).needs.some((n) => n.card?.number === 3), "a confirmed wait is the next tick's");
  const direct = await cli(dir, ["mv", "4", "Build", "--yes"]);
  assert.equal(direct.code, 0, direct.err);
  assert.ok(!(await needs(dir)).needs.some((n) => n.card?.number === 4));

  assert.deepEqual(await run(dir, ["needs"]), { code: 0, out: "nothing needs you\n", err: "" });
});

test("S3: status, status --json, needs and needs --json show the same list", async () => {
  const { dir } = await s1Board();
  const json = await runJson(dir, ["needs", "--json"]);
  const status = (await runJson(dir, ["status", "--json"])) as { needsYou: unknown };
  assert.deepEqual(status.needsYou, json);
  const text = await run(dir, ["needs"]);
  const statusText = await run(dir, ["status"]);
  assert.equal(statusText.code, 0);
  assert.ok(statusText.out.startsWith(text.out), statusText.out);
});

test("S4: nothing waiting prints exactly nothing needs you, and the JSON is empty", async () => {
  const p = makeRunProject({ stages: FIVE, workspace: "none" });
  await withBoard(p.dir, (board) => seedCards(board, [{ title: "Resting", stage: "Intake" }]));
  assert.deepEqual(await run(p.dir, ["needs"]), { code: 0, out: "nothing needs you\n", err: "" });
  assert.deepEqual(await run(p.dir, ["needs", "--json"]), { code: 0, out: '{"needs":[],"notComputed":null}\n', err: "" });
});

test("needs refuses a missing board without creating one, and a usage error exits 2", async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "nexus-needs-none-"));
  const text = await run(dir, ["needs"]);
  assert.equal(text.code, 1);
  assert.match(text.err, /no board in/);
  const json = await run(dir, ["needs", "--json"]);
  assert.equal(json.code, 1);
  assert.equal((JSON.parse(json.out) as { error: { code: string } }).error.code, "no-board");
  assert.ok(!fs.existsSync(boardPaths(dir).contentFile));
  assert.equal((await run(dir, ["needs", "--bogus"])).code, 2);
});

test("S7: a missing or invalid preset says some waits were not computed, exits 0 and never says nothing needs you", async () => {
  const p = makeRunProject({ stages: FIVE, workspace: "none" });
  await withBoard(p.dir, (board) => seedCards(board, [{ title: "Ready for approval", stage: "Build" }]));
  assert.equal((await run(p.dir, ["tick"])).code, 0);
  const presetText = fs.readFileSync(p.presetFile, "utf8");

  fs.rmSync(p.presetFile);
  const missing = await run(p.dir, ["needs"]);
  assert.deepEqual(missing, { code: 0, out: `some waits were not computed: no preset at ${p.presetFile}; name one with --preset\n`, err: "" });
  fs.writeFileSync(p.presetFile, "version: 2\nstages: [");
  const invalid = await run(p.dir, ["needs", "--json"]);
  assert.equal(invalid.code, 0);
  assert.deepEqual(JSON.parse(invalid.out), { needs: [], notComputed: `the preset ${p.presetFile} did not load` });

  // A stalled card is still listed, with the preset-free commands.
  await withBoard(p.dir, async (board) => {
    const [c] = await seedCards(board, [{ title: "Broken", stage: "Build" }]);
    await board.write((tx) => {
      tx.setCardStatus(c.cardId, "stalled");
      tx.appendEvent({ cardId: c.cardId, kind: "card-stalled", needsHuman: true, reason: "boom" });
    });
  });
  const doc = await needs(p.dir);
  assert.deepEqual(doc.needs.map((n) => n.commands), [["nexus transit retry 2", "nexus transit park 2"]]);
  assert.equal(doc.notComputed, `the preset ${p.presetFile} did not load`);
  fs.writeFileSync(p.presetFile, presetText);
  assert.equal((await needs(p.dir)).notComputed, null);
});

test("S9: parked, archived, running, imported first-stage, confirmed awaiting and operator-claimed cards are not listed; the claimed one stays with the operator", async () => {
  const p = makeRunProject({ stages: [{ name: "Intake", roster: null }, { name: "Build", script: { apply: "exit 1" } }, ...FIVE.slice(2)], workspace: "none" });
  writeOperator(p.dir, "ops", ["Intake"]);
  await withBoard(p.dir, (board) =>
    seedCards(board, [
      { title: "Will be parked", stage: "Build" },
      { title: "Will be archived", stage: "Build" },
      { title: "Will be confirmed", stage: "Ship" },
    ]),
  );
  assert.equal((await run(p.dir, ["tick"])).code, 0);
  assert.deepEqual((await needs(p.dir)).needs.map((n) => `${n.kind} ${n.card?.number}`).sort(), ["confirm 3", "stalled 1", "stalled 2"]);
  assert.equal((await cli(p.dir, ["park", "1"])).code, 0);
  const archived = await cli(p.dir, ["archive", "2", "--yes"]);
  assert.equal(archived.code, 0, archived.err);
  assert.equal((await cli(p.dir, ["event", "shipped", "--card", "3"])).code, 0);

  // Imported into the first stage from a card file: a person placed it.
  writeCardFile(path.join(p.dir, ".nexus", "transit", "cards"), cid(1), `id = "${cid(1)}"\ntitle = "Imported"\nstage = "Intake"\n`);
  const imported = await cli(p.dir, ["import"]);
  assert.equal(imported.code, 0, imported.err);
  // Created by a capsule in the first stage, but running.
  const served = await serve(p.dir);
  servers.push(served);
  const added = await served.call({ board: p.dir, verbs: ["add"] }, { verb: "add", title: "Capsule's", stage: "Intake", reason: "asked" });
  assert.ok(added.ok, JSON.stringify(added));
  assert.equal((await needs(p.dir)).needs.map((n) => `${n.kind} ${n.card?.number}`).join(), "protected 5", "listed until it runs");
  await withBoard(p.dir, async (board) => {
    const c = (await board.findCard({ number: 5 }))!;
    plantLease(board.paths.leaseFile, { cardId: c.cardId, track: "Intake", daemonId: "dmn_test", fence: 1, acquiredAt: Date.now(), expiresAt: Date.now() + 3_600_000, sessionId: "ses_planted" });
  });
  assert.deepEqual((await needs(p.dir)).needs, []);
});
