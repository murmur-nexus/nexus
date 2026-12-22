// The tick engine under the host rules (ADR 0018): fake launcher pids, a fake
// cgroup reader, an injected host and one clock. Memory and CPU decide what
// starts, spacing spreads a stage's starts, ended runs teach the profile, the
// count ceilings still hold, a run whose caps can never fit still starts on an
// idle machine (or shares it under expected_memory), and nothing running is
// ever taken back.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parse, stringify } from "yaml";

import { openBoard, openMachineBudget, type BoardService, type MachineCapsuleBudget } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import { capsuleKeyOf, type CgroupReader, type RunRoster, type CgroupSample, type HostFacts, type HostProbe } from "../src/transit/resources/index.js";
import { createTickEngine, type TickEngine, type TickEntry, type TickReport } from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { fakeClock, makeProject } from "./support/transitBoard.js";
import { AGENT_MANIFEST, dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

const T0 = 1_790_000_000_000;
const GiB = 2 ** 30;

function manifest(resources: { memory?: number; cpuPercent?: number }): string {
  const lines = [];
  if (resources.memory !== undefined) lines.push(`    cgroup_memory_bytes: ${resources.memory}`);
  if (resources.cpuPercent !== undefined) lines.push(`    cgroup_cpu_percent: ${resources.cpuPercent}`);
  return `${AGENT_MANIFEST}capabilities:\n  resources:\n${lines.join("\n")}\n`;
}

interface Driver {
  board: BoardService;
  preset: Preset;
  machine: MachineCapsuleBudget;
  launcher: FakeLauncher;
  engine: TickEngine;
  host: HostProbe & { facts: HostFacts };
  clock: ReturnType<typeof fakeClock>;
  /** What the fake cgroup reader answers for each pid. */
  samples: Map<number, CgroupSample>;
  /** The Work stage's one member roster. */
  roster: RunRoster;
  close(): Promise<void>;
}

interface DriverSpec {
  manifest: string;
  cards: number;
  host?: Partial<HostFacts>;
  /** Raw keys written onto the Work stage of the preset. */
  work?: Record<string, unknown>;
  /** Raw top-level preset keys. */
  top?: Record<string, unknown>;
  /** The machine budget's `--max-capsules`; null for none. */
  maxCapsules?: number | null;
  /** How often the engine samples a run; default the engine's own. */
  sampleEveryMs?: number;
}

async function driver(spec: DriverSpec): Promise<Driver> {
  const project = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }], manifest: spec.manifest });
  const doc = parse(fs.readFileSync(project.presetFile, "utf8")) as { stages: Record<string, unknown>[] } & Record<string, unknown>;
  Object.assign(doc.stages[0]!, spec.work ?? {});
  Object.assign(doc, spec.top ?? {});
  fs.writeFileSync(project.presetFile, stringify(doc));
  const preset = await loadTestPreset(project.presetFile);
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: project.dir, clock });
  await seedCards(board, Array.from({ length: spec.cards }, (_, i) => ({ title: `card ${i + 1}`, stage: "Work" })));
  const host = {
    facts: { memAvailableBytes: 64 * GiB, memoryUnknown: null, memTotalBytes: 64 * GiB, vcpus: 64, source: "measured", ...spec.host } as HostFacts,
    read() {
      return { ...host.facts };
    },
  };
  const samples = new Map<number, CgroupSample>();
  const cgroups: CgroupReader = { sample: (pids) => samples.get(pids[0]!) ?? { measured: false, reason: "no sample planted" } };
  const daemonId = dmn(1);
  const machine = await openMachineBudget({ file: path.join(makeProject("host-capacity-machine"), "machine.sqlite"), daemonId, maxConcurrentCapsules: spec.maxCapsules ?? null, clock, host });
  const launcher = fakeLauncher({ pidOf: (i) => 5000 + i });
  const engine = await createTickEngine({
    reports: NO_REPORT_STORE,
    board,
    preset,
    projectDir: project.dir,
    launcher,
    daemonId,
    machine,
    clock,
    host,
    cgroups,
    ...(spec.sampleEveryMs === undefined ? {} : { sampleEveryMs: spec.sampleEveryMs }),
  });
  return {
    board,
    preset,
    machine,
    launcher,
    engine,
    host,
    clock,
    samples,
    roster: { kind: "roster", dir: project.roster, file: path.join(project.roster, "roster.yaml") },
    async close() {
      launcher.endAll({ endedAt: clock() });
      await engine.drain();
      await machine.close();
      await board.close();
    },
  };
}

function entries<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }>[] {
  return report.entries.filter((e): e is Extract<TickEntry, { kind: K }> => e.kind === kind);
}

