// `nexus transit capacity` and the `waiting on capacity` section of `status`
//, in process, on a board whose first run holds the host's memory;
// and `--max-capsules auto|<n>` on the drivers.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { PassThrough } from "node:stream";

import { openBoard, openMachineBudget, type BoardService, type MachineCapsuleBudget } from "../src/transit/board/index.js";
import { CAPACITY_WAITING_HEADER } from "../src/transit/statusView.js";
import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import type { HostFacts, HostProbe } from "../src/transit/resources/index.js";
import { createTickEngine, type TickEngine } from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { makeProject } from "./support/transitBoard.js";
import { AGENT_MANIFEST, dmn, loadTestPreset, makeRunProject, seedCards, type RunProject } from "./support/transitRun.js";

const GiB = 2 ** 30;
const LEARNED_FROM = "from .nexus/transit/learned-limits.json; delete it, or an entry, or --set the parameter, to undo";

function probe(facts: Partial<HostFacts>): HostProbe {
  return { read: () => ({ memAvailableBytes: 5 * GiB, memoryUnknown: null, memTotalBytes: 16 * GiB, vcpus: 4, source: "measured", ...facts }) };
}

async function cli(cwd: string, args: string[], io: Partial<TransitCliIo> = {}): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(args, { cwd, stdout, stderr, ...io });
  return { code, out, err };
}

interface Busy {
  project: RunProject;
  board: BoardService;
  machine: MachineCapsuleBudget;
  machineFile: string;
  launcher: FakeLauncher;
  engine: TickEngine;
  host: HostProbe;
  close(): Promise<void>;
}

/** Card 1 runs Work and holds its 3 GiB of caps; cards 2 and 3 wait on memory. */
async function busyBoard(): Promise<Busy> {
  const project = makeRunProject({
    stages: [{ name: "Work" }, { name: "Done", roster: null }],
    manifest: `${AGENT_MANIFEST}capabilities:\n  resources:\n    cgroup_memory_bytes: ${3 * GiB}\n`,
  });
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  await seedCards(board, [
    { title: "first", stage: "Work" },
    { title: "second", stage: "Work" },
    { title: "third", stage: "Work" },
  ]);
  const host = probe({});
  const machineFile = path.join(makeProject("cli-capacity-machine"), "machine.sqlite");
  const machine = await openMachineBudget({ file: machineFile, daemonId: dmn(1), maxConcurrentCapsules: null, host });
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1), machine, host });
  const report = await engine.tick();
  assert.equal(launcher.launches.length, 1, JSON.stringify(report.entries, null, 2));
  return {
    project,
    board,
    machine,
    machineFile,
    launcher,
    engine,
    host,
    async close() {
      launcher.endAll();
      await engine.drain();
      await machine.close();
      await board.close();
    },
  };
}

const MEMORY_WAIT =
  "capacity: memory: this run may need 3.2 GB; 1.1 GB is free after a 1 GiB reserve and what running capsules may still use; " +
  "released when memory frees, or once no capsule runs on this machine";

