// f3316fa8: a card killed at its memory limit runs again with more memory. The tick engine
// over a board installed from tests/fixtures/preset-packages/memory-raise (Build binds the one
// member roster rosters/build; its limit is the `auto: memory` parameter build_memory_bytes),
// with planted cgroup samples, a fake host and the fake launcher. d565e242 (S9): every model stage
// is a team, so the raised limit goes through a launch copy of the roster under the system temp
// folder; nothing in the project is written. No mur, no model, no real cgroup: the real kill is
// transitRun.memoryRaise.cgroup.test.ts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse, stringify } from "yaml";

import { retryTx } from "../src/transit/intervene/writes.js";
import { shellQuote } from "../src/transit/host/shell.js";
import { LEARNED_LIMITS_FILE, capsuleKeyOf, readLearnedLimits } from "../src/transit/resources/index.js";
import { readRoster } from "../src/transit/preset/rosterMembers.js";
import { formatEntry, transitContextId, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import {
  BUILD_MANIFEST,
  GiB,
  MEMORY_RAISE_FIXTURE,
  entriesOf,
  installedProject,
  pidOf,
  raiseDriver,
  scopeSample,
  scratchDir,
  stubMur,
  transitPath,
  type RaiseDriver,
} from "./support/memoryRaise.js";

const made: string[] = [];
const mur = stubMur();
after(() => {
  mur.restore();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/** The board's learned limit for Build's mr-builder; null when none, or the file does not read. */
function learnedAt(dir: string, address = "Build"): number | null {
  const read = readLearnedLimits(transitPath(dir));
  return read.ok ? (read.limits.memory[address]?.["mr-builder"]?.limitBytes ?? null) : null;
}

async function project(name: string, opts: Parameters<typeof installedProject>[1]): Promise<string> {
  const dir = await installedProject(name, opts);
  made.push(dir);
  return dir;
}

async function events(d: RaiseDriver, kind: string): Promise<Record<string, unknown>[]> {
  return (await d.board.listEvents({ cardId: d.cardId })).filter((e) => e.kind === kind).map((e) => e.payload as Record<string, unknown>);
}

function formation(d: RaiseDriver, i: number) {
  const launch = d.launcher.launches[i];
  assert.ok(launch !== undefined && launch.kind === "formation", `launch ${i}`);
  return launch.request;
}

/** The manifest of the lead of the roster launch `i` ran. */
function leadManifest(d: RaiseDriver, i: number): string {
  const lead = readRoster(path.join(formation(d, i).rosterDir, "roster.yaml")).members.find((m) => m.entry)!;
  assert.ok(lead.form === "source", `launch ${i}: a source: lead`);
  return lead.manifest;
}

/** The cgroup_memory_bytes of the lead's manifest in the roster launch `i` ran. */
function launchedMemory(d: RaiseDriver, i: number): unknown {
  const manifest = parse(fs.readFileSync(leadManifest(d, i), "utf8")) as { capabilities: { resources: { cgroup_memory_bytes: unknown } } };
  return manifest.capabilities.resources.cgroup_memory_bytes;
}

function kinds(entries: readonly TickEntry[]): string[] {
  return entries.map((e) => e.kind);
}

test("S2: an auto limit the kernel killed the run at is raised 2 GiB → 4 GiB, learned, and run again under the same conversation; the card advances after", async () => {
  const dir = await project("s2", { installGiB: 5 });
  const d = await raiseDriver(dir, { hostGiB: 32 });
  try {
    const installed = transitPath(dir, ...BUILD_MANIFEST.split("/"));
    const roster = transitPath(dir, "rosters", "build");
    // The board's own folder is left out: doltlite makes and removes lock files in it as it writes.
    const projectFiles = (): string[] =>
      fs
        .readdirSync(transitPath(dir), { recursive: true })
        .map(String)
        .filter((f) => f !== "board" && !f.startsWith(`board${path.sep}`))
        .sort();
    const before = projectFiles();
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 2e9, 1));
    const first = await d.engine.tick();
    assert.deepEqual(kinds(first.entries), ["dispatched"], JSON.stringify(first.entries, null, 2));
    assert.equal(formation(d, 0).rosterDir, roster, "the auto limit launches the installed roster");
    assert.equal(leadManifest(d, 0), installed);
    assert.deepEqual((await events(d, "capsule-starting"))[0]!.memoryLimit, { bytes: 2 * GiB, source: "auto" });
    assert.equal((await events(d, "capsule-starting"))[0]!.launchCopy, undefined, "no launch copy without a raise");

    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    const second = await d.engine.tick();
    assert.deepEqual(kinds(second.entries), ["ended", "memory-raised", "dispatched"], JSON.stringify(second.entries, null, 2));
    const [raised] = entriesOf(second, "memory-raised");
    assert.equal(
      formatEntry(raised!),
      "raised     card 1  Build  memory 2 GiB to 4 GiB, peak 2.0 GB, after the kernel killed a process at the limit; runs again; learned for next time",
    );

    // The run's end records the kill; the card stayed idle where it was, with its report.
    const [done] = await events(d, "formation-stop");
    assert.deepEqual(done!.memoryLimit, { bytes: 2 * GiB, source: "auto", reached: { by: "cgroup", oomKills: 1, peakBytes: 2e9 } });
    const [event] = await events(d, "memory-raised");
    assert.deepEqual(event, {
      track: "Build",
      stage: "Build",
      visit: 1,
      fence: 1,
      runId: d.launcher.launches[0]!.runId.formationId,
      capsule: "mr-builder",
      fromBytes: 2 * GiB,
      toBytes: 4 * GiB,
      peakBytes: 2e9,
      by: "cgroup",
      oomKills: 1,
      outcome: "failed",
      rerun: true,
      raisesThisVisit: 1,
    });
    assert.equal((await events(d, "card-reported")).length, 1);
    assert.deepEqual(await events(d, "card-stalled"), []);
    assert.deepEqual(await d.board.needsHuman(), [], "a raise needs no person");

    // Learned for next time, in the exact shape.
    assert.equal(
      fs.readFileSync(transitPath(dir, LEARNED_LIMITS_FILE), "utf8"),
      '{\n  "schema": 1,\n  "memory": {\n    "Build": {\n      "mr-builder": {\n        "limitBytes": 4294967296,\n        "reachedBytes": 2147483648\n      }\n    }\n  }\n}\n',
    );

    // Run again at 4 GiB, from a launch copy of the roster under the system temp folder, under the card's own conversation.
    const again = formation(d, 1);
    const copy = path.dirname(again.rosterDir);
    assert.equal(path.dirname(copy), fs.realpathSync(os.tmpdir()));
    assert.match(path.basename(copy), /^nexus-roster-[0-9a-f]{24}$/);
    assert.equal(again.rosterDir, path.join(copy, "roster"));
    assert.equal(fs.statSync(copy).mode & 0o777, 0o700, "the copy is private");
    assert.equal(leadManifest(d, 1), path.join(copy, "members", "builder", "murmur.yaml"));
    assert.equal(launchedMemory(d, 1), 4 * GiB);
    // The member's other files are links to the installed ones, .murmur/ among them when present; nothing is copied but the two rewritten files.
    for (const name of fs.readdirSync(path.dirname(installed))) {
      if (name === "murmur.yaml") continue;
      const linked = path.join(copy, "members", "builder", name);
      assert.ok(fs.lstatSync(linked).isSymbolicLink(), `${name} is linked`);
      assert.equal(fs.realpathSync(linked), fs.realpathSync(path.join(path.dirname(installed), name)));
    }
    assert.equal(fs.readFileSync(installed, "utf8").includes("2147483648"), true, "the installed manifest is never written");
    assert.deepEqual(projectFiles().filter((f) => f !== LEARNED_LIMITS_FILE), before, "nothing in the project is written but the learned limit");
    const { boardId } = await d.board.info();
    assert.equal(again.contextId, transitContextId(boardId, d.cardId, "Build"));
    assert.equal(again.contextId, formation(d, 0).contextId);
    const starting = await events(d, "capsule-starting");
    assert.deepEqual(starting[1]!.memoryLimit, { bytes: 4 * GiB, source: "learned" });
    assert.equal(starting[1]!.launchCopy, copy);
    assert.equal(starting[1]!.roster, roster, "the event names the installed roster");
    const formationStart = await events(d, "formation-start");
    assert.deepEqual(formationStart[1]!.memoryLimit, { bytes: 4 * GiB, source: "learned" });
    assert.equal(formationStart[1]!.launchCopy, copy);
    assert.equal(starting[1]!.visit, 1, "the same visit");

    // The run at 4 GiB passes and the card moves on.
    d.samples.set(pidOf(1), scopeSample(pidOf(1), 2.5e9));
    d.launcher.end(1, { exitCode: 0, endedAt: d.clock() });
    const third = await d.engine.tick();
    assert.deepEqual(kinds(third.entries), ["ended", "advanced"], JSON.stringify(third.entries, null, 2));
    assert.deepEqual((await events(d, "formation-stop"))[1]!.memoryLimit, { bytes: 4 * GiB, source: "learned", reached: null });
    assert.equal((await d.board.getCard(d.cardId)).stage, "Done");

    // Both runs' profiles are the installed roster's: the raise started no new profile.
    const key = capsuleKeyOf({ kind: "roster", dir: roster, file: path.join(roster, "roster.yaml") });
    const profiles = await d.board.listRunProfiles({ address: "Build", capsuleKey: key });
    assert.equal(profiles.length, 2);
    assert.equal(new Set(profiles.map((p) => p.capsuleKey)).size, 1);
  } finally {
    await d.close();
  }
});

test("S9: a member folder without the murmur.lock the launch copy links stalls the raised run before launch, naming the member and the file", async () => {
  const dir = await project("s9-lock", { installGiB: 5 });
  const d = await raiseDriver(dir, { hostGiB: 32 });
  try {
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 2e9, 1));
    await d.engine.tick();
    const folder = path.dirname(transitPath(dir, ...BUILD_MANIFEST.split("/")));
    fs.unlinkSync(path.join(folder, "murmur.lock"));
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    const report = await d.engine.tick();
    assert.deepEqual(kinds(report.entries), ["ended", "memory-raised", "stalled"], JSON.stringify(report.entries, null, 2));
    const [stall] = entriesOf(report, "stalled");
    assert.match(stall!.reason, /the launch copy of the roster with the learned memory limit could not be prepared: /);
    assert.match(stall!.reason, /member builder: .*capsules\/builder holds no murmur\.lock, which the launch copy links; run mur install in /);
    assert.equal(d.launcher.launches.length, 1, "nothing was launched");
    assert.equal(learnedAt(dir), 4 * GiB, "the raise is still learned");
  } finally {
    await d.close();
  }
});

