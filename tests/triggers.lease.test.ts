// S5, S6: two runners never fire the same due time, because only the live holder's
// write lands; and a holder that dies without letting go is taken over once its lease
// expires, in-process and across a SIGKILLed process.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { TriggerSet } from "../src/triggers/runner.js";
import { FakeClock, folderSet, openStore, readTrigger, tempFolder, testRunner } from "./support/triggers.js";

const T0 = Date.UTC(2026, 10, 23, 9, 0, 0);
const EVERY_1M = { label: "tick", clock: { kind: "every" as const, everyMs: 60_000 }, forMs: 3_600_000 };

function firedEntries(dir: string) {
  return readTrigger(dir, "t1").record.history.filter((h) => h.event === "fired");
}

describe("S5: two runners never double fire", () => {
  async function race(internals?: { claimGuard: string; fenced: boolean }) {
    const dir = tempFolder();
    const a = folderSet(dir, { clock: new FakeClock(T0), internals });
    const added = a.set.add(EVERY_1M, "person");
    assert.ok(!("refused" in added));
    assert.equal(a.store.read().leases.get("t1")?.fence, 1);

    const b = folderSet(dir, { clock: new FakeClock(T0 + 31_000), internals });
    b.set.scan();
    assert.equal(b.store.read().leases.get("t1")?.fence, 2, "B claimed past A's ttl");

    await a.clock.advance(61_000);
    await b.clock.advance(30_000);
    return { dir, a, b };
  }

  test("A claims at T0 (fence 1), B at T0 + 31 s (fence 2): one fired entry, by B; A's write is refused and A lets go", async () => {
    const { dir, a, b } = await race();
    const fired = firedEntries(dir);
    assert.equal(fired.length, 1);
    assert.equal(fired[0].by, b.runner.id);
    assert.equal(a.set.status().get("t1")?.kind !== "this-window", true, "A no longer holds it");
    assert.equal(a.clock.pending(), 0, "A's timers are forgotten");
    a.set.stop();
    b.set.stop();
  });

  test("control: with the claim guard 1 and the fence check off, both write a fire", async () => {
    const { dir, a, b } = await race({ claimGuard: "1", fenced: false });
    assert.equal(firedEntries(dir).length, 2);
    a.set.stop();
    b.set.stop();
  });
});

describe("S6: takeover after the holder dies", () => {
  test("B holds nothing at +10 s and claims at +31 s; the check count goes on", async () => {
    const dir = tempFolder();
    const a = folderSet(dir, { clock: new FakeClock(T0), script: () => ({ exit: 1 }) });
    a.set.add({ label: "deploy", command: "false", cwd: dir, everyMs: 5_000, forMs: 600_000 }, "person");
    await a.clock.advance(0);
    assert.equal(readTrigger(dir, "t1").record.checks, 1);
    // A is dropped without stop(): its lease is never let go.

    const clock = new FakeClock(T0 + 10_000);
    const b = folderSet(dir, { clock, script: () => ({ exit: 1 }) });
    b.set.scan();
    assert.equal(b.checks.calls.length, 0);
    assert.equal(b.set.status().get("t1")?.kind, "window", "still A's");

    clock.sleep(21_000);
    b.set.scan();
    await clock.advance(0);
    const t1 = readTrigger(dir, "t1").record;
    const claimed = t1.history.filter((h) => h.event === "claimed");
    assert.equal(claimed[claimed.length - 1].by, b.runner.id);
    assert.equal(b.checks.calls.length, 1);
    assert.equal(t1.checks, 2);
    b.set.stop();
  });

  test("across processes: a child claims and is SIGKILLed; the parent claims only once its lease expired", async () => {
    const dir = tempFolder();
    const ttlMs = 1_500;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", path.join(path.dirname(fileURLToPath(import.meta.url)), "support", "triggerLeaseChild.ts"), dir, String(ttlMs)],
      { stdio: ["ignore", "pipe", "pipe"], env: process.env },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    const by = Date.now() + 20_000;
    while (!/claimed (\d+)/.test(out)) {
      if (Date.now() > by || child.exitCode !== null) assert.fail(`the child did not claim\n${out}\n${err}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    const expiresAt = Number(/claimed (\d+)/.exec(out)![1]);
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));

    const store = openStore(dir);
    const runner = testRunner();
    const set = new TriggerSet(
      { now: Date.now, setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as never), runCheck: () => new Promise(() => {}) },
      { store, runner },
    );
    let claimedAt = 0;
    while (claimedAt === 0) {
      set.scan();
      if (set.status().get("t1")?.kind === "this-window") claimedAt = Date.now();
      else await new Promise((r) => setTimeout(r, 50));
      if (Date.now() > expiresAt + 10_000) assert.fail("the parent never claimed");
    }
    assert.ok(claimedAt > expiresAt, `claimed at ${claimedAt}, the child's lease ran to ${expiresAt}`);
    const claimed = readTrigger(dir, "t1").record.history.filter((h) => h.event === "claimed");
    assert.equal(claimed.length, 2);
    assert.equal(claimed[1].by, runner.id);
    set.stop();
  });
});