test("capacity prints the host, what running capsules hold, each stage's profile, and the cards waiting on capacity", async () => {
  const busy = await busyBoard();
  try {
    const run = await cli(busy.project.dir, ["capacity"], { host: busy.host, machineFile: busy.machineFile });
    assert.equal(run.code, 0, run.err);
    const sections = run.out.split("\n\n");
    assert.deepEqual(sections.map((s) => s.split("\n")[0]), ["host", "running", "profiles", "limits reached", "suggested limits", "learned limits", CAPACITY_WAITING_HEADER]);
    const [host, running, profiles, , , learned, waiting] = sections;
    assert.match(host!, /^ {2}memory {2}5\.4 GB available of 17\.2 GB; reserve 1 GiB \(capacity\.memory_reserve\)$/m);
    assert.match(host!, /^ {2}cpu {2}4 vCPUs × 1\.25 = 5\.0 cores \(capacity\.cpu_factor\)$/m);
    assert.match(host!, /^ {2}measurement {2}(runs are measured from their cgroup; a run in its own Murmur scope is counted whole, the supervisor's helper processes included; mur's own launching process is not counted when it runs outside that scope|unavailable: .+; expected peaks are each capsule's caps)$/m);
    assert.match(running!, /^ {2}#1 "first" \(Work\) {2}holds unknown, may still use 3\.2 GB, 1\.0 cores, running \d+s$/m);
    assert.match(running!, /^ {2}total {2}1 run hold 0\.0 GB measured, may still use 3\.2 GB, 1\.0 cores expected$/m);
    assert.equal(profiles, "profiles\n  Work  caps (0 of 3 runs measured): 3 GiB, 1.0 cores");
    assert.equal(learned, `learned limits\n  ${LEARNED_FROM}\n  (none)`);
    assert.equal(waiting, `${CAPACITY_WAITING_HEADER}\n  #2 "second" (Work): ${MEMORY_WAIT}\n  #3 "third" (Work): ${MEMORY_WAIT}\n`);
  } finally {
    await busy.close();
  }
});

test("capacity under NEXUS_TRANSIT_HOST_FACTS says the facts are not measured; with no run and no machine file it lists none", async () => {
  const project = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
  const board = await openBoard({ projectDir: project.dir });
  await board.close();
  const factsFile = path.join(makeProject("cli-capacity-facts"), "host.json");
  (await import("node:fs")).writeFileSync(factsFile, JSON.stringify({ memAvailableBytes: 8e9, memTotalBytes: 16e9, vcpus: 2 }));
  const { defaultHostProbe } = await import("../src/transit/resources/index.js");
  const machineFile = path.join(makeProject("cli-capacity-none"), "machine.sqlite");
  const run = await cli(project.dir, ["capacity"], { host: defaultHostProbe({ NEXUS_TRANSIT_HOST_FACTS: factsFile }), machineFile });
  assert.equal(run.code, 0, run.err);
  assert.ok(run.out.startsWith(`host\n  host facts from NEXUS_TRANSIT_HOST_FACTS ${factsFile}, not measured\n  memory  8.0 GB available of 16.0 GB;`), run.out);
  assert.ok(run.out.includes("\nrunning\n  (none)\n"), run.out);
  assert.ok(run.out.includes("\nprofiles\n  Work  caps (0 of 3 runs measured): 4 GiB, 1.0 cores\n"), run.out);
  assert.ok(run.out.endsWith(`${CAPACITY_WAITING_HEADER}\n  (none)\n`), run.out);
  assert.equal((await import("node:fs")).existsSync(machineFile), false, "capacity never creates the machine file");
});

test("capacity: memory not checked when the host facts give no memAvailableBytes; an expected_memory stage says so in its profile", async () => {
  const fs = await import("node:fs");
  const { parse, stringify } = await import("yaml");
  const project = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
  const doc = parse(fs.readFileSync(project.presetFile, "utf8")) as { stages: Record<string, unknown>[] };
  doc.stages[0]!.expected_memory = "6GiB";
  fs.writeFileSync(project.presetFile, stringify(doc));
  const board = await openBoard({ projectDir: project.dir });
  await board.close();
  const factsFile = path.join(makeProject("cli-capacity-unknown"), "host.json");
  fs.writeFileSync(factsFile, JSON.stringify({ memAvailableBytes: null, memTotalBytes: 16e9, vcpus: 2 }));
  const { defaultHostProbe } = await import("../src/transit/resources/index.js");
  const machineFile = path.join(makeProject("cli-capacity-unknown-machine"), "machine.sqlite");
  const run = await cli(project.dir, ["capacity"], { host: defaultHostProbe({ NEXUS_TRANSIT_HOST_FACTS: factsFile }), machineFile });
  assert.equal(run.code, 0, run.err);
  assert.ok(
    run.out.includes(
      `\n  memory  not checked: NEXUS_TRANSIT_HOST_FACTS ${factsFile} gives no memAvailableBytes; 16.0 GB total; reserve 1 GiB (capacity.memory_reserve)\n`,
    ),
    run.out,
  );
  assert.ok(run.out.includes("\nprofiles\n  Work  expected_memory (0 of 3 runs measured): 6 GiB, 1.0 cores\n"), run.out);
});

test("status lists the cards waiting on capacity after the resolved section and before the running one, and omits the section when none waits", async () => {
  const busy = await busyBoard();
  try {
    const run = await cli(busy.project.dir, ["status"], { host: busy.host, machineFile: busy.machineFile });
    assert.equal(run.code, 0, run.err);
    const at = run.out.indexOf(`\n${CAPACITY_WAITING_HEADER}\n`);
    assert.ok(at >= 0, run.out);
    assert.ok(run.out.includes(`${CAPACITY_WAITING_HEADER}\n#2 "second" (Work): ${MEMORY_WAIT}\n#3 "third" (Work): ${MEMORY_WAIT}\n`), run.out);
    assert.ok(run.out.indexOf("\nrunning\n") > at, "running comes after");

    const roomy = await cli(busy.project.dir, ["status"], { host: probe({ memAvailableBytes: 64 * GiB }), machineFile: busy.machineFile });
    assert.equal(roomy.code, 0, roomy.err);
    assert.ok(!roomy.out.includes(CAPACITY_WAITING_HEADER), roomy.out);
    assert.ok(roomy.out.includes("\nrunning\n"), roomy.out);
  } finally {
    await busy.close();
  }
});

test("--max-capsules auto is no count ceiling; 0 and lots are usage errors naming both forms", async () => {
  const project = makeRunProject({ stages: [{ name: "Build", script: true }, { name: "Done", roster: null }] });
  const machineFile = path.join(makeProject("cli-capacity-auto"), "machine.sqlite");
  const auto = await cli(project.dir, ["tick", "--max-capsules", "auto"], { machineFile, cgroups: null });
  assert.equal(auto.code, 0, auto.err);
  for (const bad of ["0", "lots", "2.5"]) {
    const run = await cli(project.dir, ["run", "--max-capsules", bad], { machineFile });
    assert.equal(run.code, 2, bad);
    assert.match(run.err, new RegExp(`^nexus transit run: --max-capsules must be a positive integer or auto, got "${bad.replace(".", "\\.")}"$`, "m"));
  }
});

test("capacity --help prints the usage with capacity in it; an unknown flag is a usage error; no board or preset exits 1", async () => {
  const project = makeRunProject({ stages: [{ name: "Work" }] });
  const help = await cli(project.dir, ["capacity", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.out, /\$ nexus transit capacity \[--project <dir>\] \[--preset <file>\] \[--json\]/);
  assert.match(help.out, /^ {4}capacity What the host can carry/m);
  const unknown = await cli(project.dir, ["capacity", "--frobnicate"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /^nexus transit capacity: /m);
  const extra = await cli(project.dir, ["capacity", "now"]);
  assert.equal(extra.code, 2);

  const noBoard = await cli(project.dir, ["capacity"]);
  assert.equal(noBoard.code, 1);
  assert.match(noBoard.err, /no board in/);
  const board = await openBoard({ projectDir: project.dir });
  await board.close();
  const noPreset = await cli(project.dir, ["capacity", "--preset", "elsewhere.yaml"]);
  assert.equal(noPreset.code, 1);
  assert.match(noPreset.err, /no preset at /);

  const listed = await cli(project.dir, ["--help"]);
  assert.match(listed.out, /--max-capsules auto\|<n>/);
});

/** The `profiles` section of `capacity` on a board holding `profiles` for Work's capsule; `expectedMemory` sets the stage's expected_memory. */
async function profilesWith(
  profiles: { wholeScope?: boolean | null; unmeasured?: string; leftOut?: [processes: number, bytes: number | null] }[],
  expectedMemory?: string,
): Promise<string> {
  const fs = await import("node:fs");
  const { parse, stringify } = await import("yaml");
  const { capsuleKeyOf } = await import("../src/transit/resources/index.js");
  const project = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
  if (expectedMemory !== undefined) {
    const doc = parse(fs.readFileSync(project.presetFile, "utf8")) as { stages: Record<string, unknown>[] };
    doc.stages[0]!.expected_memory = expectedMemory;
    fs.writeFileSync(project.presetFile, stringify(doc));
  }
  const board = await openBoard({ projectDir: project.dir });
  try {
    const T0 = 1_790_000_000_000;
    for (const [i, p] of profiles.entries()) {
      const measured = p.unmeasured === undefined;
      await board.recordRunProfile({
        cardId: "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b",
        stage: "Work",
        address: "Work",
        capsuleKey: capsuleKeyOf({ kind: "roster", dir: project.roster, file: path.join(project.roster, "roster.yaml") }),
        runId: `ses_${i}`,
        fence: i + 1,
        startedAt: T0 + i * 60_000,
        endedAt: T0 + i * 60_000 + 10_000,
        memoryPeakBytes: measured ? 2e9 : null,
        cpuUsec: measured ? 15_000_000 : null,
        rampMs: measured ? 4_000 : null,
        unmeasured: measured ? null : p.unmeasured!,
        wholeScope: measured ? (p.wholeScope ?? null) : null,
        leftOutProcesses: p.leftOut?.[0] ?? null,
        leftOutBytes: p.leftOut?.[1] ?? null,
      });
    }
  } finally {
    await board.close();
  }
  const machineFile = path.join(makeProject("cli-capacity-scope"), "machine.sqlite");
  const run = await cli(project.dir, ["capacity"], { host: probe({}), machineFile });
  assert.equal(run.code, 0, run.err);
  return run.out.split("\n\n").find((s) => s.startsWith("profiles\n"))!;
}

const HELPERS = "the supervisor's helper processes";
const FOREIGN = "cgroup /app.slice/shared.scope also holds pid 51 (editor --wait notes.txt), which is not part of this run";

test("capacity's measurement line says a run in its own Murmur scope is counted whole", async () => {
  const { probeMeasurement } = await import("../src/transit/resources/index.js");
  const project = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
  await (await openBoard({ projectDir: project.dir })).close();
  const run = await cli(project.dir, ["capacity"], { host: probe({}), machineFile: path.join(makeProject("cli-capacity-m"), "machine.sqlite") });
  assert.equal(run.code, 0, run.err);
  const line = run.out.split("\n").find((l) => l.startsWith("  measurement  "));
  const measurement = probeMeasurement();
  assert.equal(
    line,
    measurement.available
      ? "  measurement  runs are measured from their cgroup; a run in its own Murmur scope is counted whole, the supervisor's helper processes included; mur's own launching process is not counted when it runs outside that scope"
      : `  measurement  unavailable: ${measurement.reason}; expected peaks are each capsule's caps`,
  );
});

test("capacity's profile line says when measured runs were counted as their whole Murmur scope", async () => {
  const tail = "peak 2.0 GB, 1.5 cores, ramp 4 s, spacing 4 s (learned from 3 runs)";
  assert.equal(
    await profilesWith([{ wholeScope: true }, { wholeScope: true }, { wholeScope: true }]),
    `profiles\n  Work  measured from 3 runs, each counted as its whole Murmur scope with ${HELPERS}: ${tail}`,
  );
  assert.equal(
    await profilesWith([{ wholeScope: true }, { wholeScope: false }, { wholeScope: true }]),
    `profiles\n  Work  measured from 3 runs, 2 counted as their whole Murmur scope with ${HELPERS}: ${tail}`,
  );
  assert.equal(
    await profilesWith([{ wholeScope: false }, { wholeScope: false }, {}]),
    `profiles\n  Work  measured from 3 runs: ${tail}`,
    "none counted whole (and a row from before content schema v14): unchanged",
  );
});

test("capacity's profile line under expected_memory or caps counts the measured runs taken as their whole Murmur scope", async () => {
  assert.equal(
    await profilesWith([{ unmeasured: FOREIGN }, { wholeScope: true }, { unmeasured: FOREIGN }], "6GiB"),
    `profiles\n  Work  expected_memory (1 of 3 runs measured): 6 GiB, 1.0 cores; 1 measured run counted as its whole Murmur scope with ${HELPERS}; last unmeasured: ${FOREIGN}`,
  );
  assert.equal(
    await profilesWith([{ unmeasured: FOREIGN }, { wholeScope: true }, { unmeasured: FOREIGN }]),
    `profiles\n  Work  caps (1 of 3 runs measured): 4 GiB, 1.0 cores; 1 measured run counted as its whole Murmur scope with ${HELPERS}; last unmeasured: ${FOREIGN}`,
  );
  assert.equal(
    await profilesWith([{ wholeScope: true }, { unmeasured: FOREIGN }, { wholeScope: true }]),
    `profiles\n  Work  caps (2 of 3 runs measured): 4 GiB, 1.0 cores; 2 measured runs counted as their whole Murmur scope with ${HELPERS}; last unmeasured: ${FOREIGN}`,
  );
  assert.equal(
    await profilesWith([{ unmeasured: FOREIGN }, { wholeScope: false }, { unmeasured: FOREIGN }]),
    `profiles\n  Work  caps (1 of 3 runs measured): 4 GiB, 1.0 cores; last unmeasured: ${FOREIGN}`,
  );
});

test("capacity's profile line says what the measured runs left out: how many processes, in how many runs, and the most memory they held", async () => {
  const own = { wholeScope: true };
  const one = `1 measured run counted as its whole Murmur scope with ${HELPERS}`;
  const two = `2 measured runs counted as their whole Murmur scope with ${HELPERS}`;
  assert.equal(
    await profilesWith([{ ...own, leftOut: [1, 45_056_000] }]),
    `profiles\n  Work  caps (1 of 3 runs measured): 4 GiB, 1.0 cores; ${one}; mur's own launching process not counted in 1 run (outside the scope, up to 45 MB)`,
  );
  assert.equal(
    await profilesWith([{ ...own, leftOut: [1, null] }, { unmeasured: FOREIGN }, { ...own, leftOut: [1, 9_700_000] }], "6GiB"),
    `profiles\n  Work  expected_memory (2 of 3 runs measured): 6 GiB, 1.0 cores; ${two}; mur's own launching process not counted in 2 runs (outside the scope, up to 10 MB); last unmeasured: ${FOREIGN}`,
  );
  assert.equal(
    await profilesWith([{ ...own, leftOut: [1, null] }]),
    `profiles\n  Work  caps (1 of 3 runs measured): 4 GiB, 1.0 cores; ${one}; mur's own launching process not counted in 1 run (outside the scope)`,
  );
  const tail = "peak 2.0 GB, 1.5 cores, ramp 4 s, spacing 4 s (learned from 3 runs)";
  assert.equal(
    await profilesWith([{ ...own, leftOut: [1, 45_056_000] }, { ...own, leftOut: [3, 2e7] }, own]),
    `profiles\n  Work  measured from 3 runs, each counted as its whole Murmur scope with ${HELPERS}: ${tail}; up to 3 processes of the run, mur's own launching one among them, not counted in 2 runs (outside the scope, up to 45 MB)`,
  );
});

test("formatMB rounds to whole megabytes and never goes below 0", async () => {
  const { formatMB } = await import("../src/transit/resources/index.js");
  assert.deepEqual([45_056_000, 499_999, 500_000, 0, -5e6].map(formatMB), ["45 MB", "0 MB", "1 MB", "0 MB", "0 MB"]);
});

// f3316fa8: the memory limits the board learned, after suggested limits.
function learnedSection(out: string): string {
  const section = out.split("\n\n").find((s) => s.startsWith("learned limits\n"));
  assert.ok(section !== undefined, out);
  return section;
}

test("capacity's learned limits: one line per entry in preset address order, others after and sorted, and the host's ceiling when a limit is above it", async () => {
  const fs = await import("node:fs");
  const project = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
  const board = await openBoard({ projectDir: project.dir });
  await board.close();
  fs.writeFileSync(
    path.join(project.dir, ".nexus", "transit", "learned-limits.json"),
    JSON.stringify({
      schema: 1,
      memory: {
        Zed: { "mr-z": { limitBytes: GiB, reachedBytes: GiB / 2 } },
        Alpha: { "mr-a": { limitBytes: 2 * GiB, reachedBytes: GiB } },
        Work: { "mr-work": { limitBytes: 4 * GiB, reachedBytes: 2 * GiB }, "mr-big": { limitBytes: 64 * GiB, reachedBytes: 32 * GiB } },
      },
    }),
  );
  const machineFile = path.join(makeProject("cli-capacity-learned"), "machine.sqlite");
  // 16 GiB less the 1 GiB reserve: this host gives at most 15 GiB.
  const run = await cli(project.dir, ["capacity"], { host: probe({}), machineFile });
  assert.equal(run.code, 0, run.err);
  assert.equal(
    learnedSection(run.out),
    [
      "learned limits",
      `  ${LEARNED_FROM}`,
      "  Work  mr-big  learned: 64 GiB after a run reached 32 GiB; this host gives at most 15 GiB, so runs here start at 15 GiB",
      "  Work  mr-work  learned: 4 GiB after a run reached 2 GiB",
      "  Alpha  mr-a  learned: 2 GiB after a run reached 1 GiB",
      "  Zed  mr-z  learned: 1 GiB after a run reached 512 MiB",
    ].join("\n"),
  );
  // With the host rules off there is no ceiling to name.
  const off = await cli(project.dir, ["capacity"], { host: null, machineFile });
  assert.equal(off.code, 0, off.err);
  assert.ok(learnedSection(off.out).includes("\n  Work  mr-big  learned: 64 GiB after a run reached 32 GiB\n"), off.out);
});

test("capacity's learned limits: a file that does not read says why, and capacity still exits 0", async () => {
  const fs = await import("node:fs");
  const project = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
  const board = await openBoard({ projectDir: project.dir });
  await board.close();
  fs.writeFileSync(path.join(project.dir, ".nexus", "transit", "learned-limits.json"), JSON.stringify({ schema: 7, memory: {} }));
  const machineFile = path.join(makeProject("cli-capacity-learned-bad"), "machine.sqlite");
  const run = await cli(project.dir, ["capacity"], { host: probe({}), machineFile });
  assert.equal(run.code, 0, run.err);
  assert.equal(learnedSection(run.out), `learned limits\n  ${LEARNED_FROM}\n  not read: its schema is 7, and this nexus reads schema 1`);
});
