// `nexus transit cost <card>` (9ec3df39, c287c991): tokens and capsule time per stage or
// track address and for the card, summed from the trace.jsonl of every session the card's
// runs started, and wall time from each run's start event to its end event. A session
// whose trace is gone, unreadable or never located is named and left out of every sum; a
// script run counts with its wall time and zero tokens; a run with no end recorded is
// named and left out of wall time. Then per run, last run and the card's waited table.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { cli } from "./support/intervene.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

const T = 1_790_000_000_000;
const line = (event_type: string, at: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ event_type, event_id: `e${at}`, parent_id: null, session_id: "ses", timestamp: T + at, ...extra });

type Variant = "whole" | "run3-gone" | "lead-unreadable" | "team-old-shape" | "design-not-recorded";

/**
 * Run 1: a single capsule at Design whose trace has a session_end. Tokens are summed from
 * the inference lines (ee7b767c), so its line carries what its session_end totals.
 * Every trace here is a harness's (no tokens_basis, no max_output_tokens): basis harness.
 * Run 2: a team of 2 at Review. The lead's trace has a session_end; the worker's has none
 * and ends in a torn line.
 * Run 3: a single capsule at Review, with no end recorded. Run 4: a script at Test, ended
 * after 5s. The card was created at T - 1000 at Review and never moved; now is T + 40000.
 */
async function card(variant: Variant): Promise<{ dir: string; records: Record<string, string> }> {
  const p = makeRunProject({ stages: [{ name: "Design" }, { name: "Review" }, { name: "Test", roster: null }] });
  const root = fs.mkdtempSync(path.join(p.dir, "records-"));
  const records: Record<string, string> = {};
  const trace = (name: string, lines: string[]) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "trace.jsonl"), lines.join("\n") + "\n");
    records[name] = dir;
  };
  // Design: in 120, out 20, cache read 50, cache write 10, time 4000.
  trace("ses_d", [
    line("session_start", 0),
    line("inference", 1000, { input_tokens: 120, output_tokens: 20, cached_tokens: 50, cache_write_tokens: 10 }),
    line("session_end", 4000, { total_input_tokens: 120, total_output_tokens: 20, duration_ms: 4000, exit_status: "success" }),
  ]);
  // Lead: in 250, out 50, cache read 30, cache write 5; starts 10000, ends 10000 + 6000 = 16000.
  trace("ses_l", [
    line("session_start", 10000),
    line("inference", 11000, { input_tokens: 200, output_tokens: 40, cached_tokens: 30 }),
    ...(variant === "lead-unreadable" ? ["{not json"] : []),
    line("inference", 12000, { input_tokens: 50, output_tokens: 10, cache_write_tokens: 5 }),
    line("session_end", 16000, { total_input_tokens: 250, total_output_tokens: 50, duration_ms: 6000, exit_status: "success" }),
  ]);
  // Worker, no session_end: in 70 + 30 = 100, out 7 + 3 = 10, cache read 3, cache write 1;
  // starts 11000, its last whole line is at 18000: time 7000, ends 18000.
  trace("ses_w", [
    line("session_start", 11000),
    line("inference", 12000, { input_tokens: 70, output_tokens: 7, cached_tokens: 3, cache_write_tokens: 1 }),
    line("inference", 18000, { input_tokens: 30, output_tokens: 3 }),
    '{"event_type":"inferen',
  ]);
  // Run 3: in 10, out 2, no cache, time 1000.
  trace("ses_r", [
    line("session_start", 20000),
    line("inference", 20500, { input_tokens: 10, output_tokens: 2 }),
    line("session_end", 21000, { total_input_tokens: 10, total_output_tokens: 2, duration_ms: 1000, exit_status: "success" }),
  ]);
  if (variant === "run3-gone") fs.rmSync(records.ses_r!, { recursive: true });

  const single = (sessionId: string, recordsDir: string | null) => ({ member: null, entry: true, sessionId, recordsDir, workdirRoot: "/ws", capsule: "local/a", version: "0.1.0" });
  let clock = T - 1000;
  const board = await openBoard({ projectDir: p.dir, clock: () => clock });
  try {
    const [c] = await seedCards(board, [{ title: "Cost \x1b[31mme\x1b[0m", stage: "Review" }]);
    clock = T + 30_000;
    const cardId = c!.cardId;
    await board.write((tx) => {
      tx.appendEvent({
        cardId,
        kind: "capsule-spawned",
        payload: { track: "Design", fence: 1, sessionId: "ses_d", startedAt: T, sessions: [single("ses_d", variant === "design-not-recorded" ? null : records.ses_d!)] },
      });
      tx.appendEvent({ cardId, kind: "capsule-done", payload: { track: "Design", fence: 1, sessionId: "ses_d", endedAt: T + 4000 } });
      tx.appendEvent({
        cardId,
        kind: "formation-start",
        payload: {
          track: "Review",
          fence: 2,
          formationId: "frm_t",
          roster: "/rosters/review",
          members: 2,
          startedAt: T + 10000,
          ...(variant === "team-old-shape"
            ? {}
            : {
                sessions: [
                  { member: "lead", entry: true, sessionId: "ses_l", recordsDir: records.ses_l, workdirRoot: "/rosters/review", capsule: "local/lead", version: "0.1.0" },
                  { member: "worker", entry: false, sessionId: "ses_w", recordsDir: records.ses_w, workdirRoot: "/frm/worker", capsule: "local/worker", version: "0.1.0" },
                ],
              }),
        },
      });
      tx.appendEvent({ cardId, kind: "formation-stop", payload: { track: "Review", fence: 2, formationId: "frm_t", endedAt: T + 19000 } });
      tx.appendEvent({ cardId, kind: "capsule-spawned", payload: { track: "Review", fence: 3, sessionId: "ses_r", startedAt: T + 20000, sessions: [single("ses_r", records.ses_r!)] } });
      // A script start records no startedAt: the event's `at`, T + 30000, is its start.
      tx.appendEvent({ cardId, kind: "script-started", payload: { track: "Test", fence: 4, scriptId: "scr_s" } });
      tx.appendEvent({ cardId, kind: "script-done", payload: { track: "Test", fence: 4, scriptId: "scr_s", exitCode: 0, endedAt: T + 35_000 } });
    });
  } finally {
    await board.close();
  }
  return { dir: p.dir, records };
}

