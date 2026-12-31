// `--json` on `status`, `ls`, `show`, `deliverables`, and `history`
// (fef1c862): one JSON document on stdout that tells the same story as the
// text, the text itself unchanged, and every refusal of those and of `logs` as
// one `{"error":{"code","message"}}` document with stderr empty.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { openBoard, type BoardLogEntry, type BoardService, type Card, type Deliverable, type StoredCard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { formatHistoryLine, UNCOMMITTED_HISTORY_LINE } from "../src/transit/intervene/history.js";
import { formatEventLine, formatLs, utcMinute, utcSecond, type LsRow, type ShowView } from "../src/transit/intervene/read.js";
import { lsJson, runState, showJson, showRunJson } from "../src/transit/intervene/readJson.js";
import {
  cardJson,
  commitJson,
  deliverableJson,
  errorDocument,
  jsonRequested,
  needsPersonJson,
  refuse,
  rowRunIdJson,
  runIdJson,
  type RefusalSlot,
} from "../src/transit/json.js";
import { cardTrack, formatAge } from "../src/transit/run/index.js";
import type { CardRun } from "../src/transit/session/cardRun.js";
import { formatCardRun, runStateWords, type CardRunStatus } from "../src/transit/session/status.js";
import { statusJson, type StatusView } from "../src/transit/statusView.js";
import { writeRecord } from "../src/transit/workspace/records.js";
import { cli, machineWith, NO_EFFECTS, produce } from "./support/intervene.js";
import { doltLog, fakeClock, makeProject, plantLease } from "./support/transitBoard.js";
import { dmn, makeRunProject, seedCards, type RunProject } from "./support/transitRun.js";

const T0 = Date.UTC(2026, 9, 1, 12, 0, 0);
/** The `now` every command here runs at. */
const NOW = Date.now();
/** A title holding an escape sequence and a newline, which the text cleans and the JSON keeps. */
const TITLE = "Rate \x1b[31mlimits\x1b[0m\nsecond line";
const PRE_CONTENT = "      content not recorded: attached before nexus kept content hashes";
const HINT = 'Run "nexus transit --help" for the full usage.';

interface Run {
  code: number;
  out: string;
  err: string;
}

/** `nexus transit <argv>` in-process at NOW, host rules off, every effect outside the board refused. */
async function run(cwd: string, argv: string[]): Promise<Run> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, {
    cwd,
    stdout,
    stderr,
    now: () => NOW,
    host: null,
    interactive: false,
    confirm: async (q) => assert.fail(`confirm was called: ${q}`),
    interventions: NO_EFFECTS,
  });
  return { code, out, err };
}

/** Runs `argv` with `--json`: exactly one line on stdout, nothing on stderr, exit 0; the parsed document. */
async function json<T = Record<string, unknown>>(cwd: string, argv: string[]): Promise<T> {
  const r = await run(cwd, [...argv, "--json"]);
  assert.equal(r.code, 0, `${argv.join(" ")}: ${r.err}${r.out}`);
  assert.equal(r.err, "", argv.join(" "));
  assert.ok(r.out.endsWith("\n") && r.out.indexOf("\n") === r.out.length - 1, `${argv.join(" ")}: not one line: ${r.out}`);
  assert.doesNotMatch(r.out, /\x1b/, "no raw escape reaches stdout");
  return JSON.parse(r.out) as T;
}

async function text(cwd: string, argv: string[]): Promise<string> {
  const r = await run(cwd, argv);
  assert.equal(r.code, 0, `${argv.join(" ")}: ${r.err}`);
  assert.equal(r.err, "", argv.join(" "));
  return r.out;
}

function short(hash: string): string {
  return hash.slice(0, 8);
}

const CARD_KEYS = ["cardId", "number", "title", "stage", "status", "running", "archivedAt", "epic", "legacyId", "position", "dependsOn", "touches", "createdAt", "updatedAt"];
const NEEDS_PERSON_KEYS = ["kind", "name", "reason", "since", "raisedAt", "eventId", "sinceEventId"];
const COMMIT_KEYS = ["hash", "shortHash", "at", "author", "email", "message"];
const DELIVERABLE_KEYS = [
  "deliverableId",
  "producedBy",
  "kind",
  "name",
  "uri",
  "version",
  "state",
  "replacedBy",
  "at",
  "supersededAt",
  "supersededBy",
  "reportId",
  "content",
];
const CONTENT_KEYS = ["sha256", "size", "contentNote", "gitBlob", "gitCommit", "commitNote"];
const SHOW_KEYS = [
  "card",
  "track",
  "visit",
  "rounds",
  "chosen",
  "needsPerson",
  "resolved",
  "ways",
  "notOffered",
  "waiting",
  "workspace",
  "runs",
  "fields",
  "dependencies",
  "deliverables",
  "hiddenDeliverables",
  "notes",
  "lastReport",
  "recentEvents",
  "asOf",
  "readOnly",
  "deletedAt",
];
const RUN_KEYS = ["address", "live", "runId", "state", "words", "resumable", "workspace", "output", "contextId", "timing", "members", "problem", "sessions", "model", "modelFrom", "effort", "effortFrom", "thinking", "thinkingFrom"];
const REPORT_KEYS = ["reportId", "stage", "track", "visit", "outcome", "at", "runId", "source", "summary", "noSummary", "output"];

function keys(value: unknown): string[] {
  return Object.keys(value as object);
}

// ── S1: ls, show, deliverables ──────────────────────────────────────────────

let pA: RunProject;
let cardsA: StoredCard[];

before(async () => {
  pA = makeRunProject({ stages: [{ name: "Backlog", roster: null }, { name: "Work" }, { name: "Review", roster: null }] });
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: pA.dir, clock });
  try {
    cardsA = await seedCards(board, [
      { title: "Plain", stage: "Backlog" },
      { title: TITLE, stage: "Work", epic: "api", dependsOn: [0] },
      { title: "Old", stage: "Backlog" },
    ]);
    const rate = cardsA[1];
    await board.write((tx) => {
      tx.setField(rate.cardId, { name: "owner", type: "text", value: "ana" });
      tx.setField(rate.cardId, { name: "priority", type: "number", value: "2" });
    });
    clock.advance(60_000);
    await produce(board, rate.cardId, "Backlog", [{ name: "spec" }], { sessionId: "ses_spec", summary: "Spec written." });
    clock.advance(60_000);
    await produce(board, rate.cardId, "Work", [{ name: "plan", kind: "plan" }], { sessionId: "ses_one", summary: "First try." });
    clock.advance(60_000);
    await produce(board, rate.cardId, "Work", [{ name: "plan", kind: "plan" }], { sessionId: "ses_two", summary: "Per-key limits are missing." });
    clock.advance(60_000);
    await board.write((tx) => {
      tx.putStageNote({ cardId: rate.cardId, stage: "Backlog", originStage: "Work", body: "Name the limits.\nAnd the keys." });
      tx.setCardStatus(rate.cardId, "stalled");
      tx.appendEvent({ cardId: rate.cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed\nsee the log" });
      tx.archiveCard(cardsA[2].cardId);
    });
    // A released lease: its session is the card's last run at Work, stopped.
    plantLease(board.paths.leaseFile, { cardId: rate.cardId, track: "Work", fence: 1, acquiredAt: T0, sessionId: "ses_two" });
  } finally {
    await board.close();
  }
});