test("S3: a limit set with --set is never raised: the stall names the limit, the peak and the exact install command that raises it", async () => {
  const dir = await project("s3", { installGiB: 5, sets: { build_memory_bytes: String(2 * GiB) } });
  const d = await raiseDriver(dir, { hostGiB: 32 });
  try {
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 2e9, 1));
    await d.engine.tick();
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    const report = await d.engine.tick();
    assert.deepEqual(kinds(report.entries), ["ended", "stalled"], JSON.stringify(report.entries, null, 2));
    const command = shellQuote(["nexus", "transit", "preset", "install", MEMORY_RAISE_FIXTURE, "--project", dir, "--set", `build_memory_bytes=${4 * GiB}`]);
    const [stall] = entriesOf(report, "stalled");
    assert.ok(
      stall!.reason.endsWith(
        `; the run reached its memory limit of 2 GiB (peak 2.0 GB) and the kernel killed a process in it; build_memory_bytes was set with --set, so the board leaves it: ${command} raises it`,
      ),
      stall!.reason,
    );
    assert.deepEqual((await events(d, "formation-stop"))[0]!.memoryLimit, { bytes: 2 * GiB, source: "set", reached: { by: "cgroup", oomKills: 1, peakBytes: 2e9 } });
    assert.deepEqual(await events(d, "memory-raised"), []);
    assert.equal(fs.existsSync(transitPath(dir, LEARNED_LIMITS_FILE)), false, "nothing is learned");
    assert.equal(d.launcher.launches.length, 1);
    assert.equal((await d.board.needsHuman()).length, 1, "the stall needs a person");
  } finally {
    await d.close();
  }
});

