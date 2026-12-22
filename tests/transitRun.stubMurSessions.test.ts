// The session a one member roster run started, recorded at launch (9ec3df39), with the records
// directory its readiness line names. A team's workers are in transitRun.stubMurTeamSessions.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { sdkRunLauncher } from "../src/transit/run/index.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { INSTALLED, cardEvents, nexus, project, psCalls } from "./support/stubMurRun.js";
import { makeRunProject } from "./support/transitRun.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("launchFormation: a one member roster's session, a capsule folder or an installed capsule, takes its records directory from the readiness line and reads no ps listing", async () => {
  const s = installMurStub();
  stub = s;
  const p = makeRunProject({ stages: [{ name: "Build" }, { name: "Installed", roster: INSTALLED }] });
  const briefingFile = path.join(p.dir, "briefing.md");
  fs.writeFileSync(briefingFile, "hi");
  const sessionId = "ses_51000000000000000000000000000e";
  for (const rosterDir of [p.roster, path.join(p.dir, "rosters", "installed-local-stub-agent-0-1-0")]) {
    s.setRun(rosterDir, { sessionId });
    const from: number = s.calls().length;
    const launched = await sdkRunLauncher().launchFormation({ rosterDir, workdir: p.dir, contextId: "ctx_1", deadlineSecs: 30, briefingFile });
    assert.equal(psCalls(s, from), 0, "a roster with no peers reads no listing");
    assert.deepEqual(launched.sessions, [
      { member: "lead", entry: true, sessionId, recordsDir: `/nowhere/${sessionId}`, workdirRoot: p.dir, capsule: "stub-capsule", version: "0.1.0" },
    ]);
    await launched.ended;
  }
});

test("tick: a one member roster stage records its session on formation-start; a script run records no sessions key", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }, { name: "Check", script: { apply: "true" } }, { name: "Done", roster: null }] }, [
    { title: "Records", stage: "Build" },
  ]);
  const sessionId = "ses_b1000000000000000000000000000d";
  stub.setRun(p.roster, { sessionId });
  const run = await nexus(["run", "--project", p.dir], p.dir);
  assert.equal(run.code, 0, run.out + run.err);
  const events = await cardEvents(p.dir, p.cards[0].cardId);
  const started = events.find((e) => e.kind === "formation-start")!;
  assert.deepEqual((started.payload as { sessions: unknown }).sessions, [
    { member: "lead", entry: true, sessionId, recordsDir: `/nowhere/${sessionId}`, workdirRoot: path.join(p.workspaceRoot, p.cards[0].cardId), capsule: "stub-capsule", version: "0.1.0" },
  ]);
  const script = events.find((e) => e.kind === "script-started")!;
  assert.equal("sessions" in (script.payload as object), false);
});