test("memory: the second card waits on the memory ceiling, and its lease would have held the manifest's caps", async () => {
  const d = await driver({ manifest: manifest({ memory: 3 * GiB }), cards: 2, host: { memAvailableBytes: 5 * GiB } });
  try {
    const report = await d.engine.tick();
    assert.equal(d.launcher.launches.length, 1, JSON.stringify(report.entries, null, 2));
    const [wait] = entries(report, "waiting");
    assert.ok(wait, JSON.stringify(report.entries, null, 2));
    assert.equal(wait.wait.ceiling, "memory");
    assert.equal(
      wait.reason,
      "capacity: memory: this run may need 3.2 GB; 1.1 GB is free after a 1 GiB reserve and what running capsules may still use; " +
        "released when memory frees, or once no capsule runs on this machine",
    );
    const [live] = await d.board.liveLeases();
    assert.equal(live!.memoryExpectedBytes, 3 * GiB);
    assert.equal(live!.coresExpectedMilli, 1000);
  } finally {
    await d.close();
  }
});

test("memory control: with room for both, both dispatch", async () => {
  const d = await driver({ manifest: manifest({ memory: 3 * GiB }), cards: 2, host: { memAvailableBytes: 8 * GiB } });
  try {
    const report = await d.engine.tick();
    assert.equal(entries(report, "dispatched").length, 2);
    assert.equal(d.launcher.launches.length, 2);
  } finally {
    await d.close();
  }
});

test("cpu: two dispatch, the third waits with the exact text, and dispatches once one run ends", async () => {
  const d = await driver({ manifest: manifest({ memory: GiB, cpuPercent: 200 }), cards: 3, host: { vcpus: 4 } });
  try {
    const first = await d.engine.tick();
    assert.equal(entries(first, "dispatched").length, 2);
    const [wait] = entries(first, "waiting");
    assert.equal(
      wait!.reason,
      "capacity: cpu: running capsules are expected to use 4.0 cores and this run 2.0; this host allows 4 vCPUs × 1.25 = 5.0; released when a run on this machine ends",
    );
    d.launcher.end(0, { endedAt: d.clock() });
    const second = await d.engine.tick();
    assert.equal(entries(second, "ended").length, 1);
    assert.equal(entries(second, "dispatched").length, 1, JSON.stringify(second.entries, null, 2));
    assert.equal(d.launcher.launches.length, 3);
  } finally {
    await d.close();
  }
});

test("spacing: two runs of a stage with start_spacing_secs 30 start 30 s apart", async () => {
  const d = await driver({ manifest: manifest({ memory: GiB }), cards: 2, work: { start_spacing_secs: 30 } });
  try {
    const first = await d.engine.tick();
    assert.equal(entries(first, "dispatched").length, 1);
    const [wait] = entries(first, "waiting");
    assert.equal(wait!.wait.ceiling, "spacing");
    assert.equal(
      wait!.reason,
      'capacity: spacing: a run of Work started 0 s ago, and runs of Work start at least 30 s apart (start_spacing_secs); held by #1 "card 1" (Work); released in 30 s',
    );
    d.clock.set(T0 + 29_000);
    assert.equal(entries(await d.engine.tick(), "dispatched").length, 0);
    d.clock.set(T0 + 30_000);
    assert.equal(entries(await d.engine.tick(), "dispatched").length, 1);
  } finally {
    await d.close();
  }
});

test("learns: after three measured runs end, the fourth claim expects their 90th percentile, not the caps", async () => {
  const d = await driver({ manifest: manifest({ memory: 4 * GiB }), cards: 4, work: { concurrency: 1 } });
  try {
    for (let i = 0; i < 3; i++) {
      d.samples.set(5000 + i, { measured: true, memoryCurrentBytes: 1.1e9, memoryPeakBytes: 1.2e9, cpuUsec: 5_000_000, units: ["/x"], wholeScopes: [] });
      const report = await d.engine.tick();
      assert.equal(entries(report, "dispatched").length, 1, `run ${i}: ${JSON.stringify(report.entries, null, 2)}`);
      const [live] = await d.board.liveLeases();
      assert.equal(live!.memoryExpectedBytes, 4 * GiB, `run ${i} still expects the caps`);
      assert.equal(live!.memoryCurrentBytes, 1.1e9, "the first sample went onto the lease");
      d.clock.set(d.clock() + 10_000);
      d.launcher.end(i, { endedAt: d.clock() });
    }
    const fourth = await d.engine.tick();
    assert.equal(entries(fourth, "dispatched").length, 1, JSON.stringify(fourth.entries, null, 2));
    const [live] = await d.board.liveLeases();
    assert.equal(live!.memoryExpectedBytes, 1200000000);
    assert.equal(live!.coresExpectedMilli, 500, "5 CPU seconds over 10 s");
    const profiles = await d.board.listRunProfiles({ address: "Work", capsuleKey: capsuleKeyOf(d.roster) });
    assert.equal(profiles.length, 3);
    assert.deepEqual(profiles.map((p) => [p.memoryPeakBytes, p.cpuUsec, p.unmeasured, p.wholeScope]), [
      [1.2e9, 5_000_000, null, false],
      [1.2e9, 5_000_000, null, false],
      [1.2e9, 5_000_000, null, false],
    ]);
  } finally {
    await d.close();
  }
});

