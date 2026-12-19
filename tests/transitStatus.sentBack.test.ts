// `status`'s `sent back by a script` section: each idle card a script stage's refusal
// sent back to its stage, from where, and the note it left; with `logs` and `show`
// naming the same refusal. A capsule judge's return is not listed. Real /bin/sh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

import { openBoard, type BoardService, type Card, type StageNote, type Transition } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { cardJson } from "../src/transit/json.js";
import { createTickEngine, utcMinute, type TickEngine } from "../src/transit/run/index.js";
import { SENT_BACK_HEADER, sentBackOf } from "../src/transit/statusView.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli } from "./support/intervene.js";
import { makeReportStore, NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeTracksProject, rosterExec, seedCards } from "./support/transitRun.js";

const STDERR = "tests/old.rs: a lasting test was changed";
const NOTE = `checking\n${STDERR}`;

async function status(cwd: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["status", ...args], { cwd, stdout, stderr });
  return { code, out, err };
}

interface Setup {
  dir: string;
  board: BoardService;
  engine: TickEngine;
  cardId: string;
}

/** Build (`true`), Verify (refuses with exit 99, back to Build), Done; one card at Build. */
async function scriptBoard(): Promise<Setup> {
  const p = makeTracksProject({
    manifests: [],
    stages: [
      { name: "Build", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
      {
        name: "Verify",
        executor: { type: "script", apply: `echo checking; echo "${STDERR}" >&2; exit 99`, reverse: "true" },
        advance_on: "executor_success",
        on_outcome: { rejected: { return_to: "Build" } },
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  const board = await openBoard({ projectDir: p.dir });
  const preset = await loadTestPreset(p.presetFile);
  const [card] = await seedCards(board, [{ title: "Change a test", stage: "Build" }]);
  const engine = await createTickEngine({ board, preset, projectDir: p.dir, launcher: fakeLauncher(), daemonId: dmn(1), reports: NO_REPORT_STORE, preflight: PASSING_PREFLIGHT });
  return { dir: p.dir, board, engine, cardId: card.cardId };
}

async function step(s: Setup): Promise<void> {
  await s.engine.tick();
  await s.engine.drain();
}

test("S8: status lists a card a script sent back, with its note, in text and JSON; logs and show name the refusal", async () => {
  const s = await scriptBoard();
  try {
    await step(s); // Build → Verify
    await step(s); // Verify refuses → Build
    const card = await s.board.getCard(s.cardId);
    assert.equal(card.stage, "Build");
    const back = (await s.board.listTransitions(s.cardId)).at(-1)!;

    const text = await status(s.dir);
    assert.equal(text.code, 0, text.err);
    const section = `\n${SENT_BACK_HEADER}\ncard 1  Build  from Verify  ${utcMinute(back.at)}  Change a test\n    checking\n    ${STDERR}\n`;
    assert.ok(text.out.endsWith(section), text.out);

    const json = await status(s.dir, "--json");
    assert.equal(json.code, 0, json.err);
    const doc = JSON.parse(json.out) as Record<string, unknown>;
    assert.equal(Object.keys(doc).at(-1), "sentBack");
    assert.deepEqual(doc.sentBack, [{ card: cardJson(card), stage: "Build", from: "Verify", at: back.at, scriptId: back.scriptId, note: NOTE }]);
    assert.notEqual(back.scriptId, null);

    const logs = await cli(s.dir, ["logs", "1"]);
    assert.equal(logs.code, 0, logs.err);
    assert.ok(
      logs.out.includes(
        `card-reported  Verify · rejected · 0 deliverables · from the script · exit 99 · first error ${STDERR} · notes for Build · note checking ↵ ${STDERR}`,
      ),
      logs.out,
    );
    assert.match(logs.out, /card-routed {2}Verify → Build · exit return_to \(back\) · rejected · visit 2/);

    const show = await cli(s.dir, ["show", "1"]);
    assert.equal(show.code, 0, show.err);
    assert.ok(show.out.includes("  for Build from Verify  checking (+1 more lines)"), show.out);
    assert.match(show.out, /last report\n.*Verify · visit 1 · rejected · /);

    // The note gone: the line says so.
    await s.board.write((tx) => tx.clearStageNotes(s.cardId, { originStage: "Verify" }));
    assert.ok((await status(s.dir)).out.endsWith(`card 1  Build  from Verify  ${utcMinute(back.at)}  Change a test\n    no note: it was cleared\n`));
    const cleared = JSON.parse((await status(s.dir, "--json")).out) as { sentBack: { note: string | null }[] };
    assert.equal(cleared.sentBack[0].note, null);

    // Once Build advances it, the card is no longer listed.
    await step(s);
    assert.equal((await s.board.getCard(s.cardId)).stage, "Verify");
    const after = await status(s.dir);
    assert.ok(!after.out.includes(SENT_BACK_HEADER), after.out);
    assert.deepEqual((JSON.parse((await status(s.dir, "--json")).out) as { sentBack: unknown[] }).sentBack, []);
  } finally {
    await s.board.close();
  }
});

test("S8: a capsule judge's return_to is not listed", async () => {
  const p = makeTracksProject({
    manifests: ["work", "review"],
    stages: [
      { name: "Work", executor: rosterExec("work"), advance_on: "executor_success" },
      { name: "Review", executor: rosterExec("review"), advance_on: "executor_success", on_outcome: { rejected: { return_to: "Work" } } },
    ],
  });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const preset = await loadTestPreset(p.presetFile);
    const [card] = await seedCards(board, [{ title: "Fix the parser", stage: "Work" }]);
    const launcher = fakeLauncher();
    const store = makeReportStore();
    const engine = await createTickEngine({ board, preset, projectDir: p.dir, launcher, daemonId: dmn(1), reports: store.reader, preflight: PASSING_PREFLIGHT });
    await engine.tick();
    launcher.end(0);
    await engine.tick();
    store.write(launcher.launches[1].reportSessionId, { outcome: "rejected", summary: "Not yet.", notes_for: [{ stage: "Work", body: "Restore error recovery." }] });
    launcher.end(1);
    await engine.tick();
    const now = await board.getCard(card.cardId);
    assert.equal(now.stage, "Work");
    const back = (await board.listTransitions(card.cardId)).at(-1)!;
    assert.deepEqual([back.outcome, back.exit, back.reportOutcome, back.scriptId], ["routed", "return_to", "rejected", null]);
    assert.equal((await board.listStageNotes(card.cardId)).length, 1);
    const text = await status(p.dir);
    assert.ok(!text.out.includes(SENT_BACK_HEADER), text.out);
    assert.deepEqual((JSON.parse((await status(p.dir, "--json")).out) as { sentBack: unknown[] }).sentBack, []);
    launcher.endAll();
    await engine.drain();
  } finally {
    await board.close();
  }
});

test("sentBackOf: the move into the card's stage that counts is the latest one that was not a stall", () => {
  const card = { cardId: "c1", stage: "Build" } as Card;
  const t = (over: Partial<Transition>): Transition =>
    ({
      transitionId: "t",
      cardId: "c1",
      fromStage: "Verify",
      fromTrack: null,
      toStage: "Build",
      toTrack: null,
      outcome: "routed",
      exit: "return_to",
      chosenBy: null,
      reportId: "r",
      reportOutcome: "rejected",
      sessionId: null,
      formationId: null,
      scriptId: "scr_1",
      resultSummary: null,
      actor: "transit",
      at: 5,
      ...over,
    }) as Transition;
  const note: StageNote = { cardId: "c1", stage: "Build", originStage: "Verify", body: "fix it", at: 5 };
  const refusal = t({});
  assert.deepEqual(sentBackOf(card, [refusal], [note]), { card, stage: "Build", from: "Verify", at: 5, scriptId: "scr_1", note: "fix it" });
  // A stall at Build after the return does not hide it.
  assert.equal(sentBackOf(card, [refusal, t({ outcome: "stalled", fromStage: "Build", toStage: "Build", exit: null, scriptId: null, at: 9 })], [note])?.at, 5);
  // A person's move into Build after it does.
  assert.equal(sentBackOf(card, [refusal, t({ outcome: "manual", exit: null, scriptId: null, reportOutcome: null, at: 9 })], [note]), null);
  // A capsule's return, a failed route, a forward route: not a script's refusal.
  assert.equal(sentBackOf(card, [t({ scriptId: null })], [note]), null);
  assert.equal(sentBackOf(card, [t({ reportOutcome: "failed" })], [note]), null);
  assert.equal(sentBackOf(card, [t({ exit: "to" })], [note]), null);
  // A note from another origin is not its note.
  assert.equal(sentBackOf(card, [refusal], [{ ...note, originStage: "Review" }])?.note, null);
});
