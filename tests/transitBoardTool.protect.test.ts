// S2 (e1d8aa46): a grant's protected stages hold for moves made through the
// board tool: mv, add and an event that would confirm a wait cannot take
// a card into a protected stage, nor forward out of or past one. A person's
// own commands are unaffected.
// 4bc55d20: a capsule's add may create a card in the preset's first stage even
// when that stage is protected (S1–S8 of the slice); leaving it forward is not.
import { test, after } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { boardToolActor } from "../src/transit/boardTool/call.js";
import { protectedMoveRefusal } from "../src/transit/boardTool/protect.js";
import { protectedStages } from "../src/transit/operator/render.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { boardCounts, cardIdOf, runLines, SES, serve, type Served } from "./support/boardTool.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli, snapshot } from "./support/intervene.js";
import { installMurStub } from "./support/murStub.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

// `mv` loads the preset with mur doctor admission; Review runs a capsule.
const stub = installMurStub();
const servers: Served[] = [];
after(async () => {
  for (const s of servers) await s.close();
  stub.restore();
});

const STAGES = ["Build", "Review", "Ship", "Done"];

test("protectedMoveRefusal: into, forward out of and past a protected stage are refused; backward and before it are not", () => {
  const P = ["Review"];
  const cases: [string | null, string | null, string | null][] = [
    ["Build", "Review", "card 1 cannot enter Review: Review is a protected stage in this capsule's grant"],
    ["Build", "Ship", "card 1 cannot pass Review on its way to Ship: Review is a protected stage in this capsule's grant"],
    ["Review", "Ship", "card 1 cannot leave Review forward: Review is a protected stage in this capsule's grant"],
    ["Review", "Done", "card 1 cannot leave Review forward: Review is a protected stage in this capsule's grant"],
    ["Review", "Review", "card 1 cannot enter Review: Review is a protected stage in this capsule's grant"],
    ["Review", null, "card 1 cannot leave Review forward: Review is a protected stage in this capsule's grant"],
    ["Review", "Build", null],
    ["Ship", "Build", null],
    ["Ship", "Done", null],
    ["Done", "Ship", null],
    ["Build", "Build", null],
    ["Ship", null, null],
  ];
  for (const [from, to, line] of cases) {
    const got = protectedMoveRefusal(STAGES, from, to, P, { card: 1 });
    assert.deepEqual(got, line === null ? null : { code: "protected-stage", line }, `${from} -> ${to}`);
  }
  assert.deepEqual(protectedMoveRefusal(STAGES, null, "Ship", P), {
    code: "protected-stage",
    line: "a new card cannot pass Review on its way to Ship: Review is a protected stage in this capsule's grant",
  });
  assert.equal(protectedMoveRefusal(STAGES, null, "Build", P), null);
  assert.equal(protectedMoveRefusal(STAGES, null, "Backlog", P), null);
  // A card in a stage the preset does not have passes every protected stage before its target.
  assert.equal(protectedMoveRefusal(STAGES, "Gone", "Ship", P, { card: 3 })?.code, "protected-stage");
  assert.equal(protectedMoveRefusal(STAGES, "Build", "Ship", []), null);
  assert.deepEqual(protectedMoveRefusal(STAGES, "Build", "Build", ["Reveiw"]), {
    code: "bad-grant",
    line: `the capsule's grant protects "Reveiw", which is not a stage of this board's preset; its stages are Build, Review, Ship, Done`,
  });

  // S1 (4bc55d20): a new card may enter a protected first stage; nothing else changes.
  const why = (stage: string) => `${stage} is a protected stage in this capsule's grant`;
  assert.equal(protectedMoveRefusal(STAGES, null, "Build", ["Build"]), null);
  assert.equal(protectedMoveRefusal(STAGES, null, "Build", ["Build", "Review"]), null);
  assert.deepEqual(protectedMoveRefusal(STAGES, null, "Review", ["Build"]), {
    code: "protected-stage",
    line: "a new card cannot pass Build on its way to Review: Build is a protected stage in this capsule's grant",
  });
  assert.deepEqual(protectedMoveRefusal(STAGES, null, "Review", ["Review"]), {
    code: "protected-stage",
    line: `a new card cannot enter Review: ${why("Review")}`,
  });
  assert.deepEqual(protectedMoveRefusal(STAGES, "Build", "Build", ["Build"], { card: 1 }), {
    code: "protected-stage",
    line: `card 1 cannot enter Build: ${why("Build")}`,
  });
  assert.deepEqual(protectedMoveRefusal(STAGES, "Build", "Review", ["Build"], { card: 1 }), {
    code: "protected-stage",
    line: `card 1 cannot leave Build forward: ${why("Build")}`,
  });
  assert.deepEqual(protectedMoveRefusal(STAGES, "Build", null, ["Build"], { card: 1 }), {
    code: "protected-stage",
    line: `card 1 cannot leave Build forward: ${why("Build")}`,
  });
  // Backward into the protected first stage is still entering it.
  assert.deepEqual(protectedMoveRefusal(STAGES, "Review", "Build", ["Build"], { card: 1 }), {
    code: "protected-stage",
    line: `card 1 cannot enter Build: ${why("Build")}`,
  });
  // bad-grant takes precedence over the exception.
  assert.equal(protectedMoveRefusal(STAGES, null, "Build", ["Build", "Reveiw"])?.code, "bad-grant");
});

