// `nexus transit cost` with no card (c287c991): what the whole board's runs spent per
// stage or track address, script runs included with their wall time and zero tokens;
// per run and last run under each address; per card and last card over finished cards;
// and the waited table, the time cards spent at a stage while nothing ran there. Every
// figure comes from the board's events, transitions and the trace.jsonl files; the
// command writes nothing and runs no mur.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { boardPaths, openBoard, type Transition, type TransitionOutcome } from "../src/transit/board/index.js";
import type { ContentTx } from "../src/transit/board/contentStore.js";
import { cardStays, cardWaits, unionLength, waitingOf } from "../src/transit/trace/waited.js";
import { cli } from "./support/intervene.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { doltLog } from "./support/transitBoard.js";
import { loadTestPreset, makeTracksProject, rosterExec, seedCards } from "./support/transitRun.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

const T = 1_790_000_000_000;
const s = (secs: number) => T + secs * 1000;
const NOW = s(600);
const SCRIPT = { type: "script", apply: "true", reverse: "true" };

const STAGES = [
  { name: "Intake", executor: null, advance_on: "manual" },
  { name: "Plan", executor: rosterExec("plan"), advance_on: "executor_success" },
  { name: "Seal", executor: SCRIPT, advance_on: "executor_success" },
  {
    name: "Ship",
    mode: "branch",
    default_track: "script",
    tracks: [
      { name: "script", executor: SCRIPT },
      { name: "rescue", executor: rosterExec("plan") },
    ],
    advance_on: "executor_success",
  },
  { name: "Done", executor: null, advance_on: "manual" },
];

const traceLine = (event_type: string, at: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ event_type, event_id: `e${at}`, parent_id: null, session_id: "ses", timestamp: at, ...extra });

interface Fixture {
  dir: string;
  presetFile: string;
  goneTrace: string;
}

/**
 * Seconds from T. Every card is created at 0 at Intake; now is 600.
 *
 * Card 1, at Done: Intake→Plan 10; Plan run 1 (ses_1p) 20–80, trace 1000/200/5000/100 in 58s;
 *   Plan→Seal 90; Seal run 2 (scr_1s) 100–130; Seal→Ship.script 140; Ship.script run 3
 *   (scr_1x) 150–160; Ship→Done 400.
 * Card 2, at Done: Intake→Plan 30; Plan run 1 (ses_2p) 40–140, its trace deleted;
 *   Plan→Seal 150; a stall at Seal 160 (no new visit); Seal run 2 (scr_2s) 170–200;
 *   Seal→Ship.script 210; Ship.script run 3 (scr_2x) 220–230; Ship.script→Ship.rescue 240
 *   (a new visit); Ship.rescue run 4 (ses_2r) 250–290, trace 500/50/1000/20 in 38s;
 *   Ship→Done 300.
 * Card 3, at Ship: Intake→Plan 50; Plan run 1 (ses_3p) 60–90, trace 3000/400/7000/300 in
 *   28s; Plan→Seal 100; Seal run 2 (scr_3s) 110–120; Seal→Ship.script 180; Ship.script
 *   run 3 (scr_3x) from 190, no end recorded.
 * Card 4, at Intake: no runs.
 * Card 5: one Plan run (ses_5p) 20–30, then deleted: its events are not counted.
 */
