// The tick engine judges each run by its capsule's own task report, read
// through the SDK's reader from report files on disk, by the session id the
// run was launched with. The fake launcher stands in for mur.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  ACTIVE_KINDS,
  addToTotals,
  createTickEngine,
  formatEntry,
  formatQuiet,
  sdkReportReader,
  type TickTotals,
  type RunReportReader,
  type TickEngine,
  type TickEntry,
  type TickReport,
} from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLaunch, type FakeLauncher } from "./support/fakeLauncher.js";
import { DOCUMENTED_COMMANDS, installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { makeReportStore, PASSING_PREFLIGHT, reportFile, type ReportStoreFixture } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeTracksProject, rosterExec, seedCards, TEMPLATE, writePanelRoster } from "./support/transitRun.js";

interface Setup {
  dir: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: TickEngine;
  store: ReportStoreFixture;
  cardId: string;
  workspaceRoot: string;
  /** Every `read` the engine's report reader was asked for. */
  reads: { location: unknown; sessionId: string }[];
}

async function setup(spec: {
  stages: Record<string, unknown>[];
  manifests?: string[];
  top?: Record<string, unknown>;
  workspace?: "tmpdir" | "none";
  reader?: (store: ReportStoreFixture) => RunReportReader;
  roster?: boolean;
  /** Replaces the shared briefing template. */
  template?: string;
}): Promise<Setup> {
  const p = makeTracksProject({ manifests: spec.manifests ?? ["work", "review"], stages: spec.stages, top: spec.top, workspace: spec.workspace });
  if (spec.roster) writePanelRoster(p.dir);
  if (spec.template !== undefined) fs.writeFileSync(path.join(p.dir, "templates", "brief.md"), spec.template);
  const board = await openBoard({ projectDir: p.dir });
  const preset = await loadTestPreset(p.presetFile);
  const [card] = await seedCards(board, [{ title: "Fix the parser", stage: String(spec.stages[0].name) }]);
  const launcher = fakeLauncher();
  const store = makeReportStore();
  const inner = spec.reader?.(store) ?? store.reader;
  const reads: Setup["reads"] = [];
  const reports: RunReportReader = {
    locate: (roster, projectDir) => inner.locate(roster, projectDir),
    read: (location, sessionId) => {
      reads.push({ location, sessionId });
      return inner.read(location, sessionId);
    },
  };
  const engine = await createTickEngine({ board, preset, projectDir: p.dir, launcher, daemonId: dmn(1), reports, preflight: PASSING_PREFLIGHT });
  return { dir: p.dir, board, preset, launcher, engine, store, cardId: card.cardId, workspaceRoot: p.workspaceRoot, reads };
}

function find<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }> {
  const entry = report.entries.find((e) => e.kind === kind);
  assert.ok(entry, `no ${kind} entry in ${JSON.stringify(report.entries, null, 2)}`);
  return entry as Extract<TickEntry, { kind: K }>;
}

async function events(board: BoardService, cardId: string, kind: string): Promise<BoardEvent[]> {
  return (await board.listEvents({ cardId })).filter((e) => e.kind === kind);
}

function briefing(launch: FakeLaunch): string {
  return launch.briefing;
}

const WORK_REVIEW = (review: Record<string, unknown> = {}, work: Record<string, unknown> = {}) => [
  { name: "Work", executor: rosterExec("work"), advance_on: "executor_success", ...work },
  { name: "Review", executor: rosterExec("review"), advance_on: "executor_success", ...review },
];

const REJECTION = {
  outcome: "rejected" as const,
  summary: "The parser change drops error recovery; see notes.",
  deliverables: [{ name: "assessment", kind: "assessment", uri: "review.md" }],
  notes_for: [{ stage: "Work", body: "Restore error recovery in parse_expr." }],
};

