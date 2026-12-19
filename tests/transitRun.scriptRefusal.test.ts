// A script stage's refusal: its apply exits 99 on a stage whose on_outcome.rejected is a
// return_to, so the card goes back with the tail of the script's output as a stage note.
// Any other end, and an exit 99 without that exit, stalls as before. Real /bin/sh.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import type { RunEnd } from "../src/transit/run/launcher.js";
import {
  createTickEngine,
  formatEntry,
  isScriptRefusal,
  judgeScript,
  readRefusalNote,
  refusalNote,
  REFUSAL_NOTE_MAX_CHARS,
  REFUSAL_NOTE_MAX_LINES,
  REFUSAL_NOTE_READ_BYTES,
  type TickEngine,
  type TickEntry,
  type TickReport,
} from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { makeReportStore, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeTracksProject, rosterExec, seedCards } from "./support/transitRun.js";

const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-refusal-")));
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

const STDERR = "tests/old.rs: a lasting test was changed";
const REFUSE = `echo checking; echo "${STDERR}" >&2; exit 99`;
const NOTE = `checking\n${STDERR}`;
const BACK = { rejected: { return_to: "Build" } };

interface Setup {
  dir: string;
  board: BoardService;
  launcher: FakeLauncher;
  engine: TickEngine;
  cardId: string;
}

function script(apply: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "script", apply, reverse: "true", ...extra };
}

async function setup(stages: Record<string, unknown>[]): Promise<Setup> {
  const p = makeTracksProject({ manifests: ["build"], stages });
  const board = await openBoard({ projectDir: p.dir });
  const preset = await loadTestPreset(p.presetFile);
  const [card] = await seedCards(board, [{ title: "Change a test", stage: String(stages[0].name) }]);
  const launcher = fakeLauncher();
  const store = makeReportStore();
  const engine = await createTickEngine({ board, preset, projectDir: p.dir, launcher, daemonId: dmn(1), reports: store.reader, preflight: PASSING_PREFLIGHT });
  return { dir: p.dir, board, launcher, engine, cardId: card.cardId };
}

/** Build, Verify (a script carrying `verify`), Done; Build a script running `true` unless given. */
function stages(verify: Record<string, unknown>, build: Record<string, unknown> = {}): Record<string, unknown>[] {
  return [
    { name: "Build", executor: script("true"), advance_on: "executor_success", ...build },
    { name: "Verify", advance_on: "executor_success", ...verify },
    { name: "Done", executor: null, advance_on: "manual" },
  ];
}

function only<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }> {
  const found = report.entries.filter((e) => e.kind === kind);
  assert.equal(found.length, 1, `${kind} in ${JSON.stringify(report.entries)}`);
  return found[0] as Extract<TickEntry, { kind: K }>;
}

async function events(board: BoardService, cardId: string, kind: string): Promise<BoardEvent[]> {
  return (await board.listEvents({ cardId })).filter((e) => e.kind === kind);
}

/** One dispatch and its reap, for a board whose stages all run scripts. */
async function step(s: Setup): Promise<TickReport> {
  await s.engine.tick();
  return s.engine.drain();
}

