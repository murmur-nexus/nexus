// `nexus transit cost --by` (ee7b767c): what runs spent grouped by stage, track and
// model, alone or together, so two ways of running one stage (an Opus track and a
// Sonnet track) read side by side. Every token figure carries its basis, read per
// `inference` line: provider (the request without cache), harness (the harness's own
// count) or estimate (mur's cl100k estimate). A row whose runs hold more than one basis
// prints `mixed` and no token cell; `--by` splits it into one part row per basis.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { boardPaths, openBoard, type TransitionOutcome } from "../src/transit/board/index.js";
import type { ContentTx } from "../src/transit/board/contentStore.js";
import { TRANSIT_USAGE_HINT } from "../src/transit/usage.js";
import { cli } from "./support/intervene.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { doltLog } from "./support/transitBoard.js";
import { makeTracksProject, rosterExec, seedCards } from "./support/transitRun.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

const T = 1_790_000_000_000;
const s = (secs: number) => T + secs * 1000;
const NOW = s(200);

const STAGES = [
  { name: "Intake", executor: null, advance_on: "manual" },
  { name: "Plan", executor: rosterExec("plan"), advance_on: "executor_success" },
  {
    name: "Build",
    mode: "branch",
    default_track: "careful",
    tracks: [
      // Each track's roster names its own model (members[].model); the runs below record it.
      { name: "careful", executor: rosterExec("careful") },
      { name: "quick", executor: rosterExec("quick") },
    ],
    advance_on: "executor_success",
  },
  { name: "Done", executor: null, advance_on: "manual" },
];

// ── inference lines, one per kind of trace ─────────────────────────────────

/** An http turn on the provider's counts (`tokens_basis: "actual"`): `input_tokens` holds both cache counts. */
const actual = (inputActual: number, output: number, cacheRead: number, cacheWrite: number) => ({
  tokens_basis: "actual",
  input_tokens: inputActual + cacheRead + cacheWrite,
  output_tokens: output,
  input_tokens_actual: inputActual,
  output_tokens_actual: output,
  cached_tokens: cacheRead,
  cache_write_tokens: cacheWrite,
  max_output_tokens: 128000,
});
/** A `process` line: the harness's own count, input without cache. */
const harness = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
  input_tokens: input,
  output_tokens: output,
  cached_tokens: cacheRead,
  cache_write_tokens: cacheWrite,
});
/** An http turn on mur's estimate, no provider counts. */
const estimate = (input: number, output: number) => ({ tokens_basis: "estimate", input_tokens: input, output_tokens: output, max_output_tokens: 4096 });

// ── a board from a list of runs ────────────────────────────────────────────

interface Trace {
  model?: string;
  lines: Record<string, unknown>[];
}

interface Run {
  card: number;
  address: string;
  id: string;
  start: number;
  end: number | null;
  /** A single capsule (default), a team (`members`) or a script. */
  kind?: "session" | "formation" | "script";
  model?: string | null;
  modelFrom?: string | null;
  trace?: Trace;
  members?: { member: string; entry: boolean; id: string; trace: Trace }[];
}

interface Move {
  card: number;
  at: number;
  from: [string, string | null];
  to: [string, string | null];
  outcome?: TransitionOutcome;
}

const traceLine = (event_type: string, at: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ event_type, event_id: `e${at}`, parent_id: null, session_id: "ses", timestamp: at, ...extra });

/**
 * A project and board: `titles` cards created at 0 at Intake, the moves and runs as
 * given. Each trace starts 1s after its run's start and ends 1s before its end (now,
 * when the run has none), its lines between.
 */