test("S3: a manifest edited by hand is left too, and the stall says which line of which file raises it", async () => {
  const dir = await project("s3-edit", { installGiB: 5 });
  const manifest = transitPath(dir, ...BUILD_MANIFEST.split("/"));
  fs.writeFileSync(manifest, `${fs.readFileSync(manifest, "utf8")}# tuned by hand\n`);
  const d = await raiseDriver(dir, { hostGiB: 32 });
  try {
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 3e9, 2));
    await d.engine.tick();
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    const report = await d.engine.tick();
    const [stall] = entriesOf(report, "stalled");
    assert.ok(stall, JSON.stringify(report.entries, null, 2));
    // max(2 × 2 GiB, 3.0 GB × 1.5 = 4.5 GB) rounds up to 4.5 GiB.
    assert.ok(
      stall.reason.endsWith(
        `; the run reached its memory limit of 2 GiB (peak 3.0 GB) and the kernel killed a process in it; set capabilities.resources.cgroup_memory_bytes: ${4.5 * GiB} in .nexus/transit/capsules/builder/murmur.yaml`,
      ),
      stall.reason,
    );
    assert.deepEqual((await events(d, "formation-stop"))[0]!.memoryLimit, { bytes: 2 * GiB, source: "manifest", reached: { by: "cgroup", oomKills: 2, peakBytes: 3e9 } });
    assert.equal(fs.existsSync(transitPath(dir, LEARNED_LIMITS_FILE)), false);
  } finally {
    await d.close();
  }
});