test("S2: a review capsule that exits 0 reporting rejected stops its card in Review, with its summary as the reason", async () => {
  const s = await setup({ stages: WORK_REVIEW(), top: { deliverable_kinds: [{ name: "assessment" }] } });
  try {
    await s.engine.tick();
    s.launcher.end(0); // Work: exit 0, no report file, no require_report.
    const t2 = await s.engine.tick();
    assert.equal(find(t2, "advanced").to, "Review");
    assert.match(formatEntry(find(t2, "ended")), /exit 0 {2}no report; exit code decides$/);
    const review = s.launcher.launches[1];
    s.store.write(review.reportSessionId, REJECTION);
    s.launcher.end(1); // Review: exit 0.
    const t3 = await s.engine.tick();

    const ended = find(t3, "ended");
    assert.deepEqual(ended.verdict, { outcome: "rejected", source: "report", guarded: false });
    assert.equal(ended.summary, REJECTION.summary);
    assert.match(formatEntry(ended), /exit 0 {2}reported rejected$/);
    assert.equal(find(t3, "stalled").reason, REJECTION.summary);
    assert.equal(s.launcher.launches.length, 2, "nothing past Review is launched");

    const card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Review", "stalled"]);
    const [stalled] = await events(s.board, s.cardId, "card-stalled");
    assert.equal(stalled.needsHuman, true);
    assert.equal(stalled.reason, REJECTION.summary);
    assert.equal((stalled.payload as { reason: string }).reason, REJECTION.summary);

    const reports = await s.board.listReports(s.cardId, { stage: "Review" });
    assert.equal(reports.length, 1);
    const row = reports[0];
    assert.equal(row.outcome, "rejected");
    assert.equal(row.summary, REJECTION.summary);
    const extra = row.extra as Record<string, unknown>;
    assert.equal(extra.source, "report");
    assert.equal(extra.exitCode, 0);
    assert.deepEqual(extra.report, {
      state: "concluded",
      sessionId: review.reportSessionId,
      path: path.join(s.store.stateDir, "reports", `${review.reportSessionId}.json`),
      revision: 1,
      reportedAt: (extra.report as { reportedAt: number }).reportedAt,
      outcome: "rejected",
      summary: REJECTION.summary,
    });
    assert.equal(typeof (extra.report as { reportedAt: unknown }).reportedAt, "number");
    assert.deepEqual([extra.progress, extra.postConditions, extra.dropped], [null, null, []]);

    const reported = (await events(s.board, s.cardId, "card-reported")).at(-1)!;
    assert.deepEqual(reported.payload, {
      track: "Review",
      fence: 1,
      visit: 1,
      reportId: row.reportId,
      outcome: "rejected",
      exitCode: 0,
      signal: null,
      firstError: null,
      source: "report",
      reportState: "concluded",
      revision: 1,
      deliverables: 1,
      notesFor: ["Work"],
    });
    const [workReported] = await events(s.board, s.cardId, "card-reported");
    assert.equal((workReported.payload as { source: string }).source, "exit-code");
    assert.equal((workReported.payload as { reportState: string }).reportState, "never-reported");
    assert.equal((workReported.payload as { revision: unknown }).revision, null);

    const deliverables = await s.board.listDeliverables(s.cardId);
    assert.deepEqual(
      deliverables.map((d) => [d.name, d.kind, d.uri, d.producedBy, d.reportId]),
      [["assessment", "assessment", "review.md", "Review", row.reportId]],
    );
    const notes = await s.board.listStageNotes(s.cardId);
    assert.deepEqual(notes.map((n) => [n.stage, n.originStage, n.body]), [["Work", "Review", "Restore error recovery in parse_expr."]]);

    const human = await s.board.needsHuman();
    assert.deepEqual(human.map((h) => [h.cardId, h.reason]), [[s.cardId, REJECTION.summary]]);
  } finally {
    await s.board.close();
  }
});

test("S3: a rejection with return_to sends the card back with the findings in Work's next briefing; a later success clears them", async () => {
  const s = await setup({ stages: WORK_REVIEW({ on_outcome: { rejected: { return_to: "Work" } } }) });
  try {
    await s.engine.tick();
    assert.match(briefing(s.launcher.launches[0]), /Notes from other stages:\nnone\n/);
    s.launcher.end(0);
    await s.engine.tick();
    s.store.write(s.launcher.launches[1].reportSessionId, REJECTION);
    s.launcher.end(1);
    const t3 = await s.engine.tick();

    const routed = find(t3, "routed");
    assert.deepEqual([routed.to, routed.exit, routed.direction], ["Work", "return_to", "back"]);
    const [rejected] = await s.board.listReports(s.cardId, { stage: "Review" });
    const back = (await s.board.listTransitions(s.cardId)).find((t) => t.outcome === "routed")!;
    assert.deepEqual([back.fromStage, back.toStage, back.exit, back.reportId], ["Review", "Work", "return_to", rejected.reportId]);
    const [routedEvent] = await events(s.board, s.cardId, "card-routed");
    assert.equal((routedEvent.payload as { direction: string }).direction, "back");

    // The same tick dispatched Work again, with Review's findings in its briefing.
    assert.equal(s.launcher.launches.length, 3);
    const second = briefing(s.launcher.launches[2]);
    assert.ok(second.includes("- from Review: Restore error recovery in parse_expr."), second);
    let card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Work", "idle"]);

    s.launcher.end(2);
    await s.engine.tick();
    s.store.write(s.launcher.launches[3].reportSessionId, { outcome: "success", summary: "Error recovery is back." });
    s.launcher.end(3);
    const t5 = await s.engine.tick();
    find(t5, "completed");
    card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Review", "complete"]);
    assert.deepEqual((await s.board.listStageNotes(s.cardId)).filter((n) => n.originStage === "Review"), []);
  } finally {
    await s.board.close();
  }
});

test("S3: a success that carries its own note keeps exactly that note", async () => {
  const s = await setup({ stages: WORK_REVIEW({ on_outcome: { rejected: { return_to: "Work" } } }) });
  try {
    await s.engine.tick();
    s.launcher.end(0);
    await s.engine.tick();
    s.store.write(s.launcher.launches[1].reportSessionId, REJECTION);
    s.launcher.end(1);
    await s.engine.tick();
    s.launcher.end(2);
    await s.engine.tick();
    s.store.write(s.launcher.launches[3].reportSessionId, {
      outcome: "success",
      summary: "Good now.",
      notes_for: [{ stage: "Work", body: "Follow up with a fuzz test." }],
    });
    s.launcher.end(3);
    await s.engine.tick();
    const notes = await s.board.listStageNotes(s.cardId);
    assert.deepEqual(notes.map((n) => [n.stage, n.originStage, n.body]), [["Work", "Review", "Follow up with a fuzz test."]]);
  } finally {
    await s.board.close();
  }
});