test("S1: ls and ls --all: the text unchanged, the JSON the same rows in the same order with the raw title and the open item", async () => {
  const ls = await text(pA.dir, ["ls"]);
  assert.equal(
    ls,
    ["card 1  Backlog  idle                     Plain", "card 2  Work     stalled, needs a person  Rate limitssecond line", ""].join("\n"),
  );
  const rows = await json<{ card: Record<string, unknown>; track: string | null; needsPerson: Record<string, unknown> | null }[]>(pA.dir, ["ls"]);
  assert.deepEqual(rows.map((r) => r.card.number), [1, 2]);
  for (const row of rows) {
    assert.deepEqual(keys(row), ["card", "track", "needsPerson", "held"]);
    assert.deepEqual(keys(row.card), CARD_KEYS);
    assert.equal(row.track, null);
  }
  assert.equal(rows[0].card.title, "Plain");
  assert.equal(rows[0].card.stage, "Backlog");
  assert.equal(rows[0].card.status, "idle");
  assert.equal(rows[0].needsPerson, null);
  assert.equal(rows[1].card.title, TITLE);
  assert.equal(rows[1].card.cardId, cardsA[1].cardId);
  assert.equal(rows[1].card.status, "stalled");
  assert.equal(rows[1].card.epic, "api");
  assert.deepEqual(rows[1].card.dependsOn, [cardsA[0].cardId]);
  assert.deepEqual(keys(rows[1].needsPerson), NEEDS_PERSON_KEYS);
  assert.equal(rows[1].needsPerson!.reason, "the run failed\nsee the log");
  assert.equal(rows[1].needsPerson!.kind, "card-stalled");
  assert.equal(rows[1].needsPerson!.since, T0 + 4 * 60_000);

  const all = await text(pA.dir, ["ls", "--all"]);
  assert.equal(
    all,
    [
      "card 1  Backlog  idle                     Plain",
      "card 3  Backlog  idle, archived           Old",
      "card 2  Work     stalled, needs a person  Rate limitssecond line",
      "",
    ].join("\n"),
  );
  const allRows = await json<{ card: Record<string, unknown> }[]>(pA.dir, ["ls", "--all"]);
  assert.deepEqual(allRows.map((r) => r.card.number), [1, 3, 2]);
  assert.equal(typeof allRows[1].card.archivedAt, "number");

  assert.equal(await text(pA.dir, ["ls", "--stage", "Nowhere"]), "no cards in Nowhere\n");
  assert.deepEqual(await json(pA.dir, ["ls", "--stage", "Nowhere"]), []);
});

/**
 * The ways `show 2` lists for board A's stalled card 2 at Work (a capsule on a tmpdir; Review next; Backlog first).
 * Card 2 depends on card 1, still in Backlog, so `mv 2 Review` is not offered (NOT_OFFERED_2).
 */
const WAYS_2 = [
  {
    command: "nexus transit retry 2",
    effect:
      "keeps everything if the session of Work's team lead can be continued; else drops this visit's files and deliverables at Work and starts a new conversation. Preview: nexus transit retry 2 --dry-run",
  },
  { command: "nexus transit park 2", effect: "drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry 2" },
];
const NOT_OFFERED_2 = [
  {
    what: "nexus transit mv 2 Review",
    why: 'card 2 cannot enter Review: dependencies: 1 of 1 dependencies has not cleared Review; held by #1 "Plain" (Backlog); released when each has moved past Review',
  },
];

test("S1: show: the text unchanged, and the JSON carries every section with its ids", async () => {
  const doc = await json<Record<string, any>>(pA.dir, ["show", "2"]);
  assert.deepEqual(keys(doc), SHOW_KEYS);
  assert.deepEqual(doc.rounds, [], "this board has no exit with max_rounds");
  const rate = cardsA[1];
  const expected = [
    "card 2  Rate limitssecond line",
    "stage    Work · stalled · visit 1",
    `id       ${rate.cardId} · epic api`,
    `needs a person since ${utcMinute(T0 + 4 * 60_000)}`,
    "    the run failed",
    "    see the log",
    ...WAYS_2.flatMap((w) => [`    $ ${w.command}`, `      ${w.effect}`]),
    ...NOT_OFFERED_2.map((n) => `    not offered: ${n.what}: ${n.why}`),
    "run      Work · session ses_two · stopped · launch not recorded",
    "fields",
    "  owner  ana",
    "  priority  2",
    "depends on",
    "  card 1  Backlog · idle  Plain",
    "deliverables",
    "  Backlog  doc  spec  https://example.test/spec",
    "  Work  plan  plan  https://example.test/plan",
    "  1 superseded or replaced not shown: nexus transit deliverables 2 --all",
    "notes",
    "  for Backlog from Work  Name the limits. (+1 more lines)",
    "last report",
    `  Work · visit 1 · success · ${utcMinute(T0 + 3 * 60_000)} · ses_two`,
    '  "Per-key limits are missing." — the capsule\'s own summary',
    "recent events",
    ...doc.recentEvents.map((e: never) => `  ${formatEventLine(e)}`),
    "",
  ].join("\n");
  assert.equal(await text(pA.dir, ["show", "2"]), expected);

  assert.deepEqual(keys(doc.card), CARD_KEYS);
  assert.equal(doc.card.title, TITLE);
  assert.equal(doc.card.cardId, rate.cardId);
  assert.equal(doc.card.running, false);
  assert.equal(doc.track, null);
  assert.equal(doc.visit, 1);
  assert.equal(doc.needsPerson.reason, "the run failed\nsee the log");
  assert.deepEqual(doc.ways, WAYS_2);
  assert.deepEqual(doc.notOffered, NOT_OFFERED_2);
  assert.equal(doc.needsPerson.since, T0 + 4 * 60_000);
  assert.equal(doc.resolved, null);
  assert.equal(doc.waiting, null);
  assert.equal(doc.workspace, null);
  assert.equal(doc.runs.length, 1);
  assert.deepEqual(keys(doc.runs[0]), RUN_KEYS);
  assert.deepEqual(doc.runs[0], {
    address: "Work",
    live: false,
    runId: { kind: "session", id: "ses_two" },
    state: "stopped",
    words: "stopped",
    resumable: false,
    workspace: null,
    output: null,
    contextId: null,
    timing: { startedAt: null, readyAt: null, endedAt: null },
    members: null,
    problem: null,
    // The lease names ses_two, but no start event recorded it.
    sessions: null,
    model: null,
    modelFrom: null,
    effort: null,
    effortFrom: null,
    thinking: null,
    thinkingFrom: null,
  });
  assert.deepEqual(doc.fields, [
    { name: "owner", type: "text", value: "ana" },
    { name: "priority", type: "number", value: "2" },
  ]);
  assert.deepEqual(
    doc.dependencies.map((d: { number: number; cardId: string }) => [d.number, d.cardId]),
    [[1, cardsA[0].cardId]],
  );
  assert.deepEqual(
    doc.deliverables.map((d: { producedBy: string; kind: string; version: number; state: string }) => [d.producedBy, d.kind, d.version, d.state]),
    [
      ["Backlog", "doc", 1, "current"],
      ["Work", "plan", 2, "current"],
    ],
  );
  for (const d of doc.deliverables) {
    assert.deepEqual(keys(d), DELIVERABLE_KEYS);
    assert.deepEqual(keys(d.content), CONTENT_KEYS);
  }
  assert.equal(doc.hiddenDeliverables, 1);
  assert.deepEqual(doc.notes, [{ stage: "Backlog", originStage: "Work", body: "Name the limits.\nAnd the keys.", at: T0 + 4 * 60_000 }]);
  assert.deepEqual(keys(doc.lastReport), REPORT_KEYS);
  assert.equal(doc.lastReport.summary, "Per-key limits are missing.");
  assert.equal(doc.lastReport.noSummary, null);
  assert.equal(doc.lastReport.source, "capsule");
  assert.equal(doc.lastReport.output, null);
  assert.deepEqual(doc.lastReport.runId, { kind: "session", id: "ses_two" });
  assert.equal(doc.lastReport.outcome, "success");
  assert.equal(doc.lastReport.stage, "Work");
  assert.equal(doc.lastReport.visit, 1);
  assert.ok(doc.recentEvents.length > 0 && doc.recentEvents.length <= 10);
  assert.equal(doc.asOf, null);
  assert.equal(doc.readOnly, false);
  assert.equal(doc.deletedAt, null);

  // The events are the stored ones whole, as `logs --json` prints each.
  const logs = await run(pA.dir, ["logs", "2", "--json"]);
  const stored = logs.out.trimEnd().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(doc.recentEvents, stored.slice(-10));
});