test("S4: raised 2 → 4 → 8 GiB in one visit, the third kill stalls, and retry allows a new raise", async () => {
  const dir = await project("s4", { installGiB: 5 });
  const d = await raiseDriver(dir, { hostGiB: 32 });
  try {
    for (let i = 0; i < 4; i++) d.samples.set(pidOf(i), scopeSample(pidOf(i), 1e9, 1));
    await d.engine.tick();
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    assert.deepEqual(kinds((await d.engine.tick()).entries), ["ended", "memory-raised", "dispatched"]);
    assert.equal(launchedMemory(d, 1), 4 * GiB);
    d.launcher.end(1, { exitCode: 1, endedAt: d.clock() });
    assert.deepEqual(kinds((await d.engine.tick()).entries), ["ended", "memory-raised", "dispatched"]);
    assert.equal(launchedMemory(d, 2), 8 * GiB);
    assert.deepEqual(
      (await events(d, "memory-raised")).map((e) => [e.fromBytes, e.toBytes, e.raisesThisVisit]),
      [
        [2 * GiB, 4 * GiB, 1],
        [4 * GiB, 8 * GiB, 2],
      ],
    );

    d.launcher.end(2, { exitCode: 1, endedAt: d.clock() });
    const third = await d.engine.tick();
    assert.deepEqual(kinds(third.entries), ["ended", "stalled"], JSON.stringify(third.entries, null, 2));
    const [stall] = entriesOf(third, "stalled");
    assert.ok(
      stall!.reason.endsWith(
        "; the run reached its memory limit of 8 GiB again (peak 1.0 GB); the board raised it twice in this visit (2 GiB → 4 GiB → 8 GiB) and raises it no further on its own, " +
          "in case the stage leaks memory: nexus transit retry 1 runs it again at 8 GiB and allows two more raises",
      ),
      stall!.reason,
    );
    assert.equal(learnedAt(dir), 8 * GiB);

    // A person retries: the run starts again at the learned 8 GiB, and the next kill raises again.
    await d.board.write((tx) => retryTx(tx, { cardId: d.cardId, actor: "robin via nexus transit retry", resolves: null }));
    const retried = await d.engine.tick();
    assert.deepEqual(kinds(retried.entries), ["dispatched"]);
    assert.equal(launchedMemory(d, 3), 8 * GiB);
    d.launcher.end(3, { exitCode: 1, endedAt: d.clock() });
    const fourth = await d.engine.tick();
    assert.deepEqual(kinds(fourth.entries), ["ended", "memory-raised", "dispatched"], JSON.stringify(fourth.entries, null, 2));
    const last = (await events(d, "memory-raised")).at(-1)!;
    assert.deepEqual([last.fromBytes, last.toBytes, last.raisesThisVisit], [8 * GiB, 16 * GiB, 1]);
  } finally {
    await d.close();
  }
});