const WORK_DONE = (uri: string) => ({
  outcome: "success" as const,
  summary: "Built it.",
  deliverables: [{ name: "build", kind: "implementation-record", uri }],
});

/** Work then Review, a Work run that attaches `build.md`, and a Review that rejects; returns the rejecting tick. */
async function rejectedOnce(s: Setup): Promise<TickReport> {
  await s.engine.tick();
  s.store.write(s.launcher.launches[0].reportSessionId, WORK_DONE("build.md"));
  s.launcher.end(0);
  await s.engine.tick();
  s.store.write(s.launcher.launches[1].reportSessionId, REJECTION);
  s.launcher.end(1);
  return await s.engine.tick();
}

test("a return_to supersedes the deliverables of Work through Review in the routing write; Work's next briefing has the notes, not them", async () => {
  const s = await setup({
    stages: WORK_REVIEW({ on_outcome: { rejected: { return_to: "Work" } } }),
    template: `${TEMPLATE}\nDeliverables:\n{{deliverables}}\n`,
  });
  try {
    const t3 = await rejectedOnce(s);
    find(t3, "routed");
    assert.deepEqual(await s.board.listDeliverables(s.cardId), []);
    const back = (await s.board.listTransitions(s.cardId)).find((t) => t.outcome === "routed")!;
    const all = await s.board.listDeliverables(s.cardId, { includeSuperseded: true });
    assert.deepEqual(
      all.map((d) => [d.producedBy, d.uri, d.supersededAt, d.supersededBy]),
      [
        ["Work", "build.md", back.at, back.transitionId],
        ["Review", "review.md", back.at, back.transitionId],
      ],
    );
    const [routedEvent] = await events(s.board, s.cardId, "card-routed");
    assert.equal((routedEvent.payload as { superseded: number }).superseded, 2);

    const second = briefing(s.launcher.launches[2]);
    assert.ok(second.includes("- from Review: Restore error recovery in parse_expr."), second);
    assert.ok(!second.includes("review.md"), second);
    assert.ok(!second.includes("build.md"), second);
    assert.match(second, /Deliverables:\nnone yet\n/);

    s.store.write(s.launcher.launches[2].reportSessionId, WORK_DONE("build-2.md"));
    s.launcher.end(2);
    find(await s.engine.tick(), "advanced");
    assert.deepEqual((await s.board.listDeliverables(s.cardId)).map((d) => [d.producedBy, d.uri]), [["Work", "build-2.md"]]);
    assert.equal((await s.board.listDeliverables(s.cardId, { includeSuperseded: true })).length, 3);
  } finally {
    await s.board.close();
  }
});

test("a self route supersedes nothing, and its card-routed payload has no superseded key", async () => {
  const s = await setup({ stages: WORK_REVIEW({ on_outcome: { rejected: { to: "Review" } } }) });
  try {
    const t3 = await rejectedOnce(s);
    assert.deepEqual([find(t3, "routed").to, find(t3, "routed").direction], ["Review", "self"]);
    const all = await s.board.listDeliverables(s.cardId, { includeSuperseded: true });
    assert.deepEqual(all.map((d) => [d.producedBy, d.supersededAt]), [["Work", null], ["Review", null]]);
    assert.equal((await s.board.listDeliverables(s.cardId)).length, 2);
    const [routedEvent] = await events(s.board, s.cardId, "card-routed");
    assert.ok(!("superseded" in (routedEvent.payload as object)), JSON.stringify(routedEvent.payload));
  } finally {
    await s.board.close();
  }
});

test("a return_to the visit cap refuses stalls the card in Review and supersedes nothing", async () => {
  const s = await setup({ stages: WORK_REVIEW({ on_outcome: { rejected: { return_to: "Work" } } }, { max_visits: 1 }) });
  try {
    const t3 = await rejectedOnce(s);
    assert.match(find(t3, "stalled").reason, /^max_visits: entering "Work" again would be visit 2; its max_visits is 1\./);
    const card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Review", "stalled"]);
    assert.deepEqual(await events(s.board, s.cardId, "card-routed"), []);
    const all = await s.board.listDeliverables(s.cardId, { includeSuperseded: true });
    assert.deepEqual(all.map((d) => [d.producedBy, d.supersededAt, d.supersededBy]), [["Work", null, null], ["Review", null, null]]);
  } finally {
    await s.board.close();
  }
});

const BUILD = (extra: Record<string, unknown> = {}) => [
  { name: "Build", executor: rosterExec("build"), advance_on: "executor_success", ...extra },
  { name: "Done", executor: null, advance_on: "manual" },
];

