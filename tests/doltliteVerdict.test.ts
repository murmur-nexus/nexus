// The doltlite contract suite's pure parts: the lost-write verdicts, the busy classifier and the
// engine-checked open's refusal. Loads no doltlite binding; the suite itself is `npm run test:doltlite`.
import { test } from "node:test";
import assert from "node:assert/strict";

import { DOLTLITE_BUSY_MESSAGES, isDoltliteBusy, openChecked } from "./doltlite/doltlite.mjs";
import type { DoltBinding } from "./doltlite/doltlite.mjs";
import { FLOOR_ACKED, formatResultLine, formatSummary, judgeLostWrite } from "./doltlite/verdict.mjs";
import type { LostWriteResult, Pattern } from "./doltlite/verdict.mjs";

function result(over: Partial<LostWriteResult> = {}): LostWriteResult {
  return {
    build: "pinned", moduleName: "@dolthub/doltlite", version: "0.51.4", shape: "procs", pattern: "commit",
    configuredSecs: 60, secs: 61, shortRun: false,
    acked: 500, final: 500, regressions: 0, firstRegression: null,
    writerErrors: 0, firstWriterError: null, peerOk: 1000, peerErrors: 0, firstPeerError: null,
    ...over,
  };
}

test("a control commit that kept every write is not ok: the pinned result proves nothing", () => {
  const j = judgeLostWrite(result({ build: "control", pattern: "commit", acked: 500, final: 500, regressions: 0 }), "control");
  assert.equal(j.ok, false);
  assert.equal(j.kind, "clean");
  assert.match(j.message, /positive control did not go red: the pinned commit\/procs result proves nothing/);
});

test("control version-control scenarios are ok only when they lose", () => {
  for (const pattern of ["add", "commit", "gc"] as Pattern[]) {
    assert.equal(judgeLostWrite(result({ pattern, regressions: 3, final: 40 }), "control").ok, true);
    const inconclusive = judgeLostWrite(result({ pattern, acked: 10, final: 10 }), "control");
    assert.equal(inconclusive.ok, false);
    assert.match(inconclusive.message, /positive control did not go red/);
  }
});

test("a clean control content result is ok; a lossy one is not", () => {
  assert.deepEqual(judgeLostWrite(result({ pattern: "content" }), "control").ok, true);
  const lossy = judgeLostWrite(result({ pattern: "content", final: 499 }), "control");
  assert.equal(lossy.ok, false);
  assert.equal(lossy.kind, "lost");
});

test("pinned with fewer than FLOOR_ACKED writes is inconclusive", () => {
  assert.equal(FLOOR_ACKED, 100);
  const j = judgeLostWrite(result({ acked: 40, final: 40 }), "pinned");
  assert.equal(j.kind, "inconclusive");
  assert.equal(j.ok, false);
  assert.equal(judgeLostWrite(result({ acked: 100, final: 100 }), "pinned").kind, "clean");
});

test("final above acked is phantom", () => {
  const j = judgeLostWrite(result({ final: 501 }), "pinned");
  assert.equal(j.kind, "phantom");
  assert.equal(j.ok, false);
});

test("final below acked with no regression is lost", () => {
  const j = judgeLostWrite(result({ final: 499, regressions: 0 }), "pinned");
  assert.equal(j.kind, "lost");
  assert.equal(j.ok, false);
});

test("a regression is lost even when final equals acked", () => {
  assert.equal(judgeLostWrite(result({ regressions: 1, firstRegression: { got: 1, after: 2 } }), "pinned").kind, "lost");
});

test("a pinned version-control result whose peer never completed is inconclusive", () => {
  const j = judgeLostWrite(result({ pattern: "gc", peerOk: 0 }), "pinned");
  assert.equal(j.kind, "inconclusive");
  assert.equal(j.ok, false);
  // Content-only needs no completed version-control operation.
  assert.equal(judgeLostWrite(result({ pattern: "content", peerOk: 0 }), "pinned").kind, "clean");
});

test("a fully clean pinned result is ok", () => {
  const j = judgeLostWrite(result(), "pinned");
  assert.deepEqual([j.ok, j.kind], [true, "clean"]);
});

test("the result line carries the numbers, the kind and the first regression", () => {
  const clean = result();
  assert.equal(
    formatResultLine(clean, judgeLostWrite(clean, "pinned")),
    "lostwrite build=pinned version=0.51.4 shape=procs pattern=commit secs=61 acked=500 final=500 regressions=0 writer_err=0 peer_ok=1000 peer_err=0 => CLEAN [ok]",
  );
  const lost = result({ build: "control", version: "0.50.12", acked: 191, final: 40, regressions: 39, firstRegression: { got: 1, after: 2 }, shortRun: true });
  const line = formatResultLine(lost, judgeLostWrite(lost, "control"));
  assert.match(line, / => LOST \(first: got 1 after 2\) \[ok\] short-run$/);
});

test("the summary counts clean pinned and red controls, and flags a short run", () => {
  const entries = [
    result({ build: "pinned" }),
    result({ build: "control", pattern: "commit", regressions: 2 }),
    result({ build: "control", pattern: "gc" }),
    result({ build: "control", pattern: "content" }),
  ].map((r) => ({ result: r, judgement: judgeLostWrite(r, r.build) }));
  assert.equal(formatSummary(entries, 60), "summary pinned_clean=1/1 control_vc_red=1/2 secs=60");
  assert.match(formatSummary(entries, 5), /not a verdict run$/);
});

test("isDoltliteBusy does not over-match", () => {
  assert.equal(isDoltliteBusy(new Error("all: no such table: x")), false);
  assert.equal(isDoltliteBusy(new Error("all: UNIQUE constraint failed: cards.id")), false);
  assert.equal(isDoltliteBusy("database is locked"), false);
  assert.equal(isDoltliteBusy(undefined), false);
});

test("isDoltliteBusy matches every observed busy message, bare and prefixed", () => {
  assert.ok(DOLTLITE_BUSY_MESSAGES.length > 0);
  for (const { pattern } of DOLTLITE_BUSY_MESSAGES) {
    for (const prefix of ["", "all: ", "get: ", "exec: "]) {
      assert.equal(isDoltliteBusy(new Error(`${prefix}${pattern}`)), true, `${prefix}${pattern}`);
    }
    assert.equal(isDoltliteBusy(new Error(`all: ${pattern.toUpperCase()}`)), true);
  }
});

/** A stand-in binding whose connections answer doltlite_engine() with `answer`. */
function standIn(answer: () => unknown): { binding: DoltBinding; closed: () => number } {
  let closed = 0;
  class DatabaseSync {
    constructor(_file: string) {}
    prepare(_sql: string) {
      return { get: () => ({ v: answer() }), all: () => [], run: () => ({}) };
    }
    exec(_sql: string) {}
    close() { closed++; }
  }
  return { binding: { DatabaseSync }, closed: () => closed };
}

test("openChecked refuses a database whose engine is not prolly, naming what it got", () => {
  const s = standIn(() => "btree");
  assert.throws(() => openChecked(s.binding, "/x/board.db", 1000), /doltlite_engine\(\) returned "btree", expected "prolly"/);
  assert.equal(s.closed(), 1);
});

test("openChecked refuses stock SQLite, where doltlite_engine() is missing", () => {
  const s = standIn(() => { throw new Error("prepare: no such function: doltlite_engine"); });
  assert.throws(
    () => openChecked(s.binding, "/x/board.db", 1000),
    /doltlite_engine\(\) is missing.*no such function: doltlite_engine/,
  );
  assert.equal(s.closed(), 1);
});
