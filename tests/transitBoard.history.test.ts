// The board's history (27e5641c): a doltlite commit per tick and per command
// write, with a message naming the action, the actor and the cards.
import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";

import {
  ChangeJournal,
  commitAuthor,
  formatCommitMessage,
  openBoard,
  type BoardHistory,
  type BoardService,
} from "../src/transit/board/index.js";
import { driverActor, interventionActor } from "../src/transit/actor.js";
import { createTickEngine, runOnce, type TickReport } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { doltLog, holdContentWriteLock, makeProject, rawCount } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

/** After every commit the working set is clean, and nothing is kept out of commits. */
function assertClean(contentFile: string): void {
  assert.equal(rawCount(contentFile, "SELECT count(*) FROM dolt_status"), 0, "dolt_status is not empty after a commit");
  assert.equal(rawCount(contentFile, "SELECT count(*) FROM dolt_ignore"), 0, "dolt_ignore has rows");
}

function messages(contentFile: string): string[] {
  return doltLog(contentFile).map((c) => c.message);
}

const DEFERRED = (actor = "daemon dmn_test"): BoardHistory => ({ mode: "deferred", action: "tick", actor });

test("formatCommitMessage: headline words in order, de-duplicated, with the last transition on a moving word", () => {
  const journal = new ChangeJournal();
  const three = { cardId: "crd_3", number: 3 };
  journal.event(three, "card-claimed");
  journal.event(three, "card-reported");
  journal.event(three, "card-advanced");
  journal.event(three, "card-advanced");
  journal.transition(three, { fromStage: "Design", fromTrack: null, toStage: "Work", toTrack: "api" });
  journal.event({ cardId: "crd_5", number: 5 }, "card-stalled");
  assert.equal(
    formatCommitMessage({ action: "tick", actor: "daemon dmn_1", journal, sweptPending: false }),
    "tick (daemon dmn_1): card 3 claimed, advanced Design→Work.api; card 5 stalled",
  );
});

test("formatCommitMessage: an effect's words follow the move its run made, though its event came first (e7ecae34)", () => {
  const journal = new ChangeJournal();
  const at = (n: number) => ({ cardId: `crd_${n}`, number: n });
  for (const [n, kind] of [
    [1, "effect-met"],
    [2, "effect-missed"],
    [3, "effect-not-measurable"],
  ] as const) {
    journal.event(at(n), "script-done");
    journal.event(at(n), "card-reported");
    journal.event(at(n), kind);
    journal.event(at(n), "card-advanced");
    journal.transition(at(n), { fromStage: "Observe", fromTrack: null, toStage: "Done", toTrack: null });
  }
  // A held card: the effect follows the held word, and no move is named.
  journal.event(at(4), "card-reported");
  journal.event(at(4), "effect-missed");
  journal.event(at(4), "card-held");
  // Alone, an effect event still names the card's part.
  journal.event(at(5), "effect-met");
  assert.equal(
    formatCommitMessage({ action: "tick", actor: "daemon dmn_1", journal, sweptPending: false }),
    "tick (daemon dmn_1): card 1 advanced Observe→Done, effect met; card 2 advanced Observe→Done, effect missed; " +
      "card 3 advanced Observe→Done, effect not measurable; card 4 held, effect missed; card 5 effect met",
  );
});

test("formatCommitMessage: no headline kind gives the first event's kind, no events gives changed, a cardless event its name", () => {
  const journal = new ChangeJournal();
  journal.event({ cardId: "crd_1", number: 1 }, "card-reported");
  journal.event({ cardId: "crd_1", number: 1 }, "workspace-kept");
  journal.touch("crd_2", 2);
  journal.event(null, "domain", "pr-merged");
  journal.event(null, "error");
  journal.event({ cardId: "crd_4", number: 4 }, "needs-human-resolved");
  journal.event({ cardId: "crd_6", number: 6 }, "lease-expired");
  assert.equal(
    formatCommitMessage({ action: "event", actor: "a via nexus transit event", journal, sweptPending: false }),
    "event (a via nexus transit event): card 1 reported; card 2 changed; card 4 resolved; card 6 expired; event pr-merged; error",
  );
});