test("S5: require_report with exit 0 and no report file stalls; the report row says failed, no-report", async () => {
  const s = await setup({ manifests: ["build"], stages: BUILD({ require_report: true }) });
  try {
    await s.engine.tick();
    const id = s.launcher.launches[0].runId.formationId!;
    // The team's report is its lead's: the entry member's session.
    const lead = s.launcher.launches[0].reportSessionId;
    s.launcher.end(0);
    const t = await s.engine.tick();
    const reason = find(t, "stalled").reason;
    assert.ok(
      reason.startsWith(`run ${id} ended without a task report, and stage "Build" sets require_report: no report at ${path.join(s.store.stateDir, "reports", `${lead}.json`)}`),
      reason,
    );
    assert.ok(reason.endsWith("ended with exit code 0"), reason);
    assert.match(reason, /^run frm_[0-9a-f]+ ended without a task report/);
    assert.match(formatEntry(find(t, "ended")), /exit 0 {2}no report; require_report: failed$/);
    const [row] = await s.board.listReports(s.cardId);
    assert.equal(row.outcome, "failed");
    assert.equal((row.extra as { source: string }).source, "no-report");
    assert.equal((await s.board.getCard(s.cardId)).status, "stalled");
  } finally {
    await s.board.close();
  }
});

test("S5: a run that filed progress and no verdict fails under require_report, naming its last note", async () => {
  const s = await setup({ manifests: ["build"], stages: BUILD({ require_report: true }) });
  try {
    await s.engine.tick();
    const id = s.launcher.launches[0].reportSessionId;
    const at = new Date(Date.now() - 20_000).toISOString();
    s.store.write(id, { progress: [{ at, note: "running integration tests" }] });
    s.launcher.end(0);
    const t = await s.engine.tick();
    assert.ok(find(t, "stalled").reason.includes('it filed 1 progress notes and no verdict (last: "running integration tests")'));
    const [row] = await s.board.listReports(s.cardId);
    assert.deepEqual((row.extra as { progress: unknown }).progress, { count: 1, lastAt: Date.parse(at), lastNote: "running integration tests" });
    assert.equal((row.extra as { report: { state: string } }).report.state, "progress-only");
  } finally {
    await s.board.close();
  }
});

for (const requireReport of [false, true]) {
  test(`S6: another session's concluded success at the run's path is refused and stalls (require_report: ${requireReport})`, async () => {
    const s = await setup({ manifests: ["build"], stages: BUILD(requireReport ? { require_report: true } : {}) });
    try {
      await s.engine.tick();
      const id = s.launcher.launches[0].runId.formationId!;
      const lead = s.launcher.launches[0].reportSessionId;
      const lease = await s.board.getLease(s.cardId, "Build");
      assert.equal(lease?.formationId, id);
      s.store.writeRaw(lead, JSON.stringify(reportFile("ses_someoneelse", { outcome: "success", summary: "Not yours." })));
      s.launcher.end(0);
      const t = await s.engine.tick();
      const reason = find(t, "stalled").reason;
      assert.ok(reason.startsWith(`the task report of run ${id} was refused:`), reason);
      assert.ok(reason.includes("foreign-session"), reason);
      assert.match(formatEntry(find(t, "ended")), /report refused: failed$/);
      assert.deepEqual(s.reads.map((r) => r.sessionId), [lead]);
      const [row] = await s.board.listReports(s.cardId);
      assert.equal(row.outcome, "failed");
      const extra = row.extra as { source: string; report: { state: string; refusal: { reason: string } } };
      assert.equal(extra.source, "refused-report");
      assert.equal(extra.report.state, "refused");
      assert.equal(extra.report.refusal.reason, "foreign-session");
    } finally {
      await s.board.close();
    }
  });
}

test("S6: a malformed report file is refused and stalls", async () => {
  const s = await setup({ manifests: ["build"], stages: BUILD() });
  try {
    await s.engine.tick();
    s.store.writeRaw(s.launcher.launches[0].reportSessionId, "{ not json");
    s.launcher.end(0);
    const t = await s.engine.tick();
    assert.match(find(t, "stalled").reason, /^the task report of run frm_[0-9a-f]+ was refused: .*malformed/);
  } finally {
    await s.board.close();
  }
});

const PANEL = (extra: Record<string, unknown> = {}) => [
  {
    name: "Panel",
    executor: { type: "roster", roster: { path: "../../rosters/panel" }, template: "../../templates/brief.md", stage_intent: "Review as a panel." },
    advance_on: "executor_success",
    ...extra,
  },
  { name: "Done", executor: null, advance_on: "manual" },
];

const LEAD = "local/demo-lead@0.1.0";

/** A store directory the stub mur names as the panel lead's tool-report store. */
function leadStore(stub: InstalledMurStub): string {
  const hostPath = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-lead-store-"));
  stub.setExplainScope(LEAD, { stateStores: [{ artifact: "local/tool-report", store: "demo-lead", host_path: hostPath }] });
  return hostPath;
}

function writeLeadReport(hostPath: string, sessionId: string, fields: Parameters<typeof reportFile>[1]): void {
  fs.mkdirSync(path.join(hostPath, "reports"), { recursive: true });
  fs.writeFileSync(path.join(hostPath, "reports", `${sessionId}.json`), JSON.stringify(reportFile(sessionId, fields)));
}