async function fixture(): Promise<Fixture> {
  const p = makeTracksProject({ manifests: ["plan"], stages: STAGES });
  const root = fs.mkdtempSync(path.join(p.dir, "records-"));
  const trace = (name: string, start: number, end: number, tokens: [number, number, number, number]) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    const [input, output, cacheRead, cacheWrite] = tokens;
    fs.writeFileSync(
      path.join(dir, "trace.jsonl"),
      [
        traceLine("session_start", start),
        traceLine("inference", start + 500, { input_tokens: input, output_tokens: output, cached_tokens: cacheRead, cache_write_tokens: cacheWrite }),
        traceLine("session_end", end, { total_input_tokens: input, total_output_tokens: output, duration_ms: end - start, exit_status: "success" }),
      ].join("\n") + "\n",
    );
    return dir;
  };
  const records = {
    ses_1p: trace("ses_1p", s(21), s(79), [1000, 200, 5000, 100]),
    ses_2p: trace("ses_2p", s(41), s(139), [9999, 9999, 9999, 9999]),
    ses_3p: trace("ses_3p", s(61), s(89), [3000, 400, 7000, 300]),
    ses_2r: trace("ses_2r", s(251), s(289), [500, 50, 1000, 20]),
    ses_5p: trace("ses_5p", s(21), s(29), [7, 7, 7, 7]),
  };
  const goneTrace = path.join(records.ses_2p, "trace.jsonl");
  fs.rmSync(records.ses_2p, { recursive: true });

  let clock = T;
  const board = await openBoard({ projectDir: p.dir, clock: () => clock });
  try {
    const cards = await seedCards(board, [
      { title: "One", stage: "Intake" },
      { title: "Two", stage: "Intake" },
      { title: "Three", stage: "Intake" },
      { title: "Four", stage: "Intake" },
      { title: "Five", stage: "Intake" },
    ]);
    const id = (n: number) => cards[n - 1]!.cardId;
    let fence = 0;
    const at = (secs: number, write: (tx: ContentTx) => void) => {
      clock = s(secs);
      return board.write(write);
    };
    const move = (
      n: number,
      from: [string, string | null],
      to: [string, string | null],
      outcome: TransitionOutcome = "advanced",
    ) => (tx: ContentTx) => {
      tx.recordTransition({ cardId: id(n), fromStage: from[0], fromTrack: from[1], toStage: to[0], toTrack: to[1], outcome, actor: "test" });
      if (from[0] !== to[0]) tx.moveCard(id(n), { stage: to[0] });
    };
    const spawn = (n: number, track: string, sessionId: string) => (tx: ContentTx) => {
      fence += 1;
      const session = { member: null, entry: true, sessionId, recordsDir: records[sessionId as keyof typeof records], workdirRoot: "/ws", capsule: "local/plan", version: "0.1.0" };
      tx.appendEvent({ cardId: id(n), kind: "capsule-spawned", payload: { track, fence, sessionId, startedAt: clock, sessions: [session] } });
    };
    const done = (n: number, track: string, sessionId: string) => (tx: ContentTx) => {
      tx.appendEvent({ cardId: id(n), kind: "capsule-done", payload: { track, fence: 0, sessionId, exitCode: 0, endedAt: clock } });
    };
    const script = (n: number, track: string, scriptId: string) => (tx: ContentTx) => {
      fence += 1;
      tx.appendEvent({ cardId: id(n), kind: "script-started", payload: { track, fence, scriptId, pid: 1 } });
    };
    const scriptDone = (n: number, track: string, scriptId: string) => (tx: ContentTx) => {
      tx.appendEvent({ cardId: id(n), kind: "script-done", payload: { track, fence: 0, scriptId, exitCode: 0, signal: null, stoppedByTransit: false, endedAt: clock } });
    };

    await at(10, move(1, ["Intake", null], ["Plan", null], "manual"));
    await at(20, (tx) => {
      spawn(1, "Plan", "ses_1p")(tx);
      spawn(5, "Plan", "ses_5p")(tx);
    });
    await at(30, (tx) => {
      move(2, ["Intake", null], ["Plan", null], "manual")(tx);
      done(5, "Plan", "ses_5p")(tx);
    });
    await at(40, spawn(2, "Plan", "ses_2p"));
    await at(50, move(3, ["Intake", null], ["Plan", null], "manual"));
    await at(60, spawn(3, "Plan", "ses_3p"));
    await at(80, done(1, "Plan", "ses_1p"));
    await at(90, (tx) => {
      move(1, ["Plan", null], ["Seal", null])(tx);
      done(3, "Plan", "ses_3p")(tx);
    });
    await at(100, (tx) => {
      script(1, "Seal", "scr_1s")(tx);
      move(3, ["Plan", null], ["Seal", null])(tx);
    });
    await at(110, script(3, "Seal", "scr_3s"));
    await at(120, scriptDone(3, "Seal", "scr_3s"));
    await at(130, scriptDone(1, "Seal", "scr_1s"));
    await at(140, (tx) => {
      move(1, ["Seal", null], ["Ship", "script"])(tx);
      done(2, "Plan", "ses_2p")(tx);
    });
    await at(150, (tx) => {
      script(1, "Ship.script", "scr_1x")(tx);
      move(2, ["Plan", null], ["Seal", null])(tx);
    });
    await at(160, (tx) => {
      scriptDone(1, "Ship.script", "scr_1x")(tx);
      move(2, ["Seal", null], ["Seal", null], "stalled")(tx);
    });
    await at(170, script(2, "Seal", "scr_2s"));
    await at(180, move(3, ["Seal", null], ["Ship", "script"]));
    await at(190, script(3, "Ship.script", "scr_3x"));
    await at(200, scriptDone(2, "Seal", "scr_2s"));
    await at(210, move(2, ["Seal", null], ["Ship", "script"]));
    await at(220, script(2, "Ship.script", "scr_2x"));
    await at(230, scriptDone(2, "Ship.script", "scr_2x"));
    await at(240, move(2, ["Ship", "script"], ["Ship", "rescue"], "manual"));
    await at(250, spawn(2, "Ship.rescue", "ses_2r"));
    await at(290, done(2, "Ship.rescue", "ses_2r"));
    await at(300, move(2, ["Ship", "rescue"], ["Done", null]));
    await at(400, move(1, ["Ship", "script"], ["Done", null]));
    await at(410, (tx) => tx.deleteCard(id(5), { actor: "test" }));
  } finally {
    await board.close();
  }
  return { dir: p.dir, presetFile: p.presetFile, goneTrace };
}