/** The cost table's rows (not the waited table's), each split into its cells; with `all`, the per run and last run rows too. */
function rows(out: string, all = false): string[][] {
  const lines = out.split("\n");
  return lines
    .slice(1, lines.indexOf(""))
    .filter((l) => /^(address|Design|Review|Test|total) /.test(l) || (all && /^ {2}(per run|last run)/.test(l)))
    .map((l) => l.trim().split(/\s{2,}/));
}

const HEADER = ["address", "runs", "sessions", "basis", "input", "output", "cache read", "cache write", "capsule time", "wall time"];
const NOW = T + 40_000;
// The Test script: no tokens, no sessions, 5s from its start event to its end event.
const TEST_ROW = ["Test", "1", "0", "-", "0", "0", "0", "0", "0s", "5s"];

async function cost(dir: string, json = false) {
  const r = await cli(dir, ["cost", "1", ...(json ? ["--json"] : [])], { now: () => NOW });
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(r.err, "");
  return r.out;
}

test("cost: every session counted, per address and in total, with the worker's missing session_end noted", async () => {
  const c = await card("whole");
  const out = await cost(c.dir);
  const lines = out.trimEnd().split("\n");
  assert.equal(lines[0], "card 1  Cost me");
  assert.deepEqual(rows(out, true), [
    HEADER,
    // Design: run 1 alone, 4s from T to T + 4000.
    ["Design", "1", "1", "harness", "120", "20", "50", "10", "4s", "4s"],
    ["per run", "120", "20", "50", "10", "4s", "4s"],
    ["last run (run 1)", "120", "20", "50", "10", "4s", "4s"],
    // Review: in 250 + 100 + 10 = 360, out 50 + 10 + 2 = 62, cache read 30 + 3 = 33, cache write
    // 5 + 1 = 6; run 2 took max(16000, 18000) - min(10000, 11000) = 8000, run 3 took 1000.
    // Wall time: run 2 alone, T + 10000 to T + 19000; run 3 has no end recorded.
    ["Review", "2", "3", "harness", "360", "62", "33", "6", "9s", "9s"],
    // Per run and last run: run 2, the one run here that ended.
    ["per run", "350", "60", "33", "6", "8s", "9s"],
    ["last run (run 2)", "350", "60", "33", "6", "8s", "9s"],
    TEST_ROW,
    ["per run", "0", "0", "0", "0", "0s", "5s"],
    ["last run (run 4)", "0", "0", "0", "0", "0s", "5s"],
    // 120 + 360, 20 + 62, 50 + 33, 10 + 6, 4000 + 9000; wall 4000 + 9000 + 5000.
    ["total", "4", "4", "harness", "480", "82", "83", "16", "13s", "18s"],
  ]);
  assert.ok(lines.includes("note: ses_w (run 2 Review worker) has no session_end (still running, or killed): counted from the events it recorded"), out);
  assert.ok(lines.includes("no end recorded: run 3 Review ses_r: left out of wall time, per run and last run"), out);
  assert.doesNotMatch(out, /script run.* not counted/);
  assert.doesNotMatch(out, /not counted: run/);
  assert.doesNotMatch(out, /per card|last card/);
  // The card was at Review from T - 1000 to now, T + 40000: 41s, of which run 2 (9s) and
  // run 3 (no end: to now, 20s) ran there. Design and Test runs are not at Review.
  assert.deepEqual(lines.slice(-5), [
    "",
    "waited: time at a stage while nothing ran there; terminal stages left out",
    "stage   visits  waited  per visit",
    "Review       1     12s        12s",
    "total        1     12s",
  ]);

  const doc = JSON.parse(await cost(c.dir, true));
  assert.deepEqual(Object.keys(doc), ["card", "cards", "addresses", "total", "perCard", "waiting", "runs", "notCounted", "notTimed", "scriptRuns", "groups"]);
  assert.equal(doc.groups, null);
  assert.equal(doc.card.title, "Cost \x1b[31mme\x1b[0m");
  assert.deepEqual(doc.card.number, 1);
  assert.equal(doc.cards, 1);
  const fig = (inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, timeMs: number, wallMs: number) => ({
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    timeMs,
    wallMs,
  });
  const harness = (inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, lines: number) => [
    { basis: "harness", inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, lines, fromActualLines: 0 },
  ];
  assert.deepEqual(doc.addresses, [
    {
      address: "Design", runs: 1, sessions: 1, counted: 1, inputTokens: 120, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 10, timeMs: 4000,
      wallMs: 4000, timed: 1, basis: "harness", tokens: harness(120, 20, 50, 10, 1), average: fig(120, 20, 50, 10, 4000, 4000), last: { card: 1, run: 1, runId: "ses_d", endedAt: T + 4000, ...fig(120, 20, 50, 10, 4000, 4000) },
    },
    {
      address: "Review", runs: 2, sessions: 3, counted: 3, inputTokens: 360, outputTokens: 62, cacheReadTokens: 33, cacheWriteTokens: 6, timeMs: 9000,
      wallMs: 9000, timed: 1, basis: "harness", tokens: harness(360, 62, 33, 6, 5), average: fig(350, 60, 33, 6, 8000, 9000), last: { card: 1, run: 2, runId: "frm_t", endedAt: T + 19000, ...fig(350, 60, 33, 6, 8000, 9000) },
    },
    {
      address: "Test", runs: 1, sessions: 0, counted: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, timeMs: 0,
      wallMs: 5000, timed: 1, basis: "none", tokens: [], average: fig(0, 0, 0, 0, 0, 5000), last: { card: 1, run: 4, runId: "scr_s", endedAt: T + 35_000, ...fig(0, 0, 0, 0, 0, 5000) },
    },
  ]);
  assert.deepEqual(doc.total, { runs: 4, sessions: 4, counted: 4, inputTokens: 480, outputTokens: 82, cacheReadTokens: 83, cacheWriteTokens: 16, timeMs: 13000, wallMs: 18000, timed: 3, basis: "harness", tokens: harness(480, 82, 83, 16, 6) });
  assert.equal(doc.perCard, null);
  assert.deepEqual(doc.waiting, { computed: true, stages: [{ stage: "Review", visits: 1, waitedMs: 12000, averageMs: 12000 }], visits: 1, waitedMs: 12000 });
  assert.deepEqual(
    doc.runs.map((r: { card: number; run: number; address: string; kind: string; runId: string; startedAt: number; endedAt: number | null; timeMs: number; wallMs: number | null }) => [
      r.card, r.run, r.address, r.kind, r.runId, r.startedAt, r.endedAt, r.timeMs, r.wallMs,
    ]),
    [
      [1, 1, "Design", "session", "ses_d", T, T + 4000, 4000, 4000],
      [1, 2, "Review", "formation", "frm_t", T + 10000, T + 19000, 8000, 9000],
      [1, 3, "Review", "session", "ses_r", T + 20000, null, 1000, null],
      [1, 4, "Test", "script", "scr_s", T + 30_000, T + 35_000, 0, 5000],
    ],
  );
  assert.deepEqual(doc.runs[3].sessions, []);
  assert.deepEqual(
    doc.runs.map((r: { stage: string; track: string | null; model: string | null; modelFrom: string | null; basis: string }) => [r.stage, r.track, r.model, r.modelFrom, r.basis]),
    [
      ["Design", null, null, null, "harness"],
      ["Review", null, null, null, "harness"],
      ["Review", null, null, null, "harness"],
      ["Test", null, null, null, "none"],
    ],
  );
  assert.deepEqual(doc.notTimed, [{ card: 1, run: 3, address: "Review", runId: "ses_r", startedAt: T + 20000 }]);
  const worker = doc.runs[1].sessions[1];
  assert.deepEqual(worker, {
    member: "worker",
    entry: false,
    sessionId: "ses_w",
    recordsDir: c.records.ses_w,
    status: "counted",
    ended: false,
    exitStatus: null,
    startedAt: T + 11000,
    inputTokens: 100,
    outputTokens: 10,
    cacheReadTokens: 3,
    cacheWriteTokens: 1,
    timeMs: 7000,
    tokens: harness(100, 10, 3, 1, 2),
    model: null,
    note: "ses_w (run 2 Review worker) has no session_end (still running, or killed): counted from the events it recorded",
  });
  assert.equal(doc.runs[1].sessions[0].exitStatus, "success");
  assert.deepEqual(doc.notCounted, []);
  assert.equal(doc.scriptRuns, 1);
});