function panelRoster(): { kind: "roster"; dir: string; file: string } {
  const dir = writePanelRoster(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-locate-")));
  return { kind: "roster", dir, file: path.join(dir, "roster.yaml") };
}

test("S3: a mur roster's report store is the one mur names for its entry member, with the roster's directory as project directory", async () => {
  const stub = installMurStub();
  try {
    const roster = panelRoster();
    const hostPath = leadStore(stub);
    // A roster's lookup ignores the run's workspace: mur takes the formation's project directory from the roster's.
    assert.deepEqual(await sdkReportReader({ murBinary: stub.bin }).locate(roster, "/a/workspace/elsewhere"), { stateDir: hostPath });
    assert.deepEqual(stub.explainScopeCalls(), [
      ["run", "--explain-scope", "--json", "--capsule=local/demo-lead", "--capsule-version=0.1.0", `--workdir=${roster.dir}`],
    ]);
  } finally {
    stub.restore();
  }
});

test("S3: an entry member whose capsule has no tool-report store is mur's problem", async () => {
  const stub = installMurStub();
  try {
    const location = await sdkReportReader({ murBinary: stub.bin }).locate(panelRoster(), null);
    assert.ok("problem" in location && location.problem.includes("No report store for local/demo-lead@0.1.0"), JSON.stringify(location));
  } finally {
    stub.restore();
  }
});

test("S3: a roster.yaml with no entry member is a problem, and mur is not asked", async () => {
  const stub = installMurStub();
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-locate-"));
    fs.writeFileSync(path.join(dir, "roster.yaml"), "roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/demo-lead\n    version: 0.1.0\n");
    const location = await sdkReportReader({ murBinary: stub.bin }).locate({ kind: "roster", dir, file: path.join(dir, "roster.yaml") }, null);
    assert.ok("problem" in location && location.problem.includes("no member is marked entry: true"), JSON.stringify(location));
    assert.deepEqual(stub.explainScopeCalls(), []);
  } finally {
    stub.restore();
  }
});

const ROSTER_CASES: {
  name: string;
  stage: Record<string, unknown>;
  top?: Record<string, unknown>;
  report: Parameters<typeof reportFile>[1] | null;
  store: boolean;
  check: (s: Setup, t: TickReport) => Promise<void>;
}[] = [
  {
    name: "(a) a lead reporting rejected is routed by on_outcome",
    stage: { on_outcome: { rejected: { to: "Done" } } },
    report: { outcome: "rejected", summary: "The panel disagrees." },
    store: true,
    async check(s, t) {
      assert.equal(find(t, "routed").to, "Done");
      assert.equal(find(t, "ended").verdict.source, "report");
      assert.equal((await s.board.getCard(s.cardId)).stage, "Done");
    },
  },
  {
    name: "(b) require_report with no store for the lead stalls with mur's reason",
    stage: { require_report: true },
    report: null,
    store: false,
    async check(s, t) {
      assert.ok(find(t, "stalled").reason.includes("No report store for local/demo-lead@0.1.0"), find(t, "stalled").reason);
      assert.equal((await s.board.getCard(s.cardId)).status, "stalled");
    },
  },
  {
    name: "(c) no store for the lead and no require_report: exit 0 advances",
    stage: {},
    report: null,
    store: false,
    async check(s, t) {
      assert.equal(find(t, "ended").verdict.source, "exit-code");
      const card = await s.board.getCard(s.cardId);
      assert.deepEqual([card.stage, card.status], ["Done", "idle"]);
    },
  },
  {
    name: "(d) a lead's success without the post-condition's deliverable fails",
    stage: { produces: ["draft"], post_conditions: [{ deliverable_kind: "draft" }] },
    top: { deliverable_kinds: [{ name: "draft" }] },
    report: { outcome: "success", summary: "Done, no draft." },
    store: true,
    async check(_s, t) {
      assert.equal(find(t, "ended").verdict.outcome, "failed");
      assert.ok(find(t, "stalled").reason.startsWith("post_conditions failed:"), find(t, "stalled").reason);
    },
  },
];

for (const c of ROSTER_CASES) {
  test(`S6: a mur roster is judged by its entry member's report: ${c.name}`, async () => {
    const stub = installMurStub();
    const hostPath = c.store ? leadStore(stub) : null;
    const s = await setup({
      manifests: [],
      roster: true,
      workspace: "none",
      reader: () => sdkReportReader({ murBinary: stub.bin }),
      stages: PANEL(c.stage),
      ...(c.top === undefined ? {} : { top: c.top }),
    });
    try {
      await s.engine.tick();
      const launch = s.launcher.launches[0];
      assert.equal(launch.kind, "formation");
      const [claimed] = await events(s.board, s.cardId, "card-claimed");
      const report = (claimed.payload as { report: { sessionId: string; stateDir: string | null; problem: string | null } }).report;
      assert.equal(report.sessionId, launch.reportSessionId);
      assert.equal(report.stateDir, hostPath);
      if (hostPath !== null && c.report !== null) writeLeadReport(hostPath, launch.reportSessionId, c.report);
      s.launcher.end(0);
      const t = await s.engine.tick();
      assert.deepEqual(s.reads.map((r) => r.sessionId), [launch.reportSessionId]);
      await c.check(s, t);
    } finally {
      await s.board.close();
      stub.restore();
    }
  });
}