test("formatCommitMessage: nothing recorded says board changed; the trailer follows a blank line", () => {
  const empty = new ChangeJournal();
  assert.equal(formatCommitMessage({ action: "write", actor: "nexus transit", journal: empty, sweptPending: false }), "write (nexus transit): board changed");
  assert.equal(
    formatCommitMessage({ action: "write", actor: "nexus transit", journal: empty, sweptPending: true }),
    "write (nexus transit): board changed\n\nAlso carries board changes another writer made and had not committed yet (usually a tick in progress).",
  );
});

test("formatCommitMessage: at most 20 cards are named, then how many more", () => {
  const journal = new ChangeJournal();
  for (let n = 1; n <= 23; n++) journal.event({ cardId: `crd_${n}`, number: n }, "card-created");
  const message = formatCommitMessage({ action: "import", actor: "x", journal, sweptPending: false });
  const parts = message.slice("import (x): ".length).split("; ");
  assert.equal(parts.length, 21);
  assert.equal(parts[19], "card 20 created");
  assert.equal(parts[20], "and 3 more cards");
});

test("commitAuthor blanks angle brackets and line breaks in the actor", () => {
  assert.equal(commitAuthor("alice via nexus transit mv"), "alice via nexus transit mv <nexus-transit@localhost>");
  assert.equal(commitAuthor("ev<il>\r\nname"), "ev il   name <nexus-transit@localhost>");
  assert.equal(commitAuthor("<>"), "nexus transit <nexus-transit@localhost>");
});

test("S13: driverActor names the driver command, the daemon id and the process id", () => {
  const id = `dmn_ab${"0".repeat(30)}`;
  assert.equal(driverActor("daemon", id, 7), `daemon ${id} pid 7`);
  assert.equal(driverActor("tick", id, 4242), `tick ${id} pid 4242`);
  assert.equal(commitAuthor(driverActor("run", id, 1)), `run ${id} pid 1 <nexus-transit@localhost>`);
});

test("a deleted card's commit names it by the number on its tombstone", async () => {
  const board = await openBoard({ projectDir: makeProject("history"), history: { mode: "each-write", action: "delete", actor: "bob" } });
  try {
    const [, card] = await seedCards(board, [{ title: "a", stage: "Inbox" }, { title: "b", stage: "Inbox" }]);
    await board.write((tx) => tx.deleteCard(card.cardId, { actor: "bob" }));
    assert.equal(messages(board.paths.contentFile)[0], "delete (bob): card 2 deleted");
    assertClean(board.paths.contentFile);
  } finally {
    await board.close();
  }
});

test("S4: deferred writes commit nothing until commitPending, which makes one commit; a second returns null", async () => {
  const board = await openBoard({ projectDir: makeProject("history"), history: DEFERRED() });
  try {
    const file = board.paths.contentFile;
    const before = doltLog(file).length;
    const [card] = await seedCards(board, [{ title: "a", stage: "P" }]);
    await board.write((tx) => {
      tx.moveCard(card.cardId, { stage: "Q" });
      tx.recordTransition({ cardId: card.cardId, fromStage: "P", toStage: "Q", outcome: "advanced", actor: "dmn_test" });
      tx.appendEvent({ cardId: card.cardId, kind: "card-advanced" });
    });
    assert.equal(doltLog(file).length, before);
    assert.ok(rawCount(file, "SELECT count(*) FROM dolt_status") > 0);
    const commit = await board.commitPending();
    assert.ok(commit !== null);
    // The deferred journal gathers every write since the last commit, the seeding one included.
    assert.equal(commit.message, "tick (daemon dmn_test): card 1 created, advanced P→Q");
    assert.equal(commit.author, "daemon dmn_test <nexus-transit@localhost>");
    assert.equal(doltLog(file).length, before + 1);
    assert.equal(doltLog(file)[0].hash, commit.hash);
    assertClean(file);
    assert.equal(await board.commitPending(), null);
    assert.equal(doltLog(file).length, before + 1);
  } finally {
    await board.close();
  }
});

