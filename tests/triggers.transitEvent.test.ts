// 2afa6e32: a trigger's transit-event action records a domain event on a Transit board
// exactly as `nexus transit event` does by hand, so the next tick confirms a waiting
// card, a listed needs_human name raises a person through every sink the board already
// has, a capsule's request records nothing before a person approves it, a failed record
// says how to record it by hand and is not retried, and a runner that lost its lease
// records nothing.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { openBoard, type BoardService, type CardStatus } from "../src/transit/board/index.js";
import { createNotifier, type NotifyRun } from "../src/transit/notify.js";
import type { Preset } from "../src/transit/preset/index.js";
import { createTickEngine, type TickEngine, type TickEntry } from "../src/transit/run/index.js";
import { subscriptionEventsOf } from "../src/transit/subscriptions/classify.js";
import { currentUser, realBoardDeps, type TriggerBoardDeps } from "../src/triggers/board.js";
import { runTriggerCli } from "../src/triggers/cli.js";
import type { TriggerRecord } from "../src/triggers/record.js";
import { eventActor } from "../src/triggers/words.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type StageSpec } from "./support/transitRun.js";
import { FakeClock, folderSet, folderWindow, readTrigger, surfaceText, testRunner, triggerFile, until } from "./support/triggers.js";

const WAITING: StageSpec[] = [
  { name: "Build" },
  { name: "Test", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmationTimeout: "7d" },
  { name: "Done", roster: null },
];

interface Setup {
  dir: string;
  presetFile: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: TickEngine;
  cardId: string;
}

async function setup(spec: RunProjectSpec, card: { title: string; stage: string }, extraYaml = ""): Promise<Setup> {
  const project = makeRunProject(spec);
  if (extraYaml) fs.appendFileSync(project.presetFile, extraYaml);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const [seeded] = await seedCards(board, [card]);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  return { dir: project.dir, presetFile: project.presetFile, board, preset, launcher, engine, cardId: seeded.cardId };
}

/** The waiting preset, card 1 seeded at Test and run until it is Test/awaiting (as tests/transitEvent.test.ts). */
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

function confirmed(entries: TickEntry[]): TickEntry[] {
  return entries.filter((e) => e.kind === "confirmed");
}

async function domainEvents(board: BoardService) {
  return (await board.listEvents({ kinds: ["domain"] })) as Awaited<ReturnType<BoardService["listEvents"]>>;
}

function events(record: TriggerRecord): string[] {
  return record.history.map((h) => h.event);
}

const ACTOR = eventActor(currentUser(), "t1");

/** A window that fires `--until true` at once (its scripted check exits 0) and waits for the fire to land. */
async function fireOnce(dir: string, text: string, board?: TriggerBoardDeps) {
  const w = folderWindow(dir, { clock: new FakeClock(Date.now()), script: () => ({ exit: 0 }), ...(board ? { board } : {}) });
  const answer = await w.console.run({ text }, "person");
  assert.equal(answer.exit, 0, answer.err.join("\n"));
  await until("the fire", () => w.set.get("t1")?.state === "fired");
  return { w, answer, record: readTrigger(dir, "t1").record, text: flat(w.calls) };
}

/** The transcript's text as one line per call, wrapped rows joined and indentation dropped. */
function flat(calls: Parameters<typeof surfaceText>[0]): string[] {
  return calls.map((c) => (c.lines ? c.lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim()).join(" ") : [c.text, c.title, c.detail].filter(Boolean).join("\n")));
}

/** Whether some call's text holds `part`. */
function holds(text: string[], part: string): boolean {
  return text.some((t) => t.includes(part));
}

