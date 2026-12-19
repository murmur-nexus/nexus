// The host rules of capacity (ADR 0018), pure, against facts held in memory:
// memory is hard (but an unmeasured expectation passes on an idle host, and
// unknown memory is not checked), CPU soft (a lone run is always admitted),
// spacing spreads a stage's starts, and every count ceiling refuses before any
// of them.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import { admit, formatWait, type AdmissionFacts, type AdmissionRequest } from "../src/transit/admission/index.js";
import type { Card, Lease } from "../src/transit/board/index.js";
import { loadPresetText, type Preset, type Stage } from "../src/transit/preset/index.js";
import { DEFAULT_HOST_LIMITS, type HostFacts, type RunDemand, type RunningDemand } from "../src/transit/resources/index.js";
import { AGENT_MANIFEST, TEMPLATE } from "./support/transitRun.js";

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-host-rules-")));
fs.mkdirSync(path.join(DIR, "capsule"));
fs.writeFileSync(path.join(DIR, "capsule", "murmur.yaml"), AGENT_MANIFEST);
fs.writeFileSync(path.join(DIR, "brief.md"), TEMPLATE);

const GiB = 2 ** 30;
const NOW = 1_000_000_000;

async function preset(extra: Record<string, unknown> = {}): Promise<Preset> {
  const doc = {
    version: 2,
    name: "Host rules",
    mode: "transit",
    stages: [
      { name: "Backlog", executor: null, advance_on: "manual" },
      {
        name: "Work",
        executor: { type: "roster", roster: { manifest: "capsule/murmur.yaml" }, template: "brief.md", stage_intent: "work" },
        advance_on: "executor_success",
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
    ...extra,
  };
  return (await loadPresetText(stringify(doc), { file: path.join(DIR, "preset.yaml"), baseDir: DIR })).preset;
}

function work(p: Preset): Stage {
  return p.stages.find((s) => s.name === "Work")!;
}

function card(number: number, title = `card ${number}`): Card {
  return {
    cardId: `crd_${number}`,
    boardId: "brd_test",
    number,
    title,
    stage: "Work",
    status: "idle",
    position: number,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    dependsOn: [],
    touches: [],
    running: false,
  };
}

function lease(cardId: string, acquiredAt = NOW - 60_000, capsules = 1): Lease {
  return {
    cardId,
    track: "Work",
    daemonId: "dmn_x",
    fence: 1,
    acquiredAt,
    expiresAt: 1e15,
    sessionId: null,
    formationId: null,
    scriptId: null,
    capsules,
    seized: false,
    memoryExpectedBytes: null,
    coresExpectedMilli: null,
    memoryCurrentBytes: null,
  };
}

function demand(memoryBytes: number, cores = 1, spacing: Partial<RunDemand> = {}): RunDemand {
  return { memoryBytes, cores, source: "measured", measuredRuns: 3, spacingMs: null, spacingSource: null, spacingRuns: 0, ...spacing };
}

function running(cardId: string, expected: number, current: number | null, cores = 1): RunningDemand {
  return { cardId, track: "Work", leaseFile: null, memoryExpectedBytes: expected, memoryCurrentBytes: current, coresExpected: cores, acquiredAt: NOW - 60_000 };
}

function hostFacts(memAvailableBytes: number | null, vcpus = 4): HostFacts {
  return { memAvailableBytes, memoryUnknown: memAvailableBytes === null ? "no MemAvailable" : null, memTotalBytes: 16 * GiB, vcpus, source: "measured" };
}

function facts(p: Preset, cards: Card[], host: AdmissionFacts["host"], live: Lease[] = []): AdmissionFacts {
  return { preset: p, cards, live, machine: null, workspaces: new Map(), holdings: new Map(), host };
}

function request(p: Preset, c: Card, d: RunDemand | null, capsules = 1): AdmissionRequest {
  return { card: c, destination: work(p), point: "dispatch", capsules, demand: d };
}

function waitLine(p: Preset, c: Card, d: RunDemand | null, f: AdmissionFacts): string | null {
  const decision = admit(request(p, c, d), f);
  return decision.admitted ? null : formatWait(decision.wait);
}

test("memory: a run whose expected peak exceeds what is free after the reserve and what running capsules may still use waits", async () => {
  const p = await preset();
  const [a, b] = [card(1), card(2)];
  const host = { facts: hostFacts(2_473_741_824), limits: DEFAULT_HOST_LIMITS, running: [running(a.cardId, 2e9, 1.5e9)], now: NOW };
  const f = facts(p, [a, b], host, [lease(a.cardId)]);
  assert.equal(
    waitLine(p, b, demand(1.7e9), f),
    "capacity: memory: this run may need 1.7 GB; 0.9 GB is free after a 1 GiB reserve and what running capsules may still use; released when memory frees",
  );
  const decision = admit(request(p, b, demand(1.7e9)), f);
  assert.ok(!decision.admitted && decision.wait.ceiling === "memory" && decision.wait.heldBy.length === 0);

  // Control: 0.8 GB more available, and exactly 1.7 GB is free.
  const roomy = facts(p, [a, b], { ...host, facts: hostFacts(3_273_741_824) }, [lease(a.cardId)]);
  assert.equal(waitLine(p, b, demand(1.7e9), roomy), null);
});

test("memory with nothing running names memory outside Transit, or a lower reserve, as what releases it", async () => {
  const p = await preset({ capacity: { memory_reserve: "2GiB" } });
  const c = card(1);
  const f = facts(p, [c], { facts: hostFacts(3 * GiB), limits: p.capacity, running: [], now: NOW });
  assert.equal(
    waitLine(p, c, demand(1.5 * GiB), f),
    "capacity: memory: this run may need 1.6 GB; 1.1 GB is free after a 2 GiB reserve and what running capsules may still use; " +
      "released when memory used outside Transit frees, or capacity.memory_reserve is lowered",
  );
});

test("memory counts a running capsule not yet measured at its whole expected peak", async () => {
  const p = await preset();
  const [a, b] = [card(1), card(2)];
  const unmeasured = { facts: hostFacts(6 * GiB), limits: DEFAULT_HOST_LIMITS, running: [running(a.cardId, 4 * GiB, null)], now: NOW };
  assert.match(waitLine(p, b, demand(2 * GiB), facts(p, [a, b], unmeasured))!, /^capacity: memory:/);
  const measured = { ...unmeasured, running: [running(a.cardId, 4 * GiB, 3 * GiB)] };
  assert.equal(waitLine(p, b, demand(2 * GiB), facts(p, [a, b], measured)), null, "3 GiB of its 4 GiB already in use leaves room");
});

test("idle host: an unmeasured expectation past the free memory starts when nothing runs, a measured one waits", async () => {
  const p = await preset();
  const [a, c] = [card(1), card(2)];
  const idle = facts(p, [c], { facts: hostFacts(9 * GiB, 64), limits: DEFAULT_HOST_LIMITS, running: [], now: NOW });
  assert.equal(waitLine(p, c, demand(8.6e9, 1, { source: "caps", measuredRuns: 0 }), idle), null, "caps");
  assert.equal(waitLine(p, c, demand(8.6e9, 1, { source: "setting", measuredRuns: 2 }), idle), null, "expected_memory");
  const hard =
    "capacity: memory: this run may need 8.6 GB; 8.6 GB is free after a 1 GiB reserve and what running capsules may still use; " +
    "released when memory used outside Transit frees, or capacity.memory_reserve is lowered";
  assert.equal(waitLine(p, c, demand(8.6e9), idle), hard, "measured stays hard");

  // Memory at or below the reserve: the idle-host rule needs room above it.
  const low = facts(p, [c], { facts: hostFacts(0.9 * GiB, 64), limits: DEFAULT_HOST_LIMITS, running: [], now: NOW });
  assert.match(
    waitLine(p, c, demand(8.6e9, 1, { source: "caps", measuredRuns: 0 }), low)!,
    /released when memory used outside Transit frees, or capacity\.memory_reserve is lowered$/,
  );

  // Something running and no fit: an unmeasured run also starts once the machine is idle.
  const busy = facts(p, [a, c], { facts: hostFacts(9 * GiB, 64), limits: DEFAULT_HOST_LIMITS, running: [running(a.cardId, 2e9, null)], now: NOW }, [
    lease(a.cardId),
  ]);
  const decision = admit(request(p, c, demand(8.6e9, 1, { source: "caps", measuredRuns: 0 })), busy);
  assert.ok(!decision.admitted && decision.wait.ceiling === "memory");
  assert.equal(decision.wait.release, "when memory frees, or once no capsule runs on this machine");
});

test("memory unknown: with no available memory reported, memory never holds a run, and cpu still does", async () => {
  const p = await preset();
  const [a, b, c] = [card(1), card(2), card(3)];
  const lone = facts(p, [c], { facts: hostFacts(null, 4), limits: DEFAULT_HOST_LIMITS, running: [], now: NOW });
  assert.equal(waitLine(p, c, demand(1e12), lone), null);
  const busy = facts(
    p,
    [a, b, c],
    { facts: hostFacts(null, 4), limits: DEFAULT_HOST_LIMITS, running: [running(a.cardId, 1e12, null, 2), running(b.cardId, 1e12, null, 2)], now: NOW },
    [lease(a.cardId), lease(b.cardId)],
  );
  assert.equal(
    waitLine(p, c, demand(1e12, 2), busy),
    "capacity: cpu: running capsules are expected to use 4.0 cores and this run 2.0; this host allows 4 vCPUs × 1.25 = 5.0; released when a run on this machine ends",
  );
});

test("cpu: expected cores past vCPUs × cpu_factor wait, with the exact text", async () => {
  const p = await preset();
  const [a, b, c] = [card(1), card(2), card(3)];
  const host = {
    facts: hostFacts(64 * GiB, 4),
    limits: DEFAULT_HOST_LIMITS,
    running: [running(a.cardId, GiB, null, 2), running(b.cardId, GiB, null, 2)],
    now: NOW,
  };
  const f = facts(p, [a, b, c], host, [lease(a.cardId), lease(b.cardId)]);
  assert.equal(
    waitLine(p, c, demand(GiB, 2), f),
    "capacity: cpu: running capsules are expected to use 4.0 cores and this run 2.0; this host allows 4 vCPUs × 1.25 = 5.0; released when a run on this machine ends",
  );
  assert.equal(waitLine(p, c, demand(GiB, 1), f), null, "4 + 1 fits 5.0 exactly");
});

test("cpu: a run with no other capsule running is always admitted, whatever it expects", async () => {
  const p = await preset();
  const c = card(1);
  const f = facts(p, [c], { facts: hostFacts(64 * GiB, 4), limits: DEFAULT_HOST_LIMITS, running: [], now: NOW });
  assert.equal(waitLine(p, c, demand(GiB, 8), f), null);
});

test("memory refuses before cpu", async () => {
  const p = await preset();
  const [a, b] = [card(1), card(2)];
  const f = facts(p, [a, b], { facts: hostFacts(2 * GiB, 1), limits: DEFAULT_HOST_LIMITS, running: [running(a.cardId, 4 * GiB, null, 4)], now: NOW });
  const decision = admit(request(p, b, demand(4 * GiB, 4)), f);
  assert.ok(!decision.admitted);
  assert.equal(decision.wait.ceiling, "memory");
});

test("spacing: a run of the stage started too recently holds the next start, naming it", async () => {
  const p = await preset();
  const [a, b] = [card(1, "first"), card(2)];
  const host = { facts: hostFacts(64 * GiB, 64), limits: DEFAULT_HOST_LIMITS, running: [], now: NOW };
  const started = facts(p, [a, b], host, [lease(a.cardId, NOW - 12_400)]);
  assert.equal(
    waitLine(p, b, demand(GiB, 1, { spacingMs: 30_000, spacingSource: "setting" }), started),
    'capacity: spacing: a run of Work started 12 s ago, and runs of Work start at least 30 s apart (start_spacing_secs); held by #1 "first" (Work); released in 18 s',
  );
  assert.equal(
    waitLine(p, b, demand(GiB, 1, { spacingMs: 45_000, spacingSource: "learned", spacingRuns: 7 }), started),
    'capacity: spacing: a run of Work started 12 s ago, and runs of Work start at least 45 s apart (learned from 7 runs); held by #1 "first" (Work); released in 33 s',
  );
  const longAgo = facts(p, [a, b], host, [lease(a.cardId, NOW - 30_000)]);
  assert.equal(waitLine(p, b, demand(GiB, 1, { spacingMs: 30_000, spacingSource: "setting" }), longAgo), null);
  assert.equal(waitLine(p, b, demand(GiB, 1, { spacingMs: 0, spacingSource: "setting" }), started), null, "0 is no spacing");
  assert.equal(waitLine(p, a, demand(GiB, 1, { spacingMs: 30_000, spacingSource: "setting" }), started), null, "a card's own lease does not space it");
});

test("count ceilings refuse before memory: max_concurrent_capsules 2 with ample memory is the project wait", async () => {
  const p = await preset({ max_concurrent_capsules: 2 });
  const [a, b, c] = [card(1), card(2), card(3)];
  const f = facts(p, [a, b, c], { facts: hostFacts(0), limits: DEFAULT_HOST_LIMITS, running: [], now: NOW }, [lease(a.cardId), lease(b.cardId)]);
  const decision = admit(request(p, c, demand(GiB)), f);
  assert.ok(!decision.admitted);
  assert.equal(decision.wait.ceiling, "project");
  const ample = facts(p, [a, b, c], { facts: hostFacts(1024 * GiB), limits: DEFAULT_HOST_LIMITS, running: [], now: NOW }, [lease(a.cardId), lease(b.cardId)]);
  const again = admit(request(p, c, demand(GiB)), ample);
  assert.ok(!again.admitted && again.wait.ceiling === "project");
});

test("a script, a run without a demand, an enter decision, and host rules off are never held by the host", async () => {
  const p = await preset();
  const c = card(1);
  const none = { facts: hostFacts(0, 1), limits: DEFAULT_HOST_LIMITS, running: [running("crd_9", 9 * GiB, null, 9)], now: NOW };
  assert.equal(admit({ ...request(p, c, null, 0) }, facts(p, [c], none)).admitted, true, "a script: no demand, no capsule");
  assert.equal(admit(request(p, c, null), facts(p, [c], none)).admitted, true, "no demand");
  assert.equal(admit({ ...request(p, c, demand(GiB)), point: "enter", capsules: 0 }, facts(p, [c], none)).admitted, true, "enter");
  assert.equal(admit(request(p, c, demand(64 * GiB, 64)), facts(p, [c], null)).admitted, true, "host rules off");
});

test("max_concurrent_capsules auto loads as no count ceiling, and capacity defaults to a 1 GiB reserve and factor 1.25", async () => {
  const p = await preset({ max_concurrent_capsules: "auto" });
  assert.equal(p.maxConcurrentCapsules, null);
  assert.deepEqual(p.capacity, { memoryReserveBytes: GiB, memoryReserveText: "1 GiB", cpuFactor: 1.25 });
});
