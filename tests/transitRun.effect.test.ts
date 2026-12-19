// e7ecae34: the tick engine measures a card's effect after a successful run of
// the stage with measure_effect, in that run's result write: an `effect`
// deliverable, an effect-met / effect-missed / effect-not-measurable event
// (the last two raise needs_human), the report's `extra.effect` and a
// `measured` tick entry. The card routes exactly as its stage's result decides.
// Real board, fake launcher, script stages through a real /bin/sh; the measure
// runs through /bin/sh too unless a test injects a runner.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  createTickEngine,
  effectRecordPath,
  formatEntry,
  hostConfirmCheckRunner,
  type ConfirmCheckEnd,
  type ConfirmCheckRequest,
  type ConfirmCheckRunner,
  type TickEngine,
  type TickEntry,
} from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const DAEMON = dmn(1);
const CLAIM = "launch is faster";
const EXPECTED = "below 900 ms";

interface World {
  dir: string;
  board: BoardService;
  preset: Preset;
  engine: TickEngine;
  mark: string;
  /** Ticks and drains until a tick is idle; every entry, in order. */
  quiet: () => Promise<TickEntry[]>;
  /** Seeds a card at Ship (or `stage`) with the given fields. */
  seed: (title: string, fields: Record<string, string>, stage?: string) => Promise<{ cardId: string; number: number }>;
}

function markDir(): string {
  const mark = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-effect-mark-")));
  made.push(mark);
  return mark;
}

/** The measures; `slow` writes $effect_expected to `<mark>/seen.txt`, `count` appends a line to `<mark>/count` each run. */
function measures(mark: string): Record<string, string> {
  return {
    good: 'echo "812 ms"; exit 0',
    slow: `echo "$effect_expected" > "${mark}/seen.txt"; echo "912 ms"; exit 1`,
    broken: "echo boom >&2; exit 2",
    count: `echo run >> "${mark}/count"; echo "812 ms"`,
  };
}

async function world(
  opts: {
    observe?: Partial<StageSpec>;
    effect?: Record<string, unknown>;
    deliverableKinds?: string[];
    runner?: ConfirmCheckRunner;
    wrap?: (board: BoardService) => void;
    leaseGraceMs?: number;
  } = {},
): Promise<World> {
  const mark = markDir();
  const project = makeRunProject({
    stages: [
      { name: "Ship", script: true, concurrency: "unlimited" },
      { name: "Observe", script: true, measureEffect: true, concurrency: "unlimited", ...opts.observe },
      { name: "Done", roster: null },
    ],
    effect: { measures: measures(mark), timeout_secs: 30, ...opts.effect },
    ...(opts.deliverableKinds === undefined ? {} : { deliverableKinds: opts.deliverableKinds }),
  });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  opts.wrap?.(board);
  const preset = await loadTestPreset(project.presetFile);
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: DAEMON,
    preflight: PASSING_PREFLIGHT,
    ...(opts.runner === undefined ? {} : { measures: opts.runner }),
    ...(opts.leaseGraceMs === undefined ? {} : { leaseGraceMs: opts.leaseGraceMs }),
  });
  const quiet = async (): Promise<TickEntry[]> => {
    const all: TickEntry[] = [];
    for (let i = 0; i < 30; i++) {
      const report = await engine.tick();
      all.push(...report.entries);
      all.push(...(await engine.drain()).entries);
      if (report.idle) return all;
    }
    throw new Error(`the board did not go quiet:\n${all.map(formatEntry).join("\n")}`);
  };
  const seed = async (title: string, fields: Record<string, string>, stage = "Ship") => {
    const [card] = await seedCards(board, [{ title, stage }]);
    await board.write((tx) => {
      for (const [name, value] of Object.entries(fields)) {
        tx.setField(card.cardId, { name, type: name === "effect_measure" ? "select" : "text", value });
      }
    });
    return { cardId: card.cardId, number: card.number };
  };
  return { dir: project.dir, board, preset, engine, mark, quiet, seed };
}

const stated = (measure: string) => ({ effect_claim: CLAIM, effect_expected: EXPECTED, effect_measure: measure });

function measuredOf(entries: TickEntry[], cardId: string) {
  return entries.filter((e): e is Extract<TickEntry, { kind: "measured" }> => e.kind === "measured" && e.cardId === cardId);
}

