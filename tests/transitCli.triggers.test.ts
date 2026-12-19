// S11: `nexus transit daemon` runs the project's triggers with no window open: a sealed
// project trigger fires under the daemon's id; a session trigger and a shell's request
// are left as they are; one Ctrl-C lets every lease the daemon held go.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { PassThrough } from "node:stream";

import { openBoard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { daemonIdFor } from "../src/transit/run/driverLock.js";
import { runTriggerCli } from "../src/triggers/cli.js";
import { TRIGGER_DIR } from "../src/triggers/words.js";
import { makeRunProject } from "./support/transitRun.js";
import { FakeClock, folderSet, openStore, readTrigger } from "./support/triggers.js";

test("S11: the daemon fires a sealed project trigger, leaves a session trigger and a request alone, and lets go on Ctrl-C", async () => {
  const p = makeRunProject({ stages: [{ name: "Build", script: { apply: "true" } }, { name: "Done", roster: null }], workspace: "none" });
  const board = await openBoard({ projectDir: p.dir });
  await board.close();
  const dir = p.dir;

  // t1: a person's project trigger, left by a window that closed before its first check finished.
  const clock = new FakeClock(Date.now());
  const window = folderSet(dir, { clock, showsPerson: true, script: () => ({ exit: 1, takesMs: Infinity }), lease: { ttlMs: 600_000 } });
  window.set.add({ label: "true", command: "true", cwd: dir, everyMs: 1_000, forMs: 600_000 }, "person");
  // t2: a session trigger of a window that is still open (its lease is live for 10 minutes).
  const owner = folderSet(dir, { clock, showsPerson: true, script: () => ({ exit: 1, takesMs: Infinity }), lease: { ttlMs: 600_000 } });
  owner.set.add({ label: "mine", command: "true", cwd: dir, everyMs: 1_000, forMs: 600_000, scope: "session" }, "person");
  window.set.stop();
  // t3: a shell's request.
  let shell = "";
  const sink = { write: (t: string) => (shell += t) };
  assert.equal(await runTriggerCli(["add", "--every", "5s", "-w", dir, "--", "true"], { cwd: dir, stdout: sink, stderr: sink, interactive: false }), 0, shell);

  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const seen = { out: "", err: "", settled: false };
  stdout.on("data", (c) => (seen.out += c));
  stderr.on("data", (c) => (seen.err += c));
  const exit = runTransitCli(["daemon", "--project", dir, "--interval", "60"], { cwd: dir, stdout, stderr, interactive: false });
  void exit.finally(() => (seen.settled = true));
  const until = async (what: string, ok: () => boolean) => {
    const by = Date.now() + 20_000;
    while (!ok()) {
      if (Date.now() > by) assert.fail(`timed out waiting for ${what}\nstdout:\n${seen.out}\nstderr:\n${seen.err}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  try {
    await until("the fire", () => seen.out.includes("trigger t1 · true: fired (check 1 exited 0)"));
  } finally {
    process.emit("SIGINT");
  }
  await until("the exit", () => seen.settled);
  assert.equal(await exit, 0, seen.err);
  assert.ok(seen.out.includes(`triggers: watching ${path.join(dir, TRIGGER_DIR)}\n`), seen.out);
  assert.equal(seen.out.split("\n").filter((l) => l.startsWith("trigger t1 · true: fired")).length, 1);

  const daemonId = daemonIdFor(dir);
  const t1 = readTrigger(dir, "t1").record;
  assert.equal(t1.state, "fired");
  assert.equal(t1.history.find((h) => h.event === "fired")?.by, daemonId);
  assert.equal(t1.history.find((h) => h.event === "claimed" && h.by === daemonId)?.detail?.startsWith("transit daemon pid "), true);
  const t2 = readTrigger(dir, "t2").record;
  const t3 = readTrigger(dir, "t3").record;
  assert.equal(t2.state, "waiting");
  assert.equal(t3.state, "awaiting-approval");
  for (const r of [t2, t3]) assert.ok(!r.history.some((h) => h.by === daemonId), `${r.id} untouched by the daemon`);

  const store = openStore(dir);
  const leases = [...store.read().leases.values()];
  assert.ok(!leases.some((l) => l.holder === daemonId), JSON.stringify(leases));
  store.close();
  owner.set.stop();
});

test("acff45f7 S16: the daemon never reads the inbox: a request stays for three scans, unanswered, and no trigger is written", async () => {
  const fs = await import("node:fs");
  const { startDaemonTriggers } = await import("../src/triggers/daemon.js");
  const { TRIGGER_LEASE } = await import("../src/triggers/store.js");
  const { inboxDir, readAnswer, tempFolder, writeRequest } = await import("./support/triggers.js");
  const dir = tempFolder();
  const request = writeRequest(dir, "0123456789abcdef", { v: 1, op: "add", until: "true" });
  const before = fs.readFileSync(request);
  const clock = new FakeClock(Date.now());
  const lines: string[] = [];
  const daemon = startDaemonTriggers({
    projectDir: dir,
    daemonId: "dmn_s16",
    out: (t) => lines.push(t),
    err: (t) => lines.push(t),
    deps: { now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, runCheck: async () => ({ exit: 1, lastOutput: "" }) },
  });
  assert.ok(daemon, lines.join("\n"));
  try {
    await clock.advance(3 * TRIGGER_LEASE.scanMs);
    assert.ok(clock.delays.filter((d) => d === TRIGGER_LEASE.scanMs).length >= 3, JSON.stringify(clock.delays));
    assert.deepEqual(fs.readdirSync(inboxDir(dir)), ["0123456789abcdef.json"]);
    assert.deepEqual(fs.readFileSync(request), before);
    assert.equal(readAnswer(dir, "0123456789abcdef"), null);
    assert.deepEqual(fs.readdirSync(path.join(dir, TRIGGER_DIR)).filter((n) => n.endsWith(".toml")), []);
  } finally {
    daemon.stop();
  }
  const source = fs.readFileSync(path.join(path.dirname(path.dirname(new URL(import.meta.url).pathname)), "src/triggers/daemon.ts"), "utf8");
  assert.ok(!source.includes("./inbox.js"), "daemon.ts does not import the inbox");
});