async function board(titles: string[], runs: Run[], moves: Move[] = []): Promise<string> {
  const p = makeTracksProject({ manifests: ["plan", "careful", "quick"], stages: STAGES });
  for (const [name, model] of [["careful", "opus-x"], ["quick", "sonnet-x"]]) {
    fs.appendFileSync(path.join(p.rosters[name]!, "roster.yaml"), `    model: ${model}\n`);
  }
  const root = fs.mkdtempSync(path.join(p.dir, "records-"));
  const writeTrace = (id: string, run: Run, trace: Trace) => {
    const dir = path.join(root, id);
    fs.mkdirSync(dir);
    const from = s(run.start + 1);
    const to = s((run.end ?? 200) - 1);
    const lines = [traceLine("session_start", from, trace.model === undefined ? {} : { model: trace.model })];
    trace.lines.forEach((extra, i) => lines.push(traceLine("inference", from + 100 * (i + 1), extra)));
    const sum = (key: string) => trace.lines.reduce((n, l) => n + ((l[key] as number | undefined) ?? 0), 0);
    lines.push(traceLine("session_end", to, { total_input_tokens: sum("input_tokens"), total_output_tokens: sum("output_tokens"), duration_ms: to - from, exit_status: "success" }));
    fs.writeFileSync(path.join(dir, "trace.jsonl"), lines.join("\n") + "\n");
    return dir;
  };

  let clock = T;
  const b = await openBoard({ projectDir: p.dir, clock: () => clock });
  try {
    const cards = await seedCards(b, titles.map((title) => ({ title, stage: "Intake" })));
    const id = (n: number) => cards[n - 1]!.cardId;
    const steps: { at: number; order: number; write: (tx: ContentTx) => void }[] = [];
    let fence = 0;
    for (const m of moves) {
      steps.push({
        at: m.at,
        order: steps.length,
        write: (tx) => {
          tx.recordTransition({ cardId: id(m.card), fromStage: m.from[0], fromTrack: m.from[1], toStage: m.to[0], toTrack: m.to[1], outcome: m.outcome ?? "advanced", actor: "test" });
          if (m.from[0] !== m.to[0]) tx.moveCard(id(m.card), { stage: m.to[0] });
        },
      });
    }
    for (const r of runs) {
      const kind = r.kind ?? "session";
      fence += 1;
      const f = fence;
      const track = r.address;
      if (kind === "script") {
        steps.push({ at: r.start, order: steps.length, write: (tx) => tx.appendEvent({ cardId: id(r.card), kind: "script-started", payload: { track, fence: f, scriptId: r.id, pid: 1 } }) });
        if (r.end !== null) {
          const endedAt = s(r.end);
          steps.push({
            at: r.end,
            order: steps.length,
            write: (tx) =>
              tx.appendEvent({ cardId: id(r.card), kind: "script-done", payload: { track, fence: f, scriptId: r.id, exitCode: 0, signal: null, stoppedByTransit: false, endedAt } }),
          });
        }
        continue;
      }
      if (kind === "formation") {
        const sessions = r.members!.map((m) => ({
          member: m.member,
          entry: m.entry,
          sessionId: m.id,
          recordsDir: writeTrace(m.id, r, m.trace),
          workdirRoot: "/ws",
          capsule: `local/${m.member}`,
          version: "0.1.0",
        }));
        const startedAt = s(r.start);
        steps.push({
          at: r.start,
          order: steps.length,
          write: (tx) =>
            tx.appendEvent({
              cardId: id(r.card),
              kind: "formation-start",
              payload: { track, fence: f, formationId: r.id, roster: "/rosters/x", members: sessions.length, startedAt, sessions },
            }),
        });
        if (r.end !== null) {
          const endedAt = s(r.end);
          steps.push({ at: r.end, order: steps.length, write: (tx) => tx.appendEvent({ cardId: id(r.card), kind: "formation-stop", payload: { track, fence: f, formationId: r.id, endedAt } }) });
        }
        continue;
      }
      const session = { member: null, entry: true, sessionId: r.id, recordsDir: writeTrace(r.id, r, r.trace!), workdirRoot: "/ws", capsule: "local/plan", version: "0.1.0" };
      const startedAt = s(r.start);
      const model = r.model === undefined ? {} : { model: r.model, modelFrom: r.modelFrom ?? null };
      steps.push({
        at: r.start,
        order: steps.length,
        write: (tx) =>
          tx.appendEvent({ cardId: id(r.card), kind: "capsule-spawned", payload: { track, fence: f, sessionId: r.id, startedAt, sessions: [session], ...model } }),
      });
      if (r.end !== null) {
        const endedAt = s(r.end);
        steps.push({ at: r.end, order: steps.length, write: (tx) => tx.appendEvent({ cardId: id(r.card), kind: "capsule-done", payload: { track, fence: f, sessionId: r.id, exitCode: 0, endedAt } }) });
      }
    }
    steps.sort((a, c) => a.at - c.at || a.order - c.order);
    for (const step of steps) {
      clock = s(step.at);
      await b.write(step.write);
    }
  } finally {
    await b.close();
  }
  return p.dir;
}

async function cost(dir: string, argv: string[] = []) {
  const r = await cli(dir, ["cost", ...argv], { now: () => NOW });
  assert.equal(r.code, 0, r.err + r.out);
  assert.equal(r.err, "");
  return r.out;
}

/** The text's rows, each split into its non-blank cells. */
function cellsOf(out: string): string[][] {
  return out
    .trimEnd()
    .split("\n")
    .map((l) => l.trim().split(/\s{2,}/));
}

const fig = (inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, timeMs: number, wallMs: number) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  timeMs,
  wallMs,
});
const part = (basis: string, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, lines: number, fromActualLines = 0) => ({
  basis,
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  lines,
  fromActualLines,
});

const SUMMED = ["runs", "sessions", "counted", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "timeMs", "wallMs", "timed"] as const;
type Row = Record<string, unknown> & { tokens: ReturnType<typeof part>[] };

