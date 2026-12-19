// The `logs` lines of `workspace-rebased` and `workspace-rebase-conflict`, and
// the stall texts a `rebase_on_start` stage gives. Pure.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { BoardEvent } from "../src/transit/board/index.js";
import { formatEventLine } from "../src/transit/intervene/eventLine.js";
import { formatEntry } from "../src/transit/run/index.js";
import { listPaths, rebaseConflictReason, rebaseFailedReason, rebaseRefusedReason } from "../src/transit/run/rebaseOnStart.js";

const AT = Date.UTC(2026, 10, 21, 12, 0, 0);
const TS = "2026-11-21 12:00:00 UTC";
const DAEMON = "dmn_00000000000000000000000000000001";
const B1 = "1".repeat(40);
const B2 = "2".repeat(40);
const C = "c".repeat(40);

function ev(kind: string, payload: Record<string, unknown>): BoardEvent {
  return {
    eventId: "evt_1",
    boardId: "brd_1",
    cardId: "crd_1",
    kind,
    name: null,
    payload,
    needsHuman: false,
    reason: null,
    at: AT,
    actor: null,
    actorReason: null,
  };
}

const where = { stage: "Build", track: "Build", path: "/c/crd_1", startPoint: "main", source: "origin", from: "https://***@h/r.git", ref: "refs/heads/main" };

function rebased(extra: Record<string, unknown>): string {
  return formatEventLine(
    ev("workspace-rebased", { ...where, previousBase: B1, base: B2, previousHead: B1, head: B2, commits: 0, rewritten: [], skipped: 0, carried: [], actor: DAEMON, ...extra }),
  );
}

test("workspace-rebased: moved with nothing else reads only the move", () => {
  assert.equal(rebased({ outcome: "moved" }), `${TS}  workspace-rebased  Build · rebased onto main 222222222222 (was 111111111111) from https://***@h/r.git  by ${DAEMON}`);
});

test("workspace-rebased: replayed, dropped and carried counts follow when non-zero", () => {
  assert.equal(
    rebased({ outcome: "rebased", commits: 3, skipped: 1, carried: ["a", "b"] }),
    `${TS}  workspace-rebased  Build · rebased onto main 222222222222 (was 111111111111) from https://***@h/r.git; 3 commit(s) replayed; 1 already on the start point dropped; 2 uncommitted path(s) carried  by ${DAEMON}`,
  );
  assert.ok(rebased({ outcome: "moved", carried: ["a"] }).endsWith("from https://***@h/r.git; 1 uncommitted path(s) carried  by " + DAEMON));
});

test("workspace-rebased: adopted reads that the clone was already there", () => {
  assert.equal(rebased({ outcome: "adopted" }), `${TS}  workspace-rebased  Build · already on main 222222222222; base recorded (was 111111111111)  by ${DAEMON}`);
});

test("workspace-rebase-conflict: names the commit, or the uncommitted changes, and the paths", () => {
  const line = (at: unknown, paths: string[]) =>
    formatEventLine(ev("workspace-rebase-conflict", { ...where, previousBase: B1, tip: B2, at, paths, actor: DAEMON }));
  assert.equal(
    line({ commit: C, subject: "plan 2" }, ["conflict.txt", "src/b.rs"]),
    `${TS}  workspace-rebase-conflict  Build · does not rebase onto main 222222222222: commit cccccccccccc "plan 2" conflicts in conflict.txt, src/b.rs  by ${DAEMON}`,
  );
  assert.equal(
    line(null, ["conflict.txt"]),
    `${TS}  workspace-rebase-conflict  Build · does not rebase onto main 222222222222: its uncommitted changes conflicts in conflict.txt  by ${DAEMON}`,
  );
});

test("the rebased tick line: moved, rebased and adopted", () => {
  const entry = (outcome: "moved" | "rebased" | "adopted", commits: number) =>
    formatEntry({ kind: "rebased", cardId: "crd_1", number: 4, stage: "Build", address: "Build.a", startPoint: "main", base: B2, previousBase: B1, outcome, commits });
  assert.equal(entry("moved", 0), "rebased    card 4  Build.a  onto main 222222222222 (was 111111111111)");
  assert.equal(entry("rebased", 2), "rebased    card 4  Build.a  onto main 222222222222 (was 111111111111), 2 commit(s) of its own replayed");
  assert.equal(entry("adopted", 0), "rebased    card 4  Build.a  onto main 222222222222 (was 111111111111), already on it");
});

test("the conflict stall reason lists at most 5 paths, then how many more", () => {
  assert.equal(listPaths(["a", "b", "c", "d", "e", "f", "g"]), "a, b, c, d, e and 2 more");
  assert.equal(listPaths(["a"]), "a");
  assert.equal(
    rebaseConflictReason({ startPoint: "main", tip: B2, from: "/src", at: { commit: C, subject: "x" }, paths: ["a", "b"], path: "/c/crd_1", number: 7, address: "Build" }),
    `the card's work does not rebase onto start point "main" at 222222222222 (/src): commit cccccccccccc "x" conflicts in a, b; the clone is as it was. ` +
      "Rebase it by hand in /c/crd_1 (git rebase refs/remotes/nexus-transit/start-point) and run nexus transit retry 7, or send it back with nexus transit restart 7 Build",
  );
  assert.equal(rebaseRefusedReason("main", "why"), `the card's clone could not be rebased onto start point "main": why`);
  assert.equal(rebaseFailedReason("why"), "the card's clone could not be rebased onto start point: why");
});
