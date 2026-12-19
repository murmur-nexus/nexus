// 05d90b57 S1: a `card-claimed` line keeps a 200-character workspace whole. It
// imports only `formatEventLine` from read.ts, so it runs unchanged against the
// read.ts that cut every event at 300 characters, and fails there.
import { test } from "node:test";
import assert from "node:assert/strict";

import { formatEventLine } from "../src/transit/intervene/read.js";

test("S1: the card-claimed line carries the 200-character workspace whole, uncut", () => {
  const head = "/tmp/nexus-transit-workspaces/";
  const tail = "/crd_019a0000010170008000000000000101";
  const workspace = `${head}${"01-hello-52de2d41b3ae-".repeat(10).slice(0, 200 - head.length - tail.length)}${tail}`;
  assert.equal(workspace.length, 200);

  const line = formatEventLine({
    eventId: "evt_019a2f6b-0000-7000-8000-000000000001",
    boardId: "brd_1",
    cardId: "crd_019a0000010170008000000000000101",
    kind: "card-claimed",
    name: null,
    payload: {
      track: "Run",
      fence: 2,
      visit: 2,
      daemonId: "dmn_acb1da950a18ae9046fa72ddccc3cb20",
      sessionId: "ses_01a18850c2ef71c18de83e8f1efe1cab",
      taskId: "tsk_01a18850c3e3796187b1a4cd816f279c",
      contextId: "ctx_9e3e6628adbfae6a5b26d99c7c04ea44",
      deadlineSecs: 300,
      deadlineEnforcedBy: "mur",
      workspace,
      report: {
        sessionId: "ses_01a18850c2ef71c18de83e8f1efe1cab",
        stateDir: "/home/robin/.murmur/state/ses_01a18850c2ef71c18de83e8f1efe1cab",
        problem: null,
      },
    },
    needsHuman: false,
    reason: null,
    at: Date.UTC(2026, 9, 29, 15, 39, 16),
    actor: null,
    actorReason: null,
  });

  assert.ok(line.includes(workspace), `the workspace is cut: ${line}`);
  assert.ok(line.includes("deadline 300s (mur)"), line);
  assert.ok(line.includes("ses_01a18850c2ef71c18de83e8f1efe1cab"), line);
  assert.ok(!line.includes("…"), line);
  assert.ok(!line.includes('{"'), line);
});

function entered(payload: Record<string, unknown>): string {
  return formatEventLine({
    eventId: "evt_019a2f6b-0000-7000-8000-000000000002",
    boardId: "brd_1",
    cardId: "crd_1",
    kind: "workspace-entered",
    name: null,
    payload: {
      stage: "Work",
      track: "Work",
      visit: 1,
      workspace: "/tmp/clones/crd_1",
      kind: "git-clone",
      commit: "6108d1f0aa11bb22cc33dd44ee55ff6677889900",
      dirty: 0,
      dirtyPaths: [],
      untrusted: null,
      ...payload,
    },
    needsHuman: false,
    reason: null,
    at: Date.UTC(2026, 10, 2, 10, 0, 0),
    actor: null,
    actorReason: null,
  });
}

test("workspace-entered: the track, the visit, the commit's first 12 characters and the workspace", () => {
  assert.equal(entered({}), "2026-11-02 10:00:00 UTC  workspace-entered  Work · visit 1 · 6108d1f0aa11 · git-clone /tmp/clones/crd_1");
});

test("workspace-entered: uncommitted paths are counted, and named as not read when status was not run", () => {
  assert.ok(entered({ track: "Build.api", visit: 3, dirty: 2, dirtyPaths: ["a", "b"] }).endsWith("Build.api · visit 3 · 6108d1f0aa11 · git-clone /tmp/clones/crd_1 · 2 uncommitted path(s)"));
  assert.ok(entered({ dirty: null, untrusted: "refused" }).endsWith(" · git-clone /tmp/clones/crd_1 · uncommitted paths not read"));
});

// a054c905 S13: archive's workspaces in `logs`.
function eventOf(kind: string, payload: Record<string, unknown>): string {
  return formatEventLine({
    eventId: "evt_019a2f6b-0000-7000-8000-000000000003",
    boardId: "brd_1",
    cardId: "crd_1",
    kind,
    name: null,
    payload,
    needsHuman: false,
    reason: null,
    at: Date.UTC(2026, 10, 3, 10, 0, 0),
    actor: null,
    actorReason: null,
  });
}

