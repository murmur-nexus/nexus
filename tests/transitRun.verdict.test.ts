// What a run's end means, pure: judgeRun's whole matrix, guardVerdict, and
// which of a concluded report's attachments land on the board.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { CapsuleReportConcluded } from "murmur-sdk-ts";

import type { Preset } from "../src/transit/preset/index.js";
import {
  guardVerdict,
  judgeRun,
  reportAttachments,
  runSummary,
  type ReportRead,
  type RunEnd,
  type RunVerdict,
} from "../src/transit/run/index.js";
import { loadTestPreset, makeTracksProject, rosterExec } from "./support/transitRun.js";

const ID = "ses_00000000000000000000000000000001";
const PATH = `/state/reports/${ID}.json`;
const AT = new Date("2026-10-24T10:00:00Z");

function end(over: Partial<RunEnd> = {}): RunEnd {
  return { exitCode: 0, signal: null, firstError: null, stoppedByTransit: null, endedAt: 0, ...over };
}

function concluded(over: Partial<CapsuleReportConcluded> = {}): CapsuleReportConcluded {
  return {
    state: "concluded",
    sessionId: ID,
    path: PATH,
    capsule: "local/review",
    outcome: "success",
    summary: "All good.",
    deliverables: [],
    notesFor: [],
    reportedAt: AT,
    revision: 1,
    superseded: [],
    supersededCount: 0,
    notes: [],
    progressCount: 0,
    lastProgressAt: undefined,
    ...over,
  };
}

const READS: Record<string, ReportRead> = {
  never: { state: "never-reported", report: { state: "never-reported", sessionId: ID, path: PATH } },
  progress: {
    state: "progress-only",
    report: {
      state: "progress-only",
      sessionId: ID,
      path: PATH,
      capsule: "local/build",
      notes: [{ at: AT, note: "running integration tests\nsecond line" }],
      progressCount: 1,
      lastProgressAt: AT,
    },
  },
  noStore: { state: "no-store", problem: "No report store for /m.yaml: no tool-report entry declares capabilities.state." },
  refused: { state: "refused", reason: "foreign-session", message: "Refused the report (foreign-session): another session's", path: PATH },
};

function judge(read: ReportRead, opts: { requireReport?: boolean; end?: RunEnd } = {}): RunVerdict {
  return judgeRun({ runId: ID, end: opts.end ?? end(), deadlineSecs: 300, stage: "Build", requireReport: opts.requireReport ?? false, read });
}

test("a concluded report decides whatever the exit code, the deadline included, with its summary verbatim", () => {
  for (const outcome of ["success", "rejected", "blocked", "failed"] as const) {
    for (const e of [end(), end({ exitCode: 1, firstError: "error[E-RUN-040]: x" }), end({ exitCode: null, signal: "SIGTERM", stoppedByTransit: "deadline" })]) {
      for (const requireReport of [false, true]) {
        const v = judge({ state: "concluded", report: concluded({ outcome, summary: "  The parser change drops error recovery.  " }) }, { end: e, requireReport });
        assert.equal(v.outcome, outcome);
        assert.equal(v.source, "report");
        assert.equal(v.summary, "  The parser change drops error recovery.  ");
        assert.deepEqual(v.reported, { outcome, summary: "  The parser change drops error recovery.  ", revision: 1, reportedAt: AT.getTime() });
        assert.equal(v.postConditions, null);
      }
    }
  }
});

test("a concluded report with a blank summary gets one naming the run and its outcome", () => {
  const v = judge({ state: "concluded", report: concluded({ outcome: "blocked", summary: " \n " }) });
  assert.equal(v.summary, `run ${ID} reported "blocked" with no summary`);
});

