// f3316fa8 S1: the kernel really kills a run at its memory limit, and the board raises it.
// A board installed from tests/fixtures/preset-packages/memory-raise on a host of 2 GiB with
// the default 1 GiB reserve and 2 capsules: Build's `auto` limit is 512 MiB and the host's
// ceiling 1 GiB. Build binds the one member roster rosters/build; its "team" is
// tests/support/memoryStandIn.mjs under `systemd-run --user --scope -p MemoryMax=<the limit of the
// launched roster's lead manifest>`, which the raised run reads from the launch copy (d565e242 S9), whose command needs
// about 700 MiB. No mur and no model; the real cgroupReader samples the scope every 200 ms.
// Skips, naming why, on a host without delegated user cgroups.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";

import { cgroupReader, LEARNED_LIMITS_FILE, readLearnedLimits } from "../src/transit/resources/index.js";
import { GiB, MiB, entriesOf, installedProject, raiseDriver, stubMur, transitPath } from "./support/memoryRaise.js";
import { makeReportStore } from "./support/reportStore.js";
import { killStandIns, scopeLauncher, userScopeSkipReason } from "./support/scopeLauncher.js";

const children: ChildProcess[] = [];
const made: string[] = [];
const mur = stubMur();
after(() => {
  killStandIns(children);
  mur.restore();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

test("S1: the kernel kills Build's command at its 512 MiB auto limit; the board raises it to 1 GiB, runs Build again, learns 1 GiB, and the card moves on", { timeout: 50_000 }, async (t) => {
  const skip = userScopeSkipReason();
  if (skip !== null) {
    t.skip(skip);
    return;
  }
  const dir = await installedProject("cgroup", { installGiB: 2 });
  made.push(dir);
  const installed = parse(fs.readFileSync(transitPath(dir, "capsules", "builder", "murmur.yaml"), "utf8")) as { capabilities: { resources: { cgroup_memory_bytes: number } } };
  assert.equal(installed.capabilities.resources.cgroup_memory_bytes, 512 * MiB, "auto: (2 GiB − 1 GiB) ÷ 2");
  const store = makeReportStore();
  made.push(store.stateDir);
  const launcher = scopeLauncher(store, { children });
  const d = await raiseDriver(dir, { hostGiB: 2, launcher, cgroups: cgroupReader(), sampleEveryMs: 200, reports: store.reader, clock: Date.now });
  try {
    const first = await d.engine.tick();
    assert.equal(entriesOf(first, "dispatched").length, 1, JSON.stringify(first.entries, null, 2));
    assert.deepEqual(launcher.limits, [512 * MiB]);

    await d.engine.whenAnyRunEnds();
    const second = await d.engine.tick();
    const [ended] = entriesOf(second, "ended");
    assert.equal(ended?.exitCode, 1, JSON.stringify(second.entries, null, 2));
    const [raised] = entriesOf(second, "memory-raised");
    assert.ok(raised, `no raise: ${JSON.stringify(second.entries, null, 2)}`);
    assert.deepEqual([raised.fromBytes, raised.toBytes, raised.rerun], [512 * MiB, GiB, true]);
    assert.equal(entriesOf(second, "dispatched").length, 1, "Build runs again in the same tick");
    assert.deepEqual(launcher.limits, [512 * MiB, GiB], "at 1 GiB, from the launch copy of the roster");
    assert.equal(launcher.rosters[0], transitPath(dir, "rosters", "build"));
    assert.match(path.basename(path.dirname(launcher.rosters[1]!)), /^nexus-roster-[0-9a-f]{24}$/);

    const events = await d.board.listEvents({ cardId: d.cardId });
    const done = events.find((e) => e.kind === "formation-stop")!.payload as { memoryLimit: { bytes: number; source: string; reached: { by: string; oomKills: number; peakBytes: number | null } } };
    assert.equal(done.memoryLimit.bytes, 512 * MiB);
    assert.equal(done.memoryLimit.source, "auto");
    assert.ok(["cgroup", "both"].includes(done.memoryLimit.reached.by), JSON.stringify(done.memoryLimit));
    assert.ok(done.memoryLimit.reached.oomKills >= 1);
    assert.ok(done.memoryLimit.reached.peakBytes !== null && done.memoryLimit.reached.peakBytes > 400 * MiB, JSON.stringify(done.memoryLimit));
    const memoryRaised = events.filter((e) => e.kind === "memory-raised").map((e) => e.payload as Record<string, unknown>);
    assert.deepEqual(
      memoryRaised.map((p) => [p.fromBytes, p.toBytes, p.rerun, p.raisesThisVisit, p.capsule]),
      [[512 * MiB, GiB, true, 1, "mr-builder"]],
    );
    const learned = readLearnedLimits(transitPath(dir));
    assert.ok(learned.ok);
    assert.equal(learned.limits.memory.Build?.["mr-builder"]?.limitBytes, 1073741824);
    assert.match(fs.readFileSync(transitPath(dir, LEARNED_LIMITS_FILE), "utf8"), /"limitBytes": 1073741824/);

    await d.engine.whenAnyRunEnds();
    const third = await d.engine.tick();
    assert.deepEqual(
      third.entries.filter((e) => e.kind === "ended" || e.kind === "advanced").map((e) => e.kind),
      ["ended", "advanced"],
      JSON.stringify(third.entries, null, 2),
    );
    assert.equal(entriesOf(third, "ended")[0]?.exitCode, 0);
    assert.equal((await d.board.getCard(d.cardId)).stage, "Done");
    assert.deepEqual(await d.board.needsHuman(), []);
  } finally {
    await d.close();
  }
});