test("S13: card-archived from a command names the workspaces released and kept; workspace-released from archive says so", () => {
  const archived = eventOf("card-archived", {
    source: "command",
    actor: "person:test",
    stopped: [],
    workspaces: {
      released: [{ path: "/tmp/clones/crd_1", kind: "git-clone" }],
      kept: [{ path: "/tmp/clones/crd_2", kind: "git-clone", refusal: "unpushed", message: "workspace has 1 unpushed commit(s)" }],
    },
  });
  assert.ok(archived.includes("released /tmp/clones/crd_1"), archived);
  assert.ok(archived.includes("kept /tmp/clones/crd_2"), archived);

  const empty = eventOf("card-archived", { source: "command", actor: "person:test", stopped: [], workspaces: { released: [], kept: [] } });
  assert.doesNotMatch(empty, /released|kept/);
  const older = eventOf("card-archived", { source: "command", actor: "person:test", stopped: [] });
  assert.doesNotMatch(older, /released|kept/);

  const base = { stage: "Done", path: "/tmp/clones/crd_1", kind: "git-clone", provisionedBy: null, provisionedAt: null, detail: {}, kept: [], actor: "person:test" };
  const fromArchive = eventOf("workspace-released", { ...base, source: "archive" });
  assert.ok(fromArchive.includes(" · from archive"), fromArchive);
  assert.doesNotMatch(eventOf("workspace-released", base), /from archive/);
});

// e6a55c01: saved uncommitted paths on workspace-entered, and a rerun that put them back.
test("workspace-entered: saved uncommitted paths name the snapshot; unsaved ones say why; older and unread events read as before", () => {
  const id = "9f3e2d1c0b0a99887766554433221100ffeeddcc";
  const ref = `refs/worktree/transit/entry/crd_1/1/Work/${id}`;
  assert.equal(
    entered({ dirty: 2, dirtyPaths: ["notes.txt", "spec.md"], snapshot: id, snapshotRef: ref, snapshotError: null }),
    "2026-11-02 10:00:00 UTC  workspace-entered  Work · visit 1 · 6108d1f0aa11 · git-clone /tmp/clones/crd_1 · 2 uncommitted path(s), saved as 9f3e2d1c0b0a",
  );
  assert.ok(
    entered({ dirty: 1, dirtyPaths: ["a.txt"], snapshot: null, snapshotRef: null, snapshotError: "the index has unmerged paths: a.txt" }).endsWith(
      " · git-clone /tmp/clones/crd_1 · 1 uncommitted path(s), not saved: the index has unmerged paths: a.txt",
    ),
  );
  // Byte-identical to the lines before snapshots: no snapshot key, and not read.
  assert.equal(
    entered({ dirty: 2, dirtyPaths: ["a", "b"] }),
    "2026-11-02 10:00:00 UTC  workspace-entered  Work · visit 1 · 6108d1f0aa11 · git-clone /tmp/clones/crd_1 · 2 uncommitted path(s)",
  );
  assert.equal(
    entered({ dirty: null, untrusted: "refused", snapshot: null, snapshotRef: null, snapshotError: null }),
    "2026-11-02 10:00:00 UTC  workspace-entered  Work · visit 1 · 6108d1f0aa11 · git-clone /tmp/clones/crd_1 · uncommitted paths not read",
  );
  assert.equal(entered({ snapshot: null, snapshotRef: null, snapshotError: null }), entered({}));
});

test("card-rerun: a restored workspace appends that the uncommitted paths were put back, after the dropped commits", () => {
  const removed = (workspace: Record<string, unknown>) =>
    eventOf("card-rerun", { stage: "Work", from: "stalled", actor: "person:test", resolves: null, removed: { deliverables: [], notes: [], workspace }, stopped: [] });
  const ws = { path: "/tmp/clones/crd_1", discarded: ["scratch.txt"], droppedCommits: 1, resetTo: "a".repeat(40) };
  const restored = removed({ ...ws, restored: "b".repeat(40) });
  const plain = removed({ ...ws, restored: null });
  assert.ok(plain.includes("workspace /tmp/clones/crd_1 reset: discarded scratch.txt, 1 commit dropped"), plain);
  assert.equal(restored, plain.replace("1 commit dropped", "1 commit dropped, uncommitted paths put back"));
  assert.equal(removed(ws), plain, "an event without restored reads as one with null");
});