test("without require_report, a run with no verdict is judged by its exit code, and says so", () => {
  for (const read of [READS.never, READS.progress, READS.noStore]) {
    const ok = judge(read);
    assert.deepEqual(ok, { outcome: "success", source: "exit-code", summary: `run ${ID} ended with exit code 0`, reported: null, postConditions: null });
    const bad = judge(read, { end: end({ exitCode: 2, firstError: "error[E-RUN-040]: the task failed" }) });
    assert.equal(bad.outcome, "failed");
    assert.equal(bad.source, "exit-code");
    assert.equal(bad.summary, runSummary(ID, end({ exitCode: 2, firstError: "error[E-RUN-040]: the task failed" }), 300));
    const stopped = judge(read, { end: end({ exitCode: null, signal: "SIGTERM", stoppedByTransit: "deadline" }) });
    assert.equal(stopped.outcome, "failed");
  }
});

test("with require_report, a run with no verdict fails whatever its exit code, and says why", () => {
  const never = judge(READS.never, { requireReport: true });
  assert.deepEqual(never, {
    outcome: "failed",
    source: "no-report",
    summary: `run ${ID} ended without a task report, and stage "Build" sets require_report: no report at ${PATH}. run ${ID} ended with exit code 0`,
    reported: null,
    postConditions: null,
  });
  const progress = judge(READS.progress, { requireReport: true });
  assert.equal(
    progress.summary,
    `run ${ID} ended without a task report, and stage "Build" sets require_report: it filed 1 progress notes and no verdict (last: "running integration tests"). run ${ID} ended with exit code 0`,
  );
  const noStore = judge(READS.noStore, { requireReport: true, end: end({ exitCode: 1 }) });
  assert.equal(noStore.outcome, "failed");
  assert.equal(
    noStore.summary,
    `run ${ID} ended without a task report, and stage "Build" sets require_report: No report store for /m.yaml: no tool-report entry declares capabilities.state. run ${ID} ended with exit code 1`,
  );
});

test("a refused report fails, with or without require_report", () => {
  for (const requireReport of [false, true]) {
    const v = judge(READS.refused, { requireReport });
    assert.deepEqual(v, {
      outcome: "failed",
      source: "refused-report",
      summary: `the task report of run ${ID} was refused: Refused the report (foreign-session): another session's`,
      reported: null,
      postConditions: null,
    });
  }
});

test("invariant: no read but a concluded one says report, and a success without one is exit 0 by exit code", () => {
  const ends = [end(), end({ exitCode: 1 }), end({ exitCode: null, signal: "SIGKILL" }), end({ exitCode: null, signal: "SIGTERM", stoppedByTransit: "deadline" })];
  for (const read of Object.values(READS)) {
    for (const e of ends) {
      for (const requireReport of [false, true]) {
        const v = judge(read, { end: e, requireReport });
        assert.notEqual(v.source, "report");
        if (v.outcome === "success") {
          assert.equal(v.source, "exit-code");
          assert.equal(e.exitCode, 0);
        }
      }
    }
  }
});

test("guardVerdict: failures turn a success into failed and keep what the run reported; none records an empty list", () => {
  const v = judge({ state: "concluded", report: concluded({ summary: "Spec written." }) });
  const guarded = guardVerdict(v, ['deliverable "spec" (specification): /w/spec.md has no "Scope" section', "no deliverable of kind \"plan\" was attached"]);
  assert.equal(guarded.outcome, "failed");
  assert.equal(guarded.source, "report");
  assert.deepEqual(guarded.reported, v.reported);
  assert.equal(
    guarded.summary,
    'post_conditions failed: deliverable "spec" (specification): /w/spec.md has no "Scope" section; no deliverable of kind "plan" was attached. The run reported: Spec written.',
  );
  assert.deepEqual(guarded.postConditions, { failures: ['deliverable "spec" (specification): /w/spec.md has no "Scope" section', 'no deliverable of kind "plan" was attached'] });
  assert.deepEqual(guardVerdict(v, []), { ...v, postConditions: { failures: [] } });
});

