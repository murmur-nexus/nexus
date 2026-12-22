// `nexus transit prove --live --repeat <n>`: each planted and control canary runs n times,
// its judge (a stand-in) once per copy, and the copies after the first are named <canary>#<k>.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { removeJudgeStores, standInJudge } from "./support/proveJudge.js";
import { listAll, prove, removeMade, restoreTmp, section, useEmptyTmp } from "./support/prove.js";

const RESEARCH = path.resolve(import.meta.dirname, "..", "presets", "transit", "research");
after(() => {
  removeJudgeStores();
  removeMade();
});
afterEach(restoreTmp);

test("--live --repeat 2 runs two copies of each planted and control canary, the second named <canary>#2", async () => {
  const j = standInJudge();
  const tmp = useEmptyTmp();
  const run = await prove(RESEARCH, [".", "--live", "--repeat", "2"], { proveLauncher: j.launcher, proveReports: j.store.reader, proveInstall: { run: async () => ({ exit: 0, stdout: "", stderr: "" }) } });
  assert.equal(run.code, 0, run.out + run.err);
  assert.equal(j.launches(), 8);
  const judges = section(run.out, "judges");
  assert.equal(judges[1], "  Edit: caught 4 of 6 planted defects (67%); controls: 2 cleared, 0 false alarms");
  for (const name of ["planted-wrong-figure#2", "planted-unsourced-claim#2", "planted-contradiction#2", "control-faithful#2"]) {
    assert.ok(section(run.out, "canaries").some((l) => l.startsWith(`  met      ${name} `)), name);
  }
  assert.ok(section(run.out, "handovers").some((l) => l.startsWith("  live    Edit: runs rosters/edit for 8 canaries")));
  assert.deepEqual(listAll(tmp), []);
});