test("S3: Verify's exit 99 sends the card back to Build with its output as the note, and Build's next briefing shows it", async () => {
  const counter = path.join(SCRATCH, "s3-count");
  // Refuses the first time, passes the second.
  const apply = `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${counter}"; if [ $n -ge 2 ]; then exit 0; fi; ${REFUSE}`;
  const s = await setup([
    { name: "Build", executor: rosterExec("build"), advance_on: "executor_success" },
    { name: "Verify", executor: script(apply), advance_on: "executor_success", on_outcome: BACK },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  try {
    await s.engine.tick();
    s.launcher.end(0); // Build: exit 0, no report, no require_report.
    const t2 = await s.engine.tick();
    assert.equal(only(t2, "advanced").to, "Verify");
    const dispatched = only(t2, "dispatched");
    const output = dispatched.output!;

    const drained = await s.engine.drain();
    assert.deepEqual(drained.entries.map((e) => e.kind), ["ended", "routed"]);
    const ended = only(drained, "ended");
    assert.deepEqual(ended.verdict, { outcome: "rejected", source: "script", guarded: false });
    assert.deepEqual([ended.exitCode, ended.signal, ended.stoppedByTransit, ended.firstError], [99, null, null, STDERR]);
    assert.equal(ended.summary, `the apply script of "Verify" refused the card (exit 99): ${STDERR}; its output is in ${output}`);
    assert.equal(formatEntry(ended), `ended      card 1  Verify  ${dispatched.runId} exit 99: ${STDERR}  script; refused`);
    assert.equal(only(drained, "routed").to, "Build");

    const card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Build", "idle"]);
    assert.equal((await s.board.visitCounts(s.cardId))?.byStage.Build, 2);

    const notes = await s.board.listStageNotes(s.cardId);
    assert.deepEqual(notes.map((n) => [n.stage, n.originStage, n.body]), [["Build", "Verify", NOTE]]);

    const [report] = await s.board.listReports(s.cardId, { stage: "Verify" });
    assert.equal(report.outcome, "rejected");
    assert.equal(report.summary, ended.summary);
    const extra = report.extra as Record<string, unknown>;
    assert.deepEqual([extra.source, extra.exitCode, extra.output, extra.deliverables], ["script", 99, output, null]);
    assert.deepEqual(extra.notes, [{ stage: "Build", body: NOTE }]);

    const [reported] = await events(s.board, s.cardId, "card-reported").then((all) => all.filter((e) => (e.payload as { track: string }).track === "Verify"));
    const payload = reported.payload as Record<string, unknown>;
    assert.deepEqual([payload.outcome, payload.source, payload.exitCode, payload.note, payload.notesFor], ["rejected", "script", 99, NOTE, ["Build"]]);
    const [routed] = await events(s.board, s.cardId, "card-routed");
    assert.deepEqual(
      (({ from, to, exit, direction, outcome }) => ({ from, to, exit, direction, outcome }))(routed.payload as Record<string, unknown>),
      { from: "Verify", to: "Build", exit: "return_to", direction: "back", outcome: "rejected" },
    );
    const back = (await s.board.listTransitions(s.cardId)).at(-1)!;
    assert.deepEqual([back.outcome, back.exit, back.reportOutcome, back.fromStage, back.toStage], ["routed", "return_to", "rejected", "Verify", "Build"]);
    assert.equal(back.scriptId, dispatched.runId);

    // Build runs again, briefed with the refusal.
    await s.engine.tick();
    const rerun = s.launcher.launches[1];
    assert.ok(rerun.kind === "single");
    assert.ok(rerun.request.briefing.includes(`- from Verify: ${NOTE}`), rerun.request.briefing);

    // Verify passes the second time: its success clears the note it left.
    s.launcher.end(1);
    await s.engine.tick();
    const passed = await s.engine.drain();
    assert.equal(only(passed, "advanced").to, "Done");
    assert.deepEqual(await s.board.listStageNotes(s.cardId), []);
  } finally {
    await s.board.close();
  }
});

test("S4: refusalNote keeps the last lines, cleaned, and says when it left some out", () => {
  const opts = { stage: "Verify", outputFile: "/p/out.log" };
  const header = "(earlier output left out; all of it is in /p/out.log)";
  assert.equal(refusalNote("a\nb\n", opts), "a\nb");
  assert.equal(refusalNote("x\x1b[31mred\x1b[0m  \r\ny\rz\tq", opts), "xred\ny\nz q");
  assert.equal(refusalNote("\n\n   \nfoo  \n\n\n", opts), "foo", "blank lines at either end are dropped, and say nothing was left out");

  const lines = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`);
  assert.equal(REFUSAL_NOTE_MAX_LINES, 20);
  assert.equal(refusalNote(lines.join("\n"), opts), [header, ...lines.slice(5)].join("\n"));
  const blanksFirst = ["", "", "", "", "", ...lines.slice(0, 20)];
  assert.equal(refusalNote(blanksFirst.join("\n"), opts), lines.slice(0, 20).join("\n"), "only blank lines were dropped");

  assert.equal(REFUSAL_NOTE_MAX_CHARS, 2000);
  const wide = ["a".repeat(900), "b".repeat(900), "c".repeat(900)];
  assert.equal(refusalNote(wide.join("\n"), opts), [header, wide[1], wide[2]].join("\n"));
  const long = "x".repeat(500) + "y".repeat(2000);
  assert.equal(refusalNote(long, opts), `${header}\n${"y".repeat(2000)}`);

  assert.equal(refusalNote("short", { ...opts, leftOut: true }), `${header}\nshort`);
  const empty = 'the apply script of "Verify" refused the card (exit 99) and wrote no output';
  assert.equal(refusalNote("", opts), empty);
  assert.equal(refusalNote(" \n\x1b[0m\n\t\n", opts), empty);
});

test("S4: readRefusalNote reads the file's end, and never rejects", async () => {
  const small = path.join(SCRATCH, "small.log");
  fs.writeFileSync(small, "checking\nrefused: x\n");
  assert.equal(await readRefusalNote(small, "Verify"), "checking\nrefused: x");

  assert.equal(REFUSAL_NOTE_READ_BYTES, 65_536);
  const big = path.join(SCRATCH, "big.log");
  fs.writeFileSync(big, "x".repeat(70_000) + "\nlast line\n");
  assert.equal(await readRefusalNote(big, "Verify"), `(earlier output left out; all of it is in ${big})\nlast line`);

  const many = path.join(SCRATCH, "many.log");
  const rows = Array.from({ length: 10_000 }, (_, i) => `row ${i}`);
  fs.writeFileSync(many, rows.join("\n") + "\n");
  assert.equal(await readRefusalNote(many, "Verify"), [`(earlier output left out; all of it is in ${many})`, ...rows.slice(-20)].join("\n"));

  const gone = path.join(SCRATCH, "gone.log");
  const note = await readRefusalNote(gone, "Verify");
  assert.ok(note.startsWith('the apply script of "Verify" refused the card (exit 99); its output could not be read ('), note);
  assert.ok(note.includes("ENOENT"), note);
  assert.ok(note.endsWith(`); it was to be in ${gone}`), note);
});

test("S5: exit 1 and a signal on a refusing stage stall as before, with no note", async () => {
  for (const [apply, how] of [
    ["echo boom >&2; exit 1", "exit 1"],
    ["kill -9 $$", "signal SIGKILL"],
  ] as const) {
    const s = await setup(stages({ executor: script(apply), on_outcome: BACK }));
    try {
      await step(s);
      const drained = await step(s);
      const ended = only(drained, "ended");
      assert.equal(ended.verdict.outcome, "failed", how);
      assert.match(only(drained, "stalled").reason, new RegExp(`^the apply script of "Verify" failed \\(${how}\\)`));
      assert.match(formatEntry(ended), /script; exit code decides$/);
      const card = await s.board.getCard(s.cardId);
      assert.deepEqual([card.stage, card.status], ["Verify", "stalled"]);
      assert.deepEqual(await s.board.listStageNotes(s.cardId), []);
      const reported = (await events(s.board, s.cardId, "card-reported")).at(-1)!.payload as Record<string, unknown>;
      assert.equal("note" in reported, false);
    } finally {
      await s.board.close();
    }
  }
});

test("S5: a refusing stage that overruns timeout_secs stalls as a timeout", async () => {
  const s = await setup(stages({ executor: script("sleep 5; exit 99", { timeout_secs: 1 }), on_outcome: BACK }));
  try {
    await step(s);
    const drained = await step(s);
    assert.equal(only(drained, "ended").stoppedByTransit, "deadline");
    assert.match(only(drained, "stalled").reason, /^the apply script of "Verify" failed \(timed out after 1s\); its output is in /);
    assert.equal((await s.board.getCard(s.cardId)).stage, "Verify");
    assert.deepEqual(await s.board.listStageNotes(s.cardId), []);
  } finally {
    await s.board.close();
  }
});

test("S5: judgeScript: exit 99 stopped by transit, or without a routing exit, is a failure", () => {
  const end: RunEnd = { exitCode: 99, signal: null, firstError: null, stoppedByTransit: null, endedAt: 1 };
  const base = { scriptId: "scr_1", stage: "Verify", deadlineSecs: 60, outputFile: "/o.log" };
  assert.equal(isScriptRefusal(end), true);
  assert.equal(isScriptRefusal({ ...end, stoppedByTransit: "stop" }), false);
  assert.equal(isScriptRefusal({ ...end, exitCode: 98 }), false);
  assert.deepEqual(judgeScript({ ...base, end, refusalRoutes: true }), {
    outcome: "rejected",
    source: "script",
    summary: 'the apply script of "Verify" refused the card (exit 99); its output is in /o.log',
    reported: null,
    postConditions: null,
  });
  const stopped = judgeScript({ ...base, end: { ...end, stoppedByTransit: "stop" }, refusalRoutes: true });
  assert.deepEqual([stopped.outcome, stopped.summary], ["failed", 'the apply script of "Verify" failed (exit 99); its output is in /o.log']);
  const plain = judgeScript({ ...base, end: { ...end, firstError: "no" } });
  assert.deepEqual([plain.outcome, plain.summary], ["failed", 'the apply script of "Verify" failed (exit 99): no; its output is in /o.log']);
  assert.deepEqual(judgeScript({ ...base, end, refusalRoutes: false }), judgeScript({ ...base, end }));
});

test("S6: max_visits on Build caps the loop: the card stalls at Verify, the stall says why, and the note is still left", async () => {
  const s = await setup(stages({ executor: script(REFUSE), on_outcome: BACK }, { max_visits: 2 }));
  try {
    await step(s); // Build visit 1
    assert.equal(only(await step(s), "routed").to, "Build"); // Verify refuses
    await step(s); // Build visit 2
    const capped = await step(s); // Verify refuses again
    assert.deepEqual(capped.entries.map((e) => e.kind), ["ended", "stalled"]);
    const card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Verify", "stalled"]);
    const stall = (await events(s.board, s.cardId, "card-stalled")).at(-1)!;
    const { reason, cap } = stall.payload as { reason: string; cap: unknown };
    assert.ok(reason.startsWith('max_visits: entering "Build" again would be visit 3; its max_visits is 2. The run\'s result: the apply script of "Verify" refused the card (exit 99): '), reason);
    assert.deepEqual(cap, { stage: "Build", visits: 2, maxVisits: 2, to: "Build" });
    const notes = await s.board.listStageNotes(s.cardId);
    assert.deepEqual(notes.map((n) => [n.stage, n.originStage, n.body]), [["Build", "Verify", NOTE]]);
  } finally {
    await s.board.close();
  }
});

test("S6: max_rounds on the refusal exit caps the loop", async () => {
  const s = await setup(stages({ executor: script(REFUSE), on_outcome: { rejected: { return_to: "Build", max_rounds: 1 } } }));
  try {
    await step(s);
    assert.equal(only(await step(s), "routed").to, "Build");
    await step(s);
    const capped = await step(s);
    assert.deepEqual(capped.entries.map((e) => e.kind), ["ended", "stalled"]);
    const stall = (await events(s.board, s.cardId, "card-stalled")).at(-1)!;
    const { reason, cap } = stall.payload as { reason: string; cap: unknown };
    assert.ok(reason.startsWith('max_rounds: the rejected exit of "Verify" has sent the card to "Build" 1 times on this trip; its max_rounds is 1. '), reason);
    assert.deepEqual(cap, { exit: "Verify", outcome: "rejected", rounds: 1, maxRounds: 1, to: "Build" });
    assert.equal((await s.board.getCard(s.cardId)).stage, "Verify");
  } finally {
    await s.board.close();
  }
});

test("S7: a script stage without on_outcome takes exit 99 as a failure, as before", async () => {
  const s = await setup(stages({ executor: script(REFUSE) }));
  try {
    await step(s);
    const drained = await step(s);
    const ended = only(drained, "ended");
    assert.deepEqual(ended.verdict, { outcome: "failed", source: "script", guarded: false });
    assert.ok(ended.summary.startsWith(`the apply script of "Verify" failed (exit 99): ${STDERR}; its output is in /`), ended.summary);
    assert.ok(formatEntry(ended).endsWith(`exit 99: ${STDERR}  script; exit code decides`), formatEntry(ended));
    assert.equal(only(drained, "stalled").reason, ended.summary);
    const card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Verify", "stalled"]);
    assert.deepEqual(await s.board.listStageNotes(s.cardId), []);
    const reported = (await events(s.board, s.cardId, "card-reported")).at(-1)!.payload as Record<string, unknown>;
    assert.deepEqual([reported.outcome, reported.notesFor, "note" in reported], ["failed", [], false]);
  } finally {
    await s.board.close();
  }
});