async function cost(dir: string, argv: string[] = []) {
  const r = await cli(dir, ["cost", ...argv], { now: () => NOW });
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(r.err, "");
  return r.out;
}

/** The runs and wall time per address, from pairing start and end events by run id over the cards still on the board. */
async function pairing(dir: string): Promise<{ runs: Map<string, number>; wall: Map<string, number>; timed: Map<string, number>; starts: number }> {
  const board = await openBoard({ projectDir: dir });
  try {
    const live = new Set((await board.listCards({ includeArchived: true })).map((c) => c.cardId));
    const START: Record<string, string> = { "capsule-spawned": "sessionId", "formation-start": "formationId", "script-started": "scriptId" };
    const END: Record<string, string> = { "capsule-done": "sessionId", "formation-stop": "formationId", "script-done": "scriptId" };
    const start = new Map<string, [string, number]>();
    const end = new Map<string, number>();
    for (const e of await board.listEvents()) {
      if (e.cardId === null || !live.has(e.cardId)) continue;
      const p = e.payload as Record<string, unknown>;
      if (START[e.kind]) start.set(p[START[e.kind]!] as string, [p.track as string, (p.startedAt as number | undefined) ?? e.at]);
      if (END[e.kind]) end.set(p[END[e.kind]!] as string, (p.endedAt as number | undefined) ?? e.at);
    }
    const runs = new Map<string, number>();
    const wall = new Map<string, number>();
    const timed = new Map<string, number>();
    for (const [runId, [address, t0]] of start) {
      runs.set(address, (runs.get(address) ?? 0) + 1);
      const t1 = end.get(runId);
      if (t1 === undefined) continue;
      wall.set(address, (wall.get(address) ?? 0) + t1 - t0);
      timed.set(address, (timed.get(address) ?? 0) + 1);
    }
    return { runs, wall, timed, starts: start.size };
  } finally {
    await board.close();
  }
}

const fig = (inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, timeMs: number, wallMs: number) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  timeMs,
  wallMs,
});

