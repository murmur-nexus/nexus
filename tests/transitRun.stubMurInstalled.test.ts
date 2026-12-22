// A roster whose one member is an installed capsule, through the SDK and the stub mur: the flags
// its run gets, and a capsule with no tool-report store, where the exit code decides.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { transitContextId } from "../src/transit/run/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { INSTALLED, INSTALLED_KEY, cardEvents, flagValue, installedProject, nexus, project, reportStoreDir } from "./support/stubMurRun.js";
import { READY } from "./fixtures/murDoctorJson.js";

/** The folder under `rosters/` of makeRunProject's one member roster of INSTALLED. */
const INSTALLED_ROSTER = "installed-local-stub-agent-0-1-0";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("run: a roster whose one member is an installed capsule runs by --roster with its workspace, context id and deadline, its briefing in --task", async () => {
  stub = installMurStub();
  const p = await installedProject(stub);
  const card = p.cards[0];
  const rosterDir = path.join(p.dir, "rosters", INSTALLED_ROSTER);
  const run = await nexus(["run", "--project", p.dir], p.dir);
  assert.equal(run.code, 0, run.out + run.err);

  const [argv, ...more] = stub.runCalls();
  assert.equal(more.length, 0);
  const workspace = path.join(p.workspaceRoot, card.cardId);
  const contextId = transitContextId(p.boardId, card.cardId, "Build");
  assert.ok(argv.includes("--json"));
  assert.equal(flagValue(argv, "--roster"), rosterDir);
  for (const gone of ["--capsule", "--capsule-version", "--manifest"]) assert.equal(flagValue(argv, gone), undefined, gone);
  assert.equal(flagValue(argv, "--workdir"), workspace);
  assert.equal(flagValue(argv, "--context"), contextId);
  assert.equal(flagValue(argv, "--deadline"), "300");

  assert.deepEqual(stub.receivedMessages(), [], "nothing goes over A2A");
  const [task, ...tasks] = stub.receivedTasks();
  assert.equal(tasks.length, 0);
  assert.match(task.task, /Card 1: Teach the dog to fetch/);

  const events = await cardEvents(p.dir, card.cardId);
  assert.deepEqual(events.slice(0, 3).map((e) => e.kind), ["capsule-starting", "formation-start", "card-claimed"]);
  const [starting, started] = events;
  // An installed member's model is in its installed manifest, which nexus does not read.
  const memberSettings = [{ name: "lead", entry: true, model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null }];
  assert.deepEqual(starting.payload, { track: "Build", fence: 1, visit: 1, roster: rosterDir, members: 1, memberSettings });
  const { startedAt, readyAt, launchMs, sessions, ...ready } = started.payload as Record<string, unknown>;
  assert.deepEqual(ready, { track: "Build", fence: 1, formationId: task.formationId, roster: rosterDir, members: 1, memberSettings, workspace, contextId });
  const entryId = (sessions as { sessionId: string }[])[0]?.sessionId ?? "";
  assert.match(entryId, /^ses_[0-9a-f]{32}$/);
  assert.deepEqual(sessions, [
    { member: "lead", entry: true, sessionId: entryId, recordsDir: `/nowhere/${entryId}`, workdirRoot: workspace, capsule: "stub-capsule", version: "0.1.0" },
  ]);
  assert.ok(typeof startedAt === "number" && typeof readyAt === "number" && typeof launchMs === "number", JSON.stringify(started.payload));
  assert.equal(launchMs, readyAt - startedAt);
  assert.ok(starting.at <= startedAt && startedAt <= readyAt, JSON.stringify({ starting: starting.at, startedAt, readyAt }));
  assert.match(run.out, /^dispatched +card 1 {2}Build {2}frm_\S+ {2}started \d\d:\d\d:\d\d\.\d{3} UTC {2}launch \d+\.\d\ds {2}fence 1 {2}deadline 300s \(mur\)/m);
  assert.doesNotMatch(run.out, /^skipped/m);
  assert.match(run.out, /^advanced +card 1 {2}Build {2}to Done$/m);
});

test("tick: an installed capsule with no tool-report store completes on exit 0, and the record says the exit code decided", async () => {
  stub = installMurStub();
  stub.setDoctor(INSTALLED_KEY, { exit: 0, stdout: READY });
  const p = await project({ stages: [{ name: "Build", roster: INSTALLED }] }, [{ title: "No reports", stage: "Build" }]);
  stub.setExplainScope(INSTALLED_KEY, { stateStores: [{ artifact: "murmur/tool-memory", store: "mem", host_path: reportStoreDir() }] });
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
    assert.ok(report.problem.includes("No report store for local/stub-agent@0.1.0"), report.problem);
  } finally {
    await board.close();
  }
});
