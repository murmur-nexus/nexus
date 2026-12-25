// What each run's limits reached, from the end of a run to `nexus transit capacity`: a tick engine
// over the fake launcher, whose sessions' records folders hold traces written here. No mur, no model.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { openBoard, type BoardService, type ContentTx } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import type { CgroupSample } from "../src/transit/resources/index.js";
import { createTickEngine, formatEntry, type TickEngine, type TickReport } from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { SESSION_START, writeLimitsTrace, writeTraceText } from "./support/limitsTrace.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { fakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";

const T0 = 1_790_000_000_000;
const GiB = 2 ** 30;
const MiB = 2 ** 20;
const HEADER =
  "  what mur recorded of each limit in the newest 20 runs of the stage's present capsule; a suggested limit is the largest peak × 1.5, rounded up; nothing is changed here";
const CPU_NOTE = "; each figure is a run's average, so take the CPU limit to set from suggested limits";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

interface Driver {
  dir: string;
  board: BoardService;
  launcher: FakeLauncher;
  engine: TickEngine;
  clock: ReturnType<typeof fakeClock>;
  cardId: string;
  /** The records folder of one session of launch `i`: the lead's, or `member`'s. */
  records(i: number, member?: string): string;
  /** Ends launch `i` and reaps it. */
  end(i: number, exitCode?: number): Promise<TickReport>;
  close(): Promise<void>;
}

async function driver(spec: { stages: StageSpec[]; cards?: number; members?: string[]; sample?: CgroupSample }): Promise<Driver> {
  const project = makeRunProject({ stages: spec.stages, workspace: "none" });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-limits-reached-"));
  made.push(project.dir, project.workspaceRoot, root);
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: project.dir, clock });
  const [card] = await seedCards(board, Array.from({ length: spec.cards ?? 1 }, (_, i) => ({ title: `card ${i + 1}`, stage: spec.stages[0]!.name })));
  const launcher = fakeLauncher({ pidOf: (i) => 5000 + i, members: spec.members, recordsDir: (session) => path.join(root, session) });
  const engine = await createTickEngine({
    reports: NO_REPORT_STORE,
    board,
    preset: await loadTestPreset(project.presetFile),
    projectDir: project.dir,
    launcher,
    daemonId: dmn(1),
    clock,
    host: null,
    cgroups: { sample: () => spec.sample ?? { measured: false, reason: "no cgroup here" } },
  });
  return {
    dir: project.dir,
    board,
    launcher,
    engine,
    clock,
    cardId: card!.cardId,
    records: (i, member = "lead") => launcher.launches[i]!.sessions.find((s) => s.member === member)!.recordsDir!,
    async end(i, exitCode = 0) {
      clock.advance(60_000);
      launcher.end(i, { exitCode, endedAt: clock() });
      return engine.tick();
    },
    async close() {
      launcher.endAll({ endedAt: clock() });
      await engine.drain();
      await board.close();
    },
  };
}

async function capacity(d: Driver, ...args: string[]): Promise<string> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["capacity", ...args], { cwd: d.dir, stdout, stderr, host: null, machineFile: path.join(d.dir, "machine.sqlite") });
  assert.equal(code, 0, err);
  assert.equal(err, "");
  return out;
}

async function section(d: Driver): Promise<string[]> {
  const found = (await capacity(d)).split("\n\n").find((s) => s.startsWith("limits reached\n"));
  assert.ok(found !== undefined);
  return found.split("\n").slice(1);
}

async function stored(d: Driver) {
  return (await d.board.listAllRunProfiles()).map((p) => p.resourcesUsed);
}

async function notRead(d: Driver): Promise<Record<string, unknown>[]> {
  return (await d.board.listEvents({ cardId: d.cardId })).filter((e) => e.kind === "limits-not-read").map((e) => e.payload as Record<string, unknown>);
}

const PLAN = [
  {
    workdir_max_bytes: { peak: 104857600, limit: 107374182400 },
    cgroup_memory_bytes: { peak: 529276928, limit: 2147483648 },
    cgroup_cpu_percent: { peak: 90, limit: null },
    cgroup_pids_max: { peak: 5, limit: 1024 },
  },
  {
    workdir_max_bytes: { peak: 314572800, limit: 107374182400 },
    cgroup_memory_bytes: { peak: 1073741824, limit: 4294967296 },
    cgroup_cpu_percent: { peak: 140, limit: null },
    cgroup_pids_max: { peak: 62, limit: 1024 },
  },
];

