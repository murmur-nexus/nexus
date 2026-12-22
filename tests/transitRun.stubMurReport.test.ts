// The tool report of a roster whose one member is a capsule folder (a `source:` member), through
// the SDK and the stub mur: reported blocked, reported success, and no tool-report store, where
// the exit code decides. The report is the entry member's, looked up by its manifest.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { reportFile } from "./support/reportStore.js";
import { LEAD_SESSION, flagValue, nexus, project, reportStoreDir } from "./support/stubMurRun.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("tick: a run whose lead reports blocked stalls with its summary, read from the store mur names for the lead's manifest, by the entry member's session", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }, { name: "Check" }] }, [{ title: "Needs creds", stage: "Build" }]);
  const hostPath = reportStoreDir();
  stub.setExplainScope(p.manifest, { stateStores: [{ artifact: "murmur/tool-report", store: "stub-agent", host_path: hostPath }] });
  stub.setRun(p.roster, { sessionId: LEAD_SESSION, reportScope: p.manifest, report: reportFile(null, { outcome: "blocked", summary: "waiting on credentials from ops" }) });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);

  const [explain] = stub.explainScopeCalls();
  assert.equal(flagValue(explain, "--manifest"), p.manifest);
  assert.equal(stub.runCalls().length, 1);
  assert.equal(flagValue(stub.runCalls()[0], "--roster"), p.roster);
  const [task] = stub.receivedTasks();
  assert.match(tick.out, new RegExp(`^ended +card 1  Build  ${task.formationId} exit 0  reported blocked$`, "m"));
  assert.match(tick.out, /^stalled +card 1 {2}Build {2}waiting on credentials from ops$/m);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const card = p.cards[0];
    assert.equal((await board.getCard(card.cardId)).status, "stalled");
    const [item] = await board.needsHuman();
    assert.equal(item.reason, "waiting on credentials from ops");
    const lease = await board.getLease(card.cardId, "Build");
    const claimed = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-claimed")!;
    const report = (claimed.payload as { report: { sessionId: string; stateDir: string | null; problem: string | null } }).report;
    assert.equal(report.stateDir, hostPath);
    assert.equal(report.problem, null);
    assert.equal(lease?.formationId, task.formationId);
    assert.equal(report.sessionId, LEAD_SESSION);
    const [row] = await board.listReports(card.cardId);
    assert.deepEqual([row.outcome, (row.extra as { source: string }).source], ["blocked", "report"]);
    assert.equal((row.extra as { report: { path: string } }).report.path, path.join(hostPath, "reports", `${LEAD_SESSION}.json`));
  } finally {
    await board.close();
  }
});

test("tick: a reported success completes the card with its deliverable attached", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }] }, [{ title: "Write notes", stage: "Build" }]);
  const hostPath = reportStoreDir();
  stub.setExplainScope(p.manifest, { stateStores: [{ artifact: "local/tool-report", store: "notes", host_path: hostPath }] });
  stub.setRun(p.roster, {
    reportScope: p.manifest,
    report: reportFile(null, { outcome: "success", summary: "Notes written.", deliverables: [{ name: "notes", kind: "notes", uri: "notes.md" }] }),
  });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.match(tick.out, /exit 0 {2}reported success$/m);
  assert.match(tick.out, /^completed +card 1 {2}Build {2}complete$/m);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const deliverables = await board.listDeliverables(p.cards[0].cardId);
    assert.deepEqual(deliverables.map((d) => [d.name, d.kind, d.uri, d.producedBy]), [["notes", "notes", "notes.md", "Build"]]);
  } finally {
    await board.close();
  }
});

test("tick: a lead whose manifest has no tool-report store completes on exit 0, and the record says the exit code decided", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }] }, [{ title: "No reports", stage: "Build" }]);
  stub.setExplainScope(p.manifest, { stateStores: [{ artifact: "murmur/tool-memory", store: "mem", host_path: reportStoreDir() }] });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.match(tick.out, /exit 0 {2}no report; exit code decides$/m);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const card = p.cards[0];
    assert.equal((await board.getCard(card.cardId)).status, "complete");
    const [row] = await board.listReports(card.cardId);
    assert.equal((row.extra as { source: string }).source, "exit-code");
    const claimed = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-claimed")!;
    const report = (claimed.payload as { report: { stateDir: string | null; problem: string } }).report;
    assert.equal(report.stateDir, null);
    assert.match(report.problem, /^No report store for .*: no tool-report entry declares capabilities\.state/);
  } finally {
    await board.close();
  }
});