test("S7: an undeclared deliverable kind is dropped with a warning and in extra.dropped; a declared one is attached", async () => {
  const s = await setup({ manifests: ["build"], stages: BUILD(), top: { deliverable_kinds: [{ name: "draft" }] } });
  try {
    await s.engine.tick();
    s.store.write(s.launcher.launches[0].reportSessionId, {
      outcome: "success",
      summary: "Drafted.",
      deliverables: [
        { name: "haiku", kind: "draft", uri: "haiku.md" },
        { name: "scratch", kind: "scratch", uri: "scratch.txt" },
      ],
      notes_for: [{ stage: "Elsewhere", body: "x" }],
    });
    s.launcher.end(0);
    const t = await s.engine.tick();
    const warnings = t.entries.filter((e) => e.kind === "warning");
    const dropped = [
      'deliverable "scratch" has kind "scratch", which the preset does not declare; not attached',
      'a note for "Elsewhere", which is not a stage of this preset; not kept',
    ];
    assert.deepEqual(warnings, dropped.map((message) => ({ kind: "warning", stage: "Build", message })));
    const [row] = await s.board.listReports(s.cardId);
    assert.deepEqual((row.extra as { dropped: string[] }).dropped, dropped);
    assert.deepEqual((await s.board.listDeliverables(s.cardId)).map((d) => [d.name, d.producedBy]), [["haiku", "Build"]]);
    assert.equal((await s.board.getCard(s.cardId)).stage, "Done");
  } finally {
    await s.board.close();
  }
});

test("S7: a fan-out track's deliverables and notes come from its address, Panel.security", async () => {
  const s = await setup({
    manifests: ["work", "security", "style"],
    stages: [
      { name: "Work", executor: rosterExec("work"), advance_on: "executor_success" },
      {
        name: "Panel",
        mode: "fan_out",
        tracks: [
          { name: "security", executor: rosterExec("security") },
          { name: "style", executor: rosterExec("style") },
        ],
        advance_on: "executor_success",
      },
      { name: "Merge", join: "all", executor: null, advance_on: "manual" },
    ],
  });
  try {
    await s.board.write((tx) => tx.moveCard(s.cardId, { stage: "Panel" }));
    await s.engine.tick();
    assert.equal(s.launcher.launches.length, 2);
    const security = s.launcher.launches.findIndex((l) => path.basename(l.request.rosterDir) === "security");
    const style = 1 - security;
    s.store.write(s.launcher.launches[security].reportSessionId, {
      outcome: "success",
      summary: "No secrets leak.",
      deliverables: [{ name: "threats", kind: "assessment", uri: "threats.md" }],
      notes_for: [{ stage: "work", body: "Rotate the test key." }],
    });
    s.launcher.end(security);
    s.launcher.end(style);
    await s.engine.tick();
    assert.deepEqual((await s.board.listDeliverables(s.cardId)).map((d) => [d.name, d.producedBy]), [["threats", "Panel.security"]]);
    assert.deepEqual((await s.board.listStageNotes(s.cardId)).map((n) => [n.stage, n.originStage, n.body]), [["Work", "Panel.security", "Rotate the test key."]]);
    assert.equal((await s.board.getCard(s.cardId)).stage, "Merge");
  } finally {
    await s.board.close();
  }
});

const SPEC_STAGES = [
  {
    name: "Spec",
    executor: rosterExec("spec"),
    advance_on: "executor_success",
    produces: ["specification"],
    post_conditions: [{ deliverable_kind: "specification", non_empty: true, sections: ["Scope"] }],
    on_outcome: {},
  },
  { name: "Done", executor: null, advance_on: "manual" },
];
const SPEC_TOP = { deliverable_kinds: [{ name: "specification" }] };

test("S8: a reported success whose deliverable lacks a required section is guarded into failed and stalls", async () => {
  const s = await setup({ manifests: ["spec"], stages: SPEC_STAGES, top: SPEC_TOP });
  try {
    await s.engine.tick();
    const workspace = path.join(s.workspaceRoot, s.cardId);
    fs.writeFileSync(path.join(workspace, "spec.md"), "# Spec\n\n## Goals\n\nMake it parse.\n");
    s.store.write(s.launcher.launches[0].reportSessionId, {
      outcome: "success",
      summary: "Spec written.",
      deliverables: [{ name: "spec", kind: "specification", uri: "spec.md" }],
    });
    s.launcher.end(0);
    const t = await s.engine.tick();
    const reason = find(t, "stalled").reason;
    assert.equal(
      reason,
      `post_conditions failed: deliverable "spec" (specification): ${path.join(workspace, "spec.md")} has no "Scope" section. The run reported: Spec written.`,
    );
    assert.ok(reason.startsWith('post_conditions failed: deliverable "spec" (specification): '));
    assert.match(formatEntry(find(t, "ended")), /reported success \(post_conditions failed\)$/);
    const [row] = await s.board.listReports(s.cardId);
    assert.equal(row.outcome, "failed");
    const extra = row.extra as { source: string; report: { outcome: string }; postConditions: { failures: string[] } };
    assert.equal(extra.source, "report");
    assert.equal(extra.report.outcome, "success");
    assert.equal(extra.postConditions.failures.length, 1);
    // The deliverable is attached all the same: the report concluded.
    assert.equal((await s.board.listDeliverables(s.cardId)).length, 1);
  } finally {
    await s.board.close();
  }
});