test("S7: a coding pipeline under operator init's default protect lets a new card into Backlog and not past it", async () => {
  const preset = await loadTestPreset(new URL("./fixtures/transit/presets/coding-pipeline/preset.yaml", import.meta.url).pathname);
  const P = protectedStages(preset);
  const stages = preset.stages.map((s) => s.name);
  assert.equal(stages[0], "Backlog");
  assert.equal(P[0], "Backlog");
  assert.equal(protectedMoveRefusal(stages, null, stages[0], P), null);
  const past = protectedMoveRefusal(stages, null, stages[1], P);
  assert.equal(past?.code, "protected-stage");
  assert.match(past?.line ?? "", /a new card cannot pass Backlog on its way to Design/);
});

test("S2: under protect: [Review], moves into, out of and past Review are refused with nothing written; a person's mv is not", async () => {
  const p = makeRunProject({
    stages: [
      { name: "Build", script: { apply: "exit 1" } },
      // The tool has no terminal, so a backward move out of Review needs it reversible unattended.
      { name: "Review", advanceOn: "external_confirmation", confirmedBy: "approved", reverseUnattended: true },
      { name: "Ship", roster: null },
      { name: "Done", roster: null },
    ],
    workspace: "none",
  });
  const dir = p.dir;
  // Card 2 awaiting in Review, as transitEvent.test.ts's awaitingCard brings it there.
  const board: BoardService = await openBoard({ projectDir: dir });
  try {
    const preset = await loadTestPreset(p.presetFile);
    await seedCards(board, [{ title: "awaiting", stage: "Review" }]);
    const launcher = fakeLauncher();
    const engine = await createTickEngine({ board, preset, projectDir: dir, launcher, daemonId: dmn(1), reports: NO_REPORT_STORE });
    await engine.tick();
    launcher.end(0);
    await engine.tick();
    const awaiting = await board.findCard({ number: 1 });
    assert.deepEqual([awaiting?.stage, awaiting?.status], ["Review", "awaiting"]);
  } finally {
    await board.close();
  }
  // Renumber for the scenario: card 2 is the awaiting one, card 1 stalls in Build.
  const seed = await openBoard({ projectDir: dir });
  try {
    await seedCards(seed, [{ title: "stalled", stage: "Build" }]);
  } finally {
    await seed.close();
  }
  const tick = await cli(dir, ["tick"]);
  assert.equal(tick.code, 0, tick.err);
  const awaitingNo = 1;
  const stalledNo = 2;

  const s = await serve(dir);
  servers.push(s);
  const grant = { board: dir, verbs: ["read", "mv", "event", "add"], protect: ["Review"] };
  const reader = await openBoard({ projectDir: dir, mustExist: true });
  try {
    const ids = [await cardIdOf(dir, stalledNo), await cardIdOf(dir, awaitingNo)];
    const refused: [Record<string, unknown>, RegExp][] = [
      [{ verb: "mv", card: stalledNo, to: "Review" }, /cannot enter Review/],
      [{ verb: "mv", card: stalledNo, to: "Ship" }, /cannot pass Review on its way to Ship/],
      [{ verb: "mv", card: awaitingNo, to: "Ship" }, /cannot leave Review forward/],
      [{ verb: "event", name: "approved", card: awaitingNo }, /cannot leave Review forward/],
      [{ verb: "add", title: "late", stage: "Ship" }, /a new card cannot pass Review on its way to Ship/],
      [{ verb: "add", title: "late", stage: "Review" }, /a new card cannot enter Review/],
    ];
    for (const [input, message] of refused) {
      const counts = boardCounts(dir);
      const snaps = [await snapshot(reader, ids[0]), await snapshot(reader, ids[1])];
      const answer = await s.call(grant, { ...input, reason: "move it" });
      assert.ok(!answer.ok, JSON.stringify({ input, answer }));
      assert.equal(answer.error.code, "protected-stage", JSON.stringify({ input, answer }));
      assert.match(answer.error.message, message);
      // One refusal line, then the command a person runs to make the move (3b81edc6).
      const lines = answer.error.message.split("\n");
      assert.equal(lines.length, 2, answer.error.message);
      assert.match(lines[1], /^to move it: a person runs nexus transit \S/);
      assert.equal(answer.exit, 1);
      assert.deepEqual(boardCounts(dir), counts, JSON.stringify(input));
      assert.deepEqual([await snapshot(reader, ids[0]), await snapshot(reader, ids[1])], snaps, JSON.stringify(input));
    }

    const back = await s.call(grant, { verb: "mv", card: awaitingNo, to: "Build", reason: "rework" });
    assert.equal(back.ok, true, JSON.stringify(back));
    const early = await s.call(grant, { verb: "add", title: "early", stage: "Build", reason: "split" });
    assert.equal(early.ok, true, JSON.stringify(early));

    // A person's own command is unaffected.
    const person = await cli(dir, ["mv", String(stalledNo), "Ship", "--yes"]);
    assert.equal(person.code, 0, person.err);
    assert.equal((await reader.findCard({ number: stalledNo }))?.stage, "Ship");

    const typo = await s.call({ ...grant, protect: ["Reveiw"] }, { verb: "mv", card: stalledNo, to: "Done", reason: "x" });
    assert.ok(!typo.ok);
    assert.equal(typo.error.code, "bad-grant", JSON.stringify(typo));
    assert.match(typo.error.message, /"Reveiw", which is not a stage/);
    const ls = await s.call({ ...grant, protect: ["Reveiw"] }, { verb: "ls" });
    assert.equal(ls.ok, true, JSON.stringify(ls));
  } finally {
    await reader.close();
  }
});

