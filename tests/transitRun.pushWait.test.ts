// The pure pieces of `push: stage`: which push failure stands, the last pushed
// commit, whether a new clone may start from origin, the tick lines, the event
// lines (credentials redacted), and the release pass passing over a card whose
// push is pending.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { BoardEvent, Card } from "../src/transit/board/index.js";
import { formatEventLine } from "../src/transit/intervene/eventLine.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  formatEntry,
  lastPushedCommit,
  pushFailedReason,
  pushWaitText,
  releaseCandidates,
  resumesFromRemote,
  standingPushFailure,
  type TickEntry,
} from "../src/transit/run/index.js";

let n = 0;
function ev(kind: string, payload: unknown = {}): BoardEvent {
  n += 1;
  return { eventId: `evt_${n}`, boardId: "brd_1", cardId: "crd_1", kind, name: null, payload, needsHuman: false, reason: null, at: n } as BoardEvent;
}

const C1 = "1111111111111111111111111111111111111111";
const C2 = "2222222222222222222222222222222222222222";
const URL = "https://***@example.invalid/o/r.git";
const failed = (reason = "r", stage = "Build") => ev("workspace-push-failed", { stage, branch: "transit/crd_1", url: URL, reason, actor: "dmn_1" });
const pushed = (commit: string) => ev("workspace-pushed", { stage: "Build", branch: "transit/crd_1", url: URL, commit, forced: false, unchanged: false, actor: "dmn_1" });

test("standingPushFailure: the latest failure stands until a push or an archive; moves, reruns, restarts and releases leave it standing", () => {
  assert.equal(standingPushFailure([]), null);
  const a = failed("first");
  const b = failed("second", "Test");
  assert.equal(standingPushFailure([ev("card-created"), a]), a);
  assert.equal(standingPushFailure([a, b]), b, "the latest, whatever its address");
  for (const kind of ["workspace-pushed", "card-archived"]) {
    assert.equal(standingPushFailure([a, ev(kind)]), null, kind);
    assert.equal(standingPushFailure([a, ev(kind), b]), b, `${kind} then a new failure`);
  }
  for (const kind of ["card-advanced", "card-routed", "card-moved", "card-rerun", "card-restarted", "workspace-released", "workspace-entered", "card-stalled", "card-claimed"]) {
    assert.equal(standingPushFailure([a, ev(kind)]), a, kind);
  }
  assert.equal(pushFailedReason(a), "first");
  assert.equal(pushFailedReason(ev("workspace-push-failed", {})), null);
});

test("lastPushedCommit: the latest workspace-pushed commit, across restarts; null when it never pushed", () => {
  assert.equal(lastPushedCommit([]), null);
  assert.equal(lastPushedCommit([failed()]), null);
  assert.equal(lastPushedCommit([pushed(C1)]), C1);
  assert.equal(lastPushedCommit([pushed(C1), ev("card-restarted"), failed()]), C1);
  assert.equal(lastPushedCommit([pushed(C1), pushed(C2)]), C2);
});

test("resumesFromRemote: false exactly when a restart has no push after it", () => {
  assert.equal(resumesFromRemote([]), true);
  assert.equal(resumesFromRemote([pushed(C1)]), true);
  assert.equal(resumesFromRemote([pushed(C1), ev("card-restarted")]), false);
  assert.equal(resumesFromRemote([ev("card-restarted"), failed()]), false);
  assert.equal(resumesFromRemote([pushed(C1), ev("card-restarted"), pushed(C2)]), true);
});

test("pushWaitText and the tick lines: pushed (plain, forced, unchanged) and push-waiting", () => {
  assert.equal(pushWaitText("why"), "why; the next tick tries again");
  const base = { cardId: "crd_1", number: 3, stage: "Review", address: "Build", branch: "transit/crd_1", url: URL, commit: C2 };
  const entry = (extra: Partial<Extract<TickEntry, { kind: "pushed" }>>): TickEntry => ({
    kind: "pushed",
    ...base,
    forced: false,
    unchanged: false,
    replaced: null,
    ...extra,
  });
  assert.equal(formatEntry(entry({})), `pushed     card 3  Build  transit/crd_1 at 222222222222 to ${URL}`);
  assert.equal(
    formatEntry(entry({ forced: true, replaced: C1 })),
    `pushed     card 3  Build  transit/crd_1 at 222222222222 to ${URL} (forced over 111111111111)`,
  );
  assert.equal(formatEntry(entry({ unchanged: true })), `pushed     card 3  Build  transit/crd_1 at 222222222222 to ${URL} (already there)`);
  assert.equal(
    formatEntry({ kind: "push-waiting", cardId: "crd_1", number: 3, stage: "Review", address: "Build", reason: "no route to origin" }),
    "waiting    card 3  Build  no route to origin; the next tick tries again",
  );
});

test("formatEventLine: the three new kinds, with credentials redacted", () => {
  const secret = "https://user:hunter2@example.invalid/o/r.git";
  const lines = [
    formatEventLine(ev("workspace-pushed", { stage: "Build", branch: "transit/crd_1", url: secret, commit: C1, forced: false, unchanged: true, actor: "dmn_1" })),
    formatEventLine(ev("workspace-push-failed", { stage: "Build", branch: "transit/crd_1", url: secret, reason: `could not be pushed to ${secret}: nope`, actor: "dmn_1" })),
    formatEventLine(ev("workspace-restored", { stage: "Work", path: "/c/crd_1", url: secret, ref: "refs/heads/transit/crd_1", commit: C1, actor: "dmn_1" })),
  ];
  for (const line of lines) assert.doesNotMatch(line, /hunter2/, line);
  assert.match(lines[0]!, /  workspace-pushed  Build · pushed transit\/crd_1 at 111111111111 to https:\/\/\*\*\*@example\.invalid\/o\/r\.git \(already there\)  by dmn_1$/);
  assert.match(lines[1]!, /  workspace-push-failed  Build · could not be pushed to https:\/\/\*\*\*@example\.invalid\/o\/r\.git: nope  by dmn_1$/);
  assert.match(lines[2]!, /  workspace-restored  Work · clone \/c\/crd_1 made from refs\/heads\/transit\/crd_1 at 111111111111 on https:\/\/\*\*\*@example\.invalid\/o\/r\.git  by dmn_1$/);
});

test("releaseCandidates passes over a card whose push is pending", () => {
  const preset = { stages: [{ name: "Done", index: 0, releaseWorkspace: true }] } as unknown as Preset;
  const card = (cardId: string, number: number): Card =>
    ({ cardId, number, stage: "Done", position: number, running: false, archivedAt: null, status: "idle" }) as unknown as Card;
  const cards = [card("crd_a", 1), card("crd_b", 2)];
  const input = { preset, cards, live: [], open: [], chatHeld: new Map(), inFlight: new Set<string>() };
  assert.deepEqual(releaseCandidates(input).map((c) => c.number), [1, 2]);
  assert.deepEqual(releaseCandidates({ ...input, pushPending: new Set(["crd_a"]) }).map((c) => c.number), [2]);
});