async function effectEvents(board: BoardService, cardId: string): Promise<BoardEvent[]> {
  return (await board.listEvents({ cardId })).filter((e) => e.kind.startsWith("effect-"));
}

async function observeReport(board: BoardService, cardId: string) {
  const reports = await board.listReports(cardId, { stage: "Observe" });
  assert.equal(reports.length, 1);
  return reports[0];
}

/** A runner that records each request and answers with `answer`. */
function recording(answer: (req: ConfirmCheckRequest) => Promise<ConfirmCheckEnd>): { runner: ConfirmCheckRunner; calls: ConfirmCheckRequest[] } {
  const calls: ConfirmCheckRequest[] = [];
  return {
    calls,
    runner: async (req) => {
      calls.push(req);
      return answer(req);
    },
  };
}

const ended = (over: Partial<ConfirmCheckEnd>): ConfirmCheckEnd => ({ exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", ...over });

/** The card is at Done and not stalled. */
async function atDone(board: BoardService, cardId: string): Promise<void> {
  const card = await board.getCard(cardId);
  assert.equal(card.stage, "Done");
  assert.notEqual(card.status, "stalled");
}

// ── The three results through /bin/sh ─────────────────────────────────────

test("met: an effect deliverable, effect-met with no raise, extra.effect, a measured entry; the card goes on to Done", async () => {
  const w = await world();
  const card = await w.seed("Good", stated("good"));
  const entries = await w.quiet();
  await atDone(w.board, card.cardId);

  const report = await observeReport(w.board, card.cardId);
  const [deliverable] = await w.board.listDeliverables(card.cardId, { kind: "effect" });
  assert.equal(deliverable.name, "effect");
  assert.equal(deliverable.producedBy, "Observe");
  assert.equal(deliverable.reportId, report.reportId);
  assert.match(deliverable.uri, /\.effect\.md$/);
  assert.match(deliverable.content.sha256 ?? "", /^[0-9a-f]{64}$/);
  const text = fs.readFileSync(deliverable.uri, "utf8");
  assert.match(text, /^# Effect of card 1: Good$/m);
  assert.match(text, /^- Result: met$/m);
  assert.match(text, /^- Measured: 812 ms$/m);
  assert.match(text, /^- Command: echo "812 ms"; exit 0$/m);
  assert.equal((fs.statSync(deliverable.uri).mode & 0o777).toString(8), "600");

  const [event] = await effectEvents(w.board, card.cardId);
  assert.equal(event.kind, "effect-met");
  assert.equal(deliverable.uri, effectRecordPath(w.dir, card.cardId, "Observe", (event.payload as { fence: number }).fence));
  assert.equal(event.needsHuman, false);
  const payload = event.payload as Record<string, unknown>;
  assert.equal(payload.stage, "Observe");
  assert.equal(payload.track, "Observe");
  assert.equal(payload.reportId, report.reportId);
  assert.equal(payload.deliverableId, deliverable.deliverableId);
  assert.equal(payload.claim, CLAIM);
  assert.equal(payload.expected, EXPECTED);
  assert.equal(payload.measure, "good");
  assert.equal(payload.measured, "812 ms");
  assert.equal(payload.result, "met");
  assert.equal(payload.exitCode, 0);
  assert.equal(payload.why, null);
  assert.equal(payload.file, deliverable.uri);
  assert.equal(payload.actor, DAEMON);
  assert.deepEqual(await w.board.needsHuman({ cardId: card.cardId }), []);

  assert.deepEqual((report.extra as { effect: unknown }).effect, {
    result: "met",
    claim: CLAIM,
    expected: EXPECTED,
    measure: "good",
    command: 'echo "812 ms"; exit 0',
    measured: "812 ms",
    why: null,
    exitCode: 0,
    signal: null,
    timedOut: false,
    file: deliverable.uri,
  });

  const [entry] = measuredOf(entries, card.cardId);
  assert.deepEqual(entry, {
    kind: "measured",
    cardId: card.cardId,
    number: 1,
    stage: "Observe",
    address: "Observe",
    result: "met",
    measure: "good",
    measured: "812 ms",
    expected: EXPECTED,
    why: null,
    raised: false,
  });
  assert.equal(formatEntry(entry), `measured   card 1  Observe  effect met — measured 812 ms (expected ${EXPECTED}, measure good)`);
  // The measured entry comes before the route entry of the same reap.
  const at = entries.indexOf(entry);
  assert.equal(entries[at + 1]?.kind, "advanced");
});

test("missed: effect-missed raises needs_human; the measure saw $effect_expected; the card still goes on to Done", async () => {
  const w = await world();
  const card = await w.seed("Slow", stated("slow"));
  const entries = await w.quiet();
  await atDone(w.board, card.cardId);
  assert.equal(fs.readFileSync(path.join(w.mark, "seen.txt"), "utf8"), `${EXPECTED}\n`);

  const [event] = await effectEvents(w.board, card.cardId);
  assert.equal(event.kind, "effect-missed");
  assert.equal(event.needsHuman, true);
  const reason =
    "card 1's effect was missed at Observe: expected below 900 ms, measured 912 ms (measure slow, exit 1); the card went on as its stage decided, and a person decides what follows";
  assert.equal(event.reason, reason);
  const [item] = await w.board.needsHuman({ cardId: card.cardId });
  assert.equal(item.kind, "effect-missed");
  assert.equal(item.reason, reason);

  const [deliverable] = await w.board.listDeliverables(card.cardId, { kind: "effect" });
  assert.match(fs.readFileSync(deliverable.uri, "utf8"), /^- Result: missed\n- Exit: 1\n- Stage: Observe, visit 1, fence \d+$/m);
  const report = await observeReport(w.board, card.cardId);
  assert.equal(report.outcome, "success");
  assert.equal((report.extra as { effect: { result: string; measured: string } }).effect.result, "missed");
  assert.equal((report.extra as { effect: { result: string; measured: string } }).effect.measured, "912 ms");
  const [entry] = measuredOf(entries, card.cardId);
  assert.equal(entry.result, "missed");
  assert.equal(entry.raised, true);
});

test("not measurable: exit 2 with its first stderr line; raised; the card still goes on to Done", async () => {
  const w = await world();
  const card = await w.seed("Broken", stated("broken"));
  const entries = await w.quiet();
  await atDone(w.board, card.cardId);
  const [event] = await effectEvents(w.board, card.cardId);
  assert.equal(event.kind, "effect-not-measurable");
  assert.equal(event.needsHuman, true);
  assert.equal((event.payload as { why: string }).why, "exit 2: boom");
  assert.equal(
    event.reason,
    "card 1's effect could not be measured at Observe: exit 2: boom (measure broken); the card went on as its stage decided, and a person decides what follows",
  );
  const [deliverable] = await w.board.listDeliverables(card.cardId, { kind: "effect" });
  const text = fs.readFileSync(deliverable.uri, "utf8");
  assert.match(text, /^- Result: not measurable$/m);
  assert.match(text, /^- Why: exit 2: boom$/m);
  assert.match(text, /^- Measured: nothing printed$/m);
  const [entry] = measuredOf(entries, card.cardId);
  assert.equal(formatEntry(entry), `measured   card 1  Observe  effect not measurable — measured nothing (expected ${EXPECTED}, measure broken) — exit 2: boom`);
  assert.equal((await w.board.needsHuman({ cardId: card.cardId }))[0].kind, "effect-not-measurable");
});

test("deliverables --show effect prints the record nexus wrote, outside the run's workspace", async () => {
  const w = await world();
  const card = await w.seed("Good", stated("good"));
  await w.quiet();
  const [deliverable] = await w.board.listDeliverables(card.cardId, { kind: "effect" });
  await w.board.close();
  const shown = await cli(w.dir, ["deliverables", "1", "--show", "effect"]);
  assert.equal(shown.code, 0, shown.err);
  assert.equal(shown.out, fs.readFileSync(deliverable.uri, "utf8"));
  assert.match(shown.out, /^- Result: met$/m);
  assert.match(shown.err, new RegExp(`^card 1 effect v1 from Observe \\(current\\): ${deliverable.uri.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  // A changed record is refused, as any deliverable whose bytes moved on.
  fs.appendFileSync(deliverable.uri, "tampered\n");
  const refused = await cli(w.dir, ["deliverables", "1", "--show", "effect"]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /was overwritten: .* now holds other content/u);
});

// ── The request, and ends only an injected runner gives ───────────────────

test("the measure runs in the run's workspace with the card's fields, the run's track and the preset's timeout", async () => {
  const rec = recording(async () => ended({ stdout: "812 ms\n" }));
  const w = await world({ runner: rec.runner, effect: { timeout_secs: 45 } });
  const card = await w.seed("Good", { ...stated("good"), ticket: "T-1" });
  const entries = await w.quiet();
  assert.equal(rec.calls.length, 1);
  const [req] = rec.calls;
  assert.equal(req.command, 'echo "812 ms"; exit 0');
  assert.equal(req.timeoutSecs, 45);
  const dispatched = entries.find((e) => e.kind === "dispatched" && e.stage === "Observe");
  assert.ok(dispatched?.kind === "dispatched" && dispatched.workspace !== null);
  assert.equal(req.cwd, dispatched.workspace);
  assert.equal(req.env.workspace, dispatched.workspace);
  assert.equal(req.env.card_id, card.cardId);
  assert.equal(req.env.number, "1");
  assert.equal(req.env.title, "Good");
  assert.equal(req.env.stage, "Observe");
  assert.equal(req.env.effect_claim, CLAIM);
  assert.equal(req.env.effect_expected, EXPECTED);
  assert.equal(req.env.effect_measure, "good");
  assert.equal(req.env.TRANSIT_DELIVERABLES, undefined);
  assert.equal(req.env.track, undefined);
});

for (const [name, end, why] of [
  ["a signal", ended({ exitCode: null, signal: "SIGTERM", stdout: "half\n" }), "by SIGTERM"],
  ["a timeout", ended({ exitCode: null, signal: "SIGKILL", timedOut: true }), "timed out after 30s"],
  ["exit 127", ended({ exitCode: 127, stderr: "spawn /bin/sh ENOENT" }), "exit 127: spawn /bin/sh ENOENT"],
] as const) {
  test(`not measurable by ${name}`, async () => {
    const rec = recording(async () => end);
    const w = await world({ runner: rec.runner });
    const card = await w.seed("Card", stated("good"));
    await w.quiet();
    await atDone(w.board, card.cardId);
    const [event] = await effectEvents(w.board, card.cardId);
    assert.equal(event.kind, "effect-not-measurable");
    assert.equal((event.payload as { why: string }).why, why);
    assert.equal(event.needsHuman, true);
  });
}

test("a rejecting runner reads as exit 127", async () => {
  const w = await world({ runner: async () => Promise.reject(new Error("no shell")) });
  const card = await w.seed("Card", stated("good"));
  await w.quiet();
  const [event] = await effectEvents(w.board, card.cardId);
  assert.equal((event.payload as { why: string; exitCode: number }).why, "exit 127: no shell");
  assert.equal((event.payload as { exitCode: number }).exitCode, 127);
});

// ── Nothing runs ──────────────────────────────────────────────────────────

test("an incomplete effect is not measurable and runs nothing", async () => {
  const rec = recording(async () => ended({}));
  const w = await world({ runner: rec.runner });
  const card = await w.seed("Half", { effect_claim: CLAIM });
  await w.quiet();
  assert.equal(rec.calls.length, 0);
  await atDone(w.board, card.cardId);
  const [event] = await effectEvents(w.board, card.cardId);
  assert.equal(event.kind, "effect-not-measurable");
  const payload = event.payload as Record<string, unknown>;
  assert.equal(payload.why, "the card's effect has no effect_expected, effect_measure");
  assert.equal(payload.command, null);
  assert.equal(payload.exitCode, null);
  const [deliverable] = await w.board.listDeliverables(card.cardId, { kind: "effect" });
  assert.match(fs.readFileSync(deliverable.uri, "utf8"), /^- Command: not run$/m);
});

test("a measure the preset does not allow is not measurable and runs nothing", async () => {
  const rec = recording(async () => ended({}));
  const w = await world({ runner: rec.runner });
  // Set around the field check, as a value written before a preset reload would be.
  const card = await w.seed("Gone", stated("retired"));
  await w.quiet();
  assert.equal(rec.calls.length, 0);
  const [event] = await effectEvents(w.board, card.cardId);
  assert.equal((event.payload as { why: string }).why, 'the preset allows no measure named "retired"');
});

test("a card with no effect: no runner call, no deliverable, no event, no extra.effect", async () => {
  const rec = recording(async () => ended({}));
  const w = await world({ runner: rec.runner });
  const card = await w.seed("Plain", {});
  const entries = await w.quiet();
  assert.equal(rec.calls.length, 0);
  await atDone(w.board, card.cardId);
  assert.deepEqual(await w.board.listDeliverables(card.cardId, { kind: "effect" }), []);
  assert.deepEqual(await effectEvents(w.board, card.cardId), []);
  assert.equal(Object.hasOwn((await observeReport(w.board, card.cardId)).extra as object, "effect"), false);
  assert.deepEqual(measuredOf(entries, card.cardId), []);
  assert.deepEqual(fs.readdirSync(path.join(w.dir, ".nexus", "transit", "scripts", card.cardId)).filter((f) => f.endsWith(".effect.md")), []);
});

test("an Observe apply that exits 1 measures nothing", async () => {
  const rec = recording(async () => ended({}));
  const w = await world({ runner: rec.runner, observe: { script: { apply: "exit 1" } } });
  const card = await w.seed("Fails", stated("good"));
  await w.quiet();
  assert.equal(rec.calls.length, 0);
  assert.equal((await w.board.getCard(card.cardId)).stage, "Observe");
  assert.deepEqual(await effectEvents(w.board, card.cardId), []);
  assert.deepEqual(await w.board.listDeliverables(card.cardId, { kind: "effect" }), []);
});

test("a failing post_condition measures nothing", async () => {
  const rec = recording(async () => ended({}));
  const w = await world({
    runner: rec.runner,
    deliverableKinds: ["plan"],
    observe: { produces: ["plan"], postConditions: [{ deliverable_kind: "plan", non_empty: true }] },
  });
  const card = await w.seed("Guarded", stated("good"));
  await w.quiet();
  assert.equal(rec.calls.length, 0);
  assert.notEqual((await observeReport(w.board, card.cardId)).outcome, "success");
  assert.deepEqual(await effectEvents(w.board, card.cardId), []);
});

// ── Once per reap, and beside the route ───────────────────────────────────

test("a reap retried after a non-fence write error measures once and records once", async () => {
  const mark = { armed: false, thrown: false };
  let calls = 0;
  const host = hostConfirmCheckRunner();
  const runner: ConfirmCheckRunner = async (req) => {
    calls += 1;
    mark.armed = true;
    return host(req);
  };
  const w = await world({
    runner,
    wrap: (board) => {
      const writeFenced = board.writeFenced.bind(board);
      board.writeFenced = (async (run, fn) => {
        if (mark.armed && !mark.thrown) {
          mark.thrown = true;
          throw new Error("the content file is busy");
        }
        return writeFenced(run, fn);
      }) as BoardService["writeFenced"];
    },
  });
  const card = await w.seed("Counted", stated("count"));
  let rejected = 0;
  for (let i = 0; i < 30; i++) {
    try {
      const report = await w.engine.tick();
      await w.engine.drain();
      if (report.idle && mark.thrown) break;
    } catch (err) {
      assert.match(String(err), /the content file is busy/u);
      rejected += 1;
    }
  }
  assert.equal(rejected, 1);
  assert.equal(calls, 1);
  assert.equal(fs.readFileSync(path.join(w.mark, "count"), "utf8"), "run\n");
  await atDone(w.board, card.cardId);
  assert.equal((await w.board.listDeliverables(card.cardId, { kind: "effect" })).length, 1);
  assert.equal((await effectEvents(w.board, card.cardId)).length, 1);
});

test("advance_on: manual at the measuring stage: the held item names the card, and the effect is still recorded", async () => {
  const w = await world({ observe: { advanceOn: "manual" } });
  const card = await w.seed("Held", stated("slow"));
  await w.quiet();
  const now = await w.board.getCard(card.cardId);
  assert.equal(now.stage, "Observe");
  const [event] = await effectEvents(w.board, card.cardId);
  assert.equal(event.kind, "effect-missed");
  assert.equal(event.needsHuman, true);
  assert.equal((await w.board.listDeliverables(card.cardId, { kind: "effect" })).length, 1);
  const [item] = await w.board.needsHuman({ cardId: card.cardId });
  assert.equal(item.kind, "card-held");
});

// ── A slow measure holds neither the run's lease nor the other runs ───────

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Ticks as a daemon does, never draining, until `done` holds after a tick:
 * between ticks it waits for a run's end or a measure to settle, or 50 ms.
 */
async function ticksUntil(w: World, done: () => Promise<boolean>, onReport?: (entries: TickEntry[]) => void): Promise<TickEntry[]> {
  const all: TickEntry[] = [];
  for (let i = 0; i < 200; i++) {
    const report = await w.engine.tick();
    all.push(...report.entries);
    onReport?.(report.entries);
    if (await done()) return all;
    await Promise.race([w.engine.whenAnyRunEnds(), sleep(50)]);
  }
  throw new Error(`not done after 200 ticks:\n${all.map(formatEntry).join("\n")}`);
}

const LOST = new Set(["fenced-out", "expired"]);

test("a measure that outlasts the run's original lease: the lease is extended, the result is written and the card goes on to Done", async () => {
  // The run's lease is 1 s + 200 ms of grace; the measure takes 2.5 s.
  const w = await world({
    observe: { script: { apply: "true", reverse: "true", timeoutSecs: 1 } },
    leaseGraceMs: 200,
    runner: async () => {
      await sleep(2500);
      return ended({ stdout: "812 ms\n" });
    },
  });
  const card = await w.seed("Slow measure", stated("good"));
  const entries = await ticksUntil(w, async () => (await w.board.getCard(card.cardId)).stage === "Done");
  assert.deepEqual(
    entries.filter((e) => LOST.has(e.kind)).map(formatEntry),
    [],
  );
  await atDone(w.board, card.cardId);
  const events = await effectEvents(w.board, card.cardId);
  assert.deepEqual(events.map((e) => e.kind), ["effect-met"]);
  assert.equal(measuredOf(entries, card.cardId)[0]?.measured, "812 ms");
});

test("a slow measure holds up no other run ending in the same pass: the other card's result is written while it runs", async () => {
  let slowDone = false;
  const w = await world({
    observe: { script: { apply: "true", reverse: "true", timeoutSecs: 1 } },
    leaseGraceMs: 200,
    runner: async (req) => {
      if (req.env.title === "Slow measure") {
        await sleep(2500);
        slowDone = true;
      }
      return ended({ stdout: "812 ms\n" });
    },
  });
  const slow = await w.seed("Slow measure", stated("good"), "Observe");
  const fast = await w.seed("Fast measure", stated("good"), "Observe");
  const plain = await w.seed("No effect", {}, "Observe");
  // One tick dispatches all three Observe runs; the next reaps them in one pass, once all have ended.
  const first = await w.engine.tick();
  assert.equal(first.entries.filter((e) => e.kind === "dispatched").length, 3, first.entries.map(formatEntry).join("\n"));
  await Promise.all(w.engine.inFlight().map((f) => f.ended));
  let fastBeforeSlow = false;
  const entries = await ticksUntil(
    w,
    async () => (await w.board.getCard(slow.cardId)).stage === "Done",
    (tickEntries) => {
      if (!slowDone && measuredOf(tickEntries, fast.cardId).length > 0) fastBeforeSlow = true;
    },
  );
  assert.deepEqual(
    entries.filter((e) => LOST.has(e.kind)).map(formatEntry),
    [],
  );
  assert.equal(fastBeforeSlow, true, "the fast card's result is written while the slow measure still runs");
  for (const c of [slow, fast, plain]) await atDone(w.board, c.cardId);
  assert.deepEqual((await effectEvents(w.board, slow.cardId)).map((e) => e.kind), ["effect-met"]);
  assert.deepEqual((await effectEvents(w.board, fast.cardId)).map((e) => e.kind), ["effect-met"]);
  assert.deepEqual(await effectEvents(w.board, plain.cardId), []);
});

test("one tick then a drain (nexus transit tick) writes a result whose measure settled while another card's result was written", async () => {
  const w = await world({
    runner: async () => ended({ stdout: "812 ms\n" }),
    // Each result write takes a while, so the measure has settled before the drain's first reap ends.
    wrap: (board) => {
      const writeFenced = board.writeFenced.bind(board);
      board.writeFenced = (async (run, fn) => {
        await sleep(100);
        return writeFenced(run, fn);
      }) as BoardService["writeFenced"];
    },
  });
  const measured = await w.seed("Measured", stated("good"), "Observe");
  const plain = await w.seed("No effect", {}, "Observe");
  await w.engine.tick();
  const drained = await w.engine.drain();
  assert.deepEqual(w.engine.inFlight(), [], drained.entries.map(formatEntry).join("\n"));
  for (const c of [measured, plain]) await atDone(w.board, c.cardId);
  assert.deepEqual((await effectEvents(w.board, measured.cardId)).map((e) => e.kind), ["effect-met"]);
  assert.equal(measuredOf(drained.entries, measured.cardId).length, 1);
});