test("S8: a rejected report checks nothing; an exit-0 run with no report is guarded too", async () => {
  const rejected = await setup({ manifests: ["spec"], stages: SPEC_STAGES, top: SPEC_TOP });
  try {
    await rejected.engine.tick();
    rejected.store.write(rejected.launcher.launches[0].reportSessionId, { outcome: "rejected", summary: "The card is not specifiable." });
    rejected.launcher.end(0);
    const t = await rejected.engine.tick();
    assert.equal(find(t, "stalled").reason, "The card is not specifiable.");
    const [row] = await rejected.board.listReports(rejected.cardId);
    assert.equal((row.extra as { postConditions: unknown }).postConditions, null);
  } finally {
    await rejected.board.close();
  }

  const silent = await setup({ manifests: ["spec"], stages: SPEC_STAGES, top: SPEC_TOP });
  try {
    await silent.engine.tick();
    const id = silent.launcher.launches[0].runId.formationId!;
    silent.launcher.end(0);
    const t = await silent.engine.tick();
    assert.equal(
      find(t, "stalled").reason,
      `post_conditions failed: no deliverable of kind "specification" was attached. The run reported: run ${id} ended with exit code 0`,
    );
    assert.deepEqual(find(t, "ended").verdict, { outcome: "failed", source: "exit-code", guarded: true });
  } finally {
    await silent.board.close();
  }
});

test("a fenced-out result writes nothing, attachments included", async () => {
  const s = await setup({ stages: WORK_REVIEW() });
  try {
    await s.engine.tick();
    s.store.write(s.launcher.launches[0].reportSessionId, {
      outcome: "success",
      summary: "Done.",
      deliverables: [{ name: "impl", kind: "code", uri: "impl.md" }],
      notes_for: [{ stage: "Review", body: "Look at parse_expr." }],
    });
    // A person moves the card on while the run is going.
    await s.board.write((tx) => tx.moveCard(s.cardId, { stage: "Review" }));
    s.launcher.end(0);
    const t = await s.engine.tick();
    assert.equal(find(t, "fenced-out").reason, "card-moved");
    assert.deepEqual(await s.board.listDeliverables(s.cardId), []);
    assert.deepEqual(await s.board.listStageNotes(s.cardId), []);
    assert.deepEqual(await s.board.listReports(s.cardId), []);
  } finally {
    await s.board.close();
  }
});

test("formatEntry: each checked line, and formatQuiet counts checked", () => {
  const base = {
    kind: "checked" as const,
    cardId: "crd_x",
    number: 1,
    stage: "Test",
    confirmedBy: "pr-merged",
    exitCode: null,
    signal: null,
    timedOut: false,
    note: null,
    failure: null,
    eventId: null,
    failures: 0,
    raised: false,
    everySecs: 300,
  };
  assert.equal(
    formatEntry({ ...base, result: "confirmed", exitCode: 0, eventId: "evt_1", note: "merged: https://github.com/o/r/pull/7" }),
    'checked    card 1  Test  "pr-merged": exit 0; recorded evt_1 (merged: https://github.com/o/r/pull/7)',
  );
  assert.equal(formatEntry({ ...base, result: "confirmed", exitCode: 0, eventId: "evt_1" }), 'checked    card 1  Test  "pr-merged": exit 0; recorded evt_1');
  assert.equal(
    formatEntry({ ...base, result: "not-yet", exitCode: 1, everySecs: 30 }),
    'checked    card 1  Test  "pr-merged": not yet (exit 1); next check in 30s',
  );
  assert.equal(
    formatEntry({ ...base, result: "failed", exitCode: 3, failure: "exit 3: gh: not logged in", failures: 2 }),
    'checked    card 1  Test  "pr-merged": failed (exit 3: gh: not logged in), 2 in a row; next check in 5m',
  );
  assert.equal(
    formatEntry({ ...base, result: "failed", exitCode: 2, failure: "exit 2: closed without merging: CLOSED u", failures: 3, raised: true }),
    'checked    card 1  Test  "pr-merged": failed (exit 2: closed without merging: CLOSED u), 3 in a row; next check in 5m; raised a person',
  );
  assert.equal(ACTIVE_KINDS.has("checked"), false);
  const totals: TickTotals = {};
  addToTotals(totals, { entries: [{ ...base, result: "not-yet" }, { ...base, result: "not-yet" }], idle: true });
  assert.equal(formatQuiet(totals), "quiet      0 dispatched, 0 advanced, 0 completed, 0 stalled, 2 checked");
  assert.equal(formatQuiet({}), "quiet      0 dispatched, 0 advanced, 0 completed, 0 stalled");
});

// ── A report that cannot be located because the SDK refuses the mur ─────────

