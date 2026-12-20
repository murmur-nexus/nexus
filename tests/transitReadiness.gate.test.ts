// The readiness gate over a real board and engine, with a fake clock and an injected
// check: when it checks, what it records and prints, and the whole-mur pause.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { PassThrough } from "node:stream";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { formatNeeds, readNeeds } from "../src/transit/needs.js";
import type { Preset } from "../src/transit/preset/index.js";
import { createReadinessGate, READINESS_RECHECK_MS, type ReadinessReport } from "../src/transit/readiness/index.js";
import { createTickEngine, presetDigest, presetReloader, type TickEngine, type TickReport } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { buildReviewProject, HOST, REFUSED, reportFor, type ReadinessProject } from "./support/readiness.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, seedCards } from "./support/transitRun.js";

const T0 = 1_800_000_000_000;
const DAEMON = dmn(1);

function io() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const seen = { out: "", err: "" };
  stdout.on("data", (c) => (seen.out += c));
  stderr.on("data", (c) => (seen.err += c));
  return { io: { stdout, stderr }, seen };
}

interface Setup {
  p: ReadinessProject;
  board: BoardService;
  preset: Preset;
  engine: TickEngine;
  gate: ReturnType<typeof createReadinessGate>;
  seen: { out: string; err: string };
  clock: { now: number };
  checks: Preset[];
}

/** Build and Review cards on a real board; the gate answers each check after start with the next of `answers` (the last one repeats). */
async function setup(answers: ((preset: Preset, p: ReadinessProject) => ReadinessReport)[], opts: { daemon?: boolean } = {}): Promise<Setup> {
  const p = buildReviewProject();
  const board = await openBoard({ projectDir: p.dir });
  const preset = await loadTestPreset(p.presetFile);
  await seedCards(board, [
    { title: "Build card", stage: "Build" },
    { title: "Review card", stage: "Review" },
  ]);
  const clock = { now: T0 };
  const checks: Preset[] = [];
  const { io: streams, seen } = io();
  let engine: TickEngine | null = null;
  const reloader = opts.daemon === false ? null : presetReloader({ file: p.presetFile, seen: presetDigest(p.presetFile) });
  const gate = createReadinessGate({
    board,
    preset,
    projectDir: p.dir,
    file: p.presetFile,
    reloader,
    reloads: { usePreset: (next) => void engine!.usePreset(next) },
    engine: { holdDispatching: (held) => engine!.holdDispatching(held) },
    io: streams,
    host: HOST,
    daemonId: DAEMON,
    rerun: "nexus transit daemon",
    check: async (next) => {
      checks.push(next);
      const answer = answers[Math.min(checks.length - 1, answers.length - 1)];
      return answer(next, p);
    },
    now: () => clock.now,
  });
  engine = await createTickEngine({
    board,
    preset,
    projectDir: p.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: DAEMON,
    preflight: PASSING_PREFLIGHT,
    readiness: gate.view(),
  });
  return { p, board, preset, engine, gate, seen, clock, checks };
}

const reviewRefused = (preset: Preset, p: ReadinessProject) => reportFor(preset, p.dir, { Review: REFUSED });
const allReady = (preset: Preset, p: ReadinessProject) => reportFor(preset, p.dir);

function entries(report: TickReport, kind: string): { number?: number; stage?: string }[] {
  return report.entries.filter((e) => e.kind === kind) as { number?: number; stage?: string }[];
}

/** The needs list as text. */
async function listed(s: Pick<Setup, "board" | "p">): Promise<string> {
  return formatNeeds(await readNeeds(s.board, { projectDir: s.p.dir, presetFile: s.p.presetFile, now: T0 }));
}

async function events(board: BoardService, kind: string) {
  return board.listEvents({ kinds: [kind] });
}