test("S1: the whole board per address, scripts at zero tokens, per run, last run, per card and last card; nothing written", async () => {
  const f = await fixture();
  stub = installMurStub();
  const history = doltLog(boardPaths(f.dir).contentFile).length;
  const doc = JSON.parse(await cost(f.dir, ["--json"]));
  const out = await cost(f.dir);
  assert.equal(doltLog(boardPaths(f.dir).contentFile).length, history, "no commit was made");
  assert.deepEqual(stub.calls(), [], "cost runs no mur");

  assert.deepEqual(Object.keys(doc), ["card", "cards", "addresses", "total", "perCard", "waiting", "runs", "notCounted", "notTimed", "scriptRuns", "groups"]);
  assert.equal(doc.groups, null);
  // Every trace is a harness's; scripts have no token basis and never make a row mixed.
  assert.deepEqual(doc.addresses.map((a: { basis: string }) => a.basis), ["harness", "none", "none", "harness"]);
  assert.equal(doc.total.basis, "harness");
  assert.equal(doc.card, null);
  assert.equal(doc.cards, 3);
  assert.equal(doc.scriptRuns, 6);

  // Runs, wall time and timed runs per address equal an independent pairing of the events.
  const paired = await pairing(f.dir);
  assert.deepEqual(doc.addresses.map((a: { address: string }) => a.address), ["Plan", "Seal", "Ship.script", "Ship.rescue"], "in order of each address's earliest start");
  for (const a of doc.addresses) {
    assert.equal(a.runs, paired.runs.get(a.address), a.address);
    assert.equal(a.wallMs, paired.wall.get(a.address) ?? 0, a.address);
    assert.equal(a.timed, paired.timed.get(a.address) ?? 0, a.address);
  }
  assert.equal(doc.total.runs, paired.starts);
  for (const key of ["runs", "sessions", "counted", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "timeMs", "wallMs", "timed"]) {
    assert.equal(doc.total[key], doc.addresses.reduce((n: number, a: Record<string, number>) => n + a[key]!, 0), key);
  }

  const [plan, seal, shipScript, rescue] = doc.addresses;
  // Plan: cards 1, 2 (trace gone) and 3; 60 + 100 + 30 seconds.
  assert.deepEqual(
    { ...plan, average: undefined, last: undefined, basis: undefined, tokens: undefined },
    { address: "Plan", runs: 3, sessions: 3, counted: 2, ...fig(4000, 600, 12000, 400, 86_000, 190_000), timed: 3, average: undefined, last: undefined, basis: undefined, tokens: undefined },
  );
  assert.deepEqual(plan.tokens, [{ basis: "harness", inputTokens: 4000, outputTokens: 600, cacheReadTokens: 12000, cacheWriteTokens: 400, lines: 2, fromActualLines: 0 }]);
  assert.deepEqual(plan.average, fig(1333, 200, 4000, 133, 28_667, 63_333));
  // Card 2's Plan run ended last, at 140.
  assert.deepEqual(plan.last, { card: 2, run: 1, runId: "ses_2p", endedAt: s(140), ...fig(0, 0, 0, 0, 0, 100_000) });
  // Scripts: no tokens, no sessions, no capsule time; wall time from their events.
  for (const script of [seal, shipScript]) {
    assert.deepEqual([script.sessions, script.counted, script.inputTokens, script.outputTokens, script.cacheReadTokens, script.cacheWriteTokens, script.timeMs], [0, 0, 0, 0, 0, 0, 0]);
    assert.ok(script.wallMs > 0, script.address);
  }
  assert.deepEqual([seal.runs, seal.wallMs, seal.timed], [3, 70_000, 3]);
  assert.deepEqual(seal.average, fig(0, 0, 0, 0, 0, 23_333));
  assert.deepEqual(seal.last, { card: 2, run: 2, runId: "scr_2s", endedAt: s(200), ...fig(0, 0, 0, 0, 0, 30_000) });
  // Card 3's Ship.script run has no end: in runs, out of wall time, per run and last run.
  assert.deepEqual([shipScript.runs, shipScript.wallMs, shipScript.timed], [3, 20_000, 2]);
  assert.deepEqual(shipScript.average, fig(0, 0, 0, 0, 0, 10_000));
  assert.deepEqual([shipScript.last.card, shipScript.last.run], [2, 3]);
  assert.deepEqual(rescue.last, { card: 2, run: 4, runId: "ses_2r", endedAt: s(290), ...fig(500, 50, 1000, 20, 38_000, 40_000) });

  // Cards 1 and 2 are finished (at Done); card 1 finished last, at 400.
  assert.deepEqual(doc.perCard, {
    computed: true,
    finished: 2,
    // Card 1: 1000/200/5000/100, 58s, wall 60 + 30 + 10, waited 300s. Card 2: 500/50/1000/20, 38s,
    // wall 100 + 30 + 10 + 40, waited 120s.
    average: { ...fig(750, 125, 3000, 60, 48_000, 140_000), waitedMs: 210_000 },
    last: { card: 1, title: "One", finishedAt: s(400), ...fig(1000, 200, 5000, 100, 58_000, 100_000), waitedMs: 300_000 },
  });

  assert.deepEqual(doc.notTimed, [{ card: 3, run: 3, address: "Ship.script", runId: "scr_3x", startedAt: s(190) }]);
  assert.deepEqual(doc.notCounted, [
    { card: 2, run: 1, address: "Plan", runId: "ses_2p", member: null, sessionId: "ses_2p", reason: `its trace is gone (${f.goneTrace} does not exist)` },
  ]);
  assert.deepEqual(
    doc.runs.map((r: { card: number; run: number; address: string; kind: string; wallMs: number | null }) => [r.card, r.run, r.address, r.kind, r.wallMs]),
    [
      [1, 1, "Plan", "session", 60_000],
      [1, 2, "Seal", "script", 30_000],
      [1, 3, "Ship.script", "script", 10_000],
      [2, 1, "Plan", "session", 100_000],
      [2, 2, "Seal", "script", 30_000],
      [2, 3, "Ship.script", "script", 10_000],
      [2, 4, "Ship.rescue", "session", 40_000],
      [3, 1, "Plan", "session", 30_000],
      [3, 2, "Seal", "script", 10_000],
      [3, 3, "Ship.script", "script", null],
    ],
  );

  const lines = out.split("\n");
  assert.equal(lines[0], "board  3 cards with runs, 10 runs");
  const cells = (label: string) => {
    const row = lines.find((l) => l.trimStart().startsWith(label));
    assert.ok(row !== undefined, `${label}\n${out}`);
    return row.trim().split(/\s{2,}/);
  };
  assert.deepEqual(lines[1]!.split(/\s{2,}/), ["address", "runs", "sessions", "basis", "input", "output", "cache read", "cache write", "capsule time", "wall time"]);
  assert.deepEqual(cells("Plan "), ["Plan", "3", "2 of 3", "harness", "4000", "600", "12000", "400", "1m26s", "3m10s"]);
  assert.deepEqual(cells("Seal "), ["Seal", "3", "0", "-", "0", "0", "0", "0", "0s", "1m10s"]);
  assert.deepEqual(cells("last run (card 2 run 1)"), ["last run (card 2 run 1)", "0", "0", "0", "0", "0s", "1m40s"]);
  assert.deepEqual(cells("last run (card 2 run 2)"), ["last run (card 2 run 2)", "0", "0", "0", "0", "0s", "30s"]);
  assert.equal(lines.filter((l) => l.startsWith("  per run ")).length, 4);
  assert.deepEqual(cells("per card (2 finished)"), ["per card (2 finished)", "750", "125", "3000", "60", "48s", "2m20s", "waited 3m30s"]);
  assert.deepEqual(cells("last card (card 1)"), ["last card (card 1)", "1000", "200", "5000", "100", "58s", "1m40s", "waited 5m00s"]);
  assert.ok(lines.includes("not counted: 1 session on card 2: nexus transit cost <card> names each"), out);
  assert.ok(lines.includes("no end recorded: 1 run on card 3: left out of wall time, per run and last run; nexus transit cost <card> names each"), out);
  assert.doesNotMatch(out, /^note:/m);
});