// 14398e39: rerun --from-main names the start point's tip on card-rerun, and the entry it re-records.
test("card-rerun with fromMain names the start point and its tip; workspace-entered from rerun --from-main says so", () => {
  const ws = { path: "/tmp/clones/crd_1", discarded: [], droppedCommits: 1, resetTo: "c".repeat(40), restored: null };
  const base = { stage: "Work", from: "stalled", actor: "person:test", resolves: null, removed: { deliverables: [], notes: [], workspace: ws }, stopped: [] };
  const plain = eventOf("card-rerun", base);
  const fromMain = eventOf("card-rerun", {
    ...base,
    fromMain: { commit: "c".repeat(40), startPoint: "HEAD", source: "checkout", from: "/src/repo", previousBase: "a".repeat(40) },
  });
  assert.ok(fromMain.includes(" · from main HEAD cccccccccccc"), fromMain);
  assert.equal(fromMain.replace(" · from main HEAD cccccccccccc", ""), plain);
  assert.equal(
    eventOf("card-rerun", { ...base, fromMain: { commit: "c".repeat(40) } }),
    plain,
    "a fromMain without a start point renders nothing",
  );

  const reentered = entered({ source: "rerun-from-main", commit: "c".repeat(40), snapshot: null, snapshotRef: null, snapshotError: null });
  assert.equal(
    reentered,
    "2026-11-02 10:00:00 UTC  workspace-entered  Work · visit 1 · cccccccccccc · git-clone /tmp/clones/crd_1 · by rerun --from-main",
  );
  assert.equal(entered({ source: "engine" }), entered({}));
});

// ff37ed6b: the entry the engine writes after a `fetch: every_run` provider made a new clone.
test("workspace-entered from an every-run clone names its start point and, when there was one, the clone it replaced", () => {
  const line = "2026-11-02 10:00:00 UTC  workspace-entered  Work · visit 1 · 6108d1f0aa11 · git-clone /tmp/clones/crd_1";
  assert.equal(entered({ source: "every-run", startPoint: "main", replaced: null }), `${line} · new clone of main for this run`);
  assert.equal(
    entered({ source: "every-run", startPoint: "main", replaced: "a".repeat(40) }),
    `${line} · new clone of main for this run, replacing aaaaaaaaaaaa`,
  );
  assert.equal(entered({ startPoint: "main", replaced: "a".repeat(40) }), line, "without the source, as before");
});

// 1bb37af1: a release at a `keep_branch` stage records where the card's branch went.
test("workspace-released with keptBranch names the ref and commit", () => {
  const base = {
    stage: "Done",
    path: "/tmp/clones/crd_1",
    kind: "git-clone",
    provisionedBy: "Build",
    provisionedAt: null,
    detail: {},
    kept: [],
    actor: "driver:dmn_1",
  };
  const keptBranch = { ref: "refs/heads/transit/crd_1", commit: "6108d1f0aa11bb22cc33dd44ee55ff6677889900", repo: "/home/u/proj" };
  const withBranch = eventOf("workspace-released", { ...base, keptBranch });
  const without = eventOf("workspace-released", base);
  assert.ok(withBranch.includes(" · kept on refs/heads/transit/crd_1 at 6108d1f0aa11"), withBranch);
  assert.equal(withBranch.replace(" · kept on refs/heads/transit/crd_1 at 6108d1f0aa11", ""), without);
  assert.doesNotMatch(without, /kept on/);
  // A malformed keptBranch renders as a payload without it.
  for (const bad of [null, "x", { ref: "r", commit: "", repo: "/p" }, { ref: "r", commit: "c" }, { ref: 1, commit: "c", repo: "/p" }]) {
    assert.equal(eventOf("workspace-released", { ...base, keptBranch: bad }), without, JSON.stringify(bad));
  }
});