test("S5: on a host whose ceiling is 8 GiB, 6 GiB is raised to 8 GiB, then a kill at 8 GiB stalls: the project needs a machine with more memory", async () => {
  // Installed where auto gave 6 GiB; the daemon's host has 9 GiB less the 1 GiB reserve.
  const dir = await project("s5", { installGiB: 13 });
  const d = await raiseDriver(dir, { hostGiB: 9 });
  try {
    for (let i = 0; i < 2; i++) d.samples.set(pidOf(i), scopeSample(pidOf(i), 6e9, 1));
    await d.engine.tick();
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    const second = await d.engine.tick();
    const [raised] = entriesOf(second, "memory-raised");
    assert.deepEqual([raised?.fromBytes, raised?.toBytes], [6 * GiB, 8 * GiB], JSON.stringify(second.entries, null, 2));
    assert.equal(launchedMemory(d, 1), 8 * GiB);
    assert.deepEqual((await events(d, "capsule-starting"))[1]!.memoryLimit, { bytes: 8 * GiB, source: "learned" });

    d.launcher.end(1, { exitCode: 1, endedAt: d.clock() });
    const third = await d.engine.tick();
    assert.deepEqual(kinds(third.entries), ["ended", "stalled"]);
    const [stall] = entriesOf(third, "stalled");
    assert.ok(
      stall!.reason.endsWith(
        "; the run reached its memory limit of 8 GiB, all this host can give (9 GiB less capacity.memory_reserve 1 GiB): the project needs a machine with more memory",
      ),
      stall!.reason,
    );
    assert.equal(learnedAt(dir), 8 * GiB);
    assert.equal((await events(d, "memory-raised")).length, 1);
  } finally {
    await d.close();
  }
});

test("S6: a run that passed although the kernel killed a process learns the raise, keeps its route, and the card advances", async () => {
  const dir = await project("s6", { installGiB: 5 });
  const d = await raiseDriver(dir, { hostGiB: 32 });
  try {
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 1.5e9, 1));
    await d.engine.tick();
    d.launcher.end(0, { exitCode: 0, endedAt: d.clock() });
    const report = await d.engine.tick();
    assert.deepEqual(kinds(report.entries), ["ended", "advanced", "memory-raised"], JSON.stringify(report.entries, null, 2));
    assert.equal(
      formatEntry(entriesOf(report, "memory-raised")[0]!),
      "raised     card 1  Build  memory 2 GiB to 4 GiB, peak 1.5 GB, after the kernel killed a process at the limit; its route stands; learned for next time",
    );
    const [event] = await events(d, "memory-raised");
    assert.deepEqual([event!.rerun, event!.raisesThisVisit, event!.outcome], [false, null, "success"]);
    assert.equal((await d.board.getCard(d.cardId)).stage, "Done");
    assert.equal(d.launcher.launches.length, 1);
    assert.equal(learnedAt(dir), 4 * GiB);
  } finally {
    await d.close();
  }
});