test("cost: run 3's records directory deleted: its trace is gone, left out of every sum, and named", async () => {
  const c = await card("run3-gone");
  const out = await cost(c.dir);
  assert.deepEqual(rows(out), [
    HEADER,
    ["Design", "1", "1", "harness", "120", "20", "50", "10", "4s", "4s"],
    // Run 2 alone: in 250 + 100, out 50 + 10, cache read 33, cache write 6, time 8000.
    ["Review", "2", "2 of 3", "harness", "350", "60", "33", "6", "8s", "9s"],
    TEST_ROW,
    ["total", "4", "3 of 4", "harness", "470", "80", "83", "16", "12s", "18s"],
  ]);
  assert.ok(out.includes(`not counted: run 3 Review ses_r: its trace is gone (${path.join(c.records.ses_r!, "trace.jsonl")} does not exist)\n`), out);
  const doc = JSON.parse(await cost(c.dir, true));
  assert.deepEqual(doc.notCounted, [
    { card: 1, run: 3, address: "Review", runId: "ses_r", member: null, sessionId: "ses_r", reason: `its trace is gone (${path.join(c.records.ses_r!, "trace.jsonl")} does not exist)` },
  ]);
  const gone = doc.runs[2].sessions[0];
  assert.equal(gone.status, "gone");
  assert.deepEqual([gone.ended, gone.exitStatus, gone.startedAt, gone.inputTokens, gone.outputTokens, gone.cacheReadTokens, gone.cacheWriteTokens, gone.timeMs, gone.tokens, gone.model, gone.note], [
    null, null, null, null, null, null, null, null, null, null, null,
  ]);
  assert.deepEqual([doc.runs[2].basis, doc.runs[2].tokens], ["none", []]);
  assert.equal(doc.runs[2].timeMs, 0);
  assert.deepEqual([doc.total.counted, doc.total.inputTokens, doc.total.timeMs], [3, 470, 12000]);
});