test("S2–S5: under protect: [Backlog], a capsule's add creates a card in Backlog; mv and add past it, and mv back into it, are refused", async () => {
  const p = makeRunProject({
    stages: [
      { name: "Backlog", roster: null },
      { name: "Design", roster: null },
      { name: "Done", roster: null },
    ],
    workspace: "none",
  });
  const dir = p.dir;
  const seeded = await cli(dir, ["add", "seed"]);
  assert.equal(seeded.code, 0, seeded.err);

  const s = await serve(dir);
  servers.push(s);
  const grant = { board: dir, verbs: ["read", "mv", "add"], protect: ["Backlog"] };
  const reader = await openBoard({ projectDir: dir, mustExist: true });
  try {
    // S2: add with no stage and add into Backlog both make one card in Backlog, one commit each.
    const made: number[] = [];
    for (const input of [
      { verb: "add", title: "proposed", reason: "propose" },
      { verb: "add", title: "named", stage: "Backlog", reason: "propose" },
    ]) {
      const before = boardCounts(dir);
      const answer = await s.call(grant, input);
      assert.equal(answer.ok, true, JSON.stringify({ input, answer }));
      assert.ok(answer.ok);
      const n = (answer.result as { card: { number: number } }).card.number;
      made.push(n);
      const card = await reader.findCard({ number: n });
      assert.deepEqual([card?.title, card?.stage], [input.title, "Backlog"]);
      assert.equal(boardCounts(dir).commits, before.commits + 1, JSON.stringify(input));
    }
    assert.equal((await reader.listCards()).length, 3);
    const logged = (await runLines(dir, ["log", "--actor", "capsule", "--json"])) as { actor: string; actorReason: string }[];
    const actor = boardToolActor("ops-1", SES, "add");
    assert.ok(actor.startsWith("capsule ops-1 ") && actor.endsWith(" via nexus transit add"), actor);
    assert.equal(logged.length, 2, JSON.stringify(logged));
    for (const entry of logged) {
      assert.equal(entry.actor, actor, JSON.stringify(entry));
      assert.equal(entry.actorReason, "propose", JSON.stringify(entry));
    }

    const n = made[0];
    const id = await cardIdOf(dir, n);
    const refuse = async (input: Record<string, unknown>, message: RegExp | string) => {
      const counts = boardCounts(dir);
      const snap = await snapshot(reader, id);
      const answer = await s.call(grant, input);
      assert.ok(!answer.ok, JSON.stringify({ input, answer }));
      assert.equal(answer.error.code, "protected-stage", JSON.stringify({ input, answer }));
      if (typeof message === "string") assert.ok(answer.error.message.includes(message), answer.error.message);
      else assert.match(answer.error.message, message);
      // One refusal line, then the command a person runs to make the move (3b81edc6).
      const lines = answer.error.message.split("\n");
      assert.equal(lines.length, 2, answer.error.message);
      assert.match(lines[1], /^to move it: a person runs nexus transit (mv|add) /);
      assert.equal(answer.exit, 1);
      assert.deepEqual(boardCounts(dir), counts, JSON.stringify(input));
      assert.deepEqual(await snapshot(reader, id), snap, JSON.stringify(input));
    };

    // S3: nothing the capsule does takes the card out of Backlog.
    const leave = `card ${n} cannot leave Backlog forward: Backlog is a protected stage in this capsule's grant`;
    await refuse({ verb: "mv", card: n, to: "Design", reason: "go" }, leave);
    const person = await cli(dir, ["mv", String(n), "Design", "--yes"]);
    assert.equal(person.code, 0, person.err);
    assert.equal((await reader.findCard({ number: n }))?.stage, "Design");

    // S4: a new card cannot be added past Backlog.
    const cards = (await reader.listCards()).length;
    await refuse({ verb: "add", title: "skipper", stage: "Design", reason: "propose" }, "a new card cannot pass Backlog on its way to Design");
    assert.equal((await reader.listCards()).length, cards);

    // S5: a backward mv into the protected first stage is still refused.
    await refuse({ verb: "mv", card: n, to: "Backlog", reason: "back" }, `card ${n} cannot enter Backlog`);
  } finally {
    await reader.close();
  }
});