describe("S1: a trigger confirms an awaiting card on the next tick; a different event does not", () => {
  test("--transit-event pr-merged: recorded as the person via the trigger, then the tick moves card 1 to Done", async () => {
    const s = await awaitingCard();
    try {
      const { w, answer, record, text } = await fireOnce(s.dir, "add --until true --transit-event pr-merged --card 1");
      assert.deepEqual(answer.out.slice(1, 2), ["it can confirm card 1's wait in Test and move it on to Done"]);
      const recorded = await domainEvents(s.board);
      assert.equal(recorded.length, 1);
      const [event] = recorded;
      assert.equal(event.name, "pr-merged");
      assert.equal(event.cardId, s.cardId);
      assert.equal(event.actor, ACTOR);
      const payload = event.payload as { note: string; actor: string };
      assert.equal(payload.actor, ACTOR);
      assert.ok(payload.note.startsWith("trigger t1 · "), payload.note);
      await assertAt(s, "Test", "awaiting");
      assert.deepEqual(events(record).slice(-2), ["fired", "event-recorded"]);
      assert.equal(record.history.at(-1)!.detail, `${event.eventId} on card 1`);
      assert.ok(text.some((l) => l.includes(`recorded "pr-merged" on card 1 (${event.eventId})`)), text.join("\n"));
      assert.ok(text.some((l) => l.includes("the next tick confirms it and moves it on to Done")), text.join("\n"));

      const tick = confirmed((await s.engine.tick()).entries);
      assert.equal(tick.length, 1);
      await assertAt(s, "Done", "idle");
      w.stop();
    } finally {
      await s.board.close();
    }
  });

  test("control: --transit-event pr-closed is recorded, nothing waits on it, and the tick leaves the card awaiting", async () => {
    const s = await awaitingCard();
    try {
      const { w, record, text } = await fireOnce(s.dir, "add --until true --transit-event pr-closed --card 1");
      assert.deepEqual(events(record).slice(-2), ["fired", "event-recorded"]);
      assert.equal((await domainEvents(s.board))[0].name, "pr-closed");
      assert.ok(text.some((l) => l.includes(`nothing was waiting on it: card 1 waits in Test for "pr-merged", not "pr-closed"`)), text.join("\n"));
      assert.deepEqual(confirmed((await s.engine.tick()).entries), []);
      await assertAt(s, "Test", "awaiting");
      w.stop();
    } finally {
      await s.board.close();
    }
  });
});

describe("S4: a listed needs_human event raises a person from a trigger as it does by hand", () => {
  const NOTIFY = `notify:\n  command: "true"\n  on: [needs_human]\n`;
  const SPEC: RunProjectSpec = { stages: [{ name: "Build" }, { name: "Check" }], domainEvents: { needsHuman: ["deploy-failed"] } };

  async function sinks(s: Setup) {
    const calls: NodeJS.ProcessEnv[] = [];
    const run: NotifyRun = async (req) => {
      calls.push(req.env);
      return { ok: true, exitCode: 0, signal: null, timedOut: false, firstError: null };
    };
    const preset = await loadTestPreset(s.presetFile);
    await createNotifier({ board: s.board, projectDir: s.dir, preset, run }).pass();
    const [event] = await domainEvents(s.board);
    const card = await s.board.getCard(s.cardId);
    const kinds = subscriptionEventsOf(event, { preset, board: s.dir, card: { cardId: card.cardId, number: card.number, title: card.title, stage: card.stage } }).map((e) => e.kind);
    const items = await s.board.needsHuman();
    return { event, calls, kinds, items };
  }

  test("the raise, the notify command and the subscription kind match a by-hand event on a twin project", async () => {
    const s = await setup(SPEC, { title: "Deploy", stage: "Build" }, NOTIFY);
    const twin = await setup(SPEC, { title: "Deploy", stage: "Build" }, NOTIFY);
    try {
      const { w, text } = await fireOnce(s.dir, "add --until true --transit-event deploy-failed --card 1");
      const mine = await sinks(s);
      assert.equal(mine.items.length, 1);
      const reason = mine.items[0].reason ?? "";
      assert.ok(
        reason.startsWith(`domain event "deploy-failed" arrived, and the preset lists it under domain_events.needs_human\nnote: trigger t1 · `),
        reason,
      );
      assert.ok(text.some((l) => l.includes(`card 1 needs a person: the preset lists "deploy-failed" under domain_events.needs_human`)), text.join("\n"));
      assert.equal(mine.calls.length, 1);
      assert.equal(mine.calls[0].state, "needs_human");
      assert.ok(mine.kinds.includes("needs_human"), mine.kinds.join(","));

      const note = (mine.event.payload as { note: string }).note;
      const byHand = await cli(twin.dir, ["event", "deploy-failed", "--card", "1", "--note", note, "--project", twin.dir]);
      assert.equal(byHand.code, 0, byHand.err);
      const theirs = await sinks(twin);
      assert.equal(theirs.items[0].reason, reason);
      assert.deepEqual(theirs.calls.map((c) => c.state), mine.calls.map((c) => c.state));
      assert.deepEqual(theirs.kinds, mine.kinds);
      assert.equal((theirs.event.payload as { note: string }).note, note);
      assert.notEqual(theirs.event.actor, mine.event.actor, "only the actor differs");
      w.stop();
    } finally {
      await s.board.close();
      await twin.board.close();
    }
  });
});

