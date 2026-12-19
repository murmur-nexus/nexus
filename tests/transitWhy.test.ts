// `nexus transit why <card>`: the one reason that holds a card, each branch in order, its
// text and its JSON, read from the board alone: it writes nothing and runs no mur.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { PassThrough } from "node:stream";

import { openBoard, type StoredCard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { MISSING_ARTIFACT_FINDING, WIT_LEVEL_FINDING } from "./fixtures/murDoctorJson.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { HOST, makeReadinessProject, manifestStage, type ReadinessProject } from "./support/readiness.js";
import { dmn, seedCards } from "./support/transitRun.js";

const DAEMON = dmn(7);

let p: ReadinessProject;
let stub: InstalledMurStub;
const cards: Record<string, StoredCard> = {};

function finding(f: { code: string; block: string; subject: string | null; message: string; fix: string }) {
  return { code: f.code, block: f.block, subject: f.subject, message: f.message, fix: f.fix };
}

before(async () => {
  stub = installMurStub();
  p = makeReadinessProject(["build", "review", "check", "fe", "be"], [
    { name: "Backlog", executor: null, advance_on: "manual" },
    manifestStage("Build", "build"),
    { name: "Hold", executor: null, advance_on: "manual" },
    manifestStage("Review", "review"),
    {
      name: "Fan",
      mode: "fan_out",
      tracks: [
        { name: "fe", executor: manifestStage("x", "fe").executor },
        { name: "be", executor: manifestStage("x", "be").executor },
      ],
      advance_on: "executor_success",
    },
    { name: "Merge", join: "all", executor: null, advance_on: "manual" },
    manifestStage("Check", "check", { concurrency: 1 }),
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  const board = await openBoard({ projectDir: p.dir });
  try {
    const seeded = await seedCards(board, [
      { title: "Archived", stage: "Build" },
      { title: "Finished", stage: "Done" },
      { title: "Needs a person", stage: "Build" },
      { title: "Running", stage: "Build" },
      { title: "Refused", stage: "Review" },
      { title: "Unchecked track", stage: "Fan" },
      { title: "Waiting on a person", stage: "Hold" },
      { title: "Admission", stage: "Check" },
      { title: "Admission holder", stage: "Check" },
      { title: "Free", stage: "Build" },
      { title: "Backlog", stage: "Backlog" },
    ]);
    const names = ["archived", "finished", "needsPerson", "running", "refused", "unchecked", "waitingPerson", "admission", "holder", "free", "backlog"];
    names.forEach((n, i) => (cards[n] = seeded[i]));
    await board.write((tx) => {
      tx.archiveCard(cards.archived.cardId);
      tx.appendEvent({ cardId: cards.needsPerson.cardId, kind: "card-stalled", payload: {}, needsHuman: true, reason: "the run stalled\nlook at it" });
      tx.recordTransition({ cardId: cards.waitingPerson.cardId, fromStage: "Build", toStage: "Hold", outcome: "advanced", actor: "test" });
    });
    for (const [card, track] of [
      [cards.running, "Build"],
      [cards.holder, "Check"],
    ] as const) {
      const claimed = await board.claim({ cardId: card.cardId, track, daemonId: DAEMON, ttlMs: 3_600_000, capsules: 1 });
      assert.ok(claimed.claimed, JSON.stringify(claimed));
    }
    await board.recordStageReadiness(
      [
        {
          address: "Review",
          stage: "Review",
          track: null,
          host: HOST,
          verdict: "refused",
          capsule: "manifest review/murmur.yaml",
          errors: [finding(MISSING_ARTIFACT_FINDING), finding(WIT_LEVEL_FINDING)],
          warnings: 0,
          reason: null,
        },
        { address: "Fan.fe", stage: "Fan", track: "fe", host: HOST, verdict: "ready", capsule: "manifest fe/murmur.yaml", errors: [], warnings: 0, reason: null },
        {
          address: "Fan.be",
          stage: "Fan",
          track: "be",
          host: "host-b",
          verdict: "unchecked",
          capsule: "manifest be/murmur.yaml",
          errors: [],
          warnings: 0,
          reason: "mur doctor --json did not finish in 60 s",
        },
        { address: "Build", stage: "Build", track: null, host: HOST, verdict: "ready", capsule: "manifest build/murmur.yaml", errors: [], warnings: 0, reason: null },
      ],
      DAEMON,
    );
  } finally {
    await board.close();
  }
});

after(() => stub.restore());

async function why(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["why", ...args, "--project", p.dir], { cwd: os.tmpdir(), stdout, stderr, interactive: false, host: null });
  return { code, out, err };
}

async function reason(card: StoredCard): Promise<{ kind: string } & Record<string, unknown>> {
  const run = await why(String(card.number), "--json");
  assert.equal(run.code, 0, run.err);
  assert.equal(run.out.trimEnd().split("\n").length, 1);
  const doc = JSON.parse(run.out) as { card: { number: number; cardId: string }; reason: { kind: string } & Record<string, unknown> };
  assert.equal(doc.card.cardId, card.cardId);
  return doc.reason;
}

async function text(card: StoredCard): Promise<string[]> {
  const run = await why(String(card.number));
  assert.equal(run.code, 0, run.err);
  return run.out.trimEnd().split("\n");
}

const MINUTE = /\d{4}-\d\d-\d\d \d\d:\d\d UTC/.source;

test("archived and finished cards: nothing runs them", async () => {
  const archived = await text(cards.archived);
  assert.equal(archived[0], `card ${cards.archived.number}  Build  idle  Archived`);
  assert.match(archived[1], new RegExp(`^archived ${MINUTE}; nothing runs it$`));
  assert.equal((await reason(cards.archived)).kind, "archived");
  assert.equal(typeof (await reason(cards.archived)).at, "number");

  assert.deepEqual((await text(cards.finished)).slice(1), ["finished at Done; nothing runs it"]);
  assert.deepEqual(await reason(cards.finished), { kind: "finished", stage: "Done" });
});

test("a card that needs a person: since when, and each line of the reason", async () => {
  const lines = await text(cards.needsPerson);
  assert.match(lines[1], new RegExp(`^needs a person since ${MINUTE}:$`));
  assert.deepEqual(lines.slice(2), ["    the run stalled", "    look at it"]);
  const r = await reason(cards.needsPerson);
  assert.equal(r.kind, "needs-person");
  assert.equal(r.reason, "the run stalled\nlook at it");
  assert.equal(typeof r.since, "number");
});

test("a running card: its address and since when", async () => {
  const lines = await text(cards.running);
  assert.match(lines[1], new RegExp(`^running at Build since ${MINUTE}$`));
  const r = await reason(cards.running);
  assert.equal(r.kind, "running");
  assert.deepEqual((r.runs as { address: string }[]).map((x) => x.address), ["Build"]);
});

test("a card held by a refused stage: the capsule, host, first error with its fix, and how many more", async () => {
  const lines = await text(cards.refused);
  assert.equal(lines[0], `card ${cards.refused.number}  Review  idle  Refused`);
  assert.match(lines[1], new RegExp(`^held at Review: manifest review/murmur\\.yaml is refused on ${HOST} \\(checked ${MINUTE}\\)$`));
  assert.deepEqual(lines.slice(2), [
    `    ${MISSING_ARTIFACT_FINDING.code}: ${MISSING_ARTIFACT_FINDING.message}`,
    `    Fix: ${MISSING_ARTIFACT_FINDING.fix}`,
    "    and 1 more error; nexus transit doctor lists them",
  ]);
  const r = await reason(cards.refused);
  assert.equal(r.kind, "unready");
  const [h] = r.holds as Record<string, unknown>[];
  assert.equal(h.address, "Review");
  assert.equal(h.capsule, "manifest review/murmur.yaml");
  assert.equal(h.host, HOST);
  assert.equal(h.verdict, "refused");
  assert.equal(typeof h.checkedAt, "number");
  assert.deepEqual((h.errors as { code: string }[]).map((e) => e.code), ["E-RUN-008", "E-WIT-LEVEL-001"]);
  assert.equal(h.reason, null);
});

test("a fan-out card: only its unready track is named, with the host that recorded it and the reason", async () => {
  const lines = await text(cards.unchecked);
  assert.match(lines[1], new RegExp(`^held at Fan\\.be: manifest be/murmur\\.yaml is unchecked on host-b \\(checked ${MINUTE}\\)$`));
  assert.deepEqual(lines.slice(2), ["    mur doctor --json did not finish in 60 s"]);
  const r = await reason(cards.unchecked);
  assert.deepEqual((r.holds as { address: string }[]).map((h) => h.address), ["Fan.be"]);
});

test("waiting on a person at a stage that runs nothing", async () => {
  const lines = await text(cards.waitingPerson);
  assert.equal(lines[1], `waiting on a person: "Hold" runs nothing and moves on by hand: nexus transit mv ${cards.waitingPerson.number} Review`);
  assert.equal((await reason(cards.waitingPerson)).kind, "waiting-on-person");
});

test("an admission wait: where, and the wait's words", async () => {
  const lines = await text(cards.admission);
  assert.match(lines[1], /^waiting at Check: /);
  const r = await reason(cards.admission);
  assert.equal(r.kind, "waiting");
  assert.equal(r.address, "Check");
  for (const key of ["rule", "summary", "release", "text"]) assert.equal(typeof r[key], "string", key);
  assert.ok(lines[1].endsWith(r.text as string));
});

test("nothing holds a free card at a stage with work, nor one where nothing runs", async () => {
  assert.deepEqual((await text(cards.free)).slice(1), ["nothing holds it; a running driver claims it at its next pass"]);
  assert.deepEqual(await reason(cards.free), { kind: "none", text: "nothing holds it; a running driver claims it at its next pass" });
  assert.deepEqual((await text(cards.backlog)).slice(1), [`nothing holds it that why can see; nexus transit show ${cards.backlog.number} has the rest`]);
});

test("an unknown card is refused; under --json as an error document", async () => {
  const plain = await why("99");
  assert.equal(plain.code, 1);
  assert.equal(plain.err, "nexus transit why: no card 99 on the board\n");
  const json = await why("99", "--json");
  assert.equal(json.code, 1);
  assert.deepEqual(JSON.parse(json.out), { error: { code: "no-card", message: "nexus transit why: no card 99 on the board" } });
  const usage = await why();
  assert.equal(usage.code, 2);
});

test("why runs no mur and writes nothing", async () => {
  const board = await openBoard({ projectDir: p.dir });
  let commits: number;
  let events: number;
  try {
    commits = (await board.history()).commits.length;
    events = (await board.listEvents()).length;
  } finally {
    await board.close();
  }
  for (const card of Object.values(cards)) await why(String(card.number));
  assert.deepEqual(stub.calls(), []);
  const again = await openBoard({ projectDir: p.dir });
  try {
    assert.equal((await again.history()).commits.length, commits);
    assert.equal((await again.listEvents()).length, events);
  } finally {
    await again.close();
  }
});

test("why never creates a board", async () => {
  const empty = makeReadinessProject([], [{ name: "Done", executor: null, advance_on: "manual" }]);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let err = "";
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["why", "1", "--project", empty.dir], { cwd: os.tmpdir(), stdout, stderr, interactive: false });
  assert.equal(code, 1);
  assert.match(err, /no board in /);
});

