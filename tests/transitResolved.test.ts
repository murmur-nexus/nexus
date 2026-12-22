// src/transit/resolved.ts on constructed inputs: which cards are resolved and
// still stalled, since when, and the commands that move one on.
import { test } from "node:test";
import assert from "node:assert/strict";

import type { BoardEvent, Card } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import { formatNeeds, needsFrom } from "../src/transit/needs.js";
import {
  isResolvedStalled,
  nextAddress,
  resolvedHint,
  resolvedMoves,
  resolvedSince,
} from "../src/transit/resolved.js";
import { loadTestPreset, makeRunProject, type RunProjectSpec } from "./support/transitRun.js";

// 2026-09-22 08:26:40 UTC
const T0 = 1_790_065_600_000;

let made = 0;

function card(fields: Partial<Card> & { stage: string }): Card {
  made++;
  return {
    cardId: `crd_${String(made).padStart(32, "0")}`,
    boardId: "brd_test",
    number: made,
    title: `Card ${made}`,
    status: "stalled",
    position: made,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T0,
    dependsOn: [],
    touches: [],
    running: false,
    ...fields,
  };
}

function event(kind: string, at: number): Pick<BoardEvent, "kind" | "at"> {
  return { kind, at };
}

async function presetOf(stages: RunProjectSpec["stages"]): Promise<Preset> {
  const project = makeRunProject({ stages });
  return loadTestPreset(project.presetFile);
}

/** `preset` with the branch stage `name`'s default_track gone. */
function withoutDefaultTrack(preset: Preset, name: string): Preset {
  return {
    ...preset,
    stages: preset.stages.map((s) => (s.name === name && s.work.kind === "tracks" ? { ...s, work: { ...s.work, defaultTrack: null } } : s)),
  };
}

const THREE = (n: number, next: string) => [
  `nexus transit retry ${n}`,
  `nexus transit mv ${n} ${next}`,
  `nexus transit park ${n}`,
];

test("with no preset: all three commands, and mv names <stage>", () => {
  const c = card({ number: 3, stage: "Design" });
  assert.deepEqual(resolvedMoves(c, null), THREE(3, "<stage>"));
});

test("next stage named; a stage that runs nothing has no retry; a stage the preset lacks has no retry and <stage>; the last stage has <stage>", async () => {
  const preset = await presetOf([{ name: "Backlog", roster: null }, { name: "Build" }, { name: "Approve", roster: null }, { name: "Ship" }]);
  assert.deepEqual(resolvedMoves(card({ number: 1, stage: "Build" }), preset), THREE(1, "Approve"));
  assert.deepEqual(resolvedMoves(card({ number: 2, stage: "Approve" }), preset), [
    "nexus transit mv 2 Ship",
    "nexus transit park 2",
  ]);
  assert.deepEqual(resolvedMoves(card({ number: 3, stage: "Gone" }), preset), [
    "nexus transit mv 3 <stage>",
    "nexus transit park 3",
  ]);
  assert.deepEqual(resolvedMoves(card({ number: 4, stage: "Ship" }), preset), THREE(4, "<stage>"));
});

test("before a branch stage: mv to its default_track; without one, <stage>", async () => {
  const stages = [{ name: "Build" }, { name: "Review", tracks: true }, { name: "Ship" }];
  const withDefault = await presetOf(stages);
  assert.deepEqual(resolvedMoves(card({ number: 5, stage: "Build" }), withDefault), THREE(5, "Review.a"));
  assert.equal(nextAddress(withDefault, "Build"), "Review.a");

  // A preset file may leave default_track out only when every stage advancing into the branch stage routes to a
  // track; the loaded preset with its default_track removed stands in for one.
  const noDefault = withoutDefaultTrack(withDefault, "Review");
  assert.equal(nextAddress(noDefault, "Build"), null);
  assert.deepEqual(resolvedMoves(card({ number: 6, stage: "Build" }), noDefault), THREE(6, "<stage>"));
});

test("resolvedHint joins three moves a, b or c and two a or b", async () => {
  assert.equal(
    resolvedHint(card({ number: 1, stage: "Build" }), null),
    "nothing runs it until a person moves it on: nexus transit retry 1, nexus transit mv 1 <stage> or nexus transit park 1",
  );
  const preset = await presetOf([{ name: "Build" }, { name: "Approve", roster: null }, { name: "Ship" }]);
  assert.equal(
    resolvedHint(card({ number: 2, stage: "Approve" }), preset),
    "nothing runs it until a person moves it on: nexus transit mv 2 Ship or nexus transit park 2",
  );
});

test("isResolvedStalled: stalled, not archived, not running, no open item", () => {
  const c = card({ stage: "Build" });
  const none = new Set<string>();
  assert.equal(isResolvedStalled(c, none), true);
  assert.equal(isResolvedStalled(c, new Set([c.cardId])), false, "an open item");
  assert.equal(isResolvedStalled({ ...c, archivedAt: T0 }, none), false, "archived");
  assert.equal(isResolvedStalled({ ...c, running: true }, none), false, "running");
  for (const status of ["idle", "awaiting", "blocked", "complete", "parked"] as const) {
    assert.equal(isResolvedStalled({ ...c, status }, none), false, status);
  }
});

test("resolvedSince: the latest needs-human-resolved event, else updatedAt", () => {
  const c = card({ stage: "Build", updatedAt: T0 + 5 });
  assert.equal(resolvedSince(c, []), T0 + 5);
  assert.equal(resolvedSince(c, [event("card-stalled", T0 + 1)]), T0 + 5);
  assert.equal(
    resolvedSince(c, [event("needs-human-resolved", T0 + 10), event("card-stalled", T0 + 20), event("needs-human-resolved", T0 + 30), event("x", T0 + 40)]),
    T0 + 30,
  );
});

test("the needs list: a resolved stalled card is listed by since then number, its title cleaned, with the commands that move it on", async () => {
  const preset = await presetOf([{ name: "Build" }, { name: "Check" }]);
  const a = card({ number: 7, stage: "Build", title: "Seven" });
  const b = card({ number: 2, stage: "Build", title: "Two\u001b[31m red" });
  const c = card({ number: 1, stage: "Build", title: "One" });
  const view = needsFrom({
    now: T0,
    items: [],
    resolved: [
      { card: a, since: T0 },
      { card: b, since: T0 },
      { card: c, since: T0 + 60_000 },
    ],
    waiting: [],
    created: [],
    preset: { ok: true, preset },
    protect: new Map(),
  });
  const block = (n: number, since: string, title: string) =>
    `card ${n}  Build  stalled  since ${since}  ${title}\n` +
    "    its needs-a-person item was resolved, but nothing runs a stalled card until a person moves it on\n" +
    THREE(n, "Check")
      .map((cmd, i) => `    $ ${cmd}\n      ${effects(n)[i]}\n`)
      .join("");
  const effects = (n: number) => [
    `keeps everything if the session of Build's team lead can be continued; else drops this visit's files and deliverables at Build and starts a new conversation. Preview: nexus transit retry ${n} --dry-run`,
    "drops nothing: keeps every commit, deliverable and Build's conversation; Check runs next",
    `drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry ${n}`,
  ];
  assert.equal(
    formatNeeds(view),
    "needs you\n" +
      block(2, "2026-09-22 08:26 UTC", "Two red") +
      block(7, "2026-09-22 08:26 UTC", "Seven") +
      block(1, "2026-09-22 08:27 UTC", "One"),
  );
  assert.ok(view.items.every((item) => item.eventId === null && item.kind === "stalled"));
});
