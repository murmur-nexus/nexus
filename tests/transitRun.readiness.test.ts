// S10: the engine skips the capsule candidates readiness holds, and only those.
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard } from "../src/transit/board/index.js";
import type { ReadinessHold, StageReadinessView } from "../src/transit/readiness/index.js";
import { ACTIVE_KINDS, createTickEngine, formatEntry, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { HOST, makeReadinessProject, manifestStage } from "./support/readiness.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, seedCards } from "./support/transitRun.js";

const REASON = "E-RUN-008 murmur/tool-git@0.3.0 — missing";

function hold(address: string, capsule: string): ReadinessHold {
  return { address, capsule, verdict: "refused", host: HOST, reason: REASON };
}

/** Holds Review, Build.backend and (though it runs a script) Ship. */
const VIEW: StageReadinessView = {
  holdFor(address) {
    if (address === "Review") return hold("Review", "manifest review/murmur.yaml");
    if (address === "Build.backend") return hold("Build.backend", "manifest be/murmur.yaml");
    if (address === "Ship") return hold("Ship", "manifest ship/murmur.yaml");
    return null;
  },
};

function project() {
  return makeReadinessProject(["fe", "be", "review"], [
    {
      name: "Build",
      mode: "fan_out",
      tracks: [
        { name: "frontend", executor: manifestStage("x", "fe").executor },
        { name: "backend", executor: manifestStage("x", "be").executor },
      ],
      advance_on: "executor_success",
    },
    { name: "Merge", join: "all", executor: null, advance_on: "manual" },
    manifestStage("Review", "review"),
    { name: "Ship", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
}

function of<K extends TickEntry["kind"]>(entries: readonly TickEntry[], kind: K): Extract<TickEntry, { kind: K }>[] {
  return entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

test("S10: held capsule candidates report unready and are not claimed; their siblings and script stages run", async () => {
  const p = project();
  const board = await openBoard({ projectDir: p.dir });
  try {
    const preset = await loadTestPreset(p.presetFile);
    const [build, review, ship] = await seedCards(board, [
      { title: "Fan", stage: "Build" },
      { title: "Check", stage: "Review" },
      { title: "Release", stage: "Ship" },
    ]);
    const launcher = fakeLauncher();
    const engine = await createTickEngine({ board, preset, projectDir: p.dir, launcher, reports: NO_REPORT_STORE, daemonId: dmn(1), preflight: PASSING_PREFLIGHT, readiness: VIEW });
    const report = await engine.tick();

    const unready = of(report.entries, "unready");
    assert.deepEqual(
      unready.map((e) => [e.address, e.cardId, e.capsule, e.verdict, e.host, e.reason]).sort(),
      [
        ["Build.backend", build.cardId, "manifest be/murmur.yaml", "refused", HOST, REASON],
        ["Review", review.cardId, "manifest review/murmur.yaml", "refused", HOST, REASON],
      ],
    );
    const dispatched = of(report.entries, "dispatched");
    assert.deepEqual(dispatched.map((e) => [e.cardId, e.address]).sort(), [
      [build.cardId, "Build.frontend"],
      [ship.cardId, "Ship"],
    ].sort());
    assert.equal(of(report.entries, "waiting").length, 0, "a held card gets no admission wait");

    const leases = await board.liveLeases();
    assert.ok(!leases.some((l) => l.cardId === review.cardId), "the Review card was not claimed");
    assert.ok(!leases.some((l) => l.track === "Build.backend"));
    assert.equal(launcher.launches.length, 1, "one capsule launch: Build.frontend");

    assert.equal(
      formatEntry(unready.find((e) => e.address === "Review")!),
      `unready    card ${review.number}  Review  manifest review/murmur.yaml is refused on ${HOST}: ${REASON}`,
    );
    launcher.endAll();
    await engine.drain();
  } finally {
    await board.close();
  }
});

test("S10: with no readiness option nothing is held", async () => {
  const p = project();
  const board = await openBoard({ projectDir: p.dir });
  try {
    const preset = await loadTestPreset(p.presetFile);
    await seedCards(board, [{ title: "Check", stage: "Review" }]);
    const launcher = fakeLauncher();
    const engine = await createTickEngine({ board, preset, projectDir: p.dir, launcher, reports: NO_REPORT_STORE, daemonId: dmn(1), preflight: PASSING_PREFLIGHT });
    const report = await engine.tick();
    assert.equal(of(report.entries, "unready").length, 0);
    assert.deepEqual(of(report.entries, "dispatched").map((e) => e.address), ["Review"]);
    launcher.endAll();
    await engine.drain();
  } finally {
    await board.close();
  }
});

test("S10: unready is not an active kind, so a pass holding only unready cards is idle", async () => {
  assert.equal(ACTIVE_KINDS.has("unready"), false);
  const p = project();
  const board = await openBoard({ projectDir: p.dir });
  try {
    const preset = await loadTestPreset(p.presetFile);
    await seedCards(board, [{ title: "Check", stage: "Review" }]);
    const engine = await createTickEngine({ board, preset, projectDir: p.dir, launcher: fakeLauncher(), reports: NO_REPORT_STORE, daemonId: dmn(1), preflight: PASSING_PREFLIGHT, readiness: VIEW });
    const report = await engine.tick();
    assert.deepEqual(report.entries.map((e) => e.kind), ["unready"]);
    assert.equal(report.idle, true);
  } finally {
    await board.close();
  }
});
