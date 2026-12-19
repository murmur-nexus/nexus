// A card's runs read from its events (9ec3df39): numbered from 1 over its whole life,
// scripts included, with timing, visit and outcome; older start events without
// `sessions`; and which run and session `nexus transit trace` opens, or why not.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { BoardEvent, Report } from "../src/transit/board/index.js";
import { cardRunRecords, traceState, type RecordedSession } from "../src/transit/trace/runs.js";

let seq = 0;
function ev(kind: string, payload: Record<string, unknown>, at: number): BoardEvent {
  seq += 1;
  return { eventId: `evt_${String(seq).padStart(4, "0")}`, boardId: "brd_x", cardId: "crd_x", kind, name: null, payload, needsHuman: false, reason: null, actor: null, actorReason: null, at };
}

function report(ids: { sessionId?: string; formationId?: string; scriptId?: string }, outcome: Report["outcome"], at: number): Report {
  return {
    reportId: `rpt_${at}`,
    cardId: "crd_x",
    stage: "S",
    sessionId: ids.sessionId ?? null,
    formationId: ids.formationId ?? null,
    scriptId: ids.scriptId ?? null,
    outcome,
    summary: null,
    extra: null,
    track: null,
    visit: null,
    at,
  };
}

const records = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-trace-runs-"));
/** A records directory holding a trace.jsonl. */
function present(name: string): string {
  const dir = path.join(records, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "trace.jsonl"), "");
  return dir;
}

function session(sessionId: string, over: Partial<RecordedSession> = {}): RecordedSession {
  return { member: null, entry: true, sessionId, recordsDir: present(sessionId), workdirRoot: "/w", capsule: "local/a", version: "0.1.0", ...over };
}

// Run 1 a single capsule at Design, run 2 a script at Test, run 3 a single capsule at
// Review.security, run 4 a script at Review.style.
const S1 = session("ses_1");
const S3 = session("ses_3");
const FOUR: BoardEvent[] = [
  ev("capsule-spawned", { track: "Design", fence: 1, sessionId: "ses_1", startedAt: 1000, sessions: [S1] }, 1100),
  ev("card-claimed", { track: "Design", fence: 1, visit: 1, sessionId: "ses_1", workspace: "/w" }, 1100),
  ev("capsule-done", { track: "Design", fence: 1, sessionId: "ses_1", endedAt: 5000 }, 5100),
  ev("script-started", { track: "Test", fence: 2, scriptId: "scr_2" }, 6000),
  ev("card-claimed", { track: "Test", fence: 2, visit: 1, scriptId: "scr_2" }, 6000),
  ev("script-done", { track: "Test", fence: 2, scriptId: "scr_2" }, 7000),
  ev("capsule-spawned", { track: "Review.security", fence: 3, sessionId: "ses_3", startedAt: 8000, sessions: [S3] }, 8100),
  ev("card-claimed", { track: "Review.security", fence: 3, visit: 2, sessionId: "ses_3" }, 8100),
  ev("script-started", { track: "Review.style", fence: 3, scriptId: "scr_4" }, 8200),
];
const FOUR_REPORTS = [report({ sessionId: "ses_1" }, "rejected", 5000), report({ sessionId: "ses_1" }, "success", 5050), report({ scriptId: "scr_2" }, "failed", 7000)];

test("cardRunRecords: every start event is a run, numbered from 1 with scripts, with timing, visit, outcome and sessions", () => {
  const runs = cardRunRecords(FOUR, FOUR_REPORTS);
  assert.deepEqual(
    runs.map((r) => [r.run, r.address, r.kind, r.runId, r.fence, r.startedAt, r.endedAt, r.visit, r.outcome]),
    [
      [1, "Design", "session", "ses_1", 1, 1000, 5000, 1, "success"],
      // A script start has no startedAt: the event's own time; its end has no endedAt: that event's time.
      [2, "Test", "script", "scr_2", 2, 6000, 7000, 1, "failed"],
      [3, "Review.security", "session", "ses_3", 3, 8000, null, 2, null],
      [4, "Review.style", "script", "scr_4", 3, 8200, null, null, null],
    ],
  );
  assert.deepEqual(runs[0]!.sessions, [S1]);
  assert.deepEqual(runs[1]!.sessions, []);
  assert.equal(runs[0]!.roster, null);
  // A later run never renumbers the earlier ones.
  const more = cardRunRecords([...FOUR, ev("capsule-spawned", { track: "Design", fence: 4, sessionId: "ses_5", sessions: [] }, 9000)], FOUR_REPORTS);
  assert.deepEqual(more.map((r) => [r.run, r.runId]), [[1, "ses_1"], [2, "scr_2"], [3, "ses_3"], [4, "scr_4"], [5, "ses_5"]]);
});

test("cardRunRecords: a stored session that is not an object or has no string sessionId is dropped", () => {
  const [run] = cardRunRecords(
    [ev("formation-start", { track: "P", fence: 1, formationId: "frm_1", roster: "/r", sessions: [null, 3, { sessionId: 4 }, { member: "lead", entry: true, sessionId: "ses_l" }] }, 1)],
    [],
  );
  assert.deepEqual(run!.sessions, [{ member: "lead", entry: true, sessionId: "ses_l", recordsDir: null, workdirRoot: null, capsule: null, version: null }]);
  assert.equal(run!.roster, "/r");
});

