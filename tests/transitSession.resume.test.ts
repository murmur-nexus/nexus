// d565e242 (S11): `nexus transit resume` on a model stage. Every model stage runs as a team (ADR
// 0022), and mur run --roster takes no --resume, so resume reopens nothing: it refuses with the
// team line, which points at retry, and exits 1 without a chat hold or a board write. A run an
// older nexus recorded as a single capsule's session gets the same refusal, naming its session.
// Running, idle, no run and script refusals keep their lines. The board and preset are real; the
// card is stalled by the tick engine over a fake launcher.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type Card } from "../src/transit/board/index.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { CHAT_HOLDS_DIR } from "../src/transit/run/chatHold.js";
import type { CardRun } from "../src/transit/session/cardRun.js";
import { checkCardResume, offersResume, presetOverrideOf, type CardResumeRefusal } from "../src/transit/session/resume.js";
import { formationId } from "./support/capsuleRecord.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { fakeClock } from "./support/transitBoard.js";
import { dispatchedScript, dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";
import { cli } from "./support/intervene.js";

const T0 = 1_790_065_600_000;
const BOARD = "brd_x";

const project = makeRunProject({ stages: [{ name: "Build" }, { name: "Done", roster: null }] });
const presetP = loadTestPreset(project.presetFile);

function card(over: Partial<Card> = {}): Card {
  return {
    cardId: "crd_x",
    boardId: "brd_x",
    number: 7,
    title: "t",
    stage: "Build",
    status: "stalled",
    position: 0,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: 0,
    updatedAt: 0,
    dependsOn: [],
    touches: [],
    running: false,
    ...over,
  };
}
const stoppedRun = (over: Partial<CardRun> = {}): CardRun => ({
  address: "Build",
  live: false,
  id: { kind: "session", sessionId: "ses_seven" },
  acquiredAt: 1,
  workspace: null,
  output: null,
  contextId: null,
  timing: { startedAt: null, readyAt: null, endedAt: null },
  model: null,
  modelFrom: null,
  effort: null,
  effortFrom: null,
  thinking: null,
  thinkingFrom: null,
  entrySessionId: null,
  ...over,
});

async function resume(c: Card, runs: CardRun[], track?: string): Promise<CardResumeRefusal> {
  return checkCardResume({ preset: await presetP, boardId: BOARD, card: c, runs, projectDir: project.dir, ...(track ? { track } : {}) });
}

/** The refusal's line, `why` and `retry`. */
const refusal = (o: CardResumeRefusal) => {
  assert.equal(o.kind, "refused", JSON.stringify(o));
  return { line: o.line, why: o.why, retry: o.retry };
};

test("running, idle and no run are refused with their own lines", async () => {
  assert.deepEqual(refusal(await resume(card({ running: true }), [stoppedRun({ live: true })])), {
    line: "card 7 is still running; nexus transit attach 7 watches it",
    why: "its run is still going",
    retry: false,
  });
  assert.deepEqual(refusal(await resume(card({ status: "idle" }), [stoppedRun()])), {
    line: "card 7 is idle in Build, and the next tick may run it; resume a card once its run has stopped",
    why: "it is idle, and the next tick may run it",
    retry: false,
  });
  assert.deepEqual(refusal(await resume(card(), [])), {
    line: "card 7 has no session to resume at Build: no run of it there has started",
    why: "no run of it at Build has started",
    retry: false,
  });
});

test("S11: a team run is refused with the team line, which points at retry", async () => {
  const frm = formationId("d");
  assert.deepEqual(refusal(await resume(card(), [stoppedRun({ id: { kind: "formation", formationId: frm } })])), {
    line: `card 7 ran as team ${frm} at Build; mur run --roster takes no --resume, so there is no session to reopen. nexus transit retry 7 continues the lead's conversation`,
    why: "it ran as a team, and mur run --roster takes no --resume",
    retry: true,
  });
});

test("S11: a single capsule's session an older nexus recorded is refused the same way, naming its session", async () => {
  assert.deepEqual(refusal(await resume(card(), [stoppedRun()])), {
    line: "card 7 ran session ses_seven at Build, and every model stage now runs as a team; mur run --roster takes no --resume, so there is no session to reopen. nexus transit retry 7 continues the lead's conversation",
    why: "it ran as a team, and mur run --roster takes no --resume",
    retry: true,
  });
  assert.equal(offersResume(), false, "show never hints resume");
});

test("several stopped runs are refused without --track, and --track picks one", async () => {
  const runs = [
    stoppedRun({ address: "Build.a", id: { kind: "formation", formationId: formationId("a") } }),
    stoppedRun({ address: "Build.b", id: { kind: "formation", formationId: formationId("b") } }),
  ];
  const several = refusal(await resume(card(), runs));
  assert.match(several.line, /^card 7 has 2 runs at Build; name one with --track:/);
  assert.equal(several.why, "it has no single stopped run at Build to resume");
  assert.equal(several.retry, false);
  assert.equal(
    refusal(await resume(card(), runs, "b")).line,
    `card 7 ran as team ${formationId("b")} at Build.b; mur run --roster takes no --resume, so there is no session to reopen. nexus transit retry 7 continues the lead's conversation`,
  );
});

test("S11: nexus transit resume on a model stage's stalled card exits 1 with the team line, holds nothing and moves nothing", async () => {
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: project.dir, clock });
  const preset = await presetP;
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  const holds = path.join(board.paths.dir, CHAT_HOLDS_DIR);
  try {
    await seedCards(board, [{ title: "Teach the dog to sit", stage: "Build" }]);
    await engine.tick();
    launcher.end(0, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
    await engine.tick();
    const [stored] = await board.listCards();
    assert.equal(stored.status, "stalled");
    const frm = launcher.launches[0]!.runId.formationId;

    const resumed = await cli(project.dir, ["resume", "1"]);
    assert.equal(resumed.code, 1);
    assert.equal(
      resumed.err,
      `card 1 ran as team ${frm} at Build; mur run --roster takes no --resume, so there is no session to reopen. nexus transit retry 1 continues the lead's conversation\n`,
    );
    assert.equal(resumed.out, "");
    assert.deepEqual(fs.existsSync(holds) ? fs.readdirSync(holds) : [], [], "no chat hold is left");
    assert.equal((await board.getCard(stored.cardId)).status, "stalled");
    assert.equal(launcher.launches.length, 1, "nothing was launched");
  } finally {
    await board.close();
  }
});