test("S2: waited per stage from the transitions minus the runs, terminal stages left out, kept out of every other figure", async () => {
  const f = await fixture();
  const doc = JSON.parse(await cost(f.dir, ["--json"]));
  // Intake: card 1 10s, card 2 30s, card 3 50s, card 4 (no runs) 600s to now.
  // Plan: 80 - 60, 120 - 100, 50 - 30. Seal: 50 - 30, 60 - 30 (the stall opens no visit), 80 - 10.
  // Ship: card 1 260 - 10; card 2 30 - 10 on script, then 60 - 40 on rescue (a second visit);
  // card 3 420 - 410 (its unended run counted as running to now). Done is terminal.
  assert.deepEqual(doc.waiting, {
    computed: true,
    stages: [
      { stage: "Intake", visits: 4, waitedMs: 690_000, averageMs: 172_500 },
      { stage: "Plan", visits: 3, waitedMs: 60_000, averageMs: 20_000 },
      { stage: "Seal", visits: 3, waitedMs: 120_000, averageMs: 40_000 },
      { stage: "Ship", visits: 4, waitedMs: 300_000, averageMs: 75_000 },
    ],
    visits: 14,
    waitedMs: 1_170_000,
  });
  // No wait inside any address figure: the sums still equal the pairing.
  const paired = await pairing(f.dir);
  for (const a of doc.addresses) assert.equal(a.wallMs, paired.wall.get(a.address) ?? 0, a.address);

  const out = await cost(f.dir);
  const lines = out.trimEnd().split("\n");
  assert.deepEqual(lines.slice(-8), [
    "",
    "waited: time at a stage while nothing ran there; terminal stages left out",
    "stage   visits  waited  per visit",
    "Intake       4  11m30s      2m52s",
    "Plan         3   1m00s        20s",
    "Seal         3   2m00s        40s",
    "Ship         4   5m00s      1m15s",
    "total       14  19m30s",
  ]);
});