test("S4: a stage that turns ready on a later check releases its cards", async () => {
  const s = await setup([allReady]);
  try {
    await s.gate.start(reviewRefused(s.preset, s.p));
    const t1 = await s.engine.tick();
    assert.deepEqual(entries(t1, "dispatched").map((e) => e.stage), ["Build"]);
    const unready = t1.entries.find((e) => e.kind === "unready");
    assert.ok(unready && unready.kind === "unready");
    assert.deepEqual(
      { number: unready.number, address: unready.address, capsule: unready.capsule, verdict: unready.verdict, host: unready.host, reason: unready.reason },
      { number: 2, address: "Review", capsule: "manifest review/murmur.yaml", verdict: "refused", host: HOST, reason: "E-RUN-008 murmur/tool-git@0.3.0 — missing" },
    );

    s.clock.now = T0 + READINESS_RECHECK_MS - 1;
    await s.gate.beforeTick();
    assert.equal(s.checks.length, 0, "no check before 60 s");
    s.clock.now = T0 + READINESS_RECHECK_MS;
    await s.gate.beforeTick();
    assert.equal(s.checks.length, 1);
    assert.ok(s.seen.out.includes(`ready      Review  manifest review/murmur.yaml on ${HOST}\n`), s.seen.out);

    const t2 = await s.engine.tick();
    assert.deepEqual(entries(t2, "dispatched").map((e) => [e.number, e.stage]), [[2, "Review"]]);
    assert.equal(entries(t2, "unready").length, 0);
  } finally {
    await s.board.close();
  }
});

test("a check runs right after a preset reload, whatever the clock says, and the edit is taken up first", async () => {
  const s = await setup([allReady]);
  try {
    await s.gate.start(allReady(s.preset, s.p));
    await s.gate.beforeTick();
    assert.equal(s.checks.length, 0);
    fs.appendFileSync(s.p.presetFile, "# edited\n");
    await s.gate.beforeTick();
    assert.equal(s.checks.length, 1, "checked at once");
    assert.ok(s.seen.out.includes(`preset     reloaded from ${s.p.presetFile}\n`), s.seen.out);
    await s.gate.beforeTick();
    assert.equal(s.checks.length, 1);
  } finally {
    await s.board.close();
  }
});

test("first-check printing: only what is not ready, its block on stderr; later only changes", async () => {
  const s = await setup([reviewRefused, allReady]);
  try {
    await s.gate.start(reviewRefused(s.preset, s.p));
    assert.equal(s.seen.out, `unready    Review  manifest review/murmur.yaml is refused on ${HOST}: E-RUN-008 murmur/tool-git@0.3.0 — missing\n`);
    assert.equal(
      s.seen.err,
      ["Review  refused  manifest review/murmur.yaml", "    error E-RUN-008  murmur/tool-git@0.3.0 — missing", "      Fix: mur install murmur/tool-git@0.3.0", ""].join("\n"),
    );
    s.clock.now += READINESS_RECHECK_MS;
    await s.gate.beforeTick();
    assert.equal(s.checks.length, 1);
    assert.equal(s.seen.out.split("\n").length, 2, "an unchanged verdict prints nothing");
    s.clock.now += READINESS_RECHECK_MS;
    await s.gate.beforeTick();
    assert.ok(s.seen.out.endsWith(`ready      Review  manifest review/murmur.yaml on ${HOST}\n`), s.seen.out);
    assert.ok(!s.seen.out.includes("ready      Build"), "Build never changed");
  } finally {
    await s.board.close();
  }
});

test("board records are written once per change, cardless, by the daemon id, with the host", async () => {
  const s = await setup([reviewRefused, allReady]);
  try {
    await s.gate.start(reviewRefused(s.preset, s.p));
    let written = await events(s.board, "stage-readiness");
    assert.equal(written.length, 2);
    assert.ok(written.every((e) => e.cardId === null && !e.needsHuman));
    const records = await s.board.stageReadiness({ host: HOST });
    assert.deepEqual(
      records.map((r) => [r.address, r.verdict, r.host, r.capsule, r.actor, r.errors.map((f) => f.code)]),
      [
        ["Build", "ready", HOST, "manifest build/murmur.yaml", DAEMON, []],
        ["Review", "refused", HOST, "manifest review/murmur.yaml", DAEMON, ["E-RUN-008"]],
      ],
    );

    s.clock.now += READINESS_RECHECK_MS;
    await s.gate.beforeTick();
    assert.equal((await events(s.board, "stage-readiness")).length, 2, "nothing changed, nothing written");

    s.clock.now += READINESS_RECHECK_MS;
    await s.gate.beforeTick();
    written = await events(s.board, "stage-readiness");
    assert.equal(written.length, 3);
    assert.deepEqual((written[2].payload as { address: string; verdict: string }).verdict, "ready");
    assert.deepEqual((await s.board.stageReadiness()).map((r) => [r.address, r.verdict]), [
      ["Build", "ready"],
      ["Review", "ready"],
    ]);
  } finally {
    await s.board.close();
  }
});