test("S1: deliverables and deliverables --all: grouped by producer, versions, states and recorded content", async () => {
  assert.equal(
    await text(pA.dir, ["deliverables", "2"]),
    [
      "Backlog",
      "  doc v1  spec  https://example.test/spec",
      PRE_CONTENT,
      "Work",
      "  plan v2  plan  https://example.test/plan",
      PRE_CONTENT,
      "1 superseded or replaced not shown: --all lists them",
      "",
    ].join("\n"),
  );
  const current = await json<Record<string, any>>(pA.dir, ["deliverables", "2"]);
  assert.deepEqual(keys(current), ["card", "kind", "all", "workspaceReleased", "workspaces", "deliverables", "hidden"]);
  assert.deepEqual(current.card, { cardId: cardsA[1].cardId, number: 2 });
  assert.equal(current.kind, null);
  assert.equal(current.all, false);
  assert.equal(current.hidden, 1);
  assert.deepEqual(
    current.deliverables.map((d: Record<string, unknown>) => [d.producedBy, d.kind, d.version, d.name, d.uri, d.path, d.missing, d.otherContent]),
    [
      ["Backlog", "doc", 1, "spec", "https://example.test/spec", null, false, false],
      ["Work", "plan", 2, "plan", "https://example.test/plan", null, false, false],
    ],
  );
  for (const d of current.deliverables) {
    assert.deepEqual(keys(d), [...DELIVERABLE_KEYS, "path", "missing", "otherContent", "workspaceReleased"]);
    assert.deepEqual(d.content, { sha256: null, size: null, contentNote: null, gitBlob: null, gitCommit: null, commitNote: null });
  }

  assert.equal(
    await text(pA.dir, ["deliverables", "2", "--all"]),
    [
      "Backlog",
      "  doc v1  spec  https://example.test/spec",
      PRE_CONTENT,
      "Work",
      "  plan v1  plan  https://example.test/plan (replaced by v2)",
      PRE_CONTENT,
      "  plan v2  plan  https://example.test/plan",
      PRE_CONTENT,
      "",
    ].join("\n"),
  );
  const every = await json<Record<string, any>>(pA.dir, ["deliverables", "2", "--all"]);
  assert.equal(every.all, true);
  assert.equal(every.hidden, 0);
  assert.deepEqual(
    every.deliverables.map((d: Record<string, unknown>) => [d.producedBy, d.version, d.state, d.replacedBy]),
    [
      ["Backlog", 1, "current", null],
      ["Work", 1, "replaced", 2],
      ["Work", 2, "current", null],
    ],
  );
  const kinded = await json<Record<string, any>>(pA.dir, ["deliverables", "2", "--kind", "plan"]);
  assert.equal(kinded.kind, "plan");
  assert.deepEqual(kinded.deliverables.map((d: { version: number }) => d.version), [2]);

  assert.equal(await text(pA.dir, ["deliverables", "1"]), "card 1 has no deliverables\n");
  assert.deepEqual(await json(pA.dir, ["deliverables", "1"]), {
    card: { cardId: cardsA[0].cardId, number: 1 },
    kind: null,
    all: false,
    workspaceReleased: null,
    workspaces: [],
    deliverables: [],
    hidden: 0,
  });
});

// ── S2: status, history, show --at ────────────────────────────────────

let pB: RunProject;
let cardsB: StoredCard[];
let contentB: string;
/** The seeding commit, then card 1's two moves. */
let C0: string;
let C1: string;
let C2: string;
/** The commit that made the board, before any card. */
let CREATE: string;

before(async () => {
  pB = makeRunProject({
    stages: [{ name: "Inbox", roster: null }, { name: "Build", concurrency: 1 }, { name: "Next", roster: null }, { name: "Ship" }, { name: "Done", roster: null }],
  });
  const board = await openBoard({ projectDir: pB.dir });
  try {
    contentB = board.paths.contentFile;
    cardsB = await seedCards(board, [
      { title: "First", stage: "Inbox" },
      { title: "Needs you", stage: "Inbox" },
      { title: "Resolved", stage: "Inbox" },
      { title: "Waits", stage: "Build" },
      { title: "Busy", stage: "Build" },
      { title: "Queued", stage: "Build" },
      { title: "Doomed", stage: "Inbox" },
    ]);
    C0 = doltLog(contentB)[0].hash;
    CREATE = doltLog(contentB).at(-2)!.hash;
  } finally {
    await board.close();
  }
  assert.equal((await cli(pB.dir, ["mv", "1", "Next", "--yes"])).code, 0);
  C1 = doltLog(contentB)[0].hash;
  assert.equal((await cli(pB.dir, ["mv", "1", "Done", "--yes"])).code, 0);
  C2 = doltLog(contentB)[0].hash;
  assert.equal((await cli(pB.dir, ["delete", "7", "--yes"])).code, 0);

  const again = await openBoard({ projectDir: pB.dir });
  try {
    await again.write((tx) => {
      tx.setCardStatus(cardsB[1].cardId, "stalled");
      tx.appendEvent({ cardId: cardsB[1].cardId, kind: "card-stalled", needsHuman: true, reason: "the run failed" });
      tx.setCardStatus(cardsB[2].cardId, "stalled");
      tx.appendEvent({ cardId: cardsB[2].cardId, kind: "card-stalled", needsHuman: true, reason: "look at it" });
      tx.moveCard(cardsB[3].cardId, { stage: "Next" });
      tx.recordTransition({ cardId: cardsB[3].cardId, fromStage: "Build", toStage: "Next", outcome: "advanced", actor: "test" });
    });
    await again.resolveNeedsHuman(cardsB[2].cardId, { actor: "me" });
    plantLease(again.paths.leaseFile, {
      cardId: cardsB[4].cardId,
      track: "Build",
      daemonId: dmn(1),
      fence: 1,
      acquiredAt: NOW - 2 * 3_600_000,
      expiresAt: NOW + 3_600_000,
      sessionId: "ses_busy",
    });
  } finally {
    await again.close();
  }
});