test("one card from the board-wide view: the same run numbers as cost <card>, the same address figures summed", async () => {
  const f = await fixture();
  const board = JSON.parse(await cost(f.dir, ["--json"]));
  const sums = new Map<string, Record<string, number>>();
  for (const n of [1, 2, 3, 4]) {
    const one = JSON.parse(await cost(f.dir, [String(n), "--json"]));
    assert.equal(one.card.number, n);
    assert.equal(one.perCard, null);
    assert.equal(one.cards, n === 4 ? 0 : 1);
    const ofCard = board.runs.filter((r: { card: number }) => r.card === n);
    assert.deepEqual(one.runs, ofCard, `card ${n}`);
    for (const a of one.addresses) {
      const into = sums.get(a.address) ?? {};
      for (const key of ["runs", "sessions", "counted", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "timeMs", "wallMs", "timed"]) into[key] = (into[key] ?? 0) + a[key];
      sums.set(a.address, into);
    }
  }
  for (const a of board.addresses) {
    const { address, average: _a, last: _l, basis: _b, tokens: _t, ...figures } = a;
    assert.deepEqual(figures, sums.get(address), address);
  }
  const four = await cost(f.dir, ["4"]);
  assert.equal(four, "card 4  Four\nnothing to count: card 4 has no runs\n");
});

test("S4: no preset, or one that does not load: the address rows and totals still print, per card and waited are not worked out", async () => {
  const f = await fixture();
  stub = installMurStub();
  const broken = path.join(f.dir, "broken.yaml");
  fs.writeFileSync(broken, "version: 2\nstages: [\n");
  fs.rmSync(f.presetFile);
  for (const [argv, why] of [
    [[], `no preset at ${f.presetFile}; name one with --preset`],
    [["--preset", broken], `the preset ${broken} did not load`],
  ] as const) {
    for (const view of [[], ["3"]]) {
      const out = await cost(f.dir, [...view, ...argv]);
      const lines = out.trimEnd().split("\n");
      assert.match(out, /^Plan {2,}/m);
      assert.match(out, /^total {2,}/m);
      assert.doesNotMatch(out, /per card \(|last card|^waited:/m);
      assert.deepEqual(lines.slice(-2), ["", `per card and waited not worked out: ${why}`]);
      const doc = JSON.parse(await cost(f.dir, [...view, ...argv, "--json"]));
      assert.deepEqual(doc.waiting, { computed: false, why });
      assert.deepEqual(doc.perCard, view.length === 0 ? { computed: false, why } : null);
      assert.ok(doc.total.runs > 0);
    }
  }
  assert.deepEqual(stub.calls(), [], "cost runs no mur");
});

test("a board with no runs: nothing to count, and nothing else", async () => {
  const p = makeTracksProject({ manifests: ["plan"], stages: STAGES });
  const board = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(board, [{ title: "Idle", stage: "Intake" }]);
  } finally {
    await board.close();
  }
  assert.equal(await cost(p.dir), "nothing to count: no card has a run\n");
  const doc = JSON.parse(await cost(p.dir, ["--json"]));
  assert.deepEqual([doc.card, doc.cards, doc.addresses, doc.runs, doc.total.runs], [null, 0, [], [], 0]);
  assert.deepEqual(doc.perCard, { computed: true, finished: 0, average: null, last: null });
});

// ── the waited functions, pure ─────────────────────────────────────────────

