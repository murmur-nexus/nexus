// The `card-restarted` log line (314c17a9): where the card went, the
// workspace's new base or that it was not on this host, the commits dropped
// (at most three named), what was removed, and the stages reversed. A payload
// without that shape prints as the generic `key value` line.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { BoardEvent } from "../src/transit/board/index.js";
import { formatEventLine, formatPairs } from "../src/transit/intervene/eventLine.js";

const AT = Date.UTC(2026, 10, 21, 9, 30, 0);
const TS = "2026-11-21 09:30:00 UTC";
const ACTOR = "robin via nexus transit restart";
const M = "a".repeat(40);
const B = "b".repeat(40);

function ev(payload: unknown): BoardEvent {
  return {
    eventId: "evt_019a2f6b-0000-7000-8000-000000000001",
    boardId: "brd_1",
    cardId: "crd_019a0000010170008000000000000101",
    kind: "card-restarted",
    name: null,
    payload,
    needsHuman: false,
    reason: null,
    at: AT,
    actor: null,
    actorReason: null,
  };
}

function commit(n: number): { commit: string; subject: string } {
  return { commit: String(n).repeat(40), subject: `commit ${n}` };
}

function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    from: "Ship",
    to: "Plan",
    track: null,
    actor: ACTOR,
    resolves: "evt_5",
    stopped: [],
    reversed: ["Ship", "Build"],
    addresses: ["Ship", "Build"],
    outputs: [],
    removed: {
      deliverables: 2,
      workspaces: [{ path: "/tmp/ws", discarded: ["a.txt", "b.txt"], droppedCommits: 2, resetTo: M, restored: null }],
    },
    startPoint: "main",
    workspace: { path: "/tmp/ws", kind: "git-clone", state: "present" },
    base: { commit: M, startPoint: "main", source: "origin", from: "https://example.test/repo.git", previousBase: B },
    discarded: { commits: [commit(2), commit(1)], count: 2 },
    ...over,
  };
}

test("present: the new base, the previous one, the dropped commits and what was removed", () => {
  assert.equal(
    formatEventLine(ev(payload())),
    `${TS}  card-restarted  Ship → Plan · from main main ${M.slice(0, 12)} (was ${B.slice(0, 12)}) · ` +
      `discarded 2 commit(s): ${"2".repeat(12)} commit 2; ${"1".repeat(12)} commit 1 · removed 2 deliverable(s), 2 path(s) · reversed Ship, Build  by ${ACTOR}`,
  );
});

test("a branch target, stopped runs, and no stage reversed", () => {
  assert.equal(
    formatEventLine(ev(payload({ to: "Pick", track: "b", stopped: ["ses_1"], reversed: [], discarded: { commits: [], count: 0 } }))),
    `${TS}  card-restarted  Ship → Pick.b · from main main ${M.slice(0, 12)} (was ${B.slice(0, 12)}) · ` +
      `discarded 0 commit(s) · removed 2 deliverable(s), 2 path(s) · stopped ses_1  by ${ACTOR}`,
  );
});

test("absent or missing: the workspace is made from the start point at the next run", () => {
  for (const state of ["absent", "missing"]) {
    assert.equal(
      formatEventLine(
        ev(
          payload({
            workspace: { path: "/tmp/ws", kind: "git-clone", state },
            base: null,
            removed: { deliverables: 1, workspaces: state === "missing" ? [{ path: "/tmp/ws", discarded: [], droppedCommits: 0, resetTo: null, restored: null }] : [] },
            discarded: { commits: [], count: 0 },
          }),
        ),
      ),
      `${TS}  card-restarted  Ship → Plan · workspace ${state} on this host; made from main at the next run · ` +
        `discarded 0 commit(s) · removed 1 deliverable(s), 0 path(s) · reversed Ship, Build  by ${ACTOR}`,
    );
  }
});

test("more than three commits: three are named, then `; …`", () => {
  const commits = [commit(5), commit(4), commit(3), commit(2), commit(1)];
  assert.equal(
    formatEventLine(ev(payload({ discarded: { commits, count: 5 } }))),
    `${TS}  card-restarted  Ship → Plan · from main main ${M.slice(0, 12)} (was ${B.slice(0, 12)}) · ` +
      `discarded 5 commit(s): ${"5".repeat(12)} commit 5; ${"4".repeat(12)} commit 4; ${"3".repeat(12)} commit 3; … · ` +
      `removed 2 deliverable(s), 2 path(s) · reversed Ship, Build  by ${ACTOR}`,
  );
  // More went than were recorded (the cap): `; …` still follows.
  assert.match(formatEventLine(ev(payload({ discarded: { commits: [commit(1)], count: 300 } }))), /discarded 300 commit\(s\): 1{12} commit 1; … · /);
});

test("a malformed payload prints as the generic line", () => {
  const cases: unknown[] = [
    payload({ from: 7 }),
    payload({ workspace: "here" }),
    payload({ discarded: { commits: [] } }),
    payload({ removed: null }),
    payload({ base: { commit: M } }),
    payload({ base: null, workspace: { path: "/tmp/ws" } }),
    "not an object",
  ];
  for (const p of cases) {
    const line = formatEventLine(ev(p));
    const generic = formatPairs(p).join(" · ");
    assert.equal(line, `${TS}  card-restarted${generic === "" ? "" : `  ${generic}`}`, JSON.stringify(p));
  }
});
