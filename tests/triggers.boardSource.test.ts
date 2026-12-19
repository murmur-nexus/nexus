// 2afa6e32: a board source reads a real Transit board every --every and fires once:
// `--card <n> --reaches <stage>` when the card is in the stage or entered it since the
// start, `--on-event <name> [--card <n>]` when such a domain event is recorded after the
// start. A move while it waits is one changed entry and one dim line; an unchanged
// reading adds nothing to the transcript.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { openBoard } from "../src/transit/board/index.js";
import { decodeTriggerFile, encodeTriggerFile } from "../src/triggers/file.js";
import { cli } from "./support/intervene.js";
import { makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";
import { FakeClock, folderWindow, readTrigger, stripAnsi, until } from "./support/triggers.js";

const STAGES: StageSpec[] = [{ name: "Build" }, { name: "Review" }, { name: "Done", roster: null }];

/** A project with cards seeded at Build; the clock is the wall clock now, so the board's times and the trigger's agree. */
async function project(titles: string[] = ["Ship it"]) {
  const p = makeRunProject({ stages: STAGES });
  const board = await openBoard({ projectDir: p.dir });
  await seedCards(board, titles.map((title) => ({ title, stage: "Build" })));
  await board.close();
  return p.dir;
}

async function mv(dir: string, card: string, stage: string): Promise<void> {
  const run = await cli(dir, ["mv", card, stage, "--project", dir]);
  assert.equal(run.code, 0, run.err);
}

async function event(dir: string, name: string, card: string): Promise<void> {
  const run = await cli(dir, ["event", name, "--card", card, "--project", dir]);
  assert.equal(run.code, 0, run.err);
}

function windowOn(dir: string) {
  // Created after anything the test records "before the trigger started".
  return folderWindow(dir, { clock: new FakeClock(Date.now() + 5) });
}

/** One reading: the clock moves to the next one, and the test waits for it to land. */
async function reading(w: ReturnType<typeof windowOn>, everyMs = 5_000): Promise<void> {
  const before = w.set.get("t1")!.checks;
  await w.clock.advance(everyMs);
  await until(`reading ${before + 1}`, () => w.set.get("t1")!.checks > before || w.set.get("t1")!.state !== "waiting");
}

function plain(calls: ReturnType<typeof windowOn>["calls"]): string[] {
  return calls.map((c) => (c.lines ? c.lines.map((l) => stripAnsi(l).trim()).join(" ") : [c.text, c.title, c.detail].filter(Boolean).join("\n")));
}

describe("S2: --card 1 --reaches Review fires once", () => {
  test("no fire in Build; a move to Review fires on the next reading, and nothing after", async () => {
    const dir = await project();
    const w = windowOn(dir);
    const added = await w.console.run({ text: "add --card 1 --reaches Review --every 5s" }, "person");
    assert.equal(added.exit, 0, added.err.join("\n"));
    assert.match(added.out[0], /^added trigger t1 · card 1 reaches Review · checks the board every 5s · ends [^·]+$/);
    await until("the first reading", () => w.set.get("t1")!.checks === 1);
    assert.equal(w.set.get("t1")!.lastOutput, "card 1 is in Build");
    assert.equal(w.set.get("t1")!.lastExit, null);
    await reading(w);
    assert.equal(w.set.get("t1")!.state, "waiting");

    await mv(dir, "1", "Review");
    await reading(w);
    const fired = readTrigger(dir, "t1").record;
    assert.equal(fired.state, "fired");
    assert.equal(fired.fires, 1);
    const text = plain(w.calls);
    assert.ok(text.some((t) => t.includes("● trigger fired · t1 card 1 reaches Review") && t.includes("card 1 · Ship it reached Review (check 3)")), text.join("\n"));

    await mv(dir, "1", "Done");
    await w.clock.advance(60_000);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(readTrigger(dir, "t1").record.history.filter((h) => h.event === "fired").length, 1);
    w.stop();
  });

  test("a pass Build → Review → Done between readings fires once", async () => {
    const dir = await project();
    const w = windowOn(dir);
    assert.equal((await w.console.run({ text: "add --card 1 --reaches Review --every 5s" }, "person")).exit, 0);
    await until("the first reading", () => w.set.get("t1")!.checks === 1);
    await mv(dir, "1", "Review");
    await mv(dir, "1", "Done");
    await reading(w);
    const record = readTrigger(dir, "t1").record;
    assert.equal(record.state, "fired");
    assert.equal(record.history.filter((h) => h.event === "fired").length, 1);
    assert.equal(record.lastOutput, "card 1 is in Done");
    w.stop();
  });

  test("a skip Build → Done fires nothing: one changed entry, one dim line; an unchanged reading adds no line", async () => {
    const dir = await project();
    const w = windowOn(dir);
    assert.equal((await w.console.run({ text: "add --card 1 --reaches Review --every 5s" }, "person")).exit, 0);
    await until("the first reading", () => w.set.get("t1")!.checks === 1);
    const quiet = w.calls.length;
    await reading(w);
    assert.equal(w.calls.length, quiet, "an unchanged reading adds nothing to the transcript");
    await mv(dir, "1", "Done");
    await reading(w);
    await reading(w);
    const record = readTrigger(dir, "t1").record;
    assert.equal(record.state, "waiting");
    const changed = record.history.filter((h) => h.event === "changed");
    assert.deepEqual(changed.map((h) => h.detail), ["card 1 moved from Build to Done"]);
    const lines = w.calls.filter((c) => c.kind === "system" && c.text?.includes("is now in"));
    assert.deepEqual(lines.map((c) => c.text), ["t1 card 1 reaches Review: card 1 is now in Done (was in Build)"]);
    w.stop();
  });
});

describe("S3: --on-event pr-merged fires on a later matching event only", () => {
  test("an earlier one, another card's and another name do not fire it; a new one on card 1 does, once; the cursor advances and survives the file", async () => {
    const dir = await project(["Ship it", "Other"]);
    await event(dir, "pr-merged", "1");
    await new Promise((r) => setTimeout(r, 10));
    const w = windowOn(dir);
    const added = await w.console.run({ text: "add --on-event pr-merged --card 1 --every 5s" }, "person");
    assert.equal(added.exit, 0, added.err.join("\n"));
    assert.match(added.out[0], /^added trigger t1 · "pr-merged" on card 1 · checks the board every 5s/);
    await until("the first reading", () => w.set.get("t1")!.checks === 1);
    assert.equal(w.set.get("t1")!.state, "waiting", "the earlier event does not fire it");
    const firstCursor = w.set.get("t1")!.boardCursor;
    assert.match(firstCursor ?? "", /^evt_/);

    await event(dir, "pr-merged", "2");
    await event(dir, "pr-closed", "1");
    await reading(w);
    const record = readTrigger(dir, "t1").record;
    assert.equal(record.state, "waiting");
    assert.equal(record.lastOutput, `no "pr-merged" on card 1 yet`);
    assert.ok(record.boardCursor !== null && record.boardCursor > firstCursor!, "the cursor advances");
    const back = decodeTriggerFile(encodeTriggerFile(record), "t1.toml");
    assert.ok(!("unreadable" in back));
    assert.equal(back.record.boardCursor, record.boardCursor);

    await event(dir, "pr-merged", "1");
    await reading(w);
    const fired = readTrigger(dir, "t1").record;
    assert.equal(fired.state, "fired");
    assert.equal(fired.history.filter((h) => h.event === "fired").length, 1);
    assert.match(fired.history.find((h) => h.event === "fired")!.detail ?? "", /^"pr-merged" was recorded on card 1 \(evt_[0-9a-f]+\) by .+ via nexus transit event$/);
    w.stop();
  });

  test("with no --card, pr-merged on card 2 fires it, and the block names card 2", async () => {
    const dir = await project(["Ship it", "Other"]);
    const w = windowOn(dir);
    const added = await w.console.run({ text: "add --on-event pr-merged --every 5s" }, "person");
    assert.equal(added.exit, 0, added.err.join("\n"));
    assert.match(added.out[0], /^added trigger t1 · "pr-merged" on any card · /);
    await until("the first reading", () => w.set.get("t1")!.checks === 1);
    await event(dir, "pr-merged", "2");
    await reading(w);
    assert.equal(readTrigger(dir, "t1").record.state, "fired");
    const text = plain(w.calls);
    assert.ok(text.some((t) => t.includes(`"pr-merged" was recorded on card 2 (evt_`)), text.join("\n"));
    w.stop();
  });
});
