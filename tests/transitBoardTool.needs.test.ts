// 3b81edc6: the board tool's `needs` read verb answers what `needs --json`
// prints (S5), and the refusals a person can lift end with the command a
// person runs: `not-granted` (S5) and `protected-stage`, through a call and
// through an approved request (S6).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

import { openBoard } from "../src/transit/board/index.js";
import { BOARD_TOOL_GROUPS } from "../src/transit/boardTool/verbs.js";
import { runTransitCli } from "../src/transit/cli.js";
import { LIFT_PREFIX, personLifts, withLift } from "../src/transit/lift.js";
import type { NeedsJson } from "../src/transit/needs.js";
import { OPERATOR_VERBS } from "../src/transit/operator/grant.js";
import { MISSING_ARTIFACT_FINDING } from "./fixtures/murDoctorJson.js";
import { boardCounts, run, runJson, serve, type Served } from "./support/boardTool.js";
import { NO_EFFECTS } from "./support/intervene.js";
import { buildReviewProject, HOST } from "./support/readiness.js";
import { dmn, makeRunProject, seedCards } from "./support/transitRun.js";

const servers: Served[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

async function served(dir: string, presetFile?: string): Promise<Served> {
  const s = await serve(dir, presetFile === undefined ? {} : { presetFile });
  servers.push(s);
  return s;
}

/** Backlog → Build → Review → Done, nothing running anywhere; card 1 in Build, card 2 stalled in Build. */
async function project(): Promise<{ dir: string; presetFile: string }> {
  const p = makeRunProject({
    stages: [
      { name: "Backlog", roster: null },
      { name: "Build", roster: null },
      { name: "Review", roster: null },
      { name: "Done", roster: null },
    ],
    workspace: "none",
  });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [, two] = await seedCards(board, [
      { title: "one", stage: "Build" },
      { title: "two", stage: "Build" },
    ]);
    await board.write((tx) => {
      tx.setCardStatus(two.cardId, "stalled");
      tx.appendEvent({ cardId: two.cardId, kind: "card-stalled", needsHuman: true, reason: "it broke" });
    });
  } finally {
    await board.close();
  }
  return { dir: p.dir, presetFile: p.presetFile };
}

test("lift lines: the prefix, a person's command", () => {
  assert.equal(LIFT_PREFIX, "to move it: ");
  assert.equal(personLifts("nexus transit mv 1 Review"), "to move it: a person runs nexus transit mv 1 Review");
  assert.equal(withLift("refused", personLifts("x")), "refused\nto move it: a person runs x");
});

test("S5: needs is a read verb in every read grant; it answers needs --json and writes nothing; help lists it after status", async () => {
  assert.deepEqual(BOARD_TOOL_GROUPS.read.slice(0, 2), ["status", "needs"]);
  assert.ok(OPERATOR_VERBS.includes("read"));
  const { dir, presetFile } = await project();
  const s = await served(dir, presetFile);
  const grant = { board: dir, verbs: ["read"] };
  const before = boardCounts(dir);
  const answer = await s.call(grant, { verb: "needs" });
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.equal(answer.effect, "read");
  assert.deepEqual(answer.result, await runJson(dir, ["needs", "--json"]));
  assert.deepEqual((answer.result as { needs: { kind: string }[] }).needs.map((n) => n.kind), ["stalled"]);
  assert.deepEqual(boardCounts(dir), before, "the verb writes nothing");

  const help = await s.call(grant, { verb: "help" });
  assert.ok(help.ok);
  const verbs = (help.result as { verbs: { verb: string }[] }).verbs.map((v) => v.verb);
  assert.equal(verbs.indexOf("needs"), verbs.indexOf("status") + 1);
});

test("an unready stage is in needs's answer as needs --json gives it", async () => {
  const p = buildReviewProject();
  const board = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(board, [{ title: "one", stage: "Review" }]);
    await board.recordStageReadiness(
      [{ address: "Review", stage: "Review", track: null, host: HOST, verdict: "refused", capsule: "manifest review/murmur.yaml", errors: [MISSING_ARTIFACT_FINDING], warnings: 0, reason: null }],
      dmn(1),
    );
  } finally {
    await board.close();
  }
  const s = await served(p.dir, p.presetFile);
  const answer = await s.call({ board: p.dir, verbs: ["read"] }, { verb: "needs" });
  assert.ok(answer.ok, JSON.stringify(answer));
  assert.deepEqual(answer.result, await runJson(p.dir, ["needs", "--json"]));
  const [need] = (answer.result as NeedsJson).needs;
  assert.deepEqual([need.kind, need.card, need.unready?.stages.map((at) => [at.address, at.cards.map((c) => c.number)])], ["unready", null, [["Review", [1]]]]);
});

test("S5: not-granted ends with the command a person runs; the first line and the code are unchanged", async () => {
  const { dir } = await project();
  const s = await served(dir);
  const grant = { board: dir, verbs: ["ls", "show"] };
  const needs = await s.call(grant, { verb: "needs" });
  assert.ok(!needs.ok);
  assert.equal(needs.error.code, "not-granted");
  assert.equal(
    needs.error.message,
    "nexus transit tool: needs is not granted to capsule ops-1; granted: ls, show\nto move it: a person runs nexus transit needs",
  );
  const mv = await s.call(grant, { verb: "mv", card: 1, to: "Review", reason: "ready" });
  assert.ok(!mv.ok);
  assert.equal(mv.error.message.split("\n").at(-1), "to move it: a person runs nexus transit mv 1 Review");
  // Input that does not check names the bare command.
  const bad = await s.call(grant, { verb: "mv", card: 1 });
  assert.ok(!bad.ok);
  assert.equal(bad.error.code, "not-granted");
  assert.equal(bad.error.message.split("\n").at(-1), "to move it: a person runs nexus transit mv");
});

test("S6: a protected mv ends with the person's command, which then succeeds", async () => {
  const { dir } = await project();
  const s = await served(dir);
  const lift = "to move it: a person runs nexus transit mv 1 Review";

  const called = await s.call({ board: dir, verbs: ["read", "act"], protect: ["Review"] }, { verb: "mv", card: 1, to: "Review", reason: "ready" });
  assert.ok(!called.ok);
  assert.equal(called.error.code, "protected-stage");
  const lines = called.error.message.split("\n");
  assert.equal(lines.length, 2, called.error.message);
  assert.match(lines[0], /card 1 cannot enter Review: Review is a protected stage in this capsule's grant/);
  assert.equal(lines[1], lift);

  // The person runs it: protection never holds a person's own command.
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let err = "";
  stderr.on("data", (c) => (err += c));
  stdout.resume();
  const code = await runTransitCli(["mv", "1", "Review", "--yes"], {
    cwd: dir,
    stdout,
    stderr,
    interactive: false,
    confirm: async () => false,
    interventions: NO_EFFECTS,
  });
  assert.equal(code, 0, err);
  const ls = (await runJson(dir, ["ls", "--json"])) as { card: { number: number; stage: string } }[];
  assert.equal(ls.find((r) => r.card.number === 1)!.card.stage, "Review");
  assert.equal((await run(dir, ["needs"])).code, 0);
});