describe("S5: a capsule's transit-event trigger does not run before approval", () => {
  test("the shell's request waits; a window shows what it records and runs nothing; approval records it and a tick moves the card", async () => {
    const s = await awaitingCard();
    try {
      let out = "";
      let err = "";
      const io = { cwd: s.dir, stdout: { write: (t: string) => (out += t) }, stderr: { write: (t: string) => (err += t) }, interactive: false };
      assert.equal(await runTriggerCli(["add", "--until", "true", "--transit-event", "pr-merged", "--card", "1", "-w", s.dir], io), 0, err);
      assert.equal(
        out,
        `trigger t1 awaits approval: a person types /trigger approve t1 in a nexus window open on ${s.dir}\nit can confirm card 1's wait in Test and move it on to Done\n`,
      );
      const request = readTrigger(s.dir, "t1").record;
      assert.equal(request.state, "awaiting-approval");
      assert.equal(request.action.kind, "transit-event");
      if (request.action.kind !== "transit-event") return;
      assert.equal(request.action.card.number, 1);
      assert.deepEqual(request.action.confirms, { stage: "Test", to: "Done" });

      const recorder: { calls: number } = { calls: 0 };
      const real = realBoardDeps();
      const board: TriggerBoardDeps = { ...real, record: async (a, c) => (recorder.calls++, real.record(a, c)) };
      const clock = new FakeClock(Date.now());
      const w = folderWindow(s.dir, { clock, script: () => ({ exit: 0 }), board });
      await clock.advance(60_000);
      assert.equal(w.checks.calls.length, 0, "no check before approval");
      assert.equal(recorder.calls, 0, "no event before approval");
      assert.equal((await domainEvents(s.board)).length, 0);
      const block = w.calls.find((c) => c.kind === "warning" && c.title?.includes("asks to record an event on a Transit board"));
      assert.ok(block, JSON.stringify(w.calls));
      const detail = block!.detail ?? "";
      assert.ok(detail.includes(`records "pr-merged" on card 1`), detail);
      assert.ok(detail.includes(`nexus transit event pr-merged --card 1 --project ${s.dir}`), detail);
      assert.ok(detail.includes("That can confirm card 1's wait in Test and move it on to Done."), detail);

      const approved = await w.console.run({ text: "approve t1" }, "person");
      assert.equal(approved.exit, 0, approved.err.join("\n"));
      await until("the fire", () => w.set.get("t1")?.state === "fired");
      assert.equal(recorder.calls, 1);
      assert.deepEqual(events(readTrigger(s.dir, "t1").record).slice(-2), ["fired", "event-recorded"]);
      assert.equal(confirmed((await s.engine.tick()).entries).length, 1);
      await assertAt(s, "Done", "idle");
      w.stop();
    } finally {
      await s.board.close();
    }
  });

  test("seal: a sealed waiting file whose card number was changed to 2 is never claimed and records nothing", async () => {
    const s = await awaitingCard();
    try {
      // A person's trigger, left sealed and waiting by a window that closed before its check finished.
      const clock = new FakeClock(Date.now());
      const a = folderWindow(s.dir, { clock, script: () => ({ exit: 1, takesMs: Infinity }) });
      assert.equal((await a.console.run({ text: "add --every 5s --until true --transit-event pr-merged --card 1" }, "person")).exit, 0);
      a.stop();
      const file = triggerFile(s.dir, "t1");
      const text = fs.readFileSync(file, "utf8");
      assert.ok(/\[action\.card\][^[]*number = 1\n/.test(text), text);
      fs.writeFileSync(file, text.replace(/(\[action\.card\][^[]*number = )1\n/, "$12\n"));
      assert.equal(readTrigger(s.dir, "t1").record.action.kind === "transit-event" && (readTrigger(s.dir, "t1").record.action as { card: { number: number } }).card.number, 2);

      let recorded = 0;
      const board: TriggerBoardDeps = { ...realBoardDeps(), record: async () => (recorded++, { ok: false, message: "never" }) };
      const b = folderWindow(s.dir, { clock, script: () => ({ exit: 0 }), board });
      await clock.advance(60_000);
      assert.equal(b.checks.calls.length, 0);
      assert.equal(recorded, 0);
      assert.equal(readTrigger(s.dir, "t1").record.state, "waiting");
      assert.ok(!readTrigger(s.dir, "t1").record.history.some((h) => h.event === "claimed" && h.by === b.runner.id));
      assert.equal((await domainEvents(s.board)).length, 0);
      b.stop();
    } finally {
      await s.board.close();
    }
  });
});

describe("S7: a failed record ends the trigger fired, says so, and is not retried", () => {
  test("the recorder refuses: fired, event-not-recorded, the message and the by-hand command; one call", async () => {
    const s = await awaitingCard();
    try {
      let calls = 0;
      const board: TriggerBoardDeps = { ...realBoardDeps(), record: async () => (calls++, { ok: false, message: "the board said no" }) };
      const { w, record, text } = await fireOnce(s.dir, "add --until true --transit-event pr-merged --card 1", board);
      assert.equal(record.state, "fired");
      assert.deepEqual(events(record).slice(-2), ["fired", "event-not-recorded"]);
      assert.equal(record.history.at(-1)!.detail, "the board said no");
      assert.ok(holds(text, "nothing was recorded: the board said no"), text.join("\n"));
      assert.ok(holds(text, `record it by hand: nexus transit event pr-merged --card 1 --project ${s.dir}`), text.join("\n"));
      await w.clock.advance(120_000);
      assert.equal(calls, 1, "no retry");
      assert.equal((await domainEvents(s.board)).length, 0);
      w.stop();
    } finally {
      await s.board.close();
    }
  });

  test("an unreadable board: the event command's refusal is the message", async () => {
    const s = await awaitingCard();
    try {
      const w = folderWindow(s.dir, { clock: new FakeClock(Date.now()), script: () => ({ exit: 1, takesMs: Infinity }) });
      assert.equal((await w.console.run({ text: "add --every 5s --until true --transit-event pr-merged --card 1" }, "person")).exit, 0);
      w.stop();
      await s.board.close();
      // The board goes away after the add.
      fs.rmSync(`${s.dir}/.nexus/transit`, { recursive: true, force: true });
      const v = folderWindow(s.dir, { clock: new FakeClock(Date.now()), script: () => ({ exit: 0 }) });
      await until("the fire", () => v.set.get("t1")?.state === "fired");
      const record = readTrigger(s.dir, "t1").record;
      assert.deepEqual(events(record).slice(-2), ["fired", "event-not-recorded"]);
      assert.match(record.history.at(-1)!.detail ?? "", /no board in /);
      assert.ok(holds(flat(v.calls), "nothing was recorded: no board in "), flat(v.calls).join("\n"));
      v.stop();
    } finally {
      await s.board.close().catch(() => {});
    }
  });
});

describe("S8: a runner that lost its lease records nothing", () => {
  test("A's check is held open while B takes over; A's exit 0 records nothing; B records once and fires", async () => {
    const s = await awaitingCard();
    try {
      const clock = new FakeClock(Date.now());
      const real = realBoardDeps();
      const counted = (counter: { n: number }): TriggerBoardDeps => ({ ...real, record: async (a, c) => (counter.n++, real.record(a, c)) });
      const fromA = { n: 0 };
      const fromB = { n: 0 };
      const lease = { ttlMs: 30_000, heartbeatMs: 10_000, scanMs: 1_000 };
      // A is never started: it never scans or heartbeats, so its lease lapses while its check runs.
      const a = folderSet(s.dir, { clock, script: () => ({ exit: 0, takesMs: 60_000 }), lease, board: counted(fromA), runner: testRunner() });
      const added = a.set.add(
        {
          label: "merged",
          command: "true",
          cwd: s.dir,
          everyMs: 5_000,
          forMs: 600_000,
          event: { kind: "transit-event", project: s.dir, name: "pr-merged", card: { cardId: s.cardId, number: 1, title: "Ship it" }, confirms: { stage: "Test", to: "Done" }, raises: false },
        },
        "person",
      );
      assert.ok(!("refused" in added));
      assert.equal(a.checks.calls.length, 1);
      const b = folderSet(s.dir, { clock, script: () => ({ exit: 0 }), lease, board: counted(fromB), runner: testRunner() });
      b.set.start();
      await clock.advance(31_000);
      await until("B's fire", () => b.set.get("t1")?.state === "fired");
      assert.equal(fromB.n, 1);
      await clock.advance(30_000); // A's check exits 0 at 60 s
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(fromA.n, 0, "A records nothing");
      const record = readTrigger(s.dir, "t1").record;
      const fires = record.history.filter((h) => h.event === "fired");
      assert.equal(fires.length, 1);
      assert.equal(fires[0].by, b.runner.id);
      assert.equal((await domainEvents(s.board)).length, 1);
      a.set.stop();
      b.set.stop();
    } finally {
      await s.board.close();
    }
  });
});

describe("S12: an event nothing in the preset names", () => {
  test("zzz-unnamed: the add says so, confirms is null and raises false; the payload is exactly { note, actor }", async () => {
    const s = await awaitingCard();
    try {
      const { w, answer, record, text } = await fireOnce(s.dir, "add --until true --transit-event zzz-unnamed --card 1");
      assert.equal(
        answer.out[1],
        `nothing in the preset ${s.presetFile} names "zzz-unnamed": no stage's confirmed_by and no domain_events.needs_human entry`,
      );
      assert.equal(record.action.kind, "transit-event");
      if (record.action.kind !== "transit-event") return;
      assert.equal(record.action.confirms, null);
      assert.equal(record.action.raises, false);
      const [event] = await domainEvents(s.board);
      assert.deepEqual(Object.keys(event.payload as object).sort(), ["actor", "note"]);
      assert.deepEqual(event.payload, { note: (event.payload as { note: string }).note, actor: ACTOR });
      assert.ok(holds(text, "nothing was waiting on it: card 1 waits in Test"), text.join("\n"));
      w.stop();
    } finally {
      await s.board.close();
    }
  });
});