test("S12: a script run is not resumed; retry runs it again", async () => {
  assert.deepEqual(refusal(await resume(card(), [stoppedRun({ id: { kind: "script", scriptId: "scr_77_0123abcd" }, output: "/p/x.log" })])), {
    line: "card 7's run at Build was a script (scr_77_0123abcd): a script is not resumed; nexus transit retry 7 runs it again",
    why: "its run was a script, which is not resumed",
    retry: true,
  });

  const failed = await dispatchedScript("exit 3");
  try {
    await failed.engine.drain();
    assert.equal((await failed.board.getCard(failed.card.cardId)).status, "stalled");
    const resumed = await cli(failed.project.dir, ["resume", "1"]);
    assert.equal(resumed.code, 1);
    assert.equal(resumed.err.trim(), `card 1's run at Build was a script (${failed.scriptId}): a script is not resumed; nexus transit retry 1 runs it again`);
  } finally {
    await failed.board.close();
  }
});

test("presetOverrideOf: each value whose source is the preset; a thinking other than enabled or disabled is null", () => {
  assert.deepEqual(presetOverrideOf(stoppedRun()), { model: null, effort: null, thinking: null });
  assert.deepEqual(
    presetOverrideOf(stoppedRun({ model: "sonnet", modelFrom: "manifest", effort: "low", effortFrom: "preset", thinking: "enabled", thinkingFrom: "manifest" })),
    { model: null, effort: "low", thinking: null },
  );
  assert.deepEqual(
    presetOverrideOf(stoppedRun({ model: "haiku", modelFrom: "preset", effort: null, effortFrom: null, thinking: "enabled", thinkingFrom: "preset" })),
    { model: "haiku", effort: null, thinking: "enabled" },
  );
  assert.deepEqual(presetOverrideOf(stoppedRun({ thinking: "maybe", thinkingFrom: "preset" })), { model: null, effort: null, thinking: null });
});

