// The sessions a team run started, recorded at launch (9ec3df39): its lead and workers on
// formation-start, and the one `ps --json` read that names the workers' records directories.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { sdkRunLauncher } from "../src/transit/run/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { LEAD_SESSION, WORKER_A, WORKER_B, cardEvents, nexus, project, psCalls, teamRun } from "./support/stubMurRun.js";
import { makeRunProject } from "./support/transitRun.js";
import { READY } from "./fixtures/murDoctorJson.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("tick: a team stage records its lead and both workers on formation-start", async () => {
  stub = installMurStub();
  const p = await project(
    { workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }, { name: "Done", roster: null }] },
    [{ title: "Review as a team", stage: "Panel" }],
  );
  const rosterDir = path.join(p.dir, "rosters", "panel");
  stub.setDoctor(rosterDir, { exit: 0, stdout: READY });
  const dirs = teamRun(stub, rosterDir);
  const tick = await nexus(["tick", "--project", p.dir], p.dir);
  assert.equal(tick.code, 0, tick.out + tick.err);

  const events = await cardEvents(p.dir, p.cards[0].cardId);
  const start = events.find((e) => e.kind === "formation-start")!;
  const sessions = (start.payload as { sessions: unknown[] }).sessions;
  assert.deepEqual(sessions, [
    { member: "lead", entry: true, sessionId: LEAD_SESSION, recordsDir: `/nowhere/${LEAD_SESSION}`, workdirRoot: rosterDir, capsule: "stub-capsule", version: "0.1.0" },
    { member: "worker-a", entry: false, sessionId: WORKER_A, recordsDir: dirs.a, workdirRoot: "/frm/worker-a", capsule: "demo-worker", version: "0.2.0" },
    { member: "worker-b", entry: false, sessionId: WORKER_B, recordsDir: dirs.b, workdirRoot: "/frm/worker-b", capsule: "demo-worker", version: "0.2.0" },
  ]);

});

test("launchFormation: one ps --json read gives the peers' records directories; none without peers; a refused read leaves them null", async () => {
  stub = installMurStub();
  const p = makeRunProject({ workspace: "none", stages: [{ name: "Panel", roster: { path: "../../rosters/panel" } }] });
  const rosterDir = path.join(p.dir, "rosters", "panel");
  const briefingFile = path.join(p.dir, "briefing.md");
  fs.writeFileSync(briefingFile, "go");
  const dirs = teamRun(stub, rosterDir);
  let from = stub.calls().length;
  const team = await sdkRunLauncher().launchFormation({ rosterDir, workdir: null, contextId: "ctx-team", deadlineSecs: 30, briefingFile });
  assert.equal(psCalls(stub, from), 1);
  assert.deepEqual(team.sessions.map((s) => [s.member, s.recordsDir]), [["lead", `/nowhere/${LEAD_SESSION}`], ["worker-a", dirs.a], ["worker-b", dirs.b]]);
  await team.ended;

  stub.setRun(rosterDir, { sessionId: LEAD_SESSION });
  from = stub.calls().length;
  const alone = await sdkRunLauncher().launchFormation({ rosterDir, workdir: null, contextId: "ctx-team", deadlineSecs: 30, briefingFile });
  assert.equal(psCalls(stub, from), 0, "a team with no peers reads no listing");
  assert.equal(alone.sessions.length, 1);
  await alone.ended;
  stub.restore();

  stub = installMurStub({ commands: { ps: { exit: 1, stderr: "error[E-RUN-099]: cannot list\n" } } });
  teamRun(stub, rosterDir);
  const refused = await sdkRunLauncher().launchFormation({ rosterDir, workdir: null, contextId: "ctx-team", deadlineSecs: 30, briefingFile });
  assert.deepEqual(
    refused.sessions.map((s) => [s.member, s.recordsDir, s.capsule, s.version, s.workdirRoot]),
    [
      ["lead", `/nowhere/${LEAD_SESSION}`, "stub-capsule", "0.1.0", rosterDir],
      ["worker-a", null, null, null, "/frm/worker-a"],
      ["worker-b", null, null, null, "/frm/worker-b"],
    ],
  );
  await refused.ended;
});