after(() => {
  for (const p of [pA, pB]) {
    fs.rmSync(p.dir, { recursive: true, force: true });
    fs.rmSync(p.workspaceRoot, { recursive: true, force: true });
  }
});

test("S2: status: the text opens with the needs list, and the JSON names every section's cards with their ids", async () => {
  const doc = await json<Record<string, any>>(pB.dir, ["status"]);
  // 3b81edc6: needsYou is new and first; every key before it keeps its place and shape.
  assert.deepEqual(keys(doc), ["needsYou", "needsPerson", "waitingOnPerson", "resolved", "waitingOnDependencies", "waitingOnLocks", "waitingOnCapacity", "running", "sentBack"]);
  assert.deepEqual(await json(pB.dir, ["needs"]), doc.needsYou);
  type Need = { kind: string; card: { number: number; stage: string; title: string }; eventId: string | null; since: number; why: string; commands: string[]; effects: (string | null)[] };
  const listed: Need[] = doc.needsYou.needs;
  assert.equal(doc.needsYou.notComputed, null);
  assert.deepEqual(
    Object.fromEntries(listed.map((n) => [n.card.number, [n.kind, n.why, n.commands]])),
    {
      2: ["stalled", "the run failed", ["nexus transit mv 2 Build", "nexus transit park 2"]],
      3: [
        "stalled",
        "its needs-a-person item was resolved, but nothing runs a stalled card until a person moves it on",
        ["nexus transit mv 3 Build", "nexus transit park 3"],
      ],
      4: ["manual", '"Next" runs nothing and moves on by hand', ["nexus transit mv 4 Ship"]],
    },
  );
  const park = (n: number) => `drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry ${n}`;
  assert.deepEqual(Object.fromEntries(listed.map((n) => [n.card.number, n.effects])), {
    2: ["drops nothing: keeps every commit, deliverable and Inbox's conversation; Build runs next", park(2)],
    3: ["drops nothing: keeps every commit, deliverable and Inbox's conversation; Build runs next", park(3)],
    4: ["drops nothing: keeps every commit, deliverable and Next's conversation; Ship runs next"],
  });
  assert.equal(doc.needsPerson.length, 1);
  const needs = doc.needsPerson[0];
  assert.deepEqual(keys(needs), ["card", "track", ...NEEDS_PERSON_KEYS]);
  assert.equal(needs.card.number, 2);
  assert.equal(needs.card.cardId, cardsB[1].cardId);
  assert.equal(needs.reason, "the run failed");

  assert.equal(doc.waitingOnPerson.computed, true);
  assert.equal(doc.waitingOnPerson.cards.length, 1);
  const waits = doc.waitingOnPerson.cards[0];
  assert.deepEqual(keys(waits), ["card", "track", "kind", "since", "detail", "next", "confirmedBy", "timeoutSecs", "confirmedAt", "checkEverySecs"]);
  assert.equal(waits.card.number, 4);
  assert.equal(waits.kind, "manual");
  assert.equal(waits.next, "Ship");
  assert.equal(waits.detail, '"Next" runs nothing and moves on by hand: nexus transit mv 4 Ship');
  assert.equal(waits.confirmedBy, null);

  assert.equal(doc.resolved.length, 1);
  const resolved = doc.resolved[0];
  assert.deepEqual(keys(resolved), ["card", "track", "since", "moves", "hint"]);
  assert.equal(resolved.card.number, 3);
  assert.deepEqual(resolved.moves, ["nexus transit mv 3 Build", "nexus transit park 3"]);
  assert.equal(resolved.hint, "nothing runs it until a person moves it on: nexus transit mv 3 Build or nexus transit park 3");

  assert.equal(doc.waitingOnCapacity.computed, true);
  assert.equal(doc.waitingOnCapacity.cards.length, 1);
  const queued = doc.waitingOnCapacity.cards[0];
  assert.deepEqual(keys(queued), ["card", "track", "reason", "rule", "summary", "release", "ceiling", "heldBy"]);
  assert.equal(queued.card.number, 6);
  assert.ok(queued.reason.startsWith(`${queued.rule}: ${queued.summary}`), queued.reason);
  assert.deepEqual(
    queued.heldBy.map((h: { number: number; archived: boolean }) => [h.number, h.archived]),
    [[5, false]],
  );

  assert.equal(doc.running.length, 1);
  assert.deepEqual(doc.running[0], {
    card: doc.running[0].card,
    address: "Build",
    since: NOW - 2 * 3_600_000,
    ageMs: 2 * 3_600_000,
    runId: { kind: "session", id: "ses_busy" },
    output: null,
    progress: "progress not readable: the run has not been dispatched yet",
  });
  assert.equal(doc.running[0].card.number, 5);
  assert.equal(doc.running[0].card.running, true);

  const needsText =
    "needs you\n" +
    listed
      .map((n) => `card ${n.card.number}  ${n.card.stage}  ${n.kind}  since ${utcMinute(n.since)}  ${n.card.title}\n    ${n.why}\n${n.commands.map((c, i) => `    $ ${c}\n      ${n.effects[i]}\n`).join("")}`)
      .join("");
  assert.equal(await text(pB.dir, ["needs"]), needsText);
  assert.equal(
    await text(pB.dir, ["status"]),
    needsText +
      "\nwaiting on capacity\n" +
      `#6 "Queued" (Build): ${queued.reason}\n` +
      "\nrunning\n" +
      `card 5  Build  running ${formatAge(2 * 3_600_000)}  progress not readable: the run has not been dispatched yet\n`,
  );
});

test("S2: status --json on an empty board is every section empty, and computed", async () => {
  const p = makeRunProject({ stages: [{ name: "Inbox", roster: null }, { name: "Done", roster: null }] });
  try {
    await (await openBoard({ projectDir: p.dir })).close();
    assert.equal(await text(p.dir, ["status"]), "nothing needs you\n");
    const r = await run(p.dir, ["status", "--json"]);
    assert.deepEqual(r, {
      code: 0,
      out: '{"needsYou":{"needs":[],"notComputed":null},"needsPerson":[],"waitingOnPerson":{"computed":true,"cards":[]},"resolved":[],"waitingOnDependencies":{"computed":true,"cards":[]},"waitingOnLocks":{"computed":true,"cards":[]},"waitingOnCapacity":{"computed":true,"cards":[]},"running":[],"sentBack":[]}\n',
      err: "",
    });
    assert.deepEqual(await run(p.dir, ["ls", "--json"]), { code: 0, out: "[]\n", err: "" });
  } finally {
    fs.rmSync(p.dir, { recursive: true, force: true });
    fs.rmSync(p.workspaceRoot, { recursive: true, force: true });
  }
});

