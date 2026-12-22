// f3316fa8: a learned memory limit is portable. It is keyed by stage address and capsule
// name, never by the manifest's hash, and holds no host fact: copied into a fresh project
// installed from the same package on another host, the first run there starts at it. The
// raise starts no new profile, admission expects the learned limit, and a learned limit
// above a host's ceiling starts at the ceiling.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";

import { readRoster } from "../src/transit/preset/rosterMembers.js";
import { LEARNED_LIMITS_FILE, capsuleKeyOf, type RunRoster } from "../src/transit/resources/index.js";
import { demandFor } from "../src/transit/run/index.js";
import { launchMemoryFor } from "../src/transit/run/launchMemory.js";
import {
  BUILD_MANIFEST,
  GiB,
  hostFacts,
  installedProject,
  pidOf,
  raiseDriver,
  scopeSample,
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

async function project(name: string, installGiB: number): Promise<string> {
  const dir = await installedProject(name, { installGiB });
  made.push(dir);
  return dir;
}

async function starting(d: RaiseDriver): Promise<Record<string, unknown>[]> {
  return (await d.board.listEvents({ cardId: d.cardId })).filter((e) => e.kind === "capsule-starting").map((e) => e.payload as Record<string, unknown>);
}

/** The roster of the installed Build stage, `rosters/build` under `.nexus/transit/`. */
function buildRoster(project: string): RunRoster {
  const dir = transitPath(project, "rosters", "build");
  return { kind: "roster", dir, file: path.join(dir, "roster.yaml") };
}

/** The memory limit of the lead's manifest in the roster launch `i` ran: the launch copy's, when there is one. */
function launchedMemory(d: RaiseDriver, i: number): unknown {
  const launch = d.launcher.launches[i]!;
  const manifest = readRoster(path.join(launch.request.rosterDir, "roster.yaml")).entry;
  assert.equal(manifest.form, "source");
  return (parse(fs.readFileSync(manifest.form === "source" ? manifest.manifest : "", "utf8")) as { capabilities: { resources: { cgroup_memory_bytes: unknown } } }).capabilities.resources.cgroup_memory_bytes;
}

test("A learns 4 GiB; its profile keeps one key; admission expects 4 GiB; copied into B on another host, B's first run starts at 4 GiB", async () => {
  const a = await project("a", 5);
  const d = await raiseDriver(a, { hostGiB: 32 });
  const manifestA = transitPath(a, ...BUILD_MANIFEST.split("/"));
  const roster = buildRoster(a);
  const keyBefore = capsuleKeyOf(roster);
  try {
    d.samples.set(pidOf(0), scopeSample(pidOf(0), 2e9, 1));
    d.samples.set(pidOf(1), scopeSample(pidOf(1), 2.5e9));
    await d.engine.tick();
    d.launcher.end(0, { exitCode: 1, endedAt: d.clock() });
    await d.engine.tick();
    // The run at the learned limit holds the learned limit on its lease.
    const [live] = await d.board.liveLeases();
    assert.equal(live!.memoryExpectedBytes, 4 * GiB, "the claim expected the learned limit");
    d.launcher.end(1, { exitCode: 0, endedAt: d.clock() });
    await d.engine.tick();

    // Both rows, before and after the raise, are under the installed roster's key.
    assert.equal(capsuleKeyOf(roster), keyBefore, "the installed roster was never written");
    assert.equal(fs.readFileSync(manifestA, "utf8").includes(String(4 * GiB)), false, "the installed manifest was never written");
    const rows = await d.board.listRunProfiles({ address: "Build", capsuleKey: keyBefore });
    assert.equal(rows.length, 2);
    assert.deepEqual(new Set(rows.map((r) => r.capsuleKey)), new Set([keyBefore]));

    // Admission expects the learned limit until the profile has enough runs (2 of 3 here).
    const stage = d.preset.stages.find((s) => s.name === "Build")!;
    assert.equal(stage.work.kind, "single");
    const executor = stage.work.kind === "single" ? stage.work.executor : null!;
    const launch = launchMemoryFor(roster, "Build", { transitDir: transitPath(a), library: null, facts: hostFacts(32), limits: d.preset.capacity });
    assert.deepEqual([launch.memory?.bytes, launch.memory?.source, launch.problem], [4 * GiB, "learned", null]);
    const demand = await demandFor({ board: d.board, stage, address: "Build", executor, capsules: 1, launchMemory: launch.memory });
    assert.deepEqual([demand?.memoryBytes, demand?.source], [4 * GiB, "caps"]);
    const plain = await demandFor({ board: d.board, stage, address: "Build", executor, capsules: 1 });
    assert.equal(plain?.memoryBytes, 2 * GiB, "without the launch memory, the manifest's caps");
  } finally {
    await d.close();
  }

  // B: the same package installed on a smaller host, where auto is 1 GiB. Only the file is copied.
  const b = await project("b", 3);
  const manifestB = transitPath(b, ...BUILD_MANIFEST.split("/"));
  assert.equal((parse(fs.readFileSync(manifestB, "utf8")) as { capabilities: { resources: { cgroup_memory_bytes: number } } }).capabilities.resources.cgroup_memory_bytes, GiB);
  assert.notEqual(fs.readFileSync(manifestB, "utf8"), fs.readFileSync(manifestA, "utf8"), "B's manifest differs from A's");
  const text = fs.readFileSync(transitPath(a, LEARNED_LIMITS_FILE), "utf8");
  assert.doesNotMatch(text, new RegExp(a.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "no path of A's");
  fs.copyFileSync(transitPath(a, LEARNED_LIMITS_FILE), transitPath(b, LEARNED_LIMITS_FILE));
  const e = await raiseDriver(b, { hostGiB: 16 });
  try {
    await e.engine.tick();
    assert.deepEqual((await starting(e))[0]!.memoryLimit, { bytes: 4294967296, source: "learned" });
    assert.equal(launchedMemory(e, 0), 4 * GiB, "the launch copy of B's roster holds it");
    assert.notEqual(e.launcher.launches[0]!.request.rosterDir, buildRoster(b).dir, "B's run launched the copy");
    assert.equal((parse(fs.readFileSync(manifestB, "utf8")) as { capabilities: { resources: { cgroup_memory_bytes: number } } }).capabilities.resources.cgroup_memory_bytes, GiB);
  } finally {
    await e.close();
  }
});

test("a learned 64 GiB on a host whose ceiling is 31 GiB starts at 31 GiB, learned-capped", async () => {
  const dir = await project("capped", 5);
  fs.writeFileSync(
    transitPath(dir, LEARNED_LIMITS_FILE),
    JSON.stringify({ schema: 1, memory: { Build: { "mr-builder": { limitBytes: 64 * GiB, reachedBytes: 32 * GiB } } } }, null, 2) + "\n",
  );
  const d = await raiseDriver(dir, { hostGiB: 32 });
  try {
    await d.engine.tick();
    assert.deepEqual((await starting(d))[0]!.memoryLimit, { bytes: 31 * GiB, source: "learned-capped" });
    assert.equal(launchedMemory(d, 0), 31 * GiB);
  } finally {
    await d.close();
  }
});