test("S7: a kill only the trace saw (resource_limit cgroup_memory_bytes) raises the limit too", async () => {
  const dir = await project("s7", { installGiB: 5 });
  const records = scratchDir("records");
  made.push(records);
  const launcher = fakeLauncher({ pidOf, recordsDir: (session) => path.join(records, session) });
  const d = await raiseDriver(dir, { hostGiB: 32, launcher });
  try {
    // Measured, but no memory.events: the 5-second sampler missed the kill.
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 2e9));
    await d.engine.tick();
    const session = path.join(records, d.launcher.launches[0]!.reportSessionId);
    fs.mkdirSync(session, { recursive: true });
    fs.writeFileSync(
      path.join(session, "trace.jsonl"),
      [
        JSON.stringify({ event_type: "session_start", timestamp: "2026-12-21T10:00:00Z" }),
        JSON.stringify({ event_type: "shell", command: "cargo build", exit_code: 137, resource_limit: "cgroup_memory_bytes" }),
        JSON.stringify({ event_type: "shell", command: "ls", exit_code: 0 }),
        "",
      ].join("\n"),
    );
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    const report = await d.engine.tick();
    assert.deepEqual(kinds(report.entries), ["ended", "memory-raised", "dispatched"], JSON.stringify(report.entries, null, 2));
    assert.deepEqual((await events(d, "formation-stop"))[0]!.memoryLimit, { bytes: 2 * GiB, source: "auto", reached: { by: "trace", oomKills: 1, peakBytes: 2e9 } });
    assert.equal((await events(d, "memory-raised"))[0]!.by, "trace");
    assert.equal(launchedMemory(d, 1), 4 * GiB);
  } finally {
    await d.close();
  }
});

/**
 * Makes the installed Build roster a two member roster of `source:` members: the builder stays
 * the lead, and a checker (capsule mr-checker, a copy of the builder's folder with a fixed 1 GiB
 * limit) joins it as a peer.
 */
function addPeer(dir: string): void {
  const builder = transitPath(dir, "capsules", "builder");
  const checker = transitPath(dir, "capsules", "checker");
  fs.cpSync(builder, checker, { recursive: true });
  const manifest = parse(fs.readFileSync(path.join(checker, "murmur.yaml"), "utf8")) as Record<string, any>;
  manifest.name = "mr-checker";
  manifest.capabilities.resources.cgroup_memory_bytes = GiB;
  fs.writeFileSync(path.join(checker, "murmur.yaml"), stringify(manifest));
  const roster = transitPath(dir, "rosters", "build", "roster.yaml");
  const doc = parse(fs.readFileSync(roster, "utf8")) as { members: Record<string, unknown>[] };
  doc.members.push({ name: "checker", source: "../../capsules/checker" });
  fs.writeFileSync(roster, stringify(doc));
}

/** A trace in `recordsDir` whose one command the kernel killed at its cgroup_memory_bytes. */
function killedTrace(recordsDir: string): void {
  fs.mkdirSync(recordsDir, { recursive: true });
  fs.writeFileSync(
    path.join(recordsDir, "trace.jsonl"),
    [
      JSON.stringify({ event_type: "session_start", timestamp: "2026-12-21T10:00:00Z" }),
      JSON.stringify({ event_type: "shell", command: "cargo build", exit_code: 137, resource_limit: "cgroup_memory_bytes" }),
      "",
    ].join("\n"),
  );
}

