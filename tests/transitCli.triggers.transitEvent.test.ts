// 2afa6e32 S9: a real `nexus transit daemon` runs a sealed project trigger that records
// "pr-merged" on card 1 while card 1 is Test/awaiting. The daemon records it through a
// second board handle in its own process, prints what it recorded, then confirms the card
// on its next pass; the file ends fired with event-recorded; one SIGINT stops it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

import { openBoard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { daemonIdFor } from "../src/transit/run/driverLock.js";
import { cli } from "./support/intervene.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";
import { FakeClock, folderWindow, readTrigger } from "./support/triggers.js";

test("S9: the daemon records the event of a sealed project trigger, and its next pass moves card 1 to Done", async () => {
  const p = makeRunProject({
    stages: [
      { name: "Build", script: { apply: "true" } },
      { name: "Test", script: { apply: "true" }, advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmationTimeout: "7d" },
      { name: "Done", roster: null },
    ],
    workspace: "none",
  });
  const dir = p.dir;
  const board = await openBoard({ projectDir: dir });
  const [card] = await seedCards(board, [{ title: "Ship it", stage: "Test" }]);
  await board.close();
  for (let i = 0; i < 3; i++) {
    const tick = await cli(dir, ["tick", "--project", dir]);
    assert.equal(tick.code, 0, tick.err);
    const b = await openBoard({ projectDir: dir });
    const now = await b.getCard(card.cardId);
    await b.close();
    if (now.status === "awaiting") break;
  }
  {
    const b = await openBoard({ projectDir: dir });
    const now = await b.getCard(card.cardId);
    await b.close();
    assert.deepEqual([now.stage, now.status], ["Test", "awaiting"]);
  }

  // A person's project trigger, sealed and waiting, left by a window that closed before its check finished.
  const window = folderWindow(dir, { clock: new FakeClock(Date.now()), script: () => ({ exit: 1, takesMs: Infinity }) });
  const added = await window.console.run({ text: "add --every 1s --label merged --until true --transit-event pr-merged --card 1" }, "person");
  assert.equal(added.exit, 0, added.err.join("\n"));
  window.stop();
  assert.equal(readTrigger(dir, "t1").record.state, "waiting");

  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const seen = { out: "", err: "", settled: false };
  stdout.on("data", (c) => (seen.out += c));
  stderr.on("data", (c) => (seen.err += c));
  const exit = runTransitCli(["daemon", "--project", dir, "--interval", "1"], { cwd: dir, stdout, stderr, interactive: false });
  void exit.finally(() => (seen.settled = true));
  const until = async (what: string, ok: () => boolean) => {
    const by = Date.now() + 30_000;
    while (!ok()) {
      if (Date.now() > by) assert.fail(`timed out waiting for ${what}\nstdout:\n${seen.out}\nstderr:\n${seen.err}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  try {
    await until("the record", () => seen.out.includes(`trigger t1 · merged: recorded "pr-merged" on card 1 (evt_`));
    await until("the confirm", () => /confirmed by event evt_[0-9a-f]+; to Done/.test(seen.out));
  } finally {
    process.emit("SIGINT");
  }
  await until("the exit", () => seen.settled);
  assert.equal(await exit, 0, seen.err);
  const recordedAt = seen.out.indexOf(`trigger t1 · merged: recorded "pr-merged" on card 1 (evt_`);
  assert.ok(recordedAt >= 0 && recordedAt < seen.out.search(/confirmed by event evt_/), seen.out);

  const b = await openBoard({ projectDir: dir });
  const done = await b.getCard(card.cardId);
  const [event] = await b.listEvents({ kinds: ["domain"] });
  await b.close();
  assert.equal(done.stage, "Done");
  assert.match(event.actor ?? "", / via nexus trigger t1$|^nexus trigger t1$/);
  const t1 = readTrigger(dir, "t1").record;
  assert.equal(t1.state, "fired");
  assert.deepEqual(t1.history.slice(-2).map((h) => h.event), ["fired", "event-recorded"]);
  assert.equal(t1.history.find((h) => h.event === "fired")?.by, daemonIdFor(dir));
  assert.equal(t1.history.at(-1)?.detail, `${event.eventId} on card 1`);
});
