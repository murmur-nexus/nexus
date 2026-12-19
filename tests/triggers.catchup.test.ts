// S12: a window that opens shows, once, what happened to the folder's triggers while no
// window showed them; and what another runner or a shell does while a window is open
// lands in its transcript on the scan that finds it.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { runTriggerCli } from "../src/triggers/cli.js";
import { ApprovalKey, approvalKeyPath, verifySeal } from "../src/triggers/seal.js";
import { FakeClock, folderSet, folderWindow, readTrigger, surfaceText, tempFolder, testRunner } from "./support/triggers.js";

const HEADER = "while no window showed this folder's triggers:";

describe("S12: a window shows what happened while none was open, once", () => {
  test("a daemon's fire and a deadline: the header, t1's fire block, t2's notice; shownAt moves; a second window shows nothing", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const a = folderWindow(dir, { clock, script: () => ({ exit: 1, takesMs: Infinity }) });
    a.console.run({ text: "add --every 30s --for 30m --label deploy -- check-deploy" }, "person");
    a.console.run({ text: "add --every 30s --for 1m --label backup -- check-backup" }, "person");
    a.stop();
    clock.sleep(2 * 60_000);

    const daemon = folderSet(dir, { clock, runner: testRunner("daemon"), script: () => ({ exit: 0 }) });
    daemon.set.scan();
    await clock.advance(0);
    daemon.set.stop();
    const t1 = readTrigger(dir, "t1").record;
    const t2 = readTrigger(dir, "t2").record;
    assert.equal(t1.state, "fired");
    assert.equal(t1.history.find((h) => h.event === "fired")?.by, daemon.runner.id);
    assert.equal(t2.state, "expired");
    assert.ok(t1.shownAt! < t1.endedAt!);

    clock.sleep(60_000);
    const b = folderWindow(dir, { clock });
    const text = surfaceText(b.calls);
    const header = text.indexOf(HEADER);
    const fired = text.findIndex((l) => l.trim().startsWith("● trigger fired · t1 deploy"));
    const expired = text.findIndex((l) => l.trim().startsWith("◇ trigger ended at its deadline without firing · t2 backup"));
    assert.ok(header >= 0 && fired > header && expired > fired, text.join("\n"));
    assert.equal(text.filter((l) => l === HEADER).length, 1);
    const key = new ApprovalKey(approvalKeyPath(), dir).get(false);
    for (const id of ["t1", "t2"]) {
      const { record, approval } = readTrigger(dir, id);
      assert.equal(record.shownAt, clock.now());
      assert.ok(verifySeal(key, record, approval), `${id} stays sealed`);
    }
    b.stop();

    const c = folderWindow(dir, { clock });
    assert.ok(!surfaceText(c.calls).includes(HEADER), surfaceText(c.calls).join("\n"));
    assert.ok(!surfaceText(c.calls).some((l) => l.trim().startsWith("● trigger fired")));
    c.stop();
  });
});

describe("while a window is open", () => {
  test("a cancel from a shell lands in the window's transcript once, and the strip drops the row", async () => {
    const dir = tempFolder();
    const clock = new FakeClock();
    const w = folderWindow(dir, { clock, script: () => ({ exit: 1, takesMs: Infinity }) });
    w.console.run({ text: `add --every 5s --label "deploy finished" -- false` }, "person");
    let out = "";
    const io = { cwd: dir, stdout: { write: (t: string) => (out += t) }, stderr: { write: (t: string) => (out += t) }, interactive: false, now: clock.now };
    assert.equal(await runTriggerCli(["cancel", "t1", "--yes", "-w", dir], io), 0, out);
    assert.equal(out, "cancelled trigger t1 · deploy finished\n");
    assert.equal(w.checks.calls[0].signal.aborted, false);
    await clock.advance(1_000);
    await clock.advance(1_000);
    const lines = surfaceText(w.calls).filter((l) => l.startsWith("cancelled trigger t1"));
    assert.deepEqual(lines, ["cancelled trigger t1 · deploy finished"]);
    assert.equal(w.checks.calls[0].signal.aborted, true, "the window stopped its check");
    assert.deepEqual(w.triggerSets[w.triggerSets.length - 1], []);
    const by = readTrigger(dir, "t1").record.history.find((h) => h.event === "cancelled")?.by;
    assert.equal(by, "cli");
    w.stop();
  });
});