test("S2: history and history <n> --limit 2: the same commits, newest first, with full hashes", async () => {
  const board = await json<{ card: null; uncommitted: boolean; commits: (BoardLogEntry & { shortHash: string })[] }>(pB.dir, ["history"]);
  assert.deepEqual(keys(board), ["card", "uncommitted", "commits"]);
  assert.equal(board.card, null);
  assert.equal(board.uncommitted, false);
  assert.deepEqual(
    board.commits.map((c) => c.hash),
    doltLog(contentB).map((c) => c.hash),
  );
  for (const c of board.commits) {
    assert.deepEqual(keys(c), COMMIT_KEYS);
    assert.equal(c.shortHash, short(c.hash));
  }
  const boardText = await text(pB.dir, ["history"]);
  assert.equal(boardText, board.commits.flatMap(formatHistoryLine).map((l) => `${l}\n`).join(""));

  const limited = await json<{ card: { cardId: string; number: number }; commits: BoardLogEntry[] }>(pB.dir, ["history", "1", "--limit", "2"]);
  assert.deepEqual(limited.card, { cardId: cardsB[0].cardId, number: 1 });
  assert.deepEqual(
    limited.commits.map((c) => c.hash),
    [C2, C1],
  );
  assert.match(limited.commits[0].message, /card 1 moved Next→Done/);
  const limitedText = await text(pB.dir, ["history", "1", "--limit", "2"]);
  assert.equal(limitedText, limited.commits.flatMap(formatHistoryLine).map((l) => `${l}\n`).join(""));
  assert.deepEqual(
    limitedText.trimEnd().split("\n").filter((l) => /^[0-9a-f]{8}  /.test(l)).map((l) => l.slice(0, 8)),
    [short(C2), short(C1)],
  );
});

test("S2: show <n> --at <commit>: the card as that commit held it, read only, the same as the text", async () => {
  const doc = await json<Record<string, any>>(pB.dir, ["show", "1", "--at", short(C1)]);
  assert.deepEqual(keys(doc), SHOW_KEYS);
  assert.deepEqual(doc.rounds, [], "--at prints no rounds");
  assert.deepEqual(keys(doc.asOf), COMMIT_KEYS);
  assert.equal(doc.asOf.hash, C1);
  assert.equal(doc.readOnly, true);
  assert.equal(doc.deletedAt, null);
  assert.equal(doc.card.stage, "Next");
  assert.equal(doc.card.running, false);
  assert.equal(doc.workspace, null);
  assert.equal(doc.waiting, null);
  assert.deepEqual(doc.runs, []);
  const lines = (await text(pB.dir, ["show", "1", "--at", short(C1)])).trimEnd().split("\n");
  assert.equal(lines[0], `as of ${short(C1)}  ${utcSecond(doc.asOf.at)}  ${doc.asOf.author}`);
  assert.equal(lines[1], `  ${doc.asOf.message.split("\n")[0]}`);
  assert.equal(lines[2], "  read only: running, workspace and admission are not kept in history");
  assert.equal(lines[3], "card 1  First");
  assert.equal(lines[4], `stage    Next · ${doc.card.status} · visit ${doc.visit}`);
});

test("S2: a deleted card reads through history and show --at, as in text", async () => {
  const history = await json<{ card: { cardId: string; number: number }; commits: BoardLogEntry[] }>(pB.dir, ["history", "7"]);
  assert.deepEqual(history.card, { cardId: cardsB[6].cardId, number: 7 });
  assert.ok(history.commits.length >= 2, JSON.stringify(history));
  assert.equal(history.commits.at(-1)!.hash, C0);
  const at = await json<Record<string, any>>(pB.dir, ["show", "7", "--at", short(history.commits[0].hash)]);
  assert.equal(at.card.number, 7);
  assert.equal(typeof at.deletedAt, "number");
  const atText = await text(pB.dir, ["show", "7", "--at", short(history.commits[0].hash)]);
  assert.ok(atText.includes(`  card 7 was deleted ${utcMinute(at.deletedAt)}\n`), atText);
});

test("S2: a card no commit holds yet: history gives no commits", async () => {
  const p = makeRunProject({ stages: [{ name: "Inbox", roster: null }, { name: "Done", roster: null }] });
  const ticker: BoardService = await openBoard({ projectDir: p.dir, history: { mode: "deferred", action: "tick", actor: "daemon dmn_test" } });
  try {
    const card = await ticker.write((tx) => tx.createCard({ title: "Fresh", stage: "Inbox" }));
    assert.equal(
      await text(p.dir, ["history", "1"]),
      "card 1 has no commits yet: its changes are not committed (a tick in progress commits them)\n",
    );
    assert.deepEqual(await json(p.dir, ["history", "1"]), { card: { cardId: card.cardId, number: 1 }, uncommitted: true, commits: [] });
    const board = await json<{ uncommitted: boolean }>(p.dir, ["history"]);
    assert.equal(board.uncommitted, true);
    assert.equal((await text(p.dir, ["history"])).split("\n")[0], UNCOMMITTED_HISTORY_LINE);
  } finally {
    await ticker.close();
    fs.rmSync(p.dir, { recursive: true, force: true });
    fs.rmSync(p.workspaceRoot, { recursive: true, force: true });
  }
});

// ── S4: refusals ────────────────────────────────────────────────────────────

/** A card's workspace holding a committed-style `.nexus/transit/`, with its record. */
function makeWorkspace(): { tmp: string; dir: string; cardId: string } {
  const tmp = makeProject("readjson-ws");
  const base = path.join(tmp, "clones");
  const cardId = "crd_0190f0f0f0f07000800000000000beef";
  const dir = path.join(base, cardId);
  fs.mkdirSync(path.join(dir, ".nexus", "transit"), { recursive: true });
  fs.mkdirSync(path.join(base, ".nexus-transit"), { recursive: true });
  writeRecord(base, { version: 1, kind: "git-clone", cardId, path: dir, provisionedBy: "Design", provisionedAt: 1, detail: {} });
  return { tmp, dir, cardId };
}

