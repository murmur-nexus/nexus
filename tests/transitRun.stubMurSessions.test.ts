// The session a single run started, recorded at launch (9ec3df39), with the records directory
// `ps --json` names for it.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { sdkRunLauncher } from "../src/transit/run/index.js";
import { installMurStub, runningCapsule, type InstalledMurStub } from "./support/murStub.js";
import { INSTALLED_KEY, cardEvents, nexus, project, psCalls, recordsDir } from "./support/stubMurRun.js";
import { makeRunProject } from "./support/transitRun.js";

let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});

test("launchSingle: a manifest or installed capsule's one session takes its records directory from the ps read the briefing already makes", async () => {
  const s = installMurStub();
  stub = s;
  const p = makeRunProject({ stages: [{ name: "Build" }] });
  const records = recordsDir("ses_single");
  const sessionId = "ses_51000000000000000000000000000e";
  s.setRunning([runningCapsule({ session_id: sessionId, records_dir: records })]);
  const targets: [string, { manifestPath: string } | { installed: { name: string; version: string } }][] = [
    [p.manifest!, { manifestPath: p.manifest! }],
    [INSTALLED_KEY, { installed: { name: "local/stub-agent", version: "0.1.0" } }],
  ];
  for (const [key, target] of targets) {
    s.setRun(key, { sessionId });
    const from: number = s.calls().length;
    const launched = await sdkRunLauncher().launchSingle({ ...target, workdir: p.dir, contextId: "ctx_1", deadlineSecs: 30, briefing: "hi" });
    // As many as before sessions were recorded: the SDK's own read after spawning, and the briefing's.
    assert.equal(psCalls(s, from), 2);
    assert.deepEqual(launched.sessions, [
      { member: null, entry: true, sessionId, recordsDir: records, workdirRoot: p.dir, capsule: "stub-capsule", version: "0.1.0" },
    ]);
    await launched.ended;
  }
});

test("tick: a manifest stage records its session with the records directory ps names; a script run records no sessions key", async () => {
  stub = installMurStub();
  const p = await project({ stages: [{ name: "Build" }, { name: "Check", script: { apply: "true" } }, { name: "Done", roster: null }] }, [
    { title: "Records", stage: "Build" },
  ]);
  const records = recordsDir("ses_build");
  const sessionId = "ses_b1000000000000000000000000000d";
  stub.setRun(p.manifest, { sessionId });
  stub.setRunning([runningCapsule({ session_id: sessionId, records_dir: records })]);
  const run = await nexus(["run", "--project", p.dir], p.dir);
  assert.equal(run.code, 0, run.out + run.err);
  const events = await cardEvents(p.dir, p.cards[0].cardId);
  const spawned = events.find((e) => e.kind === "capsule-spawned")!;
  assert.deepEqual((spawned.payload as { sessions: unknown }).sessions, [
    { member: null, entry: true, sessionId, recordsDir: records, workdirRoot: path.join(p.workspaceRoot, p.cards[0].cardId), capsule: "stub-capsule", version: "0.1.0" },
  ]);
  const script = events.find((e) => e.kind === "script-started")!;
  assert.equal("sessions" in (script.payload as object), false);
});