async function attachmentPreset(kinds: string[]): Promise<Preset> {
  const p = makeTracksProject({
    manifests: ["work", "review"],
    top: kinds.length === 0 ? {} : { deliverable_kinds: kinds.map((name) => ({ name })) },
    stages: [
      { name: "Work", executor: rosterExec("work"), advance_on: "executor_success" },
      {
        name: "Review",
        mode: "fan_out",
        tracks: [
          { name: "security", executor: rosterExec("review") },
          { name: "style", executor: rosterExec("review") },
        ],
        advance_on: "executor_success",
      },
      { name: "Done", join: "all", executor: null, advance_on: "manual" },
    ],
  });
  return loadTestPreset(p.presetFile);
}

test("attachments: a declared kind is kept, an undeclared one dropped; notes go to their stage under its own name", async () => {
  const preset = await attachmentPreset(["assessment"]);
  const report = concluded({
    deliverables: [
      { name: "review.md", kind: "assessment", uri: "review.md" },
      { name: "scratch", kind: "scratch", uri: "/tmp/scratch" },
    ],
    notesFor: [
      { stage: "work", body: "Restore error recovery." },
      { stage: "Review.security", body: "Check the token handling." },
      { stage: "Nowhere", body: "Lost." },
      { stage: "Work", body: "Add a test for parse_expr." },
    ],
  });
  assert.deepEqual(reportAttachments(preset, report), {
    deliverables: [{ name: "review.md", kind: "assessment", uri: "review.md" }],
    notes: [
      { stage: "Work", body: "Restore error recovery.\n\nAdd a test for parse_expr." },
      { stage: "Review", body: "Check the token handling." },
    ],
    dropped: [
      'deliverable "scratch" has kind "scratch", which the preset does not declare; not attached',
      'a note for "Nowhere", which is not a stage of this preset; not kept',
    ],
  });
});

test("attachments: with no declared kinds every deliverable is kept", async () => {
  const preset = await attachmentPreset([]);
  const deliverables = [
    { name: "a", kind: "anything", uri: "a.md" },
    { name: "b", kind: "else", uri: "file:///b.md" },
  ];
  assert.deepEqual(reportAttachments(preset, concluded({ deliverables })), { deliverables, notes: [], dropped: [] });
});

// ── A report that could not be located because the SDK refuses the mur ──────

const MUR_REFUSAL =
  "The mur on $PATH, /opt/mur/bin/mur (mur_version stub), serves `mur run --explain-scope --json` at schema 99, and nexus reads schema 1.";

test("a no-store read with murRefusal is failed with source mur-refused, whatever require_report says, and starts with the cause", () => {
  const read: ReportRead = { state: "no-store", problem: "the SDK refused the mur", murRefusal: MUR_REFUSAL };
  for (const requireReport of [true, false]) {
    for (const exitCode of [0, 1]) {
      const verdict = judgeRun({ runId: ID, end: end({ exitCode }), deadlineSecs: 60, stage: "Build", requireReport, read });
      assert.equal(verdict.outcome, "failed", `require_report ${requireReport}, exit ${exitCode}`);
      assert.equal(verdict.source, "mur-refused");
      assert.equal(
        verdict.summary,
        `${MUR_REFUSAL.slice(0, -1)}, so the task report of run ${ID} could not be located and transit cannot tell what the run concluded. ` +
          runSummary(ID, end({ exitCode }), 60),
      );
      assert.ok(verdict.summary.startsWith("The mur on $PATH, "), verdict.summary);
      assert.ok(!verdict.summary.includes("ended without a task report"), verdict.summary);
      assert.equal(verdict.reported, null);
    }
  }
});

test("a no-store read without murRefusal is judged as before", () => {
  const read: ReportRead = { state: "no-store", problem: "explain-scope failed." };
  const required = judgeRun({ runId: ID, end: end(), deadlineSecs: 60, stage: "Build", requireReport: true, read });
  assert.equal(required.source, "no-report");
  assert.ok(required.summary.startsWith(`run ${ID} ended without a task report, and stage "Build" sets require_report: explain-scope failed. `));
  const decided = judgeRun({ runId: ID, end: end(), deadlineSecs: 60, stage: "Build", requireReport: false, read });
  assert.equal(decided.source, "exit-code");
  assert.equal(decided.outcome, "success");
});