test("preset-content-recorded is written once per digest per host", async () => {
  const s = await setup([allReady]);
  try {
    await s.gate.start(allReady(s.preset, s.p));
    const first = await events(s.board, "preset-content-recorded");
    assert.equal(first.length, 1);
    const latest = await s.board.latestPresetContent(HOST);
    assert.ok(latest !== null && latest.digest.startsWith("sha256:") && latest.actor === DAEMON);
    assert.ok(latest.files.some((f) => f.path === ".nexus/transit/preset.yaml"));

    // A second driver on the same host and content records nothing.
    const again = createReadinessGate({
      board: s.board,
      preset: s.preset,
      projectDir: s.p.dir,
      file: s.p.presetFile,
      reloader: null,
      reloads: { usePreset: () => undefined },
      engine: { holdDispatching: () => undefined },
      io: io().io,
      host: HOST,
      daemonId: DAEMON,
      rerun: "nexus transit tick",
    });
    await again.start(allReady(s.preset, s.p));
    assert.equal((await events(s.board, "preset-content-recorded")).length, 1);

    // A reload with new bytes records the new digest.
    fs.appendFileSync(s.p.presetFile, "# edited\n");
    await s.gate.beforeTick();
    const after = await events(s.board, "preset-content-recorded");
    assert.equal(after.length, 2);
    assert.notEqual((after[1].payload as { digest: string }).digest, latest.digest);

    // Another host has its own record.
    const other = createReadinessGate({
      board: s.board,
      preset: s.preset,
      projectDir: s.p.dir,
      file: s.p.presetFile,
      reloader: null,
      reloads: { usePreset: () => undefined },
      engine: { holdDispatching: () => undefined },
      io: io().io,
      host: "host-b",
      daemonId: DAEMON,
      rerun: "nexus transit tick",
    });
    await other.start(reportFor(s.preset, s.p.dir, {}, "host-b"));
    assert.equal((await events(s.board, "preset-content-recorded")).length, 3);
    assert.equal((await s.board.latestPresetContent("host-b"))?.host, "host-b");
  } finally {
    await s.board.close();
  }
});

test("S6: a mur that goes away pauses the daemon, is recorded once per stage, and its return resumes it", async () => {
  const murGone = (): ReadinessReport => ({ kind: "mur-refused", lines: ["nexus transit daemon: the mur it would run cannot run this preset's capsule stages; nothing was dispatched", "There is no mur on $PATH."] });
  const s = await setup([murGone, murGone, allReady]);
  try {
    await s.gate.start(allReady(s.preset, s.p));
    const before = (await events(s.board, "stage-readiness")).length;
    assert.equal(await listed(s), "nothing needs you\n");

    s.clock.now += READINESS_RECHECK_MS;
    await s.gate.beforeTick();
    assert.equal(s.gate.paused(), true);
    assert.ok(s.seen.out.includes("paused     the mur check failed; nothing is dispatched until it passes\n"), s.seen.out);
    assert.equal(s.seen.err.split("There is no mur on $PATH.").length, 2);
    const held = await s.engine.tick();
    assert.equal(entries(held, "dispatched").length, 0, "nothing is dispatched while paused");
    assert.equal(entries(held, "unready").length, 0, "the engine still answers from the verdicts before the pause");
    const written = (await events(s.board, "stage-readiness")).slice(before);
    assert.deepEqual(
      (await s.board.stageReadiness()).map((r) => [r.address, r.verdict, r.host, r.capsule, r.reason, r.errors, r.warnings]),
      ["build", "review"].map((c) => [c === "build" ? "Build" : "Review", "unchecked", HOST, `manifest ${c}/murmur.yaml`, "There is no mur on $PATH.", [], 0]),
    );
    assert.equal(written.length, 2, "each capsule stage is recorded once");
    const list = await listed(s);
    assert.ok(list.includes("stages Build, Review  unready  "), list);
    assert.ok(list.includes(`    unchecked on ${HOST}: There is no mur on $PATH.\n`), list);

    s.clock.now += READINESS_RECHECK_MS - 1;
    await s.gate.beforeTick();
    assert.equal(s.checks.length, 1, "no check before 60 s while paused");
    s.clock.now += 1;
    await s.gate.beforeTick();
    assert.equal(s.checks.length, 2);
    assert.equal(s.seen.err.split("There is no mur on $PATH.").length, 2, "the same refusal is printed once");
    assert.equal((await events(s.board, "stage-readiness")).length, before + 2, "the second refusal records nothing");

    s.clock.now += READINESS_RECHECK_MS;
    await s.gate.beforeTick();
    assert.equal(s.gate.paused(), false);
    assert.equal(s.seen.out, "paused     the mur check failed; nothing is dispatched until it passes\nresumed    the mur check passed\n", "nothing else is printed");
    assert.deepEqual((await s.board.stageReadiness()).map((r) => [r.address, r.verdict]), [
      ["Build", "ready"],
      ["Review", "ready"],
    ]);
    assert.equal(await listed(s), "nothing needs you\n");
    const resumed = await s.engine.tick();
    assert.deepEqual(entries(resumed, "dispatched").map((e) => e.stage).sort(), ["Build", "Review"]);
  } finally {
    await s.board.close();
  }
});