test("S4: every refusal under --json is one error document on stdout, stderr empty, the text exit code", async () => {
  const empty = makeProject("readjson-empty");
  const ws = makeWorkspace();
  const notPreset = path.join(empty, "preset.yaml");
  fs.writeFileSync(notPreset, "version: 2\n");
  try {
    /** `text`: the same command without --json refuses the same way, its first stderr line the message. */
    const cases: { argv: string[]; code: number; error: string; text: boolean; message?: string }[] = [
      { argv: ["show", "999"], code: 1, error: "no-card", text: true, message: "nexus transit show: no card 999 on the board" },
      { argv: ["status", "--project", empty], code: 1, error: "no-board", text: true },
      { argv: ["ls", "--bogus"], code: 2, error: "usage", text: true },
      { argv: ["history", "1", "2"], code: 2, error: "usage", text: true, message: "nexus transit history: takes at most one card, got 2" },
      { argv: ["show", "1", "--at", short(CREATE)], code: 1, error: "not-at-commit", text: true },
      {
        argv: ["deliverables", "1", "--show", "record"],
        code: 2,
        error: "usage",
        text: false,
        message: "nexus transit deliverables: --show prints a deliverable's bytes, which are not JSON: drop --json or --show",
      },
      { argv: ["logs", "999"], code: 1, error: "no-card", text: true },
      {
        argv: ["logs", "1", "--output"],
        code: 2,
        error: "usage",
        text: false,
        message: "nexus transit logs: --json prints the event log as JSON; --output prints a script's output, which is not JSON: drop one of them",
      },
      { argv: ["ls", "--project", ws.dir], code: 1, error: "workspace-project", text: true },
      { argv: ["capacity", "--project", empty], code: 1, error: "no-board", text: true },
      { argv: ["capacity", "--preset", "elsewhere.yaml"], code: 1, error: "failed", text: true },
      { argv: ["capacity", "--preset", notPreset], code: 1, error: "failed", text: false },
      { argv: ["capacity", "--bogus"], code: 2, error: "usage", text: true },
      { argv: ["capacity", "now"], code: 2, error: "usage", text: true, message: 'nexus transit capacity: takes no arguments, got "now"' },
    ];
    for (const c of cases) {
      const what = c.argv.join(" ");
      const r = await run(pB.dir, [...c.argv, "--json"]);
      assert.equal(r.code, c.code, `${what}: ${r.out}${r.err}`);
      assert.equal(r.err, "", what);
      assert.equal(r.out.indexOf("\n"), r.out.length - 1, `${what}: one line: ${r.out}`);
      const doc = JSON.parse(r.out) as { error: { code: string; message: string } };
      assert.deepEqual(keys(doc), ["error"]);
      assert.deepEqual(keys(doc.error), ["code", "message"]);
      assert.equal(doc.error.code, c.error, what);
      assert.ok(!doc.error.message.includes(HINT), what);
      if (c.message !== undefined) assert.equal(doc.error.message, c.message, what);
      if (!c.text) continue;
      const plain = await run(pB.dir, c.argv);
      assert.equal(plain.code, c.code, what);
      assert.equal(plain.out, "", what);
      assert.equal(plain.err.split("\n")[0], doc.error.message, what);
      if (c.code === 2) assert.ok(plain.err.endsWith(`\n${HINT}\n`), what);
    }
    // Detected before parsing, and before any `--`.
    const bogus = await run(pB.dir, ["ls", "--json", "--bogus"]);
    assert.equal(bogus.code, 2);
    assert.equal(JSON.parse(bogus.out).error.code, "usage");
    const ended = await run(pB.dir, ["ls", "--", "--json"]);
    assert.equal(ended.code, 2);
    assert.equal(ended.out, "");
    assert.ok(ended.err.endsWith(`\n${HINT}\n`), ended.err);
    // --help with --json is still the usage text.
    const help = await run(pB.dir, ["show", "--help", "--json"]);
    assert.equal(help.code, 0);
    assert.match(help.out, /\$ nexus transit show +<card> \[--at <commit>\] \[--project <dir>\] \[--preset <file>\] \[--json\]\n/);
    // A command that takes no --json still refuses it as an unknown option, in text.
    const unsubscribe = await run(pB.dir, ["unsubscribe", "x", "--json"]);
    assert.equal(unsubscribe.code, 2);
    assert.equal(unsubscribe.out, "");
    assert.match(unsubscribe.err, /^nexus transit unsubscribe: Unknown option '--json'/);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
    fs.rmSync(ws.tmp, { recursive: true, force: true });
  }
});

// ── S5: the pure builders ───────────────────────────────────────────────────

const CARD: Card = {
  cardId: "crd_0190f0f0f0f07000800000000000aaaa",
  boardId: "brd_x",
  number: 7,
  title: "a\x1b[2Jb\nc\td",
  stage: "Work",
  status: "idle",
  position: 0,
  epic: null,
  legacyId: null,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 2,
  dependsOn: [],
  touches: [],
  running: false,
};

test("S5: the shared builders keep stored strings raw and list every key, null where absent", () => {
  const card = cardJson(CARD);
  assert.deepEqual(keys(card), CARD_KEYS);
  assert.equal(card.title, "a\x1b[2Jb\nc\td");
  assert.ok(!("boardId" in card));
  assert.equal(JSON.stringify(card).includes("\x1b"), false);
  assert.equal(JSON.parse(JSON.stringify(card)).title, CARD.title);

  assert.deepEqual(runIdJson(null), null);
  assert.deepEqual(runIdJson({ kind: "formation", formationId: "frm_1" }), { kind: "formation", id: "frm_1" });
  assert.deepEqual(runIdJson({ kind: "script", scriptId: "scr_1" }), { kind: "script", id: "scr_1" });
  assert.deepEqual(rowRunIdJson({ sessionId: null, formationId: null, scriptId: "scr_2" }), { kind: "script", id: "scr_2" });
  assert.equal(rowRunIdJson({ sessionId: null, formationId: null, scriptId: null }), null);

  const entry: BoardLogEntry = { hash: "0123456789abcdef0123456789abcdef01234567", author: "me", email: "me@x", at: 5, message: "one\ntwo" };
  assert.deepEqual(commitJson(entry), { hash: entry.hash, shortHash: "01234567", at: 5, author: "me", email: "me@x", message: "one\ntwo" });

  const open = { cardId: CARD.cardId, eventId: "evt_2", sinceEventId: "evt_1", kind: "domain", name: "pager", reason: "x\x07y", raisedAt: 9, since: 8 };
  assert.deepEqual(needsPersonJson(open), { kind: "domain", name: "pager", reason: "x\x07y", since: 8, raisedAt: 9, eventId: "evt_2", sinceEventId: "evt_1" });

  const d: Deliverable = {
    deliverableId: "dlv_1",
    cardId: CARD.cardId,
    name: "n",
    kind: "k",
    uri: "u",
    producedBy: "Work",
    reportId: "rpt_1",
    at: 3,
    supersededAt: 4,
    supersededBy: "trn_1",
    content: { sha256: "ab", size: 2, contentNote: null, gitBlob: null, gitCommit: "c0ffee", commitNote: null },
  };
  const dj = deliverableJson({ deliverable: d, version: 3, state: "superseded", replacedBy: null });
  assert.deepEqual(keys(dj), DELIVERABLE_KEYS);
  assert.deepEqual(keys(dj.content), CONTENT_KEYS);
  assert.equal(dj.version, 3);
  assert.equal(dj.state, "superseded");
  assert.equal(dj.supersededBy, "trn_1");

  const rows: LsRow[] = [{ card: CARD, open, track: "fast", held: null }];
  assert.deepEqual(lsJson(rows), [{ card, track: "fast", needsPerson: needsPersonJson(open), held: null }]);
  assert.match(formatLs([{ card: { ...CARD, status: "idle", running: false, archivedAt: null }, open: null, track: null, held: "why" }])[0], / {2}idle, held/);

  assert.deepEqual(errorDocument("no-card", "m"), { error: { code: "no-card", message: "m" } });
  assert.equal(jsonRequested(["1", "--json"]), true);
  assert.equal(jsonRequested(["1", "--", "--json"]), false);
  assert.equal(jsonRequested(["1", "--jsonx"]), false);
  let err = "";
  const slot: RefusalSlot = { code: null, message: null };
  const io = { stderr: { write: (s: string) => ((err += s), true) } as unknown as NodeJS.WritableStream, refusal: slot };
  refuse(io, "no-commit", "first");
  refuse(io, "failed", "second");
  assert.deepEqual(slot, { code: "no-commit", message: "first" });
  assert.equal(err, "first\nsecond\n");
});