test("a run sampled twice is recorded with the most cores it used between the samples; one sampled once has none", async () => {
  const d = await driver({ manifest: manifest({ memory: GiB }), cards: 2, work: { concurrency: 1 }, sampleEveryMs: 5 });
  const at = (cpuUsec: number): CgroupSample => ({ measured: true, memoryCurrentBytes: 1e9, memoryPeakBytes: 1e9, cpuUsec, units: ["/x"], wholeScopes: [] });
  try {
    let sampled = 0;
    d.samples.set(5000, at(1_000_000));
    await d.engine.tick();
    // 15 CPU seconds over the next 10 s, read by the engine's own timer.
    const later = at(16_000_000);
    d.samples.set(5000, { ...later, get cpuUsec() { sampled++; return 16_000_000; } } as CgroupSample);
    d.clock.set(T0 + 10_000);
    while (sampled === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    d.clock.set(T0 + 100_000);
    d.launcher.end(0, { endedAt: d.clock() });
    d.samples.set(5001, at(2_000_000));
    await d.engine.tick();
    d.launcher.end(1, { endedAt: d.clock() });
    await d.engine.tick();
    const profiles = await d.board.listAllRunProfiles();
    assert.deepEqual(Object.fromEntries(profiles.map((p) => [p.runId.slice(-1), p.peakCoresMilli])), { 1: 1500, 2: null });
  } finally {
    await d.close();
  }
});

test("a run with no sample is recorded unmeasured with the reader's reason; a run Transit stopped is not recorded", async () => {
  const d = await driver({ manifest: manifest({ memory: GiB }), cards: 2 });
  try {
    await d.engine.tick();
    d.launcher.end(0, { endedAt: d.clock() });
    d.launcher.end(1, { endedAt: d.clock(), stoppedByTransit: "stop", exitCode: 143 });
    await d.engine.tick();
    const profiles = await d.board.listAllRunProfiles();
    assert.deepEqual(profiles.map((p) => [p.runId, p.unmeasured, p.wholeScope, p.peakCoresMilli]), [["frm_" + "1".padStart(32, "0"), "no sample planted", null, null]]);
  } finally {
    await d.close();
  }
});

test("ceiling: max_concurrent_capsules 2 still holds with an ample host", async () => {
  const d = await driver({ manifest: manifest({ memory: GiB }), cards: 3, top: { max_concurrent_capsules: 2 } });
  try {
    const report = await d.engine.tick();
    assert.equal(entries(report, "dispatched").length, 2);
    assert.equal(entries(report, "waiting")[0]!.wait.ceiling, "project");
  } finally {
    await d.close();
  }
});

test("machine ceiling: --max-capsules 2 holds the third card with the host rules on and an ample host", async () => {
  const d = await driver({ manifest: manifest({ memory: GiB }), cards: 3, maxCapsules: 2 });
  try {
    const report = await d.engine.tick();
    assert.equal(entries(report, "dispatched").length, 2);
    const [wait] = entries(report, "waiting");
    assert.equal(wait!.wait.rule, "capacity");
    assert.equal(wait!.wait.ceiling, "machine", JSON.stringify(wait));
    assert.equal(d.launcher.launches.length, 2);
  } finally {
    await d.close();
  }
});

/** Cards 1..n of the board, by number, with the first live lease of each. */
async function leaseOfCard(board: BoardService, number: number) {
  const card = (await board.listCards()).find((c) => c.number === number)!;
  return (await board.liveLeases()).find((l) => l.cardId === card.cardId) ?? null;
}

test("idle host: a run whose caps can never fit starts on an idle machine, is measured, and its stage learns", async () => {
  // 16 GiB caps against 9 GiB available: 8 GiB is free after the reserve.
  const d = await driver({ manifest: manifest({ memory: 17179869184 }), cards: 5, host: { memAvailableBytes: 9663676416, vcpus: 64 } });
  try {
    for (let pid = 5000; pid < 5010; pid++) {
      // Each run counted as its own Murmur scope.
      const scope = `/app.slice/murmur-${pid}-0.scope`;
      d.samples.set(pid, { measured: true, memoryCurrentBytes: 1e9, memoryPeakBytes: 2e9, cpuUsec: 1_000_000, units: [scope], wholeScopes: [scope] });
    }
    const first = await d.engine.tick();
    assert.equal(entries(first, "dispatched").length, 1, JSON.stringify(first.entries, null, 2));
    assert.equal((await leaseOfCard(d.board, 1))!.memoryExpectedBytes, 17179869184);
    const waits = entries(first, "waiting");
    assert.equal(waits[0]!.wait.ceiling, "memory");
    assert.equal(waits[0]!.wait.release, "when memory frees, or once no capsule runs on this machine");

    // Cards 2 and 3 run one at a time, each on an idle machine, until three runs are measured.
    for (let i = 0; i < 3; i++) {
      d.clock.set(d.clock() + 10_000);
      d.launcher.end(i, { endedAt: d.clock() });
      const next = await d.engine.tick();
      assert.equal(entries(next, "ended").length, 1);
      if (i < 2) {
        assert.equal(entries(next, "dispatched").length, 1, `after run ${i}: ${JSON.stringify(next.entries, null, 2)}`);
        assert.equal((await leaseOfCard(d.board, i + 2))!.memoryExpectedBytes, 17179869184, "still the caps");
      } else {
        // Three measured rows: the profile is 2 GB, and the last two cards fit together.
        assert.equal(entries(next, "dispatched").length, 2, JSON.stringify(next.entries, null, 2));
        assert.equal((await leaseOfCard(d.board, 4))!.memoryExpectedBytes, 2000000000);
        assert.equal((await leaseOfCard(d.board, 5))!.memoryExpectedBytes, 2000000000);
      }
    }
    const profiles = await d.board.listRunProfiles({ address: "Work", capsuleKey: capsuleKeyOf(d.roster) });
    assert.deepEqual(profiles.map((p) => [p.memoryPeakBytes, p.unmeasured, p.wholeScope]), [
      [2e9, null, true],
      [2e9, null, true],
      [2e9, null, true],
    ]);
  } finally {
    await d.close();
  }
});

test("expected_memory: a stage's setting replaces caps that can never fit, and all three cards start together", async () => {
  const d = await driver({
    manifest: manifest({ memory: 17179869184 }),
    cards: 3,
    host: { memAvailableBytes: 9663676416, vcpus: 64 },
    work: { expected_memory: "2GiB" },
  });
  try {
    const report = await d.engine.tick();
    assert.equal(entries(report, "dispatched").length, 3, JSON.stringify(report.entries, null, 2));
    assert.deepEqual((await d.board.liveLeases()).map((l) => l.memoryExpectedBytes), [2147483648, 2147483648, 2147483648]);
  } finally {
    await d.close();
  }
  // Control: without the setting, only the first starts (on the idle machine).
  const control = await driver({ manifest: manifest({ memory: 17179869184 }), cards: 3, host: { memAvailableBytes: 9663676416, vcpus: 64 } });
  try {
    assert.equal(entries(await control.engine.tick(), "dispatched").length, 1);
  } finally {
    await control.close();
  }
});

test("never takes back: the host's memory going to 0 mid-run stops nothing, and the run is reaped as usual", async () => {
  const d = await driver({ manifest: manifest({ memory: GiB }), cards: 2, host: { memAvailableBytes: 8 * GiB } });
  try {
    assert.equal(entries(await d.engine.tick(), "dispatched").length, 2);
    d.host.facts.memAvailableBytes = 0;
    d.host.facts.vcpus = 1;
    const during = await d.engine.tick();
    assert.equal(entries(during, "dispatched").length, 0);
    assert.deepEqual(d.launcher.launches.map((l) => l.stopped), [false, false], "no run was stopped");
    assert.equal(d.launcher.running().length, 2);
    d.launcher.endAll({ endedAt: d.clock() });
    const after = await d.engine.tick();
    assert.equal(entries(after, "ended").length, 2);
    assert.deepEqual(d.launcher.launches.map((l) => l.stopped), [false, false]);
  } finally {
    await d.close();
  }
});

test("with host rules off (no host), the engine admits by count alone and writes no demand", async () => {
  const project = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  await seedCards(board, [{ title: "a", stage: "Work" }, { title: "b", stage: "Work" }]);
  const launcher = fakeLauncher({ pidOf: (i) => 7000 + i });
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(2) });
  try {
    assert.equal(entries(await engine.tick(), "dispatched").length, 2);
    assert.deepEqual((await board.liveLeases()).map((l) => l.memoryExpectedBytes), [null, null]);
    launcher.endAll();
    await engine.tick();
    assert.deepEqual((await board.listAllRunProfiles()).map((p) => p.unmeasured), ["not sampled", "not sampled"]);
  } finally {
    launcher.endAll();
    await engine.drain();
    await board.close();
  }
});