/** Each summed field over `rows`, and their token parts merged by basis. */
function sumRows(rows: Row[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of SUMMED) out[key] = rows.reduce((n, r) => n + (r[key] as number), 0);
  const bases = ["provider", "harness", "estimate"];
  out.tokens = bases.flatMap((basis) => {
    const of = rows.flatMap((r) => r.tokens.filter((t) => t.basis === basis));
    if (of.length === 0) return [];
    return [
      part(
        basis,
        ...(["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "lines", "fromActualLines"] as const).map((k) => of.reduce((n, t) => n + t[k], 0)) as [
          number,
          number,
          number,
          number,
          number,
          number,
        ],
      ),
    ];
  });
  return out;
}

const summed = (row: Row): Record<string, unknown> => Object.fromEntries([...SUMMED.map((k) => [k, row[k]]), ["tokens", row.tokens]]);

// ── S1: an Opus track and a Sonnet track on one stage ──────────────────────

/**
 * Seconds from T; now is 200. Every card is created at 0 at Intake.
 *
 * Card 1, at Done: Intake→Plan 5; Plan run ses_1p 10–40 (harness: 100/20/1000/50, 28s);
 *   Plan→Build.careful 45; careful run ses_1c 50–110 (two actual lines: 3/64/0/1886 and
 *   200/300/2000/200, 58s); Build→Done 120.
 * Card 2, at Done: Intake→Plan 15; Plan run ses_2p 20–50 (harness 300/40/3000/70, 28s);
 *   Plan→Build.quick 55; quick run ses_2q 60–90 (harness 10/1213/124167/2496, 28s); a
 *   script scr_2q on Build.quick 100–110; Build→Done 115.
 * Card 3, at Build: Intake→Build.careful 65; careful run ses_3c 70–130 (actual
 *   1000/100/3500/500, 58s); careful→quick 135; quick run ses_3q 140–160 (harness
 *   20/500/50000/1000, 18s).
 */
function s1(): Promise<string> {
  const plan = { model: "stub", modelFrom: "manifest" };
  const opus = { model: "opus-x", modelFrom: "preset" };
  const sonnet = { model: "sonnet-x", modelFrom: "preset" };
  return board(
    ["One", "Two", "Three"],
    [
      { card: 1, address: "Plan", id: "ses_1p", start: 10, end: 40, ...plan, trace: { lines: [harness(100, 20, 1000, 50)] } },
      { card: 2, address: "Plan", id: "ses_2p", start: 20, end: 50, ...plan, trace: { lines: [harness(300, 40, 3000, 70)] } },
      { card: 1, address: "Build.careful", id: "ses_1c", start: 50, end: 110, ...opus, trace: { lines: [actual(3, 64, 0, 1886), actual(200, 300, 2000, 200)] } },
      { card: 2, address: "Build.quick", id: "ses_2q", start: 60, end: 90, ...sonnet, trace: { lines: [harness(10, 1213, 124167, 2496)] } },
      { card: 3, address: "Build.careful", id: "ses_3c", start: 70, end: 130, ...opus, trace: { lines: [actual(1000, 100, 3500, 500)] } },
      { card: 2, address: "Build.quick", id: "scr_2q", start: 100, end: 110, kind: "script" },
      { card: 3, address: "Build.quick", id: "ses_3q", start: 140, end: 160, ...sonnet, trace: { lines: [harness(20, 500, 50000, 1000)] } },
    ],
    [
      { card: 1, at: 5, from: ["Intake", null], to: ["Plan", null], outcome: "manual" },
      { card: 2, at: 15, from: ["Intake", null], to: ["Plan", null], outcome: "manual" },
      { card: 1, at: 45, from: ["Plan", null], to: ["Build", "careful"] },
      { card: 2, at: 55, from: ["Plan", null], to: ["Build", "quick"] },
      { card: 3, at: 65, from: ["Intake", null], to: ["Build", "careful"], outcome: "manual" },
      { card: 2, at: 115, from: ["Build", "quick"], to: ["Done", null] },
      { card: 1, at: 120, from: ["Build", "careful"], to: ["Done", null] },
      { card: 3, at: 135, from: ["Build", "careful"], to: ["Build", "quick"], outcome: "manual" },
    ],
  );
}

test("S1: --by track,model reads the Opus and Sonnet tracks side by side, each on its own basis; nothing written, no mur", async () => {
  const dir = await s1();
  stub = installMurStub();
  const history = doltLog(boardPaths(dir).contentFile).length;
  const doc = JSON.parse(await cost(dir, ["--by", "track,model", "--json"]));
  const out = await cost(dir, ["--by", "track,model"]);
  assert.equal(doltLog(boardPaths(dir).contentFile).length, history, "no commit was made");
  assert.deepEqual(stub.calls(), [], "cost runs no mur");

  assert.deepEqual(Object.keys(doc), ["card", "cards", "addresses", "total", "perCard", "waiting", "runs", "notCounted", "notTimed", "scriptRuns", "groups"]);
  assert.deepEqual(
    doc.runs.map((r: Record<string, unknown>) => [r.card, r.run, r.address, r.stage, r.track, r.model, r.modelFrom, r.basis]),
    [
      [1, 1, "Plan", "Plan", null, "stub", "manifest", "harness"],
      [1, 2, "Build.careful", "Build", "careful", "opus-x", "preset", "provider"],
      [2, 1, "Plan", "Plan", null, "stub", "manifest", "harness"],
      [2, 2, "Build.quick", "Build", "quick", "sonnet-x", "preset", "harness"],
      [2, 3, "Build.quick", "Build", "quick", null, null, "none"],
      [3, 1, "Build.careful", "Build", "careful", "opus-x", "preset", "provider"],
      [3, 2, "Build.quick", "Build", "quick", "sonnet-x", "preset", "harness"],
    ],
  );
  // The new run keys sit after wallMs, before sessions.
  assert.deepEqual(Object.keys(doc.runs[0]), ["card", "run", "address", "kind", "runId", "startedAt", "endedAt", "timeMs", "wallMs", "stage", "track", "model", "modelFrom", "basis", "tokens", "sessions"]);
  // Card 1's careful run: input is the provider's count without cache, 3 + 200, not 1889 + 2400.
  assert.deepEqual(doc.runs[1].tokens, [part("provider", 203, 364, 2000, 2086, 2)]);
  assert.deepEqual(doc.runs[1].sessions[0].tokens, [part("provider", 203, 364, 2000, 2086, 2)]);
  assert.equal(doc.runs[1].sessions[0].model, null, "the trace names no model");
  assert.deepEqual(doc.runs[4].tokens, []);

  assert.deepEqual(doc.groups, {
    by: ["track", "model"],
    rows: [
      {
        key: { track: null, model: "stub" },
        runs: 2, sessions: 2, counted: 2, ...fig(400, 60, 4000, 120, 56_000, 60_000), timed: 2,
        basis: "harness", tokens: [part("harness", 400, 60, 4000, 120, 2)],
        average: fig(200, 30, 2000, 60, 28_000, 30_000), parts: null,
      },
      {
        key: { track: "careful", model: "opus-x" },
        runs: 2, sessions: 2, counted: 2, ...fig(1203, 464, 5500, 2586, 116_000, 120_000), timed: 2,
        basis: "provider", tokens: [part("provider", 1203, 464, 5500, 2586, 3)],
        // 1203 / 2 = 601.5, rounded.
        average: fig(602, 232, 2750, 1293, 58_000, 60_000), parts: null,
      },
      {
        key: { track: "quick", model: "sonnet-x" },
        runs: 2, sessions: 2, counted: 2, ...fig(30, 1713, 174167, 3496, 46_000, 50_000), timed: 2,
        basis: "harness", tokens: [part("harness", 30, 1713, 174167, 3496, 2)],
        average: fig(15, 857, 87084, 1748, 23_000, 25_000), parts: null,
      },
      {
        key: { track: "quick", model: null },
        runs: 1, sessions: 0, counted: 0, ...fig(0, 0, 0, 0, 0, 10_000), timed: 1,
        basis: "none", tokens: [],
        average: fig(0, 0, 0, 0, 0, 10_000), parts: null,
      },
    ],
  });
  assert.deepEqual(doc.total, {
    runs: 7, sessions: 6, counted: 6, ...fig(1633, 2237, 183667, 6202, 218_000, 240_000), timed: 7,
    basis: "mixed", tokens: [part("provider", 1203, 464, 5500, 2586, 3), part("harness", 430, 1773, 178167, 3616, 4)],
  });
  // Card 1: 100 + 203 in, 20 + 364 out, ...; card 2: 300 + 10, 40 + 1213, ...; card 1 finished last (120).
  assert.deepEqual(doc.perCard, {
    computed: true,
    finished: 2,
    average: { ...fig(307, 819, 65084, 2351, 71_000, 80_000), waitedMs: 37_500 },
    last: { card: 1, title: "One", finishedAt: s(120), ...fig(303, 384, 3000, 2136, 86_000, 90_000), waitedMs: 30_000 },
  });

  const lines = out.trimEnd().split("\n");
  assert.equal(lines[0], "board  3 cards with runs, 7 runs");
  assert.deepEqual(cellsOf(out).slice(1, 13), [
    ["track", "model", "runs", "sessions", "basis", "input", "output", "cache read", "cache write", "capsule time", "wall time"],
    ["-", "stub", "2", "2", "harness", "400", "60", "4000", "120", "56s", "1m00s"],
    ["per run", "200", "30", "2000", "60", "28s", "30s"],
    ["careful", "opus-x", "2", "2", "provider", "1203", "464", "5500", "2586", "1m56s", "2m00s"],
    ["per run", "602", "232", "2750", "1293", "58s", "1m00s"],
    ["quick", "sonnet-x", "2", "2", "harness", "30", "1713", "174167", "3496", "46s", "50s"],
    ["per run", "15", "857", "87084", "1748", "23s", "25s"],
    ["quick", "-", "1", "0", "-", "0", "0", "0", "0", "0s", "10s"],
    ["per run", "0", "0", "0", "0", "0s", "10s"],
    // The total adds a provider track and harness tracks: mixed, no token cell.
    ["total", "7", "6", "mixed", "3m38s", "4m00s"],
    // Per card adds every finished card, last card card 1's two bases: no token cell either.
    ["per card (2 finished)", "1m11s", "1m20s", "waited 37s"],
    ["last card (card 1)", "1m26s", "1m30s", "waited 30s"],
  ]);
  // The key columns are left-aligned, the figures right-aligned under their headers.
  const model = lines[1]!.indexOf("model");
  assert.deepEqual([lines[2]!.indexOf("stub"), lines[4]!.indexOf("opus-x"), lines[8]!.indexOf("- ", 1)], [model, model, model]);
  const basisEnd = lines[1]!.indexOf("basis") + "basis".length;
  assert.equal(lines[4]!.indexOf("provider") + "provider".length, basisEnd);
  assert.equal(lines[2]!.indexOf("harness") + "harness".length, basisEnd);
  assert.equal(lines[13], "", "no last run rows and no footnote: the waited table follows");
  assert.doesNotMatch(out, /last run|^mixed:|^provider:/m);
});

test("S2: --by stage,track is the address table; --by stage sums its addresses; every grouping sums to the total", async () => {
  const dir = await s1();
  const plain = JSON.parse(await cost(dir, ["--json"]));
  const byStageTrack = JSON.parse(await cost(dir, ["--by", "stage,track", "--json"]));
  assert.equal(byStageTrack.groups.rows.length, plain.addresses.length);
  plain.addresses.forEach((a: Row & { address: string }, i: number) => {
    const g = byStageTrack.groups.rows[i];
    const [stage, track] = a.address.includes(".") ? a.address.split(".") : [a.address, null];
    assert.deepEqual(g.key, { stage, track }, a.address);
    const { address: _a, last: _l, ...address } = a;
    const { key: _k, parts, ...group } = g;
    assert.deepEqual(group, address, a.address);
    assert.equal(parts, null, `${a.address}: a script beside harness runs does not split it`);
  });
  // Everything outside groups is the same document.
  assert.deepEqual({ ...byStageTrack, groups: null }, plain);

  const byStage = JSON.parse(await cost(dir, ["--by", "stage", "--json"]));
  assert.deepEqual(byStage.groups.rows.map((g: { key: unknown }) => g.key), [{ stage: "Plan" }, { stage: "Build" }]);
  for (const g of byStage.groups.rows) {
    const of = plain.addresses.filter((a: { address: string }) => a.address.split(".")[0] === g.key.stage);
    assert.deepEqual(summed(g), sumRows(of), g.key.stage);
  }
  // Build adds provider and harness runs: mixed, one part per run basis, the parts summing to it.
  const build = byStage.groups.rows[1];
  assert.equal(build.basis, "mixed");
  assert.deepEqual(build.parts.map((p: { basis: string; runs: number }) => [p.basis, p.runs]), [["provider", 2], ["harness", 2], ["none", 1]]);
  assert.deepEqual(sumRows(build.parts), summed(build));

  for (const by of ["stage", "track", "model", "stage,track", "track,model", "model,stage", "stage,track,model", "model,track,stage"]) {
    const doc = JSON.parse(await cost(dir, ["--by", by, "--json"]));
    assert.deepEqual(doc.groups.by, by.split(","));
    for (const g of doc.groups.rows) assert.deepEqual(Object.keys(g.key), by.split(","), by);
    assert.deepEqual(sumRows(doc.groups.rows), summed(doc.total), by);
    assert.equal(doc.groups.rows.reduce((n: number, g: { runs: number }) => n + g.runs, 0), doc.runs.length, by);
    for (const g of doc.groups.rows) {
      assert.ok(g.runs > 0, `${by}: no empty group`);
      if (g.parts !== null) assert.deepEqual(sumRows(g.parts), summed(g), `${by} ${JSON.stringify(g.key)}`);
    }
  }

  // One card: --by works the same, over its runs alone.
  const one = JSON.parse(await cost(dir, ["2", "--by", "track", "--json"]));
  assert.deepEqual(one.groups.rows.map((g: { key: unknown; runs: number; basis: string }) => [g.key, g.runs, g.basis]), [
    [{ track: null }, 1, "harness"],
    [{ track: "quick" }, 2, "harness"],
  ]);

  // The default text keeps its address table, with a basis cell on address and total rows.
  const text = cellsOf(await cost(dir));
  assert.deepEqual(text[1], ["address", "runs", "sessions", "basis", "input", "output", "cache read", "cache write", "capsule time", "wall time"]);
  assert.deepEqual(text.find((r) => r[0] === "Plan"), ["Plan", "2", "2", "harness", "400", "60", "4000", "120", "56s", "1m00s"]);
  assert.deepEqual(text.find((r) => r[0] === "Build.careful"), ["Build.careful", "2", "2", "provider", "1203", "464", "5500", "2586", "1m56s", "2m00s"]);
  assert.deepEqual(text.find((r) => r[0] === "Build.quick"), ["Build.quick", "3", "2", "harness", "30", "1713", "174167", "3496", "46s", "1m00s"]);
  assert.deepEqual(text.find((r) => r[0] === "total"), ["total", "7", "6", "mixed", "3m38s", "4m00s"]);
  // No address adds bases: no footnote, though the total does.
  assert.ok(!text.some((r) => r[0]!.startsWith("mixed:")));
});

// ── S3: where the model comes from ─────────────────────────────────────────

test("S3: an installed capsule's model from its trace, a team's none, the log's model over the trace's; --by model", async () => {
  const dir = await board(
    ["One"],
    [
      // Recorded by the log as stub from the manifest; the trace says otherwise: the log wins.
      { card: 1, address: "Plan", id: "ses_m", start: 10, end: 20, model: "stub", modelFrom: "manifest", trace: { model: "other-x", lines: [harness(1, 2, 3, 4)] } },
      // An installed capsule: the start event records no model; its trace's session_start does.
      { card: 1, address: "Plan", id: "ses_i", start: 30, end: 40, model: null, modelFrom: null, trace: { model: "haiku-x", lines: [harness(10, 20, 30, 40)] } },
      // A team: no model, whatever its members' traces say.
      {
        card: 1,
        address: "Plan",
        id: "frm_t",
        start: 50,
        end: 70,
        kind: "formation",
        members: [
          { member: "lead", entry: true, id: "ses_l", trace: { model: "lead-x", lines: [harness(100, 200, 300, 400)] } },
          { member: "worker", entry: false, id: "ses_w", trace: { model: "worker-x", lines: [harness(1000, 2000, 3000, 4000)] } },
        ],
      },
      // Another installed capsule on the same trace model.
      { card: 1, address: "Plan", id: "ses_j", start: 80, end: 90, trace: { model: "haiku-x", lines: [harness(5, 6, 7, 8)] } },
    ],
  );
  const doc = JSON.parse(await cost(dir, ["1", "--by", "model", "--json"]));
  assert.deepEqual(
    doc.runs.map((r: Record<string, unknown>) => [r.runId, r.kind, r.model, r.modelFrom]),
    [
      ["ses_m", "session", "stub", "manifest"],
      ["ses_i", "session", "haiku-x", "trace"],
      ["frm_t", "formation", null, null],
      ["ses_j", "session", "haiku-x", "trace"],
    ],
  );
  assert.deepEqual(
    doc.runs[2].sessions.map((s: { member: string; model: string }) => [s.member, s.model]),
    [["lead", "lead-x"], ["worker", "worker-x"]],
  );
  assert.deepEqual(
    doc.groups.rows.map((g: Record<string, unknown>) => [g.key, g.runs, g.sessions, g.inputTokens, g.outputTokens]),
    [
      [{ model: "stub" }, 1, 1, 1, 2],
      [{ model: "haiku-x" }, 2, 2, 15, 26],
      [{ model: null }, 1, 2, 1100, 2200],
    ],
  );
  const text = cellsOf(await cost(dir, ["1", "--by", "model"]));
  assert.deepEqual(text[1], ["model", "runs", "sessions", "basis", "input", "output", "cache read", "cache write", "capsule time", "wall time"]);
  assert.deepEqual(text.slice(2, 9), [
    ["stub", "1", "1", "harness", "1", "2", "3", "4", "8s", "10s"],
    ["per run", "1", "2", "3", "4", "8s", "10s"],
    ["haiku-x", "2", "2", "harness", "15", "26", "37", "48", "16s", "20s"],
    ["per run", "8", "13", "19", "24", "8s", "10s"],
    ["-", "1", "2", "harness", "1100", "2200", "3300", "4400", "18s", "20s"],
    ["per run", "1100", "2200", "3300", "4400", "18s", "20s"],
    ["total", "4", "5", "harness", "1116", "2228", "3340", "4452", "42s", "50s"],
  ]);
});

// ── S4: a row that would add bases ─────────────────────────────────────────

/**
 * Card 1: Plan run ses_p 10–20 (harness 1/2/3/4). Build.quick: ses_e 20–40 on mur's
 * estimate alone (700/80), ses_h 40–60 on the harness (10/20/30/40), script scr_q
 * 60–70. Build.careful: ses_m 70–90, one trace of an actual line (5/6/7/8) and an
 * estimate line (900/90): a run of basis mixed.
 */
function s4(): Promise<string> {
  return board(
    ["One"],
    [
      { card: 1, address: "Plan", id: "ses_p", start: 10, end: 20, trace: { lines: [harness(1, 2, 3, 4)] } },
      { card: 1, address: "Build.quick", id: "ses_e", start: 20, end: 40, trace: { lines: [estimate(300, 30), estimate(400, 50)] } },
      { card: 1, address: "Build.quick", id: "ses_h", start: 40, end: 60, trace: { lines: [harness(10, 20, 30, 40)] } },
      { card: 1, address: "Build.quick", id: "scr_q", start: 60, end: 70, kind: "script" },
      { card: 1, address: "Build.careful", id: "ses_m", start: 70, end: 90, trace: { lines: [actual(5, 6, 7, 8), estimate(900, 90)] } },
    ],
  );
}

test("S4: a mixed group splits into part rows by --by; the default view blanks its token cells and names it in a footnote", async () => {
  const dir = await s4();
  const doc = JSON.parse(await cost(dir, ["--by", "stage,track", "--json"]));
  const [plan, quick, careful] = doc.groups.rows;
  assert.equal(plan.basis, "harness");
  assert.deepEqual(quick.key, { stage: "Build", track: "quick" });
  assert.equal(quick.basis, "mixed");
  assert.deepEqual(quick.tokens, [part("harness", 10, 20, 30, 40, 1), part("estimate", 700, 80, 0, 0, 2)]);
  assert.deepEqual(quick.parts, [
    {
      runs: 1, sessions: 1, counted: 1, ...fig(10, 20, 30, 40, 18_000, 20_000), timed: 1,
      basis: "harness", tokens: [part("harness", 10, 20, 30, 40, 1)], average: fig(10, 20, 30, 40, 18_000, 20_000),
    },
    {
      runs: 1, sessions: 1, counted: 1, ...fig(700, 80, 0, 0, 18_000, 20_000), timed: 1,
      basis: "estimate", tokens: [part("estimate", 700, 80, 0, 0, 2)], average: fig(700, 80, 0, 0, 18_000, 20_000),
    },
    { runs: 1, sessions: 0, counted: 0, ...fig(0, 0, 0, 0, 0, 10_000), timed: 1, basis: "none", tokens: [], average: fig(0, 0, 0, 0, 0, 10_000) },
  ]);
  assert.deepEqual(sumRows(quick.parts), summed(quick));
  // One run whose own lines hold two bases: mixed, and no part can separate it.
  assert.equal(doc.runs[4].basis, "mixed");
  assert.equal(careful.basis, "mixed");
  assert.equal(careful.parts, null);

  const text = cellsOf(await cost(dir, ["--by", "stage,track"]));
  assert.deepEqual(text.slice(1, 15), [
    ["stage", "track", "runs", "sessions", "basis", "input", "output", "cache read", "cache write", "capsule time", "wall time"],
    ["Plan", "-", "1", "1", "harness", "1", "2", "3", "4", "8s", "10s"],
    ["per run", "1", "2", "3", "4", "8s", "10s"],
    // The group row: mixed, no token cell, no per run of its own.
    ["Build", "quick", "3", "2", "mixed", "36s", "50s"],
    ["harness", "1", "1", "harness", "10", "20", "30", "40", "18s", "20s"],
    ["per run", "10", "20", "30", "40", "18s", "20s"],
    ["estimate", "1", "1", "estimate", "700", "80", "0", "0", "18s", "20s"],
    ["per run", "700", "80", "0", "0", "18s", "20s"],
    ["none", "1", "0", "-", "0", "0", "0", "0", "0s", "10s"],
    ["per run", "0", "0", "0", "0", "0s", "10s"],
    ["Build", "careful", "1", "1", "mixed", "18s", "20s"],
    ["per run", "18s", "20s"],
    ["total", "5", "4", "mixed", "1m02s", "1m20s"],
    [""],
  ]);
  const byOut = await cost(dir, ["--by", "stage,track"]);
  assert.match(byOut, /^ {2}harness {2,}1 /m, "a part row is indented under its group");
  assert.match(byOut, /^ {4}per run {2,}/m, "a part's per run is indented under it");
  assert.doesNotMatch(byOut, /^mixed:/m, "the --by view shows the parts, not the footnote");

  const plain = await cost(dir);
  const rows = cellsOf(plain);
  assert.deepEqual(rows.slice(1, 12), [
    ["address", "runs", "sessions", "basis", "input", "output", "cache read", "cache write", "capsule time", "wall time"],
    ["Plan", "1", "1", "harness", "1", "2", "3", "4", "8s", "10s"],
    ["per run", "1", "2", "3", "4", "8s", "10s"],
    ["last run (card 1 run 1)", "1", "2", "3", "4", "8s", "10s"],
    ["Build.quick", "3", "2", "mixed", "36s", "50s"],
    // 50s of wall time over 3 runs: 16667 ms.
    ["per run", "12s", "16s"],
    ["last run (card 1 run 4)", "0s", "10s"],
    ["Build.careful", "1", "1", "mixed", "18s", "20s"],
    ["per run", "18s", "20s"],
    ["last run (card 1 run 5)", "18s", "20s"],
    ["total", "5", "4", "mixed", "1m02s", "1m20s"],
  ]);
  assert.ok(
    plain.split("\n").includes("mixed: Build.quick, Build.careful add token counts of different bases; nexus transit cost --by stage,track shows each part"),
    plain,
  );
  // JSON keeps the plain sums beside the basis and the parts.
  const json = JSON.parse(await cost(dir, ["--json"]));
  assert.deepEqual(
    json.addresses.map((a: Record<string, unknown>) => [a.address, a.basis, a.inputTokens, a.outputTokens]),
    [
      ["Plan", "harness", 1, 2],
      ["Build.quick", "mixed", 710, 100],
      ["Build.careful", "mixed", 905, 96],
    ],
  );
  assert.equal(json.groups, null);
});

test("S4: one mixed address says adds", async () => {
  const dir = await board(
    ["One"],
    [
      { card: 1, address: "Plan", id: "ses_a", start: 10, end: 20, trace: { lines: [estimate(5, 5)] } },
      { card: 1, address: "Plan", id: "ses_b", start: 20, end: 30, trace: { lines: [harness(5, 5, 0, 0)] } },
    ],
  );
  const out = await cost(dir, ["1"]);
  assert.ok(out.split("\n").includes("mixed: Plan adds token counts of different bases; nexus transit cost --by stage,track shows each part"), out);
});

// ── S5: estimate lines that carry the provider's counts ────────────────────

test("S5: lines marked estimate, or unmarked, with both *_actual counts are provider, counted from them and named on a footnote", async () => {
  const marked = { tokens_basis: "estimate", input_tokens: 900, output_tokens: 40, input_tokens_actual: 870, output_tokens_actual: 41, cached_tokens: 5, max_output_tokens: 4096 };
  const unmarked = { input_tokens: 90, output_tokens: 4, input_tokens_actual: 100, output_tokens_actual: 5, cached_tokens: 25, max_output_tokens: 4096 };
  const dir = await board(
    ["One", "Two"],
    [
      { card: 1, address: "Plan", id: "ses_1", start: 10, end: 20, trace: { lines: [marked, unmarked, actual(3, 64, 0, 1886)] } },
      { card: 2, address: "Plan", id: "ses_2", start: 20, end: 30, trace: { lines: [marked] } },
    ],
  );
  const doc = JSON.parse(await cost(dir, ["--json"]));
  assert.deepEqual(doc.runs[0].tokens, [part("provider", 973, 110, 30, 1886, 3, 2)]);
  assert.equal(doc.runs[0].basis, "provider");
  assert.deepEqual(doc.total.tokens, [part("provider", 1843, 151, 35, 1886, 4, 3)]);
  assert.ok(!("fromActualLines" in doc.total), "no top-level count of it");
  const board3 = await cost(dir);
  assert.ok(board3.split("\n").includes("provider: 3 inference lines marked estimate are counted from input_tokens_actual and output_tokens_actual"), board3);
  assert.deepEqual(cellsOf(board3).find((r) => r[0] === "Plan"), ["Plan", "2", "2", "provider", "1843", "151", "35", "1886", "16s", "20s"]);
  const two = await cost(dir, ["2"]);
  assert.ok(two.split("\n").includes("provider: 1 inference line marked estimate is counted from input_tokens_actual and output_tokens_actual"), two);
  const grouped = await cost(dir, ["--by", "stage"]);
  assert.ok(grouped.split("\n").includes("provider: 3 inference lines marked estimate are counted from input_tokens_actual and output_tokens_actual"), grouped);
  // A board with none: no footnote.
  assert.doesNotMatch(await cost(await s4()), /^provider:/m);
});

// ── S7: usage ──────────────────────────────────────────────────────────────

test("S7: --by takes stage, track and model, comma-separated, each once; the help names it", async () => {
  const dir = await s4();
  const bad = (value: string) => `nexus transit cost: --by takes stage, track and model, comma-separated: got "${value}"`;
  const cases: [string[], string][] = [
    [["--by", "card"], bad("card")],
    [["--by", "Stage"], bad("Stage")],
    [["--by", ""], bad("")],
    [["--by", "stage,"], bad("stage,")],
    [["--by", "stage,,track"], bad("stage,,track")],
    [["1", "--by", "track,\x1b[31mx"], bad("track,x")],
    [["--by", "stage,track,stage"], "nexus transit cost: --by names stage twice"],
    [["--by", "model, model"], "nexus transit cost: --by names model twice"],
  ];
  for (const [argv, message] of cases) {
    const r = await cli(dir, ["cost", ...argv]);
    assert.deepEqual([r.code, r.err, r.out], [2, `${message}\n${TRANSIT_USAGE_HINT}\n`, ""], argv.join(" "));
  }
  const missing = await cli(dir, ["cost", "--by"]);
  assert.equal(missing.code, 2);
  // Items are trimmed.
  const spaced = JSON.parse(await cost(dir, ["--by", " track , stage ", "--json"]));
  assert.deepEqual(spaced.groups.by, ["track", "stage"]);
  // With --preset, and with a preset that does not load: the groups still print.
  fs.rmSync(path.join(dir, ".nexus", "transit", "preset.yaml"));
  const noPreset = await cost(dir, ["--by", "track"]);
  assert.match(noPreset, /^track {2,}runs /m);
  assert.match(noPreset, /per card and waited not worked out: no preset at /);

  const help = await cli(dir, ["cost", "--help"]);
  assert.equal(help.code, 0);
  assert.match(help.out, /nexus transit cost {9}\[<card>\] \[--by <stage,track,model>\]/);
  assert.match(help.out, /--by groups the runs by stage, track and model/);
});