test("a run whose report cannot be located because the SDK refuses the mur stalls with that cause first, ended mur unreadable; failed", async () => {
  const murRefusal = "The mur on $PATH, /opt/mur/bin/mur (mur_version stub), serves `mur run --explain-scope --json` at schema 99, and nexus reads schema 1.";
  const s = await setup({
    manifests: ["build"],
    stages: BUILD({ require_report: true }),
    reader: (store) => ({
      locate: async () => ({ problem: "the SDK refused the mur", murRefusal }),
      read: (location, sessionId) => store.reader.read(location, sessionId),
    }),
  });
  try {
    await s.engine.tick();
    const id = s.launcher.launches[0].runId.formationId!;
    s.launcher.end(0);
    const t = await s.engine.tick();
    const reason = find(t, "stalled").reason;
    assert.ok(reason.startsWith("The mur on $PATH, "), reason);
    assert.ok(reason.includes(`, so the task report of run ${id} could not be located and transit cannot tell what the run concluded. `), reason);
    assert.ok(!reason.startsWith("run "), reason);
    const ended = find(t, "ended");
    assert.equal(ended.verdict.source, "mur-refused");
    assert.match(formatEntry(ended), /exit 0 {2}mur unreadable; failed$/);
    const [row] = await s.board.listReports(s.cardId);
    assert.equal(row.outcome, "failed");
    assert.equal((row.extra as { source: string }).source, "mur-refused");
    assert.equal((await s.board.getCard(s.cardId)).status, "stalled");
  } finally {
    await s.board.close();
  }
});

test("sdkReportReader().locate under a mur serving explain-scope at another schema names the mur in murRefusal", async () => {
  const stub = installMurStub({ servedCommands: { ...DOCUMENTED_COMMANDS, "run --explain-scope --json": 99 } });
  try {
    const p = makeTracksProject({ manifests: ["build"], stages: BUILD() });
    const dir = p.rosters.build;
    const location = await sdkReportReader().locate({ kind: "roster", dir, file: path.join(dir, "roster.yaml") }, null);
    assert.ok("problem" in location, JSON.stringify(location));
    assert.ok("murRefusal" in location && typeof location.murRefusal === "string", JSON.stringify(location));
    assert.equal(
      location.murRefusal,
      `The mur on $PATH, ${stub.bin} (mur_version nexus-stub), serves \`mur run --explain-scope --json\` at schema 99, and nexus reads schema ${DOCUMENTED_COMMANDS["run --explain-scope --json"]}.`,
    );
    const read = await sdkReportReader().read(location, "ses_00000000000000000000000000000001");
    assert.equal(read.state, "no-store");
    assert.equal(read.state === "no-store" ? read.murRefusal : undefined, location.murRefusal);
    assert.deepEqual(stub.explainScopeCalls(), [], "the SDK did not run the command");
  } finally {
    stub.restore();
  }
});

test("sdkReportReader().locate with no mur on $PATH names it in murRefusal; another failure carries none", async () => {
  const saved = process.env.PATH;
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-no-mur-"));
  try {
    const p = makeTracksProject({ manifests: ["build"], stages: BUILD() });
    const dir = p.rosters.build;
    process.env.PATH = empty;
    const none = await sdkReportReader({ murBinary: path.join(empty, "mur") }).locate({ kind: "roster", dir, file: path.join(dir, "roster.yaml") }, null);
    assert.ok("murRefusal" in none, JSON.stringify(none));
  } finally {
    process.env.PATH = saved;
  }
  const stub = installMurStub();
  try {
    const location = await sdkReportReader({ murBinary: stub.bin }).locate(panelRoster(), null);
    assert.ok("problem" in location && !("murRefusal" in location), JSON.stringify(location));
  } finally {
    stub.restore();
  }
});

test("formatEntry: a chosen move names the deliverable that chose; any other routed entry is as before", () => {
  const ref = { cardId: "crd_x", number: 3, stage: "Triage" };
  const chosen = formatEntry({ kind: "routed", ...ref, to: "Build.standard", exit: "to_chosen", direction: "forward", chosenBy: { kind: "plan", name: "plan" } });
  assert.ok(chosen.endsWith('to Build.standard (to_chosen, forward) · chosen by plan "plan"'), chosen);
  const plain = formatEntry({ kind: "routed", ...ref, to: "Work", exit: "return_to", direction: "back", chosenBy: null });
  assert.ok(plain.endsWith("to Work (return_to, back)"), plain);
});

// ── A stage skipped by its skip_if ─────────────────────────────────────────

test("formatEntry: both bypassed lines, and formatQuiet counts bypassed", () => {
  const base = { kind: "bypassed" as const, cardId: "crd_x", number: 7, stage: "Build", to: "Test", rule: 'change is "proofs"' };
  assert.equal(formatEntry({ ...base, moved: true }), 'bypassed   card 7  Build  skip_if: change is "proofs"; to Test');
  assert.equal(formatEntry({ ...base, moved: false }), 'bypassed   card 7  Build  skip_if: change is "proofs"; waits to enter Test');
  assert.equal(ACTIVE_KINDS.has("bypassed"), true, "a tick that skips a stage is not idle, so transit run keeps going");
  const totals: TickTotals = {};
  addToTotals(totals, { entries: [{ ...base, moved: true }], idle: false });
  assert.equal(formatQuiet(totals), "quiet      0 dispatched, 0 advanced, 0 completed, 0 stalled, 1 bypassed");
});
