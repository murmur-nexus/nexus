// The daemon of tests/transitTarget.ownUnit.cgroup.test.ts, which startDaemonInUnit starts in a
// real systemd user unit. $UNIT_DAEMON_MODE picks what it does, and $UNIT_DAEMON_FILE is where
// it writes what it saw, as JSON, each time anew:
//
// - `echo`: its arguments, its folder and its environment, then it exits.
// - `hold`: what `echo` writes, then it waits for SIGTERM.
// - `murmur`, `member` and `none`: it opens the installed memory-raise project `--project` names with a
//   2 GiB host and the real cgroupReader, and runs Build's stand-in in a scope named as mur
//   names one (`murmur`), in such a scope under a launching process that stays in the daemon's
//   control group (`member`), or in the daemon's control group itself (`none`). It ticks until
//   the first run has ended, then waits. SIGTERM drains the run in flight and ends it.
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";

import { cgroupReader } from "../../src/transit/resources/index.js";
import { raiseDriver, entriesOf } from "./memoryRaise.js";
import { makeReportStore } from "./reportStore.js";
import { killStandIns, scopeLauncher } from "./scopeLauncher.js";

const file = process.env.UNIT_DAEMON_FILE!;
const mode = process.env.UNIT_DAEMON_MODE;
const args = process.argv.slice(2);
const say = (what: Record<string, unknown>): void => {
  fs.writeFileSync(`${file}.new`, JSON.stringify({ pid: process.pid, ...what }));
  fs.renameSync(`${file}.new`, file);
};

if (mode === "echo" || mode === "hold") {
  process.stdout.write("the daemon wrote this\n");
  if (mode === "hold") {
    // Listening before it says anything, so that a signal sent on reading it is caught.
    process.once("SIGTERM", () => process.exit(0));
    setInterval(() => {}, 1_000);
  }
  say({ args, cwd: process.cwd(), env: process.env });
  if (mode === "echo") process.exit(0);
  await new Promise(() => {});
}

// A signal handler alone keeps no process alive: the timer does, until the signal.
const idle = setInterval(() => {}, 1_000);
const terminated = new Promise<void>((resolve) => process.once("SIGTERM", () => resolve()));
const children: ChildProcess[] = [];
const store = makeReportStore();
try {
  const launcher = scopeLauncher(store, { children, scope: mode === "murmur" || mode === "member" ? mode : "none" });
  const d = await raiseDriver(args[args.indexOf("--project") + 1], { hostGiB: 2, launcher, cgroups: cgroupReader(), sampleEveryMs: 200, reports: store.reader, clock: Date.now });
  try {
    await d.engine.tick();
    say({ phase: "running", run: children[0]?.pid ?? null });
    await d.engine.whenAnyRunEnds();
    // This tick ends the first run and, when it was killed at its limit, starts Build again.
    const second = await d.engine.tick();
    say({ phase: "ended", run: children[0]?.pid ?? null, ended: entriesOf(second, "ended"), raised: entriesOf(second, "memory-raised"), limits: launcher.limits });
    await terminated;
  } finally {
    await d.close();
  }
} catch (err) {
  say({ phase: "failed", error: String((err as Error).stack) });
  process.exitCode = 1;
} finally {
  clearInterval(idle);
  killStandIns(children);
  fs.rmSync(store.stateDir, { recursive: true, force: true });
}
