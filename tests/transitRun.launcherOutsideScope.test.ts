// A run whose launching `mur run --roster` stays in the daemon's control group while its
// capsule is a child in a scope of its own: the tick engine measures it from that scope with the
// real cgroupReader over a fixture /proc and cgroup tree, `nexus transit capacity` counts it and
// says what was left out, and its kill at the `auto` limit writes the learned limit. No mur, no
// model and no real cgroup: the real one is transitTarget.ownUnit.cgroup.test.ts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { cgroupReader, LEARNED_LIMITS_FILE } from "../src/transit/resources/index.js";
import { APP, fixture, host, ownScopeRun } from "./support/cgroupFixture.js";
import { entriesOf, fakeHost, hostFacts, installedProject, nexus, pidOf, raiseDriver, stubMur, transitPath } from "./support/memoryRaise.js";

const made: string[] = [];
const mur = stubMur();
after(() => {
  mur.restore();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

test("a run launched from the daemon's group is measured from its capsule's scope, shown by capacity, and learned from when killed at its auto limit", async () => {
  const project = await installedProject("outside-scope", { installGiB: 2 });
  made.push(project);
  const daemon = `${APP}/nexus.scope`;
  const h = host();
  const run = ownScopeRun(7100, { current: 400_000_000, peak: 536_870_912, events: 1 });
  const f = fixture(
    [
      ...h.procs,
      { pid: pidOf(0), ppid: 10, cgroup: daemon, comm: "mur", rssKb: 44_000 },
      ...run.procs.map((p) => (p.ppid === 10 ? { ...p, ppid: pidOf(0) } : p)),
    ],
    [...h.groups, ...run.groups],
  );
  made.push(path.dirname(f.procRoot));

  const d = await raiseDriver(project, { hostGiB: 2, cgroups: cgroupReader(f) });
  try {
    await d.engine.tick();
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    const second = await d.engine.tick();
    assert.equal(entriesOf(second, "memory-raised").length, 1, JSON.stringify(second.entries, null, 2));

    const ran = await nexus(["capacity"], { cwd: project, host: fakeHost(hostFacts(2)) });
    assert.equal(ran.code, 0, ran.err);
    assert.match(ran.out, /\n {2}Build .*\(1 of 3 runs measured\).*; mur's own launching process not counted in 1 run \(outside the scope, up to 45 MB\)/, ran.out);
    assert.match(ran.out, /\n {2}Build {2}measured in 1 run: peak 0\.5 GB/, ran.out);

    const learned = JSON.parse(fs.readFileSync(transitPath(project, LEARNED_LIMITS_FILE), "utf8"));
    assert.deepEqual(learned.memory.Build["mr-builder"], { limitBytes: 1073741824, reachedBytes: 536870912 });

    const profiles = await d.board.listAllRunProfiles();
    assert.deepEqual(
      profiles.map((p) => [p.address, p.memoryPeakBytes, p.unmeasured, p.wholeScope, p.leftOutProcesses, p.leftOutBytes]),
      [["Build", 536_870_912, null, true, 1, 45_056_000]],
    );
  } finally {
    await d.close();
  }
});