test("Plan and Build with two runs each: capacity shows each stage's figures as text and as JSON, and writes nothing", async () => {
  const d = await driver({ stages: [{ name: "Plan" }, { name: "Build" }, { name: "Review" }, { name: "Check", script: true }, { name: "Done", roster: null }], cards: 2 });
  try {
    assert.deepEqual(await section(d), [HEADER, "  Plan  no run yet", "  Build  no run yet", "  Review  no run yet"], "a script stage has no line");

    await d.engine.tick();
    assert.equal(d.launcher.launches.length, 2);
    PLAN.forEach((used, i) => writeLimitsTrace(d.records(i), used));
    await d.end(0);
    await d.end(1);
    assert.equal(d.launcher.launches.length, 4, "both cards run Build");
    // A measured zero, a peak under a megabyte, a run without a limit, and keys mur did not measure.
    writeLimitsTrace(d.records(2), { workdir_max_bytes: { peak: 0, limit: 10 * GiB }, cgroup_pids_max: { peak: 5, limit: null } });
    writeLimitsTrace(d.records(3), { workdir_max_bytes: { peak: 500_000, limit: null } });
    await d.end(2);
    await d.end(3);
    assert.deepEqual(await stored(d), [
      [{ member: "lead", used: { workdir_max_bytes: { peak: 500_000, limit: null } } }],
      [{ member: "lead", used: { workdir_max_bytes: { peak: 0, limit: 10 * GiB }, cgroup_pids_max: { peak: 5, limit: null } } }],
      [{ member: "lead", used: PLAN[1] }],
      [{ member: "lead", used: PLAN[0] }],
    ]);

    assert.deepEqual(await section(d), [
      HEADER,
      "  Plan  recorded in 2 of 2 runs",
      "    workdir_max_bytes  2 runs: average 210 MB, largest 315 MB, limit 100 GiB, suggested 512 MiB",
      "    cgroup_memory_bytes  2 runs: average 802 MB, largest 1.1 GB, limit 2 GiB to 4 GiB, suggested 1536 MiB",
      `    cgroup_cpu_percent  2 runs: average 115%, largest 140%, no limit, suggested 250%${CPU_NOTE}`,
      "    cgroup_pids_max  2 runs: average 34, largest 62, limit 1024, suggested 96",
      "  Build  recorded in 2 of 2 runs",
      "    workdir_max_bytes  2 runs: average under 1 MB, largest under 1 MB, limit 10 GiB, none in 1 run, suggested 512 MiB",
      "    cgroup_memory_bytes  not recorded",
      "    cgroup_cpu_percent  not recorded",
      "    cgroup_pids_max  1 run: average 5, largest 5, no limit, suggested 32",
      "  Review  no run yet",
    ]);

    const text = await capacity(d, "--json");
    assert.equal(text.indexOf("\n"), text.length - 1, "one line");
    const doc = JSON.parse(text) as { stages: Record<string, { limitsReached: { runs: number; recorded: number; members: { member: string; recorded: number; keys: Record<string, unknown> }[] } }> };
    assert.deepEqual(Object.keys(doc), ["stages"]);
    assert.deepEqual(Object.keys(doc.stages), ["Plan", "Build", "Review"]);
    const figures = (runs: number, averagePeak: number, largestPeak: number, limits: [number, number] | null, runsWithoutLimit: number, suggestedLimit: number, peakIs = "largest") => ({
      runs,
      averagePeak,
      largestPeak,
      lowestLimit: limits?.[0] ?? null,
      highestLimit: limits?.[1] ?? null,
      runsWithoutLimit,
      suggestedLimit,
      peakIs,
    });
    assert.deepEqual(doc.stages.Plan, {
      limitsReached: {
        runs: 2,
        recorded: 2,
        members: [
          {
            member: "lead",
            recorded: 2,
            keys: {
              workdir_max_bytes: figures(2, 209715200, 314572800, [107374182400, 107374182400], 0, 512 * MiB),
              cgroup_memory_bytes: figures(2, 801509376, 1073741824, [2147483648, 4294967296], 0, 1536 * MiB),
              cgroup_cpu_percent: figures(2, 115, 140, null, 2, 250, "session-average"),
              cgroup_pids_max: figures(2, 34, 62, [1024, 1024], 0, 96),
            },
          },
        ],
      },
    });
    assert.deepEqual(doc.stages.Build!.limitsReached.members[0]!.keys.cgroup_memory_bytes, {
      runs: 0,
      averagePeak: null,
      largestPeak: null,
      lowestLimit: null,
      highestLimit: null,
      runsWithoutLimit: 0,
      suggestedLimit: null,
      peakIs: "largest",
    });
    assert.deepEqual(doc.stages.Review, { limitsReached: { runs: 0, recorded: 0, members: [] } });

    assert.equal(fs.existsSync(path.join(d.dir, ".nexus", "transit", "learned-limits.json")), false);
    assert.equal(fs.existsSync(path.join(d.dir, "machine.sqlite")), false);
    assert.deepEqual(await notRead(d), []);
  } finally {
    await d.close();
  }
});