test("S5: in each-write history a write that throws, a write that changes nothing and a read make no commit", async () => {
  const board = await openBoard({ projectDir: makeProject("history") });
  try {
    const file = board.paths.contentFile;
    const [card] = await seedCards(board, [{ title: "a", stage: "Inbox" }]);
    const before = messages(file);
    assert.equal(before[0], "write (nexus transit): card 1 created");
    await assert.rejects(
      board.write((tx) => {
        tx.createCard({ title: "b", stage: "Inbox" });
        throw new Error("no");
      }),
      /no/,
    );
    await board.write((tx) => tx.getCard(card.cardId));
    await board.write((tx) => tx.setUnknownKeys(card.cardId, null));
    await board.listCards();
    assert.deepEqual(messages(file), before);
    assertClean(file);
  } finally {
    await board.close();
  }
});

test("S5: a write retried past another connection's write lock commits once", async () => {
  const board = await openBoard({ projectDir: makeProject("history"), busy: { busyTimeoutMs: 50, retryForMs: 10_000 } });
  try {
    const file = board.paths.contentFile;
    const before = doltLog(file).length;
    const lock = holdContentWriteLock(file);
    let retries = 0;
    const retried = await openBoard({
      projectDir: board.paths.projectDir,
      busy: { busyTimeoutMs: 50, retryForMs: 10_000 },
      onBusyRetry: () => void retries++,
      history: { mode: "each-write", action: "write", actor: "retrier" },
    });
    try {
      const pending = retried.write((tx) => tx.createCard({ title: "late", stage: "Inbox" }));
      await new Promise((r) => setTimeout(r, 400));
      lock.release();
      await pending;
    } finally {
      await retried.close();
    }
    assert.ok(retries > 0, "the write was never retried");
    const log = doltLog(file);
    assert.equal(log.length, before + 1);
    assert.equal(log[0].message, "write (retrier): card 1 created");
    assertClean(file);
  } finally {
    await board.close();
  }
});

test("S5: an each-write commit made while deferred writes are pending carries them, says so, and leaves the deferred side nothing", async () => {
  const project = makeProject("history");
  const ticker = await openBoard({ projectDir: project, history: DEFERRED() });
  const person = await openBoard({ projectDir: project, history: { mode: "each-write", action: "mv", actor: "alice via nexus transit mv" } });
  try {
    const file = ticker.paths.contentFile;
    const [a, b] = await seedCards(person, [{ title: "a", stage: "P" }, { title: "b", stage: "P" }]);
    await ticker.write((tx) => tx.setField(a.cardId, { name: "n", type: "text", value: "1" }));
    await person.write((tx) => {
      tx.moveCard(b.cardId, { stage: "Q" });
      tx.recordTransition({ cardId: b.cardId, fromStage: "P", toStage: "Q", outcome: "manual", actor: "alice" });
      tx.appendEvent({ cardId: b.cardId, kind: "card-moved" });
    });
    assert.equal(
      messages(file)[0],
      "mv (alice via nexus transit mv): card 2 moved P→Q\n\nAlso carries board changes another writer made and had not committed yet (usually a tick in progress).",
    );
    assertClean(file);
    assert.equal(await ticker.commitPending(), null);
    // The journal the sweep carried is gone: the ticker's next commit names only its next write.
    await ticker.write((tx) => tx.setField(b.cardId, { name: "n", type: "text", value: "2" }));
    assert.equal((await ticker.commitPending())?.message, "tick (daemon dmn_test): card 2 changed");
  } finally {
    await person.close();
    await ticker.close();
  }
});