test("a refusal of one line is the whole reason", async () => {
  const s = await setup([() => ({ kind: "mur-refused", lines: ["no mur"] })]);
  try {
    await s.gate.start(allReady(s.preset, s.p));
    s.clock.now += READINESS_RECHECK_MS;
    await s.gate.beforeTick();
    assert.deepEqual((await s.board.stageReadiness()).map((r) => r.reason), ["no mur", "no mur"]);
  } finally {
    await s.board.close();
  }
});

test("a board driven on another host and back holds the verdict of the host that drove it last", async () => {
  const s = await setup([allReady], { daemon: false });
  const start = async (host: string, verdicts: Parameters<typeof reportFor>[2]) => {
    const gate = createReadinessGate({
      board: s.board,
      preset: s.preset,
      projectDir: s.p.dir,
      file: s.p.presetFile,
      reloader: null,
      reloads: { usePreset: () => undefined },
      engine: { holdDispatching: () => undefined },
      io: io().io,
      host,
      daemonId: DAEMON,
      rerun: "nexus transit tick",
    });
    await gate.start(reportFor(s.preset, s.p.dir, verdicts, host));
    return (await events(s.board, "stage-readiness")).length;
  };
  try {
    assert.equal(await start(HOST, { Review: REFUSED }), 2);
    assert.ok((await listed(s)).includes(`refused on ${HOST}: `));
    assert.equal(await start("host-b", {}), 4);
    assert.equal(await listed(s), "nothing needs you\n");
    assert.equal(await start(HOST, { Review: REFUSED }), 6, "host-a's word is written again");
    const list = await listed(s);
    assert.match(list, /^needs you\nstage Review {2}unready /);
    assert.ok(list.includes(`    refused on ${HOST}: E-RUN-008 `), list);
    assert.equal(await start(HOST, { Review: REFUSED }), 6, "the same verdicts from the same host are not");
  } finally {
    await s.board.close();
  }
});

test("while paused, an edit to the preset checks at once", async () => {
  const murGone = (): ReadinessReport => ({ kind: "mur-refused", lines: ["no mur"] });
  const s = await setup([murGone, allReady]);
  try {
    await s.gate.start(allReady(s.preset, s.p));
    s.clock.now += READINESS_RECHECK_MS;
    await s.gate.beforeTick();
    assert.equal(s.gate.paused(), true);
    fs.appendFileSync(s.p.presetFile, "# edited\n");
    await s.gate.beforeTick();
    assert.equal(s.checks.length, 2);
    assert.equal(s.gate.paused(), false);
  } finally {
    await s.board.close();
  }
});

test("view: an address the preset binds with no verdict yet is held as not checked yet; a script or unbound address never is", async () => {
  const s = await setup([allReady], { daemon: false });
  try {
    const view = s.gate.view();
    assert.deepEqual(view.holdFor("Build"), { address: "Build", capsule: "manifest build/murmur.yaml", verdict: "unchecked", host: HOST, reason: "not checked yet" });
    assert.equal(view.holdFor("Done"), null);
    assert.equal(view.holdFor("Nowhere"), null);
    await s.gate.start(allReady(s.preset, s.p));
    assert.equal(view.holdFor("Build"), null);
  } finally {
    await s.board.close();
  }
});

test("a check that throws is the pass's error, and the next pass checks again", async () => {
  let calls = 0;
  const s = await setup([
    () => {
      calls++;
      throw new Error("boom");
    },
    allReady,
  ]);
  try {
    await s.gate.start(allReady(s.preset, s.p));
    fs.appendFileSync(s.p.presetFile, "# edited\n");
    await assert.rejects(s.gate.beforeTick(), /boom/);
    assert.equal(calls, 1);
    await s.gate.beforeTick();
    assert.equal(s.checks.length, 2, "the taken-up preset is checked on the next pass");
  } finally {
    await s.board.close();
  }
});