function hollowView(): ShowView {
  return {
    card: CARD,
    track: null,
    visit: 1,
    chosen: null,
    open: null,
    resolved: null,
    ways: null,
    notOffered: null,
    waiting: null,
    workspace: null,
    runBlock: [],
    changedWhileRunning: null,
    fields: [],
    dependencies: [],
    deliverables: [],
    hidden: 0,
    notes: [],
    lastReport: null,
    events: [],
    rounds: [],
  };
}

test("S5: show's document has every key when the view says nothing, and a script's report says where its output went", () => {
  const doc = JSON.parse(JSON.stringify(showJson(hollowView())));
  assert.deepEqual(keys(doc), SHOW_KEYS);
  assert.deepEqual(doc.rounds, []);
  const rounds = showJson({
    ...hollowView(),
    rounds: [{ label: "Review.fast rejected", exit: "Review.fast", outcome: "rejected", to: "Build", used: 1, maxRounds: 2 }],
  }).rounds;
  assert.deepEqual(rounds, [{ exit: "Review.fast", outcome: "rejected", to: "Build", used: 1, maxRounds: 2 }], "rounds drops show's label");
  for (const key of ["needsPerson", "resolved", "waiting", "workspace", "lastReport", "asOf", "deletedAt"]) assert.equal(doc[key], null, key);
  assert.deepEqual(doc.runs, []);
  assert.equal(doc.readOnly, false);

  const report = {
    reportId: "rpt_1",
    cardId: CARD.cardId,
    stage: "Work",
    sessionId: null,
    formationId: null,
    scriptId: "scr_1",
    outcome: "success" as const,
    summary: null,
    extra: { source: "script", output: "/tmp/out\x1b.log" },
    track: null,
    visit: 2,
    at: 10,
  };
  const scripted = showJson({ ...hollowView(), lastReport: report }).lastReport!;
  assert.deepEqual(keys(scripted), REPORT_KEYS);
  assert.equal(scripted.source, "script");
  assert.equal(scripted.output, "/tmp/out\x1b.log");
  assert.equal(scripted.summary, null);
  assert.equal(scripted.noSummary, "a script files no task report; its output is in /tmp/out\x1b.log");
  assert.deepEqual(scripted.runId, { kind: "script", id: "scr_1" });

  const silent = showJson({ ...hollowView(), lastReport: { ...report, scriptId: null, sessionId: "ses_1", extra: { report: { state: "concluded", summary: " ", outcome: "fail\x1b" } } } })
    .lastReport!;
  assert.equal(silent.source, "capsule");
  assert.equal(silent.summary, null);
  assert.equal(silent.noSummary, 'no summary: the capsule concluded "fail\x1b" and wrote no summary');

  const released = showJson({ ...hollowView(), workspace: { state: "released", at: 4, path: "/w", keptBranch: null } }).workspace;
  assert.deepEqual(released, { state: "released", path: "/w", releasedAt: 4, keptBranch: null, base: null });
});

function cardRun(id: CardRun["id"], live = false, output: string | null = null): CardRun {
  return { address: "Work", live, id, acquiredAt: 1, workspace: null, output, contextId: null, timing: { startedAt: null, readyAt: null, endedAt: null }, model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null, entrySessionId: null };
}

test("S5: each run status maps to one state, and its words are what show prints after the run id", () => {
  const ses = { kind: "session" as const, sessionId: "ses_1" };
  const scr = { kind: "script" as const, scriptId: "scr_1" };
  const cases: [CardRunStatus, string][] = [
    [{ run: cardRun(null), kind: "starting" }, "starting"],
    [{ run: cardRun(scr, true, "/o"), kind: "script", running: true }, "running"],
    [{ run: cardRun(scr, true), kind: "script", running: false }, "not-running"],
    [{ run: cardRun(scr, false, "/o"), kind: "script", running: false }, "ended"],
    [{ run: cardRun(ses), kind: "stopped" }, "stopped"],
    [{ run: cardRun(ses, true), kind: "capsule", state: { kind: "working", tasks: 2 } }, "working"],
    [{ run: cardRun(ses, true), kind: "capsule", state: { kind: "waiting", tasks: 1 } }, "waiting"],
    [{ run: cardRun(ses, true), kind: "capsule", state: { kind: "idle" } }, "idle"],
    [{ run: cardRun(ses, true), kind: "capsule", state: { kind: "not-answering", reason: "r" } }, "not-answering"],
    [{ run: cardRun(ses, true), kind: "capsule", state: "unlisted" }, "not-listed"],
    [{ run: cardRun({ kind: "formation", formationId: "frm_1" }), kind: "team-gone" }, "not-on-machine"],
    [{ run: cardRun(ses, true), kind: "unknown", lines: ["mur cannot list", "rerun"] }, "unknown"],
  ];
  for (const [status, state] of cases) {
    assert.equal(runState(status), state);
    const first = formatCardRun(CARD, [status], () => false, 0)[2];
    const words = runStateWords(CARD, status, () => false);
    const head = status.run.id === null ? "run      Work · " : `run      Work · ${status.run.id.kind === "script" ? "script" : status.run.id.kind === "session" ? "session" : "team"} `;
    assert.ok(first.startsWith(head), first);
    assert.ok(first.includes(` · ${words}`), `${first} | ${words}`);
    const doc = showRunJson(CARD, { status, resumable: false });
    assert.deepEqual(keys(doc), RUN_KEYS);
    assert.equal(doc.state, state);
    assert.equal(doc.words, words);
    assert.deepEqual(doc.problem, status.kind === "unknown" ? ["mur cannot list", "rerun"] : null);
    assert.equal(doc.members, null);
  }
  const resumable = showRunJson(CARD, { status: { run: cardRun(ses), kind: "stopped" }, resumable: true });
  assert.equal(resumable.words, "stopped (nexus transit resume 7)");
  assert.equal(resumable.resumable, true);
});