test("S5: nexus transit mv adds one commit naming the command and the person; a refused mv adds none", async () => {
  const p = makeRunProject({ stages: [{ name: "Inbox", roster: null }, { name: "Next", roster: null }] });
  const board = await openBoard({ projectDir: p.dir });
  await seedCards(board, [{ title: "a", stage: "Inbox" }]);
  await board.close();
  const file = board.paths.contentFile;
  const before = doltLog(file).length;

  const moved = await cli(p.dir, ["mv", "1", "Next"]);
  assert.equal(moved.code, 0, moved.err);
  assert.match(moved.out, /card 1 moved from Inbox to Next/);
  const actor = interventionActor("mv");
  assert.equal(actor, `${os.userInfo().username} via nexus transit mv`);
  const log = doltLog(file);
  assert.equal(log.length, before + 1);
  assert.equal(log[0].message, `mv (${actor}): card 1 moved Inbox→Next`);
  assert.equal(log[0].committer, actor);
  assert.equal(log[0].email, "nexus-transit@localhost");
  assertClean(file);

  for (const argv of [["mv", "1", "Nowhere"], ["mv", "9", "Inbox"]]) {
    const refused = await cli(p.dir, argv);
    assert.equal(refused.code, 1, `${argv.join(" ")}: ${refused.out}`);
  }
  // A move to where the card already is changes nothing.
  const same = await cli(p.dir, ["mv", "1", "Next"]);
  assert.match(same.out + same.err, /card 1 is already in Next/);
  assert.equal(doltLog(file).length, before + 1);
  // A command that only reads commits nothing either.
  assert.equal((await cli(p.dir, ["ls"])).code, 0);
  assert.equal((await cli(p.dir, ["status"])).code, 0);
  assert.equal(doltLog(file).length, before + 1);
});

async function scriptProject(apply: string): Promise<{ board: BoardService; reports: TickReport[]; run: () => Promise<void> }> {
  const project = makeRunProject({ stages: [{ name: "Build", script: { apply } }, { name: "Done", roster: null }] });
  const seed = await openBoard({ projectDir: project.dir });
  await seedCards(seed, [{ title: "Script card", stage: "Build" }]);
  await seed.close();
  const board = await openBoard({ projectDir: project.dir, history: DEFERRED(`daemon ${dmn(1)}`) });
  const preset = await loadTestPreset(project.presetFile);
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: dmn(1),
    preflight: PASSING_PREFLIGHT,
  });
  const reports: TickReport[] = [];
  const order: string[] = [];
  const run = () =>
    runOnce(engine, {
      notify: async () => (order.push("notify"), []),
      commit: async () => {
        order.push("commit");
        await board.commitPending();
        return [];
      },
      onReport: (r) => {
        order.push("report");
        reports.push(r);
      },
    }).then(() => assert.deepEqual(order.splice(0), ["notify", "commit", "report", "notify", "commit", "report"]));
  return { board, reports, run };
}

test("S4: a real tick on a script stage, with commit wired, adds tick commits naming the daemon and card 1; a quiet tick adds none", async () => {
  const { board, run } = await scriptProject("true");
  try {
    const file = board.paths.contentFile;
    const before = doltLog(file).length;
    await run();
    const added = doltLog(file).slice(0, doltLog(file).length - before);
    assert.ok(added.length >= 1, "the tick made no commit");
    for (const commit of added) {
      assert.match(commit.message, new RegExp(`^tick \\(daemon ${dmn(1)}\\): card 1 `));
      assert.equal(commit.committer, `daemon ${dmn(1)}`);
    }
    assert.ok(added.some((c) => /card 1 .*advanced Build→Done/.test(c.message)), added.map((c) => c.message).join("\n"));
    assert.equal((await board.getCard((await board.listCards())[0].cardId)).stage, "Done");
    assertClean(file);

    const settled = doltLog(file).length;
    await run();
    assert.equal(doltLog(file).length, settled, "a quiet tick made a commit");
  } finally {
    await board.close();
  }
});
