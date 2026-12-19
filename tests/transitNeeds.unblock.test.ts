// 8cd17a6f: a preset's unblock commands in the needs list. A stage's `unblock`
// and its check's `on_failure` put the preset's commands first, filled in for
// the card, then the built-ins they did not hide; a stored check raise's tail
// is rewritten from the current preset. Pure `needsFrom` facts first, then the
// fixture board through the CLI and the board tool.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openBoard, type BoardEvent, type BoardService, type Card, type NeedsHumanItem, type Transition } from "../src/transit/board/index.js";
import { isCheckRaise, needsFrom, type NeedsFacts } from "../src/transit/needs.js";
import {
  applyUnblock,
  checkRaiseTail,
  CHECK_RAISE_TAIL_MARKER,
  effectiveUnblock,
  loadPreset,
  renderUnblockCommand,
  unblockPlaceholderIssues,
  type Preset,
} from "../src/transit/preset/index.js";
import { checkRaiseReason } from "../src/transit/run/index.js";
import { findWaiting, waitingDetail } from "../src/transit/waiting.js";
import { run, runJson, serve, type Served } from "./support/boardTool.js";
import { loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "transit-unblock");
const T = Date.UTC(2026, 10, 1, 9, 0, 0);

const servers: Served[] = [];
const dirs: string[] = [];
after(async () => {
  for (const s of servers) await s.close();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

// ── pure ────────────────────────────────────────────────────────────────────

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

function advanced(c: Card, fromStage: string, toStage: string): Transition {
  return {
    transitionId: `trn_${c.number}`,
    cardId: c.cardId,
    fromStage,
    fromTrack: null,
    toStage,
    toTrack: null,
    outcome: "advanced",
    exit: null,
    chosenBy: null,
    reportId: null,
    reportOutcome: null,
    sessionId: null,
    formationId: null,
    scriptId: null,
    resultSummary: null,
    actor: "test",
    at: T,
  };
}

function facts(preset: Preset | null, over: Partial<NeedsFacts>): NeedsFacts {
  return { now: T, items: [], resolved: [], waiting: [], created: [], preset: preset === null ? null : { ok: true, preset }, protect: new Map(), ...over };
}

/**
 * Intake (nothing; hides mv) → Build (script; offers retry again and fix, hides park) →
 * Approve (nothing; offers approve-it) → Ship (script, waits for `shipped`; offers
 * check-ship and hides event; its check offers replan and hides mv) → Done.
 */
async function blocks(): Promise<Preset> {
  const p = makeRunProject({
    stages: [
      { name: "Intake", roster: null, unblock: { commands: ["intake {{ card.id }}"], hide: ["mv"] } },
      { name: "Build", script: true, unblock: { commands: ["nexus transit retry {{ card.number }}", "fix {{card.number}}"], hide: ["park"] } },
      { name: "Approve", roster: null, unblock: { commands: ["approve-it {{ card.number }}"] } },
      {
        name: "Ship",
        script: true,
        advanceOn: "external_confirmation",
        confirmedBy: "shipped",
        confirmCheck: { command: "exit 1", onFailure: { commands: ["replan {{ card.number }}"], hide: ["mv"] } },
        unblock: { commands: ["check-ship {{ card.number }}"], hide: ["event"] },
      },
      { name: "Done", roster: null },
    ],
    workspace: "none",
  });
  dirs.push(p.dir);
  return loadTestPreset(p.presetFile);
}

const TODAY_TAIL = (n: number) => `Fix the check, or record the event by hand: nexus transit event shipped --card ${n}`;
function storedRaise(n: number): string {
  return checkRaiseReason({ confirmedBy: "shipped", stage: "Ship", number: n, failures: 3, lastFailure: "exit 2: conflict", everySecs: 60 });
}

test("unblock.ts: placeholders, rendering, the effective block, applyUnblock's order and fallback, the raise tail", async () => {
  assert.deepEqual(unblockPlaceholderIssues("a {{ card.number }} {{card.id}}"), []);
  assert.equal(unblockPlaceholderIssues("{{ card.stage }}").length, 1);
  assert.equal(unblockPlaceholderIssues("x {{ card.id").length, 1);
  assert.deepEqual(unblockPlaceholderIssues("a } b }} c {"), [], "only {{ opens a placeholder");
  assert.equal(renderUnblockCommand("x {{ card.number }} {{card.id}} {{  card.number}}", { number: 12, cardId: "crd_ab" }), "x 12 crd_ab 12");

  const preset = await blocks();
  const ship = preset.stages[3];
  assert.deepEqual(effectiveUnblock(ship, "wait").commands, ["check-ship {{ card.number }}"]);
  assert.deepEqual([...effectiveUnblock(ship, "wait").hide], ["event"]);
  assert.deepEqual(effectiveUnblock(ship, "check-failed").commands, ["replan {{ card.number }}", "check-ship {{ card.number }}"]);
  assert.deepEqual([...effectiveUnblock(ship, "check-failed").hide].sort(), ["event", "mv"]);
  assert.deepEqual(effectiveUnblock(undefined, "check-failed"), { commands: [], hide: new Set() });
  assert.deepEqual(effectiveUnblock(preset.stages[4], "wait"), { commands: [], hide: new Set() });

  const c = { number: 3, cardId: "crd_3" };
  const builtins = [
    { suggestion: "event", command: "nexus transit event shipped --card 3" },
    { suggestion: "mv", command: "nexus transit mv 3 Done" },
  ] as const;
  assert.deepEqual(applyUnblock(builtins, effectiveUnblock(ship, "check-failed"), c), ["replan 3", "check-ship 3"]);
  assert.deepEqual(applyUnblock(builtins, effectiveUnblock(ship, "wait"), c), ["check-ship 3", "nexus transit mv 3 Done"]);
  assert.deepEqual(applyUnblock(builtins, { commands: [], hide: new Set() }, c), [...builtins.map((b) => b.command)]);
  assert.deepEqual(applyUnblock([], { commands: [], hide: new Set() }, c), ["nexus transit resolve 3"], "never empty");
  assert.deepEqual(applyUnblock(builtins, { commands: [], hide: new Set(["event", "mv"]) }, c), ["nexus transit resolve 3"], "never empty");
  assert.deepEqual(applyUnblock(builtins, { commands: ["nexus transit mv {{ card.number }} Done", "a", "a"], hide: new Set() }, c), [
    "nexus transit mv 3 Done",
    "a",
    "nexus transit event shipped --card 3",
  ]);

  assert.equal(CHECK_RAISE_TAIL_MARKER, " Fix the check, or ");
  assert.equal(checkRaiseTail({ confirmedBy: "shipped", number: 3, commands: [], hideEvent: false }), ` ${TODAY_TAIL(3)}`);
  assert.equal(checkRaiseTail({ confirmedBy: "shipped", number: 3, commands: ["a", "b"], hideEvent: true }), " Fix the check, or run: a; or run: b");
  assert.equal(checkRaiseTail({ confirmedBy: "shipped", number: 3, commands: [], hideEvent: true }), " Fix the check.");
});

test("isCheckRaise: an error event whose payload holds a check object, and nothing else", () => {
  const e = (kind: string, payload: unknown) => ({ kind, payload }) as Pick<BoardEvent, "kind" | "payload">;
  assert.equal(isCheckRaise(e("error", { stage: "Ship", confirmedBy: "shipped", check: { command: "x", failures: [] } })), true);
  assert.equal(isCheckRaise(e("error", { check: null })), false);
  assert.equal(isCheckRaise(e("error", { check: "x" })), false);
  assert.equal(isCheckRaise(e("error", { check: [] })), false);
  assert.equal(isCheckRaise(e("error", null)), false);
  assert.equal(isCheckRaise(e("card-stalled", { check: {} })), false);
});

test("S7: every card item lists the stage's commands first, then today's minus the hidden, each line once", async () => {
  const preset = await blocks();
  const stalled = card({ number: 4, stage: "Build", status: "stalled" });
  const resolvedCard = card({ number: 10, stage: "Build", status: "stalled" });
  const person = card({ number: 6, stage: "Build", status: "idle" });
  const held = card({ number: 11, stage: "Approve", status: "complete" });
  const manual = card({ number: 2, stage: "Approve" });
  const waitingConfirm = card({ number: 3, stage: "Ship", status: "awaiting" });
  const unconfirmable = card({ number: 9, stage: "Approve", status: "awaiting" });
  const created = card({ number: 12, stage: "Intake" });
  const view = needsFrom(
    facts(preset, {
      items: [
        item(stalled),
        item(person, { kind: "workspace-kept", reason: "" }),
        item(held, { kind: "card-held", reason: '"Approve" finished and its advance_on is manual' }),
      ],
      resolved: [{ card: resolvedCard, since: T }],
      waiting: [
        { card: manual, transitions: [advanced(manual, "Build", "Approve")], events: [] },
        { card: waitingConfirm, transitions: [], events: [] },
        { card: unconfirmable, transitions: [], events: [] },
      ],
      created: [{ card: created, at: T }],
    }),
  );
  const by = Object.fromEntries(view.items.map((i) => [`${i.kind} ${i.card?.number}`, i]));
  assert.deepEqual(Object.keys(by).sort(), ["confirm 3", "confirm 9", "manual 11", "manual 12", "manual 2", "needs-person 6", "stalled 10", "stalled 4"]);
  // Build: retry offered by the preset is listed once, in the preset's place; park hidden.
  assert.deepEqual(by["stalled 4"].commands, ["nexus transit retry 4", "fix 4", "nexus transit mv 4 Approve"]);
  assert.deepEqual(by["stalled 10"].commands, ["nexus transit retry 10", "fix 10", "nexus transit mv 10 Approve"]);
  assert.deepEqual(by["needs-person 6"].commands, ["nexus transit retry 6", "fix 6", "nexus transit resolve 6"]);
  // Approve: the preset's command, then mv.
  assert.deepEqual(by["manual 11"].commands, ["approve-it 11", "nexus transit mv 11 Ship"]);
  assert.deepEqual(by["manual 2"].commands, ["approve-it 2", "nexus transit mv 2 Ship"]);
  assert.equal(by["manual 2"].why, '"Approve" runs nothing and moves on by hand');
  assert.deepEqual(by["confirm 9"].commands, ["approve-it 9", "nexus transit mv 9 Ship"]);
  // Ship's wait hides the event; Intake hides mv, and the created card's id fills the placeholder.
  assert.deepEqual(by["confirm 3"].commands, ["check-ship 3", "nexus transit mv 3 Done"]);
  assert.deepEqual(by["manual 12"].commands, ["intake crd_0012"]);

  // Protected: the same commands, with the protection named in the why.
  const guarded = needsFrom(facts(preset, { created: [{ card: created, at: T }], protect: new Map([["Intake", ["ops"]]]) }));
  assert.equal(guarded.items[0].kind, "protected");
  assert.deepEqual(guarded.items[0].commands, ["intake crd_0012"]);

  // Whys are today's.
  const plain = needsFrom(facts(null, { items: [item(stalled)] }));
  assert.equal(by["stalled 4"].why, plain.items[0].why);

  // The waiting lines follow the same rule.
  const waits = findWaiting(preset, [
    { card: manual, transitions: [advanced(manual, "Build", "Approve")], events: [] },
    { card: waitingConfirm, transitions: [], events: [] },
    { card: unconfirmable, transitions: [], events: [] },
  ]);
  const detail = Object.fromEntries(waits.map((w) => [w.card.number, waitingDetail(w, T)]));
  assert.deepEqual(waits.map((w) => w.unblock), [preset.stages[2].unblock, preset.stages[3].unblock, preset.stages[2].unblock]);
  assert.equal(detail[2], '"Approve" runs nothing and moves on by hand: approve-it 2; or nexus transit mv 2 Ship');
  assert.equal(detail[9], 'nothing confirms it: "Approve" does not advance on external_confirmation in this preset; to move it: approve-it 9; or nexus transit mv 9 Ship');
  assert.equal(detail[3], 'waits for a "shipped" event, checked every 5m by confirm_check; no confirmation_timeout', "awaiting lines are unchanged");
  assert.equal(by["confirm 9"].why, detail[9]);

  for (const i of view.items) {
    assert.ok(i.commands.length >= 1);
    assert.equal(new Set(i.commands).size, i.commands.length);
    for (const command of i.commands) assert.doesNotMatch(command, /\{\{|[<>]/);
  }
});

test("S7: a manual stage that hides mv lists only its commands, in the item and in the waiting line", async () => {
  const p = makeRunProject({
    stages: [
      { name: "Intake", roster: null },
      { name: "Build", script: true },
      { name: "Hold", roster: null, unblock: { commands: ["handover {{ card.number }}"], hide: ["mv"] } },
      // Done runs something, so Hold is not terminal and a card there waits on a person.
      { name: "Done", script: true },
    ],
    workspace: "none",
  });
  dirs.push(p.dir);
  const preset = await loadTestPreset(p.presetFile);
  const c = card({ number: 5, stage: "Hold" });
  const waiting = [{ card: c, transitions: [advanced(c, "Build", "Hold")], events: [] }];
  const view = needsFrom(facts(preset, { waiting }));
  assert.deepEqual(view.items[0].commands, ["handover 5"]);
  assert.equal(waitingDetail(findWaiting(preset, waiting)[0], T), '"Hold" runs nothing and moves on by hand: handover 5');
});

test("S6: a stored check raise gets the current preset's tail; a reason without the marker stays whole", async () => {
  const preset = await blocks();
  const raised = card({ number: 7, stage: "Ship", status: "awaiting" });
  const stored = storedRaise(7);
  assert.ok(stored.endsWith(TODAY_TAIL(7)));
  const head = stored.slice(0, stored.lastIndexOf(CHECK_RAISE_TAIL_MARKER));
  const checkRaises = new Set(["evt_7"]);

  const view = needsFrom(facts(preset, { items: [item(raised, { kind: "error", reason: stored })], checkRaises }));
  assert.equal(view.items[0].kind, "confirm");
  assert.equal(view.items[0].why, `${head} Fix the check, or run: replan 7; or run: check-ship 7`);
  assert.deepEqual(view.items[0].commands, ["replan 7", "check-ship 7"]);

  const whole = needsFrom(facts(preset, { items: [item(raised, { kind: "error", reason: "the check broke in some other way" })], checkRaises }));
  assert.equal(whole.items[0].why, "the check broke in some other way");
  assert.deepEqual(whole.items[0].commands, ["replan 7", "check-ship 7"]);

  // With no preset, the stored reason as it is.
  const none = needsFrom(facts(null, { items: [item(raised, { kind: "error", reason: stored })], checkRaises }));
  assert.equal(none.items[0].why, stored);

  // Under a preset with no blocks, the rewritten tail is today's.
  const plain = (await loadPreset(path.join(FIXTURE, "plain.yaml"))).preset;
  const atWait = card({ number: 1, stage: "Wait", status: "awaiting" });
  const waitRaise = checkRaiseReason({ confirmedBy: "merged", stage: "Wait", number: 1, failures: 3, lastFailure: "exit 2", everySecs: 1, commands: ["old one"], hideEvent: true });
  const rewritten = needsFrom(facts(plain, { items: [item(atWait, { kind: "error", reason: waitRaise })], checkRaises: new Set(["evt_1"]) }));
  assert.ok(rewritten.items[0].why.endsWith(" Fix the check, or record the event by hand: nexus transit event merged --card 1"), rewritten.items[0].why);
  assert.doesNotMatch(rewritten.items[0].why, /old one/);
});

test("S6: a raise on an awaiting card that is not a check raise gets only the stage's unblock", async () => {
  const preset = await blocks();
  const raised = card({ number: 8, stage: "Ship", status: "awaiting" });
  const stored = storedRaise(8);
  const view = needsFrom(facts(preset, { items: [item(raised, { kind: "error", reason: stored })] }));
  assert.equal(view.items[0].why, stored, "not a check raise: the reason is not rewritten");
  assert.deepEqual(view.items[0].commands, ["check-ship 8", "nexus transit mv 8 Done"]);
});

// ── the fixture board ──────────────────────────────────────────────────────

/**
 * The fixture board after the live setup: card 1 awaiting at Wait with a check
 * raise written with today's tail (as a raise from before the blocks), card 2
 * moved to Host by a run.
 */
async function fixtureBoard(): Promise<{ dir: string; preset: string; plain: string }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-unblock-")));
  dirs.push(dir);
  const transit = path.join(dir, ".nexus", "transit");
  fs.mkdirSync(transit, { recursive: true });
  fs.copyFileSync(path.join(FIXTURE, "preset.yaml"), path.join(transit, "preset.yaml"));
  fs.copyFileSync(path.join(FIXTURE, "plain.yaml"), path.join(transit, "plain.yaml"));
  const board: BoardService = await openBoard({ projectDir: dir });
  try {
    const [one, two] = await seedCards(board, [
      { title: "Conflicting PR", stage: "Wait" },
      { title: "Needs a host step", stage: "Host" },
    ]);
    await board.write((tx) => {
      tx.setCardStatus(one.cardId, "awaiting");
      tx.appendEvent({ cardId: one.cardId, kind: "card-awaiting", payload: { confirmedBy: "merged" }, needsHuman: false });
      tx.appendEvent({
        cardId: one.cardId,
        kind: "error",
        payload: { stage: "Wait", confirmedBy: "merged", check: { command: "x", failures: [] } },
        needsHuman: true,
        reason: checkRaiseReason({ confirmedBy: "merged", stage: "Wait", number: 1, failures: 3, lastFailure: "exit 2: pull request conflicts with main", everySecs: 1 }),
      });
      tx.recordTransition({ cardId: two.cardId, fromStage: "Wait", toStage: "Host", outcome: "advanced", actor: "test" });
    });
  } finally {
    await board.close();
  }
  return { dir, preset: path.join(transit, "preset.yaml"), plain: path.join(transit, "plain.yaml") };
}

interface NeedLike {
  kind: string;
  card: { number: number } | null;
  why: string;
  commands: string[];
}

function itemFor(doc: { needs: NeedLike[] }, n: number): NeedLike {
  const found = doc.needs.filter((i) => i.card?.number === n);
  assert.equal(found.length, 1, JSON.stringify(doc));
  return found[0];
}

test("S1, S2: needs and needs --json on the fixture board: the check's and the stage's commands, nothing hidden", async () => {
  const { dir } = await fixtureBoard();
  const doc = (await runJson(dir, ["needs", "--json"])) as { needs: NeedLike[]; notComputed: string | null };
  assert.equal(doc.notComputed, null);
  const one = itemFor(doc, 1);
  assert.equal(one.kind, "confirm");
  assert.ok(one.why.includes('confirm_check for "merged" has failed 3 times in a row on card 1 in Wait (last: exit 2: pull request conflicts with main)'), one.why);
  assert.ok(one.why.endsWith("Fix the check, or run: bash .nexus/transit/replan.sh 1; or run: nexus transit log --card 1"), one.why);
  assert.deepEqual(one.commands, ["bash .nexus/transit/replan.sh 1", "nexus transit log --card 1"]);
  const two = itemFor(doc, 2);
  assert.equal(two.kind, "manual");
  assert.equal(two.why, '"Host" runs nothing and moves on by hand');
  assert.deepEqual(two.commands, ["nexus transit deliverables 2 --kind handover", "nexus transit mv 2 Done"]);

  const text = await run(dir, ["needs"]);
  assert.equal(text.code, 0, text.err);
  const cardOne = text.out.split(/\n(?=card )/).find((block) => block.startsWith("card 1 "))!;
  assert.doesNotMatch(cardOne, /nexus transit event|nexus transit mv 1/);
  const unknown = "a command of the preset; nexus cannot say what it keeps or drops";
  assert.ok(cardOne.includes(`\n    $ bash .nexus/transit/replan.sh 1\n      ${unknown}\n    $ nexus transit log --card 1\n      ${unknown}`), cardOne);
});

test("S3: status opens with the same list, status --json's needsYou and the board tool's needs verb equal needs --json, and the waiting detail lists the stage's command", async () => {
  const { dir } = await fixtureBoard();
  const json = await runJson(dir, ["needs", "--json"]);
  const status = (await runJson(dir, ["status", "--json"])) as { needsYou: unknown; waitingOnPerson: { cards: { card: { number: number }; detail: string }[] } };
  assert.deepEqual(status.needsYou, json);
  const two = status.waitingOnPerson.cards.find((w) => w.card.number === 2);
  assert.equal(two?.detail, '"Host" runs nothing and moves on by hand: nexus transit deliverables 2 --kind handover; or nexus transit mv 2 Done');
  const text = await run(dir, ["needs"]);
  const statusText = await run(dir, ["status"]);
  assert.equal(statusText.code, 0, statusText.err);
  assert.ok(statusText.out.startsWith(text.out), statusText.out);

  const s = await serve(dir);
  servers.push(s);
  const answer = await s.call({ board: dir, verbs: ["read"] }, { verb: "needs" });
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.deepEqual(answer.result, json);
});

test("S4: under plain.yaml the same board lists exactly today's commands and tail", async () => {
  const { dir, plain } = await fixtureBoard();
  const doc = (await runJson(dir, ["needs", "--json", "--preset", plain])) as { needs: NeedLike[] };
  const one = itemFor(doc, 1);
  assert.deepEqual(one.commands, ["nexus transit event merged --card 1", "nexus transit mv 1 Host"]);
  assert.ok(one.why.endsWith("Fix the check, or record the event by hand: nexus transit event merged --card 1"), one.why);
  assert.deepEqual(itemFor(doc, 2).commands, ["nexus transit mv 2 Done"]);
  const status = (await runJson(dir, ["status", "--json", "--preset", plain])) as { waitingOnPerson: { cards: { card: { number: number }; detail: string }[] } };
  assert.equal(status.waitingOnPerson.cards.find((w) => w.card.number === 2)?.detail, '"Host" runs nothing and moves on by hand: nexus transit mv 2 Done');
});

// ── a resolved stalled card ─────────────────────────────────────────────────

/** A board whose card 1 stalled in "Work" (it runs a script) and was resolved by `nexus transit resolve 1`; returns that command's run. */
async function resolvedStalledBoard(unblock: Record<string, unknown> | undefined): Promise<{ dir: string; resolve: { code: number; out: string; err: string } }> {
  const project = makeRunProject({
    stages: [
      { name: "Work", roster: null, script: { apply: "exit 1" }, ...(unblock === undefined ? {} : { unblock }) },
      { name: "Done", roster: null, script: true },
    ],
  });
  dirs.push(project.dir);
  const board: BoardService = await openBoard({ projectDir: project.dir });
  try {
    const [one] = await seedCards(board, [{ title: "Stuck", stage: "Work" }]);
    await board.write((tx) => {
      tx.setCardStatus(one.cardId, "stalled");
      tx.appendEvent({ cardId: one.cardId, kind: "error", payload: { stage: "Work" }, needsHuman: true, reason: "apply script exited 1" });
    });
  } finally {
    await board.close();
  }
  return { dir: project.dir, resolve: await run(project.dir, ["resolve", "1"]) };
}

test("a resolved stalled card's moves follow the stage's unblock in resolve, status --json and show --json, as the needs list does", async () => {
  const { dir, resolve } = await resolvedStalledBoard({ commands: ["bash replan.sh {{ card.number }}"], hide: ["mv", "retry"] });
  const want = ["bash replan.sh 1", "nexus transit park 1"];
  assert.deepEqual(resolve, {
    code: 0,
    out: "card 1 resolved; it stays stalled in Work; nothing runs it until a person moves it on: bash replan.sh 1 or nexus transit park 1\n",
    err: "",
  });
  const status = (await runJson(dir, ["status", "--json"])) as { resolved: { moves: string[]; hint: string }[] };
  assert.deepEqual(status.resolved[0].moves, want);
  assert.equal(status.resolved[0].hint, "nothing runs it until a person moves it on: bash replan.sh 1 or nexus transit park 1");
  const shown = (await runJson(dir, ["show", "1", "--json"])) as { resolved: { moves: string[]; hint: string } };
  assert.deepEqual(shown.resolved.moves, want);
  assert.equal(shown.resolved.hint, status.resolved[0].hint);
  const needs = (await runJson(dir, ["needs", "--json"])) as { needs: NeedLike[] };
  assert.deepEqual(itemFor(needs, 1).commands, want);
  const text = await run(dir, ["show", "1"]);
  // show's ways are the needs list's commands; park's effect line names retry as what ends the park, so the
  // retry/mv check reads the commands, not their effect lines.
  const ways = (shown as unknown as { ways: { command: string; effect: string }[] }).ways;
  assert.deepEqual(ways.map((w) => w.command), want);
  assert.deepEqual(ways.map((w) => w.effect), [
    "a command of the preset; nexus cannot say what it keeps or drops",
    "drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry 1",
  ]);
  const commandsOnly = (out: string) => out.split("\n").filter((l) => !l.startsWith("      ")).join("\n");
  const needsYou = (status as unknown as { needsYou: { needs: { effects: unknown[] }[] } }).needsYou;
  assert.deepEqual(needsYou.needs[0].effects, ways.map((w) => w.effect));
  const statusCommands = { ...status, needsYou: { ...needsYou, needs: needsYou.needs.map(({ effects: _effects, ...rest }) => rest) } };
  for (const out of [resolve.out, commandsOnly(text.out), JSON.stringify(statusCommands), JSON.stringify({ ...shown, ways: ways.map((w) => w.command) })]) {
    assert.doesNotMatch(out, /nexus transit retry|nexus transit mv/);
  }
});

test("with no unblock a resolved stalled card keeps today's four moves, and resolve's line keeps mv <stage>", async () => {
  const { dir, resolve } = await resolvedStalledBoard(undefined);
  const want = ["nexus transit retry 1", "nexus transit mv 1 Done", "nexus transit park 1"];
  assert.deepEqual(resolve, {
    code: 0,
    out:
      "card 1 resolved; it stays stalled in Work; nothing runs it until a person moves it on: " +
      "nexus transit retry 1, nexus transit mv 1 <stage> or nexus transit park 1\n",
    err: "",
  });
  const status = (await runJson(dir, ["status", "--json"])) as { resolved: { moves: string[] }[] };
  assert.deepEqual(status.resolved[0].moves, want);
  const shown = (await runJson(dir, ["show", "1", "--json"])) as { resolved: { moves: string[] } };
  assert.deepEqual(shown.resolved.moves, want);
});
