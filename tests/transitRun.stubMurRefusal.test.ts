// Runs that fail or are refused through the SDK and the stub mur: a run that exits 1, a roster
// whose installed member mur cannot find (E-RUN-008), and a member's effort word the driver does
// not take (E-RUN-070).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { cardEvents, flagValue, installedProject, nexus, project } from "./support/stubMurRun.js";
import { makeTracksProject, rosterExec, seedCards } from "./support/transitRun.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("tick: a run that exits 1 stalls its card with mur's first error line", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }, { name: "Check" }] }, [{ title: "Fails", stage: "Build" }]);
  stub.setRun(p.roster, { exit: 1, stderr: "[mur run] starting\nerror[E-RUN-040]: the task failed\nhint: read the trace" });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.match(tick.out, /^stalled +card 1 {2}Build {2}run frm_[0-9a-f]+ ended with exit code 1: error\[E-RUN-040\]: the task failed$/m);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [report] = await board.listReports(p.cards[0].cardId);
    assert.equal(report.outcome, "failed");
    assert.equal((report.extra as { source: string }).source, "exit-code");
    assert.equal((await board.getCard(p.cards[0].cardId)).status, "stalled");
  } finally {
    await board.close();
  }
});

test("tick: a roster whose installed member mur cannot find stalls with mur's E-RUN-008 line and is launched once", async () => {
  stub = installMurStub();
  const p = await installedProject(stub);
  stub.setRun(path.join(p.dir, "rosters", "installed-local-stub-agent-0-1-0"), { refuse: "error[E-RUN-008]: capsule 'local/stub-agent@0.1.0' is not installed: run mur install" });
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  assert.equal(stub.runCalls().length, 1);
  const stalled = (await cardEvents(p.dir, p.cards[0].cardId)).find((e) => e.kind === "card-stalled");
  const reason = (stalled?.payload as { reason: string }).reason;
  assert.ok(reason.startsWith("the run did not start:"), reason);
  assert.ok(reason.includes("error[E-RUN-008]"), reason);
});

test("tick: an effort word the driver does not take stalls with mur's E-RUN-070 line; the roster runs as written, with no copy", async () => {
  stub = installMurStub();
  const p = makeTracksProject({
    manifests: ["writer"],
    stages: [
      { name: "Check", executor: rosterExec("writer"), advance_on: "executor_success" },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  // The member's own effort, over its manifest's (members[].effort).
  const rosterFile = path.join(p.rosters.writer, "roster.yaml");
  fs.appendFileSync(rosterFile, "    effort: turbo\n");
  const rosterText = fs.readFileSync(rosterFile, "utf8");
  const manifestText = fs.readFileSync(p.manifests.writer, "utf8");
  const seededBoard = await openBoard({ projectDir: p.dir });
  const [card] = await seedCards(seededBoard, [{ title: "Think hard", stage: "Check" }]);
  await seededBoard.close();
  // The shape of mur's own refusal (murmur's diagnostics reference, E-RUN-070); nexus passes it through unparsed.
  const line = "error[E-RUN-070]: inference.effort is 'turbo', which driver murmur/driver-stub@0.1.0 does not take for model 'stub'; it takes: low, high";
  stub.setRun(p.rosters.writer, { refuse: line });

  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);
  const calls = stub.runCalls();
  assert.equal(calls.length, 1);
  assert.equal(flagValue(calls[0], "--roster"), p.rosters.writer);
  assert.equal(fs.readFileSync(rosterFile, "utf8"), rosterText, "the roster is never written");
  assert.equal(fs.readFileSync(p.manifests.writer, "utf8"), manifestText, "the manifest is never written");

  const events = await cardEvents(p.dir, card.cardId);
  const stalled = events.find((e) => e.kind === "card-stalled");
  const reason = (stalled?.payload as { reason: string }).reason;
  assert.ok(reason.startsWith("the run did not start:"), reason);
  assert.ok(reason.includes("error[E-RUN-070]: inference.effort is 'turbo'"), reason);
  const starting = events.find((e) => e.kind === "capsule-starting");
  const payload = starting?.payload as { memberSettings: unknown; launchCopy?: unknown };
  assert.deepEqual(payload.memberSettings, [
    { name: "lead", entry: true, model: "stub", modelFrom: "manifest", effort: "turbo", effortFrom: "roster", thinking: null, thinkingFrom: null },
  ]);
  assert.equal(payload.launchCopy, undefined);
  fs.rmSync(p.dir, { recursive: true, force: true });
  fs.rmSync(p.workspaceRoot, { recursive: true, force: true });
});