test("S9: a kill of a peer of a two member roster does not raise the lead's limit: no raise, nothing learned, no rerun", async () => {
  const dir = await project("peer-kill", { installGiB: 5 });
  addPeer(dir);
  const records = scratchDir("records");
  made.push(records);
  const launcher = fakeLauncher({ pidOf, members: ["checker"], recordsDir: (session) => path.join(records, session) });
  const d = await raiseDriver(dir, { hostGiB: 32, launcher });
  try {
    // The whole launcher tree's oom_kill went up, and only the peer's trace names the limit.
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 2e9, 1));
    await d.engine.tick();
    const peer = d.launcher.launches[0]!.sessions.find((s) => !s.entry)!;
    killedTrace(path.join(records, peer.sessionId));
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    const report = await d.engine.tick();
    assert.deepEqual(kinds(report.entries), ["ended", "stalled"], JSON.stringify(report.entries, null, 2));
    assert.ok(!entriesOf(report, "stalled")[0]!.reason.includes("memory limit"), entriesOf(report, "stalled")[0]!.reason);
    assert.deepEqual(await events(d, "memory-raised"), []);
    assert.deepEqual((await events(d, "formation-stop"))[0]!.memoryLimit, { bytes: 2 * GiB, source: "auto", reached: null });
    assert.equal(fs.existsSync(transitPath(dir, LEARNED_LIMITS_FILE)), false, "nothing is learned");
    assert.equal(d.launcher.launches.length, 1, "the card is not run again");
  } finally {
    await d.close();
  }
});

test("S9: a kill of the lead of a two member roster raises the lead's limit, and the launch copy carries both members", async () => {
  const dir = await project("lead-kill", { installGiB: 5 });
  addPeer(dir);
  const records = scratchDir("records");
  made.push(records);
  const launcher = fakeLauncher({ pidOf, members: ["checker"], recordsDir: (session) => path.join(records, session) });
  const d = await raiseDriver(dir, { hostGiB: 32, launcher });
  try {
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 2e9));
    await d.engine.tick();
    killedTrace(path.join(records, d.launcher.launches[0]!.reportSessionId));
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    const report = await d.engine.tick();
    assert.deepEqual(kinds(report.entries), ["ended", "memory-raised", "dispatched"], JSON.stringify(report.entries, null, 2));
    const [raised] = await events(d, "memory-raised");
    assert.equal(raised!.capsule, "mr-builder");
    assert.equal(raised!.by, "trace");
    assert.equal(learnedAt(dir), 4 * GiB);
    assert.equal(launchedMemory(d, 1), 4 * GiB);
    const copied = readRoster(path.join(formation(d, 1).rosterDir, "roster.yaml")).members;
    assert.deepEqual(copied.map((m) => m.name), ["builder", "checker"]);
    const checker = copied[1]!;
    assert.ok(checker.form === "source");
    const peerManifest = parse(fs.readFileSync(checker.manifest, "utf8")) as { capabilities: { resources: { cgroup_memory_bytes: unknown } } };
    assert.equal(peerManifest.capabilities.resources.cgroup_memory_bytes, GiB, "the peer's limit is unchanged");
  } finally {
    await d.close();
  }
});

test("no kill changes nothing: a failed run stalls as before, with memoryLimit reached null", async () => {
  const dir = await project("none", { installGiB: 5 });
  const d = await raiseDriver(dir, { hostGiB: 32 });
  try {
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 2e9, 0));
    await d.engine.tick();
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    const report = await d.engine.tick();
    assert.deepEqual(kinds(report.entries), ["ended", "stalled"]);
    assert.ok(!entriesOf(report, "stalled")[0]!.reason.includes("memory limit"));
    assert.deepEqual((await events(d, "formation-stop"))[0]!.memoryLimit, { bytes: 2 * GiB, source: "auto", reached: null });
    assert.equal(fs.existsSync(transitPath(dir, LEARNED_LIMITS_FILE)), false);
  } finally {
    await d.close();
  }
});

test("a host whose memory is not known: an auto limit is not raised, and the stall says why", async () => {
  const dir = await project("no-host", { installGiB: 5 });
  const d = await raiseDriver(dir, { hostGiB: null });
  try {
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 2e9, 1));
    await d.engine.tick();
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    const [stall] = entriesOf(await d.engine.tick(), "stalled");
    assert.ok(stall!.reason.endsWith("; the run reached its memory limit of 2 GiB, and the host's memory is not known, so the board does not raise it"), stall!.reason);
    assert.equal(fs.existsSync(transitPath(dir, LEARNED_LIMITS_FILE)), false);
  } finally {
    await d.close();
  }
});