test("cardRunRecords: an older capsule-spawned gets one session with its claim's workspace; an older formation-start gets null", () => {
  const runs = cardRunRecords(
    [
      ev("capsule-spawned", { track: "Build", fence: 1, sessionId: "ses_old", capsule: "local/x", version: "1.0.0" }, 1),
      ev("card-claimed", { track: "Build", fence: 1, visit: 1, sessionId: "ses_old", workspace: "/ws/crd" }, 1),
      ev("capsule-spawned", { track: "Build", fence: 2, sessionId: "ses_nows", manifest: "/m.yaml" }, 2),
      ev("formation-start", { track: "Panel", fence: 3, formationId: "frm_old", roster: "/rosters/panel", members: 2 }, 3),
    ],
    [],
  );
  assert.deepEqual(runs[0]!.sessions, [{ member: null, entry: true, sessionId: "ses_old", recordsDir: null, workdirRoot: "/ws/crd", capsule: "local/x", version: "1.0.0" }]);
  assert.deepEqual(runs[1]!.sessions, [{ member: null, entry: true, sessionId: "ses_nows", recordsDir: null, workdirRoot: null, capsule: null, version: null }]);
  assert.equal(runs[2]!.sessions, null);
  assert.equal(runs[2]!.roster, "/rosters/panel");
  assert.equal(runs[2]!.startedAt, 3);
});

test("cardRunRecords: model and modelFrom from a single capsule's start; null for older events, teams, scripts and an unknown source (d3497c63)", () => {
  const events: BoardEvent[] = [
    ev("capsule-spawned", { track: "Plan", fence: 1, sessionId: "ses_p", manifest: "/m.yaml", model: "haiku", modelFrom: "preset", modelManifest: "/m.nexus-model-0123456789ab.yaml", sessions: [] }, 100),
    ev("capsule-spawned", { track: "Check", fence: 2, sessionId: "ses_c", manifest: "/m.yaml", model: "sonnet", modelFrom: "manifest", sessions: [] }, 200),
    // Written before the model was recorded.
    ev("capsule-spawned", { track: "Old", fence: 3, sessionId: "ses_o", manifest: "/m.yaml", sessions: [] }, 300),
    ev("capsule-spawned", { track: "Installed", fence: 4, sessionId: "ses_i", capsule: "local/a", version: "0.1.0", model: null, modelFrom: null, sessions: [] }, 400),
    // A model with no known source, or a source with no model, is not believed.
    ev("capsule-spawned", { track: "Odd", fence: 5, sessionId: "ses_x", model: "opus", modelFrom: "guess", sessions: [] }, 500),
    ev("capsule-spawned", { track: "Odd2", fence: 6, sessionId: "ses_y", model: 7, modelFrom: "preset", sessions: [] }, 600),
    ev("formation-start", { track: "Team", fence: 7, formationId: "frm_t", roster: "/r", model: "opus", modelFrom: "preset", sessions: [] }, 700),
    ev("script-started", { track: "Ship", fence: 8, scriptId: "scr_s", model: "opus", modelFrom: "preset" }, 800),
  ];
  assert.deepEqual(
    cardRunRecords(events, []).map((r) => [r.address, r.model, r.modelFrom]),
    [
      ["Plan", "haiku", "preset"],
      ["Check", "sonnet", "manifest"],
      ["Old", null, null],
      ["Installed", null, null],
      ["Odd", null, null],
      ["Odd2", null, null],
      ["Team", null, null],
      ["Ship", null, null],
    ],
  );
});

test("cardRunRecords: effort and thinking with their sources from a single capsule's start; each pair null where it is not believed (6a489f68)", () => {
  const events: BoardEvent[] = [
    ev("capsule-spawned", { track: "Draft", fence: 1, sessionId: "ses_d", manifest: "/m.yaml", model: "sonnet", modelFrom: "manifest", effort: "low", effortFrom: "preset", thinking: null, thinkingFrom: null, sessions: [] }, 100),
    ev("capsule-spawned", { track: "Check", fence: 2, sessionId: "ses_c", manifest: "/m.yaml", model: "haiku", modelFrom: "preset", effort: null, effortFrom: null, thinking: "enabled", thinkingFrom: "preset", sessions: [] }, 200),
    ev("capsule-spawned", { track: "Plain", fence: 3, sessionId: "ses_p", manifest: "/m.yaml", model: "sonnet", modelFrom: "manifest", effort: "medium", effortFrom: "manifest", thinking: "disabled", thinkingFrom: "manifest", sessions: [] }, 300),
    // Recorded before effort was: the model alone.
    ev("capsule-spawned", { track: "Old", fence: 4, sessionId: "ses_o", manifest: "/m.yaml", model: "sonnet", modelFrom: "manifest", sessions: [] }, 400),
    // A value with no known source, or a source with no string value.
    ev("capsule-spawned", { track: "Odd", fence: 5, sessionId: "ses_x", effort: "high", effortFrom: "guess", thinking: true, thinkingFrom: "preset", sessions: [] }, 500),
    ev("formation-start", { track: "Team", fence: 6, formationId: "frm_t", roster: "/r", effort: "low", effortFrom: "preset", sessions: [] }, 600),
    ev("script-started", { track: "Ship", fence: 7, scriptId: "scr_s", thinking: "enabled", thinkingFrom: "preset" }, 700),
  ];
  assert.deepEqual(
    cardRunRecords(events, []).map((r) => [r.address, r.effort, r.effortFrom, r.thinking, r.thinkingFrom]),
    [
      ["Draft", "low", "preset", null, null],
      ["Check", null, null, "enabled", "preset"],
      ["Plain", "medium", "manifest", "disabled", "manifest"],
      ["Old", null, null, null, null],
      ["Odd", null, null, null, null],
      ["Team", null, null, null, null],
      ["Ship", null, null, null, null],
    ],
  );
});

test("traceState: not recorded, present, gone", () => {
  assert.equal(traceState({ recordsDir: null }), "not-recorded");
  assert.equal(traceState({ recordsDir: present("ses_here") }), "present");
  assert.equal(traceState({ recordsDir: path.join(records, "never") }), "gone");
});
