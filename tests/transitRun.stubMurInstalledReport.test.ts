// The tool report of a roster whose one member is an installed capsule, through the SDK and the
// stub mur: reported blocked, and reported success. The report is the entry member's.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { reportFile } from "./support/reportStore.js";
import { INSTALLED, INSTALLED_KEY, LEAD_SESSION, cardEvents, flagValue, installedProject, nexus, project, reportStoreDir } from "./support/stubMurRun.js";
import { READY } from "./fixtures/murDoctorJson.js";

/** The folder under `rosters/` of makeRunProject's one member roster of INSTALLED. */
const INSTALLED_ROSTER = "installed-local-stub-agent-0-1-0";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("tick: an installed capsule reporting blocked stalls with its summary, read from the store mur names for it", async () => {
  stub = installMurStub();
  const p = await installedProject(stub);
  const card = p.cards[0];
  const hostPath = reportStoreDir();
  stub.setExplainScope(INSTALLED_KEY, { stateStores: [{ artifact: "local/tool-report", store: "stub-agent", host_path: hostPath }] });
  const rosterDir = path.join(p.dir, "rosters", INSTALLED_ROSTER);
  stub.setRun(rosterDir, { sessionId: LEAD_SESSION, reportScope: INSTALLED_KEY, report: reportFile(null, { outcome: "blocked", summary: "waiting on credentials from ops" }) });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);

  const workspace = path.join(p.workspaceRoot, card.cardId);
  const explains = stub.explainScopeCalls();
  assert.ok(explains.length >= 1);
  for (const argv of explains) {
    assert.equal(flagValue(argv, "--capsule"), "local/stub-agent");
    assert.equal(flagValue(argv, "--capsule-version"), "0.1.0");
    // A roster's lookup is in the roster's folder, the formation's project directory.
    assert.equal(flagValue(argv, "--workdir"), rosterDir);
    assert.equal(flagValue(argv, "--manifest"), undefined);
  }
  assert.equal(flagValue(stub.runCalls()[0], "--workdir"), workspace);
  const [task] = stub.receivedTasks();
  assert.match(tick.out, new RegExp(`^ended +card 1  Build  ${task.formationId} exit 0  reported blocked$`, "m"));
  assert.match(tick.out, /^stalled +card 1 {2}Build {2}waiting on credentials from ops$/m);

  const claimed = (await cardEvents(p.dir, card.cardId)).find((e) => e.kind === "card-claimed")!;
  const report = (claimed.payload as { report: { sessionId: string; stateDir: string | null; problem: string | null } }).report;
  assert.deepEqual(report, { sessionId: LEAD_SESSION, stateDir: hostPath, problem: null });
  const board = await openBoard({ projectDir: p.dir });
  try {
    assert.equal((await board.getCard(card.cardId)).status, "stalled");
    const [row] = await board.listReports(card.cardId);
    assert.deepEqual([row.outcome, (row.extra as { source: string }).source], ["blocked", "report"]);
  } finally {
    await board.close();
  }
});

test("tick: an installed capsule reporting success completes the card with its deliverable attached", async () => {
  stub = installMurStub();
  stub.setDoctor(INSTALLED_KEY, { exit: 0, stdout: READY });
  const p = await project({ stages: [{ name: "Build", roster: INSTALLED }] }, [{ title: "Write notes", stage: "Build" }]);
  const hostPath = reportStoreDir();
  stub.setExplainScope(INSTALLED_KEY, { stateStores: [{ artifact: "local/tool-report", store: "notes", host_path: hostPath }] });
  stub.setRun(path.join(p.dir, "rosters", INSTALLED_ROSTER), {
    reportScope: INSTALLED_KEY,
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
