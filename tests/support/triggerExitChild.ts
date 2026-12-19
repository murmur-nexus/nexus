// Child process for tests/triggers.check.test.ts: adds a trigger whose check runs a
// real `sleep 30` in the background of its shell, waits until the check has written the
// sleep's pid, then ends with a plain process.exit while the check still runs.
//
//   triggerExitChild.ts <folder>
import fs from "node:fs";
import path from "node:path";
import { TriggerSet } from "../../src/triggers/runner.js";
import { killRunningChecks, runCheckCommand } from "../../src/triggers/check.js";
import { onProcessExit } from "../../src/exitFlush.js";

const [dir] = process.argv.slice(2);
if (!dir) throw new Error("usage: triggerExitChild.ts <folder>");

onProcessExit(killRunningChecks);
const set = new TriggerSet({
  now: Date.now,
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  runCheck: runCheckCommand,
});
set.add({ label: "sleep", command: "sleep 30 & echo $! > pid; wait", cwd: dir, everyMs: 60_000, forMs: 600_000 }, "person");

const poll = setInterval(() => {
  const file = path.join(dir, "pid");
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8").trim() !== "") {
    clearInterval(poll);
    process.stdout.write("ready\n");
    process.exit(0);
  }
}, 20);