let transitionSeq = 0;
function transition(at: number, from: [string | null, string | null], to: [string | null, string | null], outcome: TransitionOutcome = "advanced"): Transition {
  transitionSeq += 1;
  return {
    transitionId: `trn_${transitionSeq}`,
    cardId: "crd_x",
    fromStage: from[0],
    fromTrack: from[1],
    toStage: to[0],
    toTrack: to[1],
    outcome,
    exit: null,
    chosenBy: null,
    reportId: null,
    reportOutcome: null,
    sessionId: null,
    formationId: null,
    scriptId: null,
    resultSummary: null,
    actor: "test",
    at,
  } as Transition;
}

const run = (address: string, startedAt: number, endedAt: number | null) => ({ address, startedAt, endedAt });

test("waited: overlapping runs are merged, not counted twice", async () => {
  assert.equal(unionLength([[0, 10], [5, 15], [20, 25], [24, 30], [40, 40]]), 25);
  const preset = await loadTestPreset(makeTracksProject({ manifests: ["plan"], stages: STAGES }).presetFile);
  const card = { stage: "Plan", createdAt: 0, archivedAt: null };
  const ts = [transition(10, ["Intake", null], ["Plan", null], "manual")];
  // At Plan from 10 to 100: runs 20–50 and 40–70 cover 50s together.
  const waits = cardWaits(preset, card, ts, [run("Plan", 20, 50), run("Plan", 40, 70)], 100);
  assert.deepEqual(waits, [
    { stage: "Intake", start: 0, end: 10, waitedMs: 10 },
    { stage: "Plan", start: 10, end: 100, waitedMs: 40 },
  ]);
});

test("waited: an archived card's last stay ends at archivedAt, not now", () => {
  const card = { stage: "Plan", createdAt: 0, archivedAt: 50 };
  assert.deepEqual(cardStays(card, [transition(10, ["Intake", null], ["Plan", null])], 1000), [
    { stage: "Intake", start: 0, end: 10 },
    { stage: "Plan", start: 10, end: 50 },
  ]);
});

test("waited: a track change on one stage opens a new visit; a stall does not", async () => {
  const preset = await loadTestPreset(makeTracksProject({ manifests: ["plan"], stages: STAGES }).presetFile);
  const card = { stage: "Ship", createdAt: 0, archivedAt: null };
  const ts = [
    transition(10, ["Intake", null], ["Ship", "script"]),
    transition(20, ["Ship", "script"], ["Ship", "script"], "stalled"),
    transition(30, ["Ship", "script"], ["Ship", "rescue"], "manual"),
  ];
  assert.deepEqual(cardStays(card, ts, 100), [
    { stage: "Intake", start: 0, end: 10 },
    { stage: "Ship", start: 10, end: 30 },
    { stage: "Ship", start: 30, end: 100 },
  ]);
  const waiting = waitingOf(preset, [cardWaits(preset, card, ts, [run("Ship.script", 12, 18), run("Ship.rescue", 40, null)], 100)]);
  // Ship: 20 - 6, then 70 - 60 (the rescue run has no end: it runs to the stay's end).
  assert.deepEqual(waiting.stages, [
    { stage: "Intake", visits: 1, waitedMs: 10, averageMs: 10 },
    { stage: "Ship", visits: 2, waitedMs: 24, averageMs: 12 },
  ]);
});

test("waited: a run that started before the stay is not counted in it; terminal stages are left out", async () => {
  const preset = await loadTestPreset(makeTracksProject({ manifests: ["plan"], stages: STAGES }).presetFile);
  const card = { stage: "Done", createdAt: 0, archivedAt: null };
  const ts = [
    transition(10, ["Intake", null], ["Plan", null]),
    transition(30, ["Plan", null], ["Plan", null], "routed"),
    transition(60, ["Plan", null], ["Done", null]),
  ];
  // Run 15–40 started in the first Plan visit (10–30), clipped to it; it does not count in the second (30–60).
  const waits = cardWaits(preset, card, ts, [run("Plan", 15, 40)], 100);
  assert.deepEqual(waits, [
    { stage: "Intake", start: 0, end: 10, waitedMs: 10 },
    { stage: "Plan", start: 10, end: 30, waitedMs: 5 },
    { stage: "Plan", start: 30, end: 60, waitedMs: 30 },
  ]);
});