test("cost: a malformed middle line in the lead's trace: unreadable, left out, named", async () => {
  const c = await card("lead-unreadable");
  const out = await cost(c.dir);
  assert.deepEqual(rows(out), [
    HEADER,
    ["Design", "1", "1", "harness", "120", "20", "50", "10", "4s", "4s"],
    // The worker (in 100, out 10, cache 3 and 1, time 7000) and run 3 (in 10, out 2, time 1000).
    ["Review", "2", "2 of 3", "harness", "110", "12", "3", "1", "8s", "9s"],
    TEST_ROW,
    ["total", "4", "3 of 4", "harness", "230", "32", "53", "11", "12s", "18s"],
  ]);
  assert.ok(out.includes("not counted: run 2 Review lead ses_l: its trace is unreadable (line 3 is not valid JSON)\n"), out);
  const doc = JSON.parse(await cost(c.dir, true));
  assert.equal(doc.runs[1].sessions[0].status, "unreadable");
  assert.equal(doc.runs[1].timeMs, 7000);
});

test("cost: a team recorded before sessions were: one entry not counted, naming how mur lists its members", async () => {
  const c = await card("team-old-shape");
  const out = await cost(c.dir);
  assert.deepEqual(rows(out), [
    HEADER,
    ["Design", "1", "1", "harness", "120", "20", "50", "10", "4s", "4s"],
    // Run 3 alone; run 2 stands as one uncounted entry, its wall time still from its events.
    ["Review", "2", "1 of 2", "harness", "10", "2", "0", "0", "1s", "9s"],
    TEST_ROW,
    ["total", "4", "2 of 3", "harness", "130", "22", "50", "10", "5s", "18s"],
  ]);
  assert.ok(
    out.includes(
      "not counted: run 2 Review frm_t: its members were not recorded (the run predates session recording); mur trace show frm_t --workdir /rosters/review lists them\n",
    ),
    out,
  );
  assert.doesNotMatch(out, /^note:/m, "the worker, never recorded, is not read");
  const doc = JSON.parse(await cost(c.dir, true));
  assert.deepEqual(doc.notCounted[0], {
    card: 1,
    run: 2,
    address: "Review",
    runId: "frm_t",
    member: null,
    sessionId: null,
    reason: "its members were not recorded (the run predates session recording); mur trace show frm_t --workdir /rosters/review lists them",
  });
  assert.deepEqual(doc.runs[1].sessions, []);
});

test("cost: a session whose records location was not recorded is left out and named", async () => {
  const c = await card("design-not-recorded");
  const out = await cost(c.dir);
  assert.deepEqual(rows(out), [
    HEADER,
    ["Design", "1", "0 of 1", "-", "0", "0", "0", "0", "0s", "4s"],
    ["Review", "2", "3", "harness", "360", "62", "33", "6", "9s", "9s"],
    TEST_ROW,
    ["total", "4", "3 of 4", "harness", "360", "62", "33", "6", "9s", "18s"],
  ]);
  assert.ok(out.includes("not counted: run 1 Design ses_d: its records location was not recorded\n"), out);
  const doc = JSON.parse(await cost(c.dir, true));
  assert.equal(doc.runs[0].sessions[0].status, "not-recorded");
  assert.equal(doc.runs[0].sessions[0].recordsDir, null);
});