test("a learned file that does not read: the run starts at its auto limit, with one warning until the file changes", async () => {
  const dir = await project("unreadable", { installGiB: 5 });
  fs.writeFileSync(transitPath(dir, LEARNED_LIMITS_FILE), "{ not json");
  const d = await raiseDriver(dir, { hostGiB: 32, cards: 2 });
  try {
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 2e9, 1));
    const first = await d.engine.tick();
    const warnings = entriesOf(first, "warning");
    assert.equal(warnings.length, 1, JSON.stringify(first.entries, null, 2));
    assert.match(warnings[0]!.message, /^the learned memory limits in .*learned-limits\.json were not read, so runs start at their auto limit: it is not JSON/);
    assert.equal(entriesOf(first, "dispatched").length, 2);
    assert.deepEqual(
      (await d.board.listEvents({})).filter((e) => e.kind === "capsule-starting").map((e) => (e.payload as { memoryLimit: unknown }).memoryLimit),
      [
        { bytes: 2 * GiB, source: "auto" },
        { bytes: 2 * GiB, source: "auto" },
      ],
    );
    // A kill now cannot learn: the file is never overwritten, and the run that would run again stalls.
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    const second = await d.engine.tick();
    const [stall] = entriesOf(second, "stalled");
    assert.match(stall!.reason, /; the run reached its memory limit of 2 GiB, and the learned limit could not be written to .*learned-limits\.json: it does not read, so it is not overwritten: it is not JSON/);
    assert.equal(fs.readFileSync(transitPath(dir, LEARNED_LIMITS_FILE), "utf8"), "{ not json");
    assert.equal(entriesOf(second, "warning").length, 0, "said once");
  } finally {
    await d.close();
  }
});

test("fan_out: a track killed at its limit learns the raise for its address, and the join routes as before", async () => {
  const dir = await project("fan-out", { installGiB: 5 });
  const presetFile = transitPath(dir, "preset.yaml");
  const doc = parse(fs.readFileSync(presetFile, "utf8")) as { stages: Record<string, unknown>[] };
  const executor = (doc.stages[0] as { executor: unknown }).executor;
  doc.stages[0] = {
    name: "Build",
    mode: "fan_out",
    tracks: [
      { name: "a", executor },
      { name: "b", executor },
    ],
    advance_on: "executor_success",
  };
  doc.stages[1] = { ...doc.stages[1], join: "all" };
  fs.writeFileSync(presetFile, stringify(doc));
  const d = await raiseDriver(dir, { hostGiB: 32 });
  try {
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 2e9, 1));
    d.samples.set(pidOf(1), scopeSample(pidOf(1), 1e9, 0));
    const first = await d.engine.tick();
    assert.deepEqual(entriesOf(first, "dispatched").map((e) => e.address), ["Build.a", "Build.b"]);
    d.launcher.end(0, { exitCode: 0, endedAt: d.clock() });
    const second = await d.engine.tick();
    assert.deepEqual(kinds(second.entries), ["ended", "joining", "memory-raised"], JSON.stringify(second.entries, null, 2));
    assert.equal(entriesOf(second, "memory-raised")[0]!.rerun, false);
    d.launcher.end(1, { exitCode: 0, endedAt: d.clock() });
    const third = await d.engine.tick();
    assert.deepEqual(kinds(third.entries), ["ended", "joined", "advanced"]);
    const learned = readLearnedLimits(transitPath(dir));
    assert.ok(learned.ok);
    assert.deepEqual(learned.limits.memory, { "Build.a": { "mr-builder": { limitBytes: 4 * GiB, reachedBytes: 2 * GiB } } });
    assert.equal(d.launcher.launches.length, 2, "no track runs again");
  } finally {
    await d.close();
  }
});