test("no resources_used, {}, and no trace at all: stored null, shown as not recorded, and no event", async () => {
  const d = await driver({ stages: [{ name: "Build" }, { name: "Done", roster: null }], cards: 3 });
  try {
    await d.engine.tick();
    writeLimitsTrace(d.records(0));
    writeLimitsTrace(d.records(1), {});
    const first = await d.end(0);
    assert.deepEqual(first.entries.filter((e) => e.kind === "warning"), []);
    assert.deepEqual((await section(d)).slice(1), ["  Build  not recorded in 1 run"]);
    await d.end(1);
    await d.end(2);
    assert.deepEqual(await stored(d), [null, null, null]);
    assert.deepEqual((await section(d)).slice(1), ["  Build  not recorded in 3 runs"]);
    assert.deepEqual(JSON.parse(await capacity(d, "--json")), { stages: { Build: { limitsReached: { runs: 3, recorded: 0, members: [] } } } });
    assert.equal((await d.board.listEvents({})).filter((e) => e.kind === "limits-not-read").length, 0);
  } finally {
    await d.close();
  }
});

/** One card's run of Build, its trace written by `trace`; what became of the run and the card, without the ids that differ between two boards. */
async function outcome(trace: (records: string) => void, exitCode: number, patch?: (board: BoardService) => void) {
  const d = await driver({ stages: [{ name: "Build" }, { name: "Done", roster: null }] });
  try {
    await d.engine.tick();
    trace(d.records(0));
    patch?.(d.board);
    const report = await d.end(0, exitCode);
    const card = (await d.board.findCard({ cardId: d.cardId }))!;
    return {
      run: {
        entries: report.entries.filter((e) => e.kind !== "warning").map((e) => formatEntry(e)),
        transitions: (await d.board.listTransitions(d.cardId)).map((t) => [t.fromStage, t.toStage, t.outcome, t.exit, t.reportOutcome, t.resultSummary]),
        reports: (await d.board.listReports(d.cardId)).map((r) => [r.stage, r.outcome, r.summary]),
        card: [card.stage, card.status, card.running],
        needs: (await d.board.needsHuman()).map((n) => [n.kind, n.reason]),
      },
      warnings: report.entries.filter((e) => e.kind === "warning").map((e) => formatEntry(e)),
      stored: await stored(d),
      events: await notRead(d),
      launch: d.launcher.launches[0]!,
    };
  } finally {
    await d.close();
  }
}

const good = (records: string): void => void writeLimitsTrace(records, PLAN[0]);

const UNREADABLE: [name: string, trace: (records: string) => void, why: RegExp][] = [
  ["a resources_used that is not one", (r) => void writeLimitsTrace(r, [1]), /^resources_used is not an object$/],
  ["a peak that is no number", (r) => void writeLimitsTrace(r, { cgroup_pids_max: { peak: "9", limit: null } }), /^resources_used\.cgroup_pids_max has no valid peak$/],
  ["a last line cut short", (r) => void writeTraceText(r, `${SESSION_START}\n{"event_type":"session_e`), /^its last line is not valid JSON$/],
  ["a trace that cannot be read", (r) => void fs.mkdirSync(path.join(r, "trace.jsonl"), { recursive: true }), /^EISDIR/],
];

