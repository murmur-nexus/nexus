// An installed capsule through the SDK and the stub mur: the flags its run gets, and a capsule
// with no tool-report store, where the exit code decides.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { transitContextId } from "../src/transit/run/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { INSTALLED, INSTALLED_KEY, cardEvents, flagValue, installedProject, nexus, project, reportStoreDir } from "./support/stubMurRun.js";
import { READY } from "./fixtures/murDoctorJson.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("run: an installed capsule gets --capsule and --capsule-version, its workspace, context id and deadline, then its briefing over A2A", async () => {
  stub = installMurStub();
  const p = await installedProject(stub);
  const card = p.cards[0];
  const run = await nexus(["run", "--project", p.dir], p.dir);
  assert.equal(run.code, 0, run.out + run.err);

  const [argv, ...more] = stub.runCalls();
  assert.equal(more.length, 0);
  const workspace = path.join(p.workspaceRoot, card.cardId);
  const contextId = transitContextId(p.boardId, card.cardId, "Build");
  assert.ok(argv.includes("--json"));
  assert.equal(flagValue(argv, "--capsule"), "local/stub-agent");
  assert.equal(flagValue(argv, "--capsule-version"), "0.1.0");
  assert.equal(flagValue(argv, "--manifest"), undefined);
  assert.equal(flagValue(argv, "--workdir"), workspace);
  assert.equal(flagValue(argv, "--context"), contextId);
  assert.equal(flagValue(argv, "--deadline"), "300");

  const messages = stub.receivedMessages();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].contextId, contextId);
  assert.match(messages[0].text, /Card 1: Teach the dog to fetch/);

  const events = await cardEvents(p.dir, card.cardId);
  assert.deepEqual(events.slice(0, 3).map((e) => e.kind), ["capsule-starting", "capsule-spawned", "card-claimed"]);
  const [starting, spawned] = events;
  assert.deepEqual(starting.payload, { track: "Build", fence: 1, visit: 1, capsule: "local/stub-agent", version: "0.1.0", model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null });
  const { startedAt, readyAt, launchMs, sessions, ...ready } = spawned.payload as Record<string, unknown>;
  assert.deepEqual(ready, { track: "Build", fence: 1, sessionId: messages[0].sessionId, capsule: "local/stub-agent", version: "0.1.0", model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null });
  // `ps --json` lists nothing here, so the records directory is not known; the run still advances.
  assert.deepEqual(sessions, [
    { member: null, entry: true, sessionId: messages[0].sessionId, recordsDir: null, workdirRoot: workspace, capsule: "stub-capsule", version: "0.1.0" },
  ]);
  assert.ok(typeof startedAt === "number" && typeof readyAt === "number" && typeof launchMs === "number", JSON.stringify(spawned.payload));
  assert.equal(launchMs, readyAt - startedAt);
  // The ready mark is read before the briefing reaches the door.
  assert.ok(starting.at <= startedAt && startedAt <= readyAt && readyAt <= messages[0].at, JSON.stringify({ starting: starting.at, startedAt, readyAt, sent: messages[0].at }));
  assert.match(run.out, /^dispatched +card 1 {2}Build {2}ses_\S+ {2}started \d\d:\d\d:\d\d\.\d{3} UTC {2}launch \d+\.\d\ds {2}fence 1 {2}deadline 300s \(mur\)/m);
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
