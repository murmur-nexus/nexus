// resolveResume over both session roots of the project folder, and the picker's
// running capsules no conversation accounts for. Split from sessionResolution.test.ts
// so neither file nears the runner's per-file limit.
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import path from "node:path";

import { resolveResume } from "../src/resumeResolution.js";
import { startFakeDoor } from "./support/fakeDoor.js";
import { installMurStub, listedSession, runningCapsule, type InstalledMurStub } from "./support/murStub.js";
import { makeFixture as makeResolutionFixture, type FixtureSession } from "./support/resolutionFixture.js";

// ── Fixture helpers ───────────────────────────────────────────────────────────

function makeFixture(record: string, sessions: FixtureSession[]): { home: string; workdir: string } {
  return makeResolutionFixture(mur, record, sessions);
}

let prevHome: string | undefined;
let cleanupDirs: string[] = [];
let mur: InstalledMurStub;

beforeEach(() => {
  prevHome = process.env.HOME;
  mur = installMurStub();
});

afterEach(() => {
  mur.restore();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
  cleanupDirs = [];
});

// The same fixture with every session filed under the second session root,
// `<workdir>/workdir`, as a bare `mur run` in the project folder files them. Saved
// turns stay under the project folder, where nexus keeps them.
function useNestedFixture(record: string, sessions: FixtureSession[]): string {
  const { home, workdir } = makeFixture(record, sessions);
  cleanupDirs.push(home, workdir);
  mur.setListing(workdir, []);
  mur.setListing(
    path.join(workdir, "workdir"),
    [...sessions]
      .sort((a, b) => b.createdMs - a.createdMs)
      .map((s) => listedSession(s.id, path.join(home, "listed", s.id), s.createdMs, s.contextId)),
  );
  return workdir;
}

describe("resolveResume — a session filed under <dir>/workdir", () => {
  const W = "ses_01b0000000000000000000000000000a";
  const hello = [{ role: "user", content: "hello" }, { role: "assistant", content: "hi there" }];

  test("S4: --url to a capsule whose session is under <dir>/workdir resumes with its conversation", async () => {
    const workdir = useNestedFixture("proj", [{ id: W, contextId: "ctx_w", createdMs: 5000, messages: hello }]);
    const door = await startFakeDoor({ sessionId: W });
    try {
      const outcome = await resolveResume({ continueFlag: false, url: door.url, workdir });
      assert.equal(outcome.kind, "resume");
      if (outcome.kind !== "resume") return;
      assert.equal(outcome.session.sessionId, W);
      assert.equal(outcome.session.workdir, path.join(workdir, "workdir"));
      assert.equal(outcome.conversation?.messages[0]?.content, "hello");
    } finally {
      await door.close();
    }
  });

  test("S5: --url to a harness-held one resumes, named by the turns saved under the project folder", async () => {
    const workdir = useNestedFixture("proj", [{ id: W, contextId: "ctx_w", createdMs: 5000, messages: [], historyOnly: ["hello"] }]);
    const door = await startFakeDoor({ sessionId: W });
    try {
      const outcome = await resolveResume({ continueFlag: false, url: door.url, workdir });
      assert.equal(outcome.kind, "resume");
      if (outcome.kind !== "resume") return;
      assert.equal(outcome.session.heldBy, "harness");
      assert.equal(outcome.session.firstPrompt, "hello");
      assert.equal(outcome.conversation, undefined);
    } finally {
      await door.close();
    }
  });

  test("S6: a running capsule under <dir>/workdir is the picker row's running record and --resume <id> reattaches", async () => {
    const workdir = useNestedFixture("proj", [{ id: W, contextId: "ctx_w", createdMs: 5000, messages: hello }]);
    mur.setRunning([
      runningCapsule({
        session_id: W,
        url: "localhost:40999",
        workdir: path.join(workdir, "workdir"),
        records_dir: path.join(process.env.HOME!, "listed", W),
      }),
    ]);
    const pick = await resolveResume({ continueFlag: false, resumeId: "", workdir });
    assert.equal(pick.kind, "pick");
    if (pick.kind !== "pick") return;
    assert.equal(pick.sessions.length, 1);
    assert.equal(pick.sessions[0].running?.sessionId, W);
    assert.deepEqual(pick.unrecorded, []);

    const byId = await resolveResume({ continueFlag: false, resumeId: W, workdir });
    assert.equal(byId.kind, "resume");
    if (byId.kind !== "resume") return;
    assert.equal(byId.session.running?.sessionId, W);
  });

  test("--continue picks it up, carrying its root", async () => {
    const workdir = useNestedFixture("proj", [{ id: W, contextId: "ctx_w", createdMs: 5000, messages: hello }]);
    const outcome = await resolveResume({ continueFlag: true, workdir });
    assert.equal(outcome.kind, "resume");
    if (outcome.kind !== "resume") return;
    assert.equal(outcome.session.workdir, path.join(workdir, "workdir"));
  });
});

describe("resolveResume picker with unrecorded capsules", () => {
  test("S5: carries a foreign running capsule when there are no sessions", async () => {
    const { home, workdir } = makeFixture("rec", []);
    cleanupDirs.push(home, workdir);
    process.env.HOME = home;
    mur.setRunning([
      runningCapsule({
        session_id: "ses_foreign",
        url: "localhost:41731",
        capsule_name: "nexus-capsule",
        capsule_version: "1.0.0",
        workdir: "/elsewhere",
        started_at: "2026-09-19T00:00:00Z",
        records_dir: path.join(home, "listed", "ses_foreign"),
      }),
    ]);
    const outcome = await resolveResume({ continueFlag: false, resumeId: "", workdir });
    assert.equal(outcome.kind, "pick");
    if (outcome.kind !== "pick") return;
    assert.deepEqual(outcome.sessions, []);
    assert.equal(outcome.unrecorded.length, 1);
    assert.equal(outcome.unrecorded[0].url, "localhost:41731");
  });
});