for (const exitCode of [0, 1]) {
  test(`an unreadable record is one event and one warning, and the run that exits ${exitCode} ends as its twin with a good record`, async () => {
    const twin = await outcome(good, exitCode);
    assert.deepEqual([twin.warnings, twin.events, twin.stored], [[], [], [[{ member: "lead", used: PLAN[0] }]]]);
    assert.deepEqual(twin.run.card, exitCode === 0 ? ["Done", "idle", false] : ["Build", "stalled", false]);
    // A stall reads the same whatever the record's fault, so one form is enough for it.
    for (const [name, trace, why] of exitCode === 0 ? UNREADABLE : UNREADABLE.slice(0, 1)) {
      const got = await outcome(trace, exitCode);
      assert.deepEqual(got.run, twin.run, name);
      assert.deepEqual(got.stored, [null], name);
      assert.equal(got.events.length, 1, name);
      const event = got.events[0]!;
      const file = path.join(got.launch.sessions[0]!.recordsDir!, "trace.jsonl");
      const runId = got.launch.runId.formationId;
      assert.match(event.why as string, why, name);
      assert.deepEqual(event, { track: "Build", stage: "Build", visit: 1, fence: 1, runId, member: "lead", sessionId: got.launch.reportSessionId, path: file, why: event.why }, name);
      assert.deepEqual(got.warnings, [`warning    stage Build  card 1: the limits run ${runId} reached at Build were not read for lead: ${event.why as string} (${file})`], name);
    }
  });
}

test("an event that cannot be written stops nothing: the warning stands and the run ends as its twin", async () => {
  const twin = await outcome(good, 0);
  const got = await outcome(UNREADABLE[0]![1], 0, (board) => {
    const write = board.write.bind(board) as (fn: (tx: ContentTx) => unknown) => Promise<unknown>;
    const refusing = (tx: ContentTx): ContentTx =>
      Object.create(tx, {
        appendEvent: {
          value: (input: Parameters<ContentTx["appendEvent"]>[0]) => {
            if (input.kind === "limits-not-read") throw new Error("no such card");
            return tx.appendEvent(input);
          },
        },
      }) as ContentTx;
    board.write = ((fn: (tx: ContentTx) => unknown) => write((tx) => fn(refusing(tx)))) as BoardService["write"];
  });
  assert.deepEqual(got.run, twin.run);
  assert.deepEqual([got.events, got.stored, got.warnings.length], [[], [null], 1]);
});

test("a two member roster: both shown under their names, and one unreadable beside one good keeps the good one", async () => {
  const d = await driver({ stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }, { name: "Done", roster: null }], cards: 2, members: ["worker"] });
  try {
    await d.engine.tick();
    const used = { workdir_max_bytes: { peak: 12_000_000, limit: 10 * GiB } };
    writeLimitsTrace(d.records(0), used);
    writeLimitsTrace(d.records(0, "worker"), { cgroup_pids_max: { peak: 7, limit: 64 } });
    await d.end(0);
    assert.deepEqual(await stored(d), [
      [
        { member: "lead", used },
        { member: "worker", used: { cgroup_pids_max: { peak: 7, limit: 64 } } },
      ],
    ]);
    writeLimitsTrace(d.records(1), used);
    writeLimitsTrace(d.records(1, "worker"), "x");
    const report = await d.end(1);
    assert.deepEqual((await stored(d))[0], [{ member: "lead", used }]);
    const warnings = report.entries.filter((e) => e.kind === "warning");
    assert.equal(warnings.length, 1);
    assert.match(formatEntry(warnings[0]!), /were not read for worker: resources_used is not an object/);
    const nothing = ["workdir_max_bytes", "cgroup_memory_bytes", "cgroup_cpu_percent", "cgroup_pids_max"].map((k) => `      ${k}  not recorded`);
    assert.deepEqual((await section(d)).slice(1), [
      "  Panel  recorded in 2 of 2 runs",
      "    lead  recorded in 2 runs",
      "      workdir_max_bytes  2 runs: average 12 MB, largest 12 MB, limit 10 GiB, suggested 512 MiB",
      ...nothing.slice(1),
      "    worker  recorded in 1 run",
      ...nothing.slice(0, 3),
      "      cgroup_pids_max  1 run: average 7, largest 7, limit 64, suggested 32",
    ]);
  } finally {
    await d.close();
  }
});

test("mur's figures are stored whether or not nexus measured the run's cgroup", async () => {
  const measured: CgroupSample = { measured: true, memoryCurrentBytes: 1e9, memoryPeakBytes: 2e9, cpuUsec: 1_000_000, units: ["/x"], wholeScopes: [] };
  for (const [sample, unmeasured] of [[undefined, "no cgroup here"], [measured, null]] as const) {
    const d = await driver({ stages: [{ name: "Build" }, { name: "Done", roster: null }], sample });
    try {
      await d.engine.tick();
      good(d.records(0));
      await d.end(0);
      const [profile] = await d.board.listAllRunProfiles();
      assert.deepEqual([profile!.unmeasured, profile!.resourcesUsed], [unmeasured, [{ member: "lead", used: PLAN[0] }]]);
    } finally {
      await d.close();
    }
  }
});
