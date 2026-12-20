// Stages that run more than one capsule, through the SDK and the stub mur: a fan_out stage's
// tracks, and a formation whose lead reports blocked or success.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { transitContextId } from "../src/transit/run/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { reportFile } from "./support/reportStore.js";
import { LEAD, LEAD_SESSION, flagValue, nexus, project, reportStoreDir } from "./support/stubMurRun.js";
import { makeTracksProject, rosterExec, seedCards, type RunProjectSpec } from "./support/transitRun.js";
import { READY } from "./fixtures/murDoctorJson.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("run: a fan_out stage runs each track as its own run on the card's one workspace, then joins and advances", async () => {
  stub = installMurStub();
  const p = makeTracksProject({
    manifests: ["security", "style"],
    stages: [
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
  const seededBoard = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(seededBoard, [{ title: "Review the change", stage: "Panel" }]);
  const { boardId } = await seededBoard.info();
  await seededBoard.close();

  const run = await nexus(["run", "--project", p.dir], p.dir);
  assert.equal(run.code, 0, run.out + run.err);

  const calls = stub.runCalls();
  assert.equal(calls.length, 2);
  const workspace = path.join(p.workspaceRoot, card.cardId);
  const byManifest = new Map(calls.map((argv) => [flagValue(argv, "--manifest"), argv]));
  const contexts: string[] = [];
  for (const track of ["security", "style"]) {
    const argv = byManifest.get(p.manifests[track]);
    assert.ok(argv, `a run --manifest for ${track}`);
    const contextId = transitContextId(boardId, card.cardId, `Panel.${track}`);
    assert.equal(flagValue(argv, "--context"), contextId);
    assert.equal(flagValue(argv, "--workdir"), workspace);
    contexts.push(contextId);
  }
  assert.notEqual(contexts[0], contexts[1]);

  const messages = stub.receivedMessages();
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((m) => m.contextId).sort(), [...contexts].sort());
  for (const m of messages) {
    const track = m.contextId === contexts[0] ? "security" : "style";
    assert.match(m.text, new RegExp(`Do the ${track} work\\.`));
  }

  assert.equal(run.out.match(/^dispatched +card 1 {2}Panel\.(security|style) {2}ses_/gm)?.length, 2, run.out);
  assert.match(run.out, /^joining +card 1 {2}Panel\.(security|style) {2}ended; waiting for (security|style)$/m);
  assert.match(run.out, /^joined +card 1 {2}Panel {2}join all: security success; style success$/m);
  assert.match(run.out, /^advanced +card 1 {2}Panel {2}to Merge$/m);
  assert.match(run.out.trimEnd().split("\n").pop()!, /^quiet +2 dispatched, 1 advanced, 0 completed, 0 stalled, 1 joined$/);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const now = await board.getCard(card.cardId);
    assert.deepEqual([now.stage, now.status], ["Merge", "idle"]);
    const reports = await board.listReports(card.cardId);
    assert.deepEqual(reports.map((r) => [r.track, r.visit, r.outcome]).sort(), [["security", 1, "success"], ["style", 1, "success"]]);
    assert.equal(await board.getLease(card.cardId, "Panel"), null);
  } finally {
    await board.close();
  }
});

/** A Panel roster stage, then Done; the stub names `hostPath` as the panel lead's tool-report store. */
async function panelProject(title: string, report: object, spec: Partial<RunProjectSpec> = {}) {
  const p = await project(
    { workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }, { name: "Done", roster: null }], ...spec },
    [{ title, stage: "Panel" }],
  );
  const rosterDir = path.join(p.dir, "rosters", "panel");
  const hostPath = reportStoreDir();
  stub!.setDoctor(rosterDir, { exit: 0, stdout: READY });
  stub!.setExplainScope(LEAD, { stateStores: [{ artifact: "local/tool-report", store: "demo-lead", host_path: hostPath }] });
  stub!.setRun(rosterDir, { sessionId: LEAD_SESSION, name: "demo-lead", reportScope: LEAD, report });
  return { ...p, rosterDir, hostPath };
}

test("tick: a formation whose lead reports blocked stalls with the lead's summary, read from the store mur names for the entry member", async () => {
  stub = installMurStub();
  const p = await panelProject("Discuss the plan", reportFile(null, { outcome: "blocked", summary: "Blocked by marker." }));
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);

  const [explain, ...more] = stub.explainScopeCalls();
  assert.equal(more.length, 0);
  assert.ok(explain.includes("--capsule=local/demo-lead"), explain.join(" "));
  assert.ok(explain.includes("--capsule-version=0.1.0"), explain.join(" "));
  assert.equal(flagValue(explain, "--workdir"), p.rosterDir);
  assert.match(tick.out, /^ended +card 1 {2}Panel {2}frm_[0-9a-f]+ exit 0 {2}reported blocked$/m);
  assert.match(tick.out, /^stalled +card 1 {2}Panel {2}Blocked by marker\.$/m);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const card = p.cards[0];
    const now = await board.getCard(card.cardId);
    assert.deepEqual([now.stage, now.status], ["Panel", "stalled"]);
    const [item] = await board.needsHuman();
    assert.equal(item.reason, "Blocked by marker.");
    // A formation's lease holds its formation id; the entry member's session is in the claim.
    const lease = await board.getLease(card.cardId, "Panel");
    assert.match(lease!.formationId!, /^frm_[0-9a-f]{32}$/);
    const claimed = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-claimed")!;
    assert.deepEqual((claimed.payload as { report: unknown }).report, { sessionId: LEAD_SESSION, stateDir: p.hostPath, problem: null });
    const [row, ...rows] = await board.listReports(card.cardId);
    assert.equal(rows.length, 0);
    assert.equal(row.outcome, "blocked");
    assert.equal((row.extra as { source: string }).source, "report");
    assert.equal(row.formationId, lease!.formationId);
    assert.equal((row.extra as { report: { path: string } }).report.path, path.join(p.hostPath, "reports", `${LEAD_SESSION}.json`));
  } finally {
    await board.close();
  }
});

test("tick: a formation whose lead reports success advances with its deliverable and note attached", async () => {
  stub = installMurStub();
  const p = await panelProject(
    "Answer the question",
    reportFile(null, {
      outcome: "success",
      summary: "worker said: yes",
      deliverables: [{ name: "answer", kind: "draft", uri: "file:///tmp/answer.md" }],
      notes_for: [{ stage: "Done", body: "ship it" }],
    }),
    { deliverableKinds: ["draft"] },
  );
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.match(tick.out, /exit 0 {2}reported success$/m);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const card = p.cards[0];
    const now = await board.getCard(card.cardId);
    assert.deepEqual([now.stage, now.status], ["Done", "idle"]);
    const [row] = await board.listReports(card.cardId, { stage: "Panel" });
    assert.equal((row.extra as { source: string }).source, "report");
    assert.equal(row.summary, "worker said: yes");
    const deliverables = await board.listDeliverables(card.cardId);
    assert.deepEqual(deliverables.map((d) => [d.name, d.kind, d.producedBy]), [["answer", "draft", "Panel"]]);
    const notes = await board.listStageNotes(card.cardId);
    assert.deepEqual(notes.map((n) => [n.stage, n.originStage, n.body]), [["Done", "Panel", "ship it"]]);
  } finally {
    await board.close();
  }
});