test("9ec3df39: show --json gives each run the sessions its start event recorded; the text is unchanged", async () => {
  const p = makeRunProject({ stages: [{ name: "Work" }, { name: "Done", roster: null }] });
  const records = fs.mkdtempSync(path.join(p.dir, "records-"));
  fs.writeFileSync(path.join(records, "trace.jsonl"), "");
  const board = await openBoard({ projectDir: p.dir });
  let cardId: string;
  const spawnedSession = {
    member: null,
    entry: true,
    sessionId: "ses_a",
    recordsDir: records,
    workdirRoot: "/w",
    capsule: "local/stub-agent",
    version: "0.1.0",
  };
  try {
    const [card] = await seedCards(board, [{ title: "Tracks", stage: "Work" }]);
    cardId = card.cardId;
    await board.write((tx) => {
      tx.appendEvent({ cardId, kind: "capsule-spawned", payload: { track: "Work.a", fence: 1, sessionId: "ses_a", model: "haiku", modelFrom: "preset", effort: "low", effortFrom: "preset", thinking: "enabled", thinkingFrom: "preset", sessions: [spawnedSession] } });
      // A team launched before sessions were recorded.
      tx.appendEvent({ cardId, kind: "formation-start", payload: { track: "Work.b", fence: 1, formationId: "frm_b", roster: "/r", members: 2 } });
      tx.appendEvent({ cardId, kind: "script-started", payload: { track: "Work.c", fence: 1, scriptId: "scr_c" } });
    });
    plantLease(board.paths.leaseFile, { cardId, track: "Work.a", fence: 1, sessionId: "ses_a" });
    plantLease(board.paths.leaseFile, { cardId, track: "Work.b", fence: 1, formationId: "frm_b" });
    plantLease(board.paths.leaseFile, { cardId, track: "Work.c", fence: 1, scriptId: "scr_c" });
  } finally {
    await board.close();
  }
  // The team's state is read from the machine, which lists nothing here.
  const machine = { readMachine: async () => machineWith() };
  const shown = await cli(p.dir, ["show", "1", "--json"], { interventions: machine });
  assert.equal(shown.code, 0, shown.err + shown.out);
  const doc = JSON.parse(shown.out) as { runs: { address: string; sessions: unknown }[] };
  const byAddress = Object.fromEntries(doc.runs.map((r) => [r.address, r.sessions]));
  assert.deepEqual(byAddress, {
    "Work.a": [{ ...spawnedSession, trace: "present" }],
    "Work.b": null,
    "Work.c": [],
  });
  // A run claimed and not launched yet has no id, so no record gives it sessions.
  const records2 = [{ run: 1, address: "Work", kind: "session" as const, runId: "ses_1", fence: 1, startedAt: 1, endedAt: null, visit: 1, outcome: null, roster: null, sessions: [], model: null, modelFrom: null, effort: null, effortFrom: null, thinking: null, thinkingFrom: null }];
  assert.equal(showRunJson(CARD, { status: { run: cardRun(null), kind: "stopped" }, resumable: false }, records2).sessions, null);
  assert.deepEqual(showRunJson(CARD, { status: { run: cardRun({ kind: "session", sessionId: "ses_1" }), kind: "stopped" }, resumable: false }, records2).sessions, []);
  for (const r of doc.runs) assert.deepEqual(keys(r), RUN_KEYS);
  // The run's model, from its record (d3497c63): null for a team, a script, and a run with no record.
  const models = Object.fromEntries((doc.runs as unknown as { address: string; model: string | null; modelFrom: string | null }[]).map((r) => [r.address, [r.model, r.modelFrom]]));
  assert.deepEqual(models, { "Work.a": ["haiku", "preset"], "Work.b": [null, null], "Work.c": [null, null] });
  const noRecord = showRunJson(CARD, { status: { run: cardRun({ kind: "session", sessionId: "ses_none" }), kind: "stopped" }, resumable: false }, records2);
  assert.deepEqual([noRecord.model, noRecord.modelFrom], [null, null]);
  const recorded = [{ ...records2[0], model: "opus", modelFrom: "preset" as const }];
  const withModel = showRunJson(CARD, { status: { run: cardRun({ kind: "session", sessionId: "ses_1" }), kind: "stopped" }, resumable: false }, recorded);
  assert.deepEqual([withModel.model, withModel.modelFrom], ["opus", "preset"]);
  // Effort and thinking, from the same record (6a489f68): each pair null where the record has none.
  type Settings = { address: string; effort: string | null; effortFrom: string | null; thinking: string | null; thinkingFrom: string | null };
  const settings = Object.fromEntries((doc.runs as unknown as Settings[]).map((r) => [r.address, [r.effort, r.effortFrom, r.thinking, r.thinkingFrom]]));
  assert.deepEqual(settings, { "Work.a": ["low", "preset", "enabled", "preset"], "Work.b": [null, null, null, null], "Work.c": [null, null, null, null] });
  assert.deepEqual([noRecord.effort, noRecord.effortFrom, noRecord.thinking, noRecord.thinkingFrom], [null, null, null, null]);
  const withEffort = showRunJson(CARD, { status: { run: cardRun({ kind: "session", sessionId: "ses_1" }), kind: "stopped" }, resumable: false }, [
    { ...records2[0], model: "sonnet", modelFrom: "manifest" as const, effort: "medium", effortFrom: "manifest" as const, thinking: "disabled", thinkingFrom: "preset" as const },
  ]);
  assert.deepEqual(
    [withEffort.effort, withEffort.effortFrom, withEffort.thinking, withEffort.thinkingFrom],
    ["medium", "manifest", "disabled", "preset"],
  );
  const plain = await cli(p.dir, ["show", "1"], { interventions: machine });
  assert.equal(plain.code, 0, plain.err);
  assert.doesNotMatch(plain.out, /records-|trace/, "show's text names no session record");
});

test("S5: status's document keeps an awaiting card's confirmation and a capacity section it could not work out", () => {
  const view: StatusView = {
    needs: { items: [], notComputed: null },
    needsHuman: [],
    waiting: {
      computed: true,
      cards: [{ kind: "awaiting", card: CARD, since: 100, unblock: null, confirmedBy: "pr-merged", timeoutSecs: null, confirmedAt: null, checkEverySecs: 60 }],
    },
    resolved: { cards: [], preset: null },
    dependencies: { computed: false, why: "no preset at /p; name one with --preset", printed: false },
    locks: { computed: false, why: "no preset at /p; name one with --preset", printed: false },
    capacity: { computed: false, why: "no preset at /p; name one with --preset", printed: false },
    running: [],
    sentBack: [],
    tracks: new Map([[CARD.cardId, "fast"]]),
  };
  const doc = statusJson(view, 200);
  assert.deepEqual(doc.waitingOnPerson, {
    computed: true,
    cards: [
      {
        card: cardJson(CARD),
        track: "fast",
        kind: "awaiting",
        since: 100,
        detail: 'waits for a "pr-merged" event, checked every 1m by confirm_check; no confirmation_timeout',
        next: null,
        confirmedBy: "pr-merged",
        timeoutSecs: null,
        confirmedAt: null,
        checkEverySecs: 60,
      },
    ],
  });
  assert.deepEqual(doc.waitingOnCapacity, { computed: false, why: "no preset at /p; name one with --preset" });
  assert.deepEqual(doc.needsYou, { needs: [], notComputed: null });
  assert.deepEqual(statusJson({ ...view, waiting: { computed: false, why: "w" } }, 200).waitingOnPerson, { computed: false, why: "w" });
});

test("S5: the track rule: the recorded track, else a branch stage's default_track when the preset was read, else null", () => {
  const counts = (track: string | null) => ({ current: { track } }) as unknown as Parameters<typeof cardTrack>[1];
  const branch = { name: "Work", work: { kind: "tracks", mode: "branch", defaultTrack: "fast", tracks: [{ name: "fast" }, { name: "slow" }] } };
  const fanOut = { name: "Work", work: { kind: "tracks", mode: "fan_out", defaultTrack: null, tracks: [{ name: "a" }] } };
  const single = { name: "Work", work: { kind: "single" } };
  const preset = (stage: unknown) => ({ stages: [stage] }) as unknown as Parameters<typeof cardTrack>[2];
  const card = { stage: "Work" };
  assert.equal(cardTrack(card, counts("slow"), preset(branch)), "slow");
  assert.equal(cardTrack(card, counts("slow"), null), "slow");
  assert.equal(cardTrack(card, counts(null), preset(branch)), "fast");
  assert.equal(cardTrack(card, counts(null), null), null);
  assert.equal(cardTrack(card, counts(null), preset(fanOut)), null);
  assert.equal(cardTrack(card, counts(null), preset(single)), null);
});
