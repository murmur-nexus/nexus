// `nexus transit run|tick` end to end through the SDK, with the stub mur serving each run
// from its own process: a one member roster, a multi-member roster, and a card held back by a
// dependency. The other `transitRun.stubMur*` files cover the rest.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { transitContextId } from "../src/transit/run/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { flagValue, nexus, project } from "./support/stubMurRun.js";
import { READY } from "./fixtures/murDoctorJson.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("run: a one member roster gets --roster, its workspace, context id and deadline, and its briefing in --task", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }, { name: "Done", roster: null }] }, [{ title: "Teach the dog to sit", stage: "Build" }]);
  const card = p.cards[0];
  const run = await nexus(["run", "--project", p.dir], p.dir);
  assert.equal(run.code, 0, run.out + run.err);

  const [argv, ...more] = stub.runCalls();
  assert.equal(more.length, 0);
  const workspace = path.join(p.workspaceRoot, card.cardId);
  const contextId = transitContextId(p.boardId, card.cardId, "Build");
  assert.ok(argv.includes("--json"));
  assert.equal(flagValue(argv, "--roster"), p.roster);
  assert.equal(flagValue(argv, "--manifest"), undefined);
  assert.equal(flagValue(argv, "--workdir"), workspace);
  assert.equal(flagValue(argv, "--context"), contextId);
  assert.equal(flagValue(argv, "--deadline"), "300");

  assert.deepEqual(stub.receivedMessages(), [], "nothing goes over A2A");
  const tasks = stub.receivedTasks();
  assert.equal(tasks.length, 1);
  assert.match(tasks[0].task, /Card 1: Teach the dog to sit/);
  assert.ok(tasks[0].task.includes(workspace));

  const board = await openBoard({ projectDir: p.dir });
  try {
    const lease = await board.getLease(card.cardId, "Build");
    assert.equal(lease?.formationId, tasks[0].formationId);
    assert.equal(lease?.daemonId, null);
    const now = await board.getCard(card.cardId);
    assert.equal(now.stage, "Done");
    assert.equal(now.status, "idle");
  } finally {
    await board.close();
  }
  assert.match(run.out, /^dispatched +card 1 {2}Build {2}frm_/m);
  assert.match(run.out, new RegExp(`^ended +card 1  Build  ${tasks[0].formationId} exit 0  no report; exit code decides$`, "m"));
  assert.match(run.out, /^advanced +card 1 {2}Build {2}to Done$/m);
  assert.match(run.out.trimEnd().split("\n").pop()!, /^quiet +1 dispatched, 1 advanced, 0 completed, 0 stalled$/);
});

test("tick: a multi-member stage gets --roster, --task naming the briefing file, --deadline and --context; no --workdir without a workspace", async () => {
  stub = installMurStub();
  const p = await project(
    { workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }, { name: "Done", roster: null }] },
    [{ title: "Review as a panel", stage: "Panel" }],
  );
  const rosterDir = path.join(p.dir, "rosters", "panel");
  stub.setDoctor(rosterDir, { exit: 0, stdout: READY });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);

  const [argv] = stub.runCalls();
  assert.equal(flagValue(argv, "--roster"), rosterDir);
  assert.ok(argv.includes("--json"));
  const task = flagValue(argv, "--task")!;
  assert.ok(task.startsWith(path.join(os.tmpdir(), "nexus-transit-briefings") + path.sep), task);
  assert.equal(flagValue(argv, "--deadline"), "300");
  assert.equal(flagValue(argv, "--workdir"), undefined);
  const contextId = flagValue(argv, "--context")!;
  assert.match(contextId, /^ctx_[0-9a-f]{32}$/);

  const [received] = stub.receivedTasks();
  assert.match(received.task, /Card 1: Review as a panel/);
  assert.match(received.task, /none: this stage runs without a workspace/);
  assert.equal(fs.existsSync(task), false);

  const board = await openBoard({ projectDir: p.dir });
  try {
    const lease = await board.getLease(p.cards[0].cardId, "Panel");
    assert.equal(lease?.formationId, received.formationId);
    assert.match(lease!.formationId!, /^frm_[0-9a-f]{32}$/);
    assert.equal(lease?.capsules, 2);
    assert.equal((await board.getCard(p.cards[0].cardId)).stage, "Done");
    const events = await board.listEvents({ cardId: p.cards[0].cardId });
    assert.deepEqual(events.map((e) => e.kind), ["capsule-starting", "formation-start", "card-claimed", "formation-stop", "card-reported", "card-advanced"]);
    const installed = (name: string, entry: boolean) => ({ name, entry, model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null });
    const memberSettings = [installed("lead", true), installed("worker", false)];
    assert.deepEqual(events[0].payload, { track: "Panel", fence: 1, visit: 1, roster: rosterDir, members: 2, memberSettings });
    const { startedAt, readyAt, launchMs, sessions, ...start } = events[1].payload as Record<string, number> & { sessions: { sessionId: string }[] };
    assert.deepEqual(start, { track: "Panel", fence: 1, formationId: received.formationId, roster: rosterDir, members: 2, memberSettings, workspace: null, contextId });
    // The stub's roster run has no peers: the entry member alone, as its readiness line named it.
    const entryId = sessions[0]?.sessionId ?? "";
    assert.deepEqual(sessions, [
      { member: "lead", entry: true, sessionId: entryId, recordsDir: `/nowhere/${entryId}`, workdirRoot: rosterDir, capsule: "stub-capsule", version: "0.1.0" },
    ]);
    assert.match(entryId, /^ses_[0-9a-f]{32}$/);
    assert.ok(events[0].at <= startedAt && startedAt <= readyAt && launchMs === readyAt - startedAt, JSON.stringify(events[1].payload));
    assert.equal((events[2].payload as Record<string, unknown>).contextId, contextId);
    assert.equal((events[3].payload as { formationId: string; exitCode: number }).formationId, received.formationId);
    assert.equal((events[3].payload as { exitCode: number }).exitCode, 0);
  } finally {
    await board.close();
  }
});

test("tick: a card behind an unfinished dependency prints one waiting line with its one reason", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }] }, [
    { title: "Lay the foundation", stage: "Build" },
    { title: "Raise the walls", stage: "Build", dependsOn: [0] },
  ]);
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  const lines = tick.out.split("\n").filter((l) => l.startsWith("waiting"));
  assert.deepEqual(lines, [
    'waiting    card 2  Build  dependencies: 1 of 1 dependencies has not cleared Build; held by #1 "Lay the foundation" (Build); released when each has moved past Build',
  ]);
  assert.equal(stub.runCalls().length, 1);
});
