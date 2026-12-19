// Two judges that send work back to one stage, each with its own max_rounds, through the tick
// engine on a real board with the fake launcher standing in for mur. A judge's outcome is
// `failed`: its run exits 1 and files no report. Every other run exits 0 (success).
import { test } from "node:test";
import assert from "node:assert/strict";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import { cappedExits, createTickEngine, roundsUsed, type TickEngine, type TickEntry, type TickReport } from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { cli, machineWith } from "./support/intervene.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeTracksProject, rosterExec, seedCards } from "./support/transitRun.js";

type Judge = "Review" | "Verify";

interface Caps {
  review?: number;
  verify?: number;
  buildMaxVisits?: number;
}

interface Setup {
  dir: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: TickEngine;
  manifests: Record<string, string>;
  cardId: string;
}

function rounds(max: number | undefined): Record<string, unknown> {
  return max === undefined ? {} : { max_rounds: max };
}

async function setup(caps: Caps): Promise<Setup> {
  const project = makeTracksProject({
    manifests: ["build", "review", "verify"],
    stages: [
      {
        name: "Build",
        executor: rosterExec("build"),
        advance_on: "executor_success",
        reverse_unattended: true,
        ...(caps.buildMaxVisits === undefined ? {} : { max_visits: caps.buildMaxVisits }),
      },
      {
        name: "Review",
        executor: rosterExec("review"),
        advance_on: "executor_success",
        reverse_unattended: true,
        on_outcome: { failed: { return_to: "Build", ...rounds(caps.review) } },
      },
      {
        name: "Verify",
        executor: rosterExec("verify"),
        advance_on: "executor_success",
        reverse_unattended: true,
        on_outcome: { failed: { return_to: "Build", ...rounds(caps.verify) } },
      },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: "Two judges", stage: "Build" }]);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  await engine.tick(); // Build v1 is dispatched.
  return { dir: project.dir, board, preset, launcher, engine, manifests: project.manifests, cardId: card.cardId };
}

/** The stage of the one run in flight, by its manifest. */
function runningStage(s: Setup): string {
  const running = s.launcher.running();
  assert.equal(running.length, 1, `one run in flight, not ${running.length}`);
  const launch = s.launcher.launches[running[0]];
  const manifest = launch.kind === "single" ? launch.request.manifestPath : null;
  const stage = Object.entries(s.manifests).find(([, file]) => file === manifest)?.[0];
  assert.ok(stage !== undefined, `a known manifest: ${manifest}`);
  return stage[0].toUpperCase() + stage.slice(1);
}

/** Ends the one run in flight, which must be at `stage`, with `exitCode`, then ticks. */
async function end(s: Setup, stage: string, exitCode: 0 | 1): Promise<TickReport> {
  assert.equal(runningStage(s), stage);
  s.launcher.end(s.launcher.running()[0], { exitCode });
  return s.engine.tick();
}

/** Build passes, then each judge before `judge` passes, then `judge` fails. */
async function rejectAt(s: Setup, judge: Judge): Promise<TickReport> {
  await end(s, "Build", 0);
  if (judge === "Verify") await end(s, "Review", 0);
  return end(s, judge, 1);
}

function entry<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }> | undefined {
  return report.entries.find((e) => e.kind === kind) as Extract<TickEntry, { kind: K }> | undefined;
}

function launchesOf(s: Setup, stage: "build" | "review" | "verify"): number {
  return s.launcher.launches.filter((l) => l.kind === "single" && l.request.manifestPath === s.manifests[stage]).length;
}

async function stallOf(s: Setup): Promise<{ reason: string; cap: unknown }> {
  const stalls = (await s.board.listEvents({ cardId: s.cardId })).filter((e) => e.kind === "card-stalled");
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0].needsHuman, true);
  return stalls[0].payload as { reason: string; cap: unknown };
}

async function used(s: Setup): Promise<Record<string, number>> {
  const transitions = await s.board.listTransitions(s.cardId);
  return Object.fromEntries(cappedExits(s.preset).map((e) => [e.owner, roundsUsed(s.preset, e, transitions)]));
}

const SHOW = { interventions: { readMachine: async () => machineWith() } };

const RESULT = /The run's result: run ses_[0-9a-f]+ ended with exit code 1$/;

async function assertRecordedOutcomes(s: Setup): Promise<void> {
  for (const t of await s.board.listTransitions(s.cardId)) {
    const want = t.outcome === "routed" ? "failed" : t.outcome === "advanced" ? "success" : null;
    assert.equal(t.reportOutcome, want, `${t.outcome} ${t.fromStage} → ${t.toStage}`);
  }
}

test("(a) Review's fourth failure stalls the card in Review: three rounds of its max_rounds 3; Verify never runs", async () => {
  const s = await setup({ review: 3, verify: 2 });
  try {
    for (let round = 1; round <= 3; round++) {
      const routed = entry(await rejectAt(s, "Review"), "routed");
      assert.deepEqual(routed && [routed.to, routed.exit, routed.direction], ["Build", "return_to", "back"], `round ${round}`);
      if (round === 2) {
        // show --json counts each capped exit apart.
        const shown = await cli(s.dir, ["show", "1", "--json"], SHOW);
        assert.equal(shown.code, 0, shown.err);
        assert.deepEqual(JSON.parse(shown.out).rounds, [
          { exit: "Review", outcome: "failed", to: "Build", used: 2, maxRounds: 3 },
          { exit: "Verify", outcome: "failed", to: "Build", used: 0, maxRounds: 2 },
        ]);
      }
    }
    const capped = await rejectAt(s, "Review");
    assert.deepEqual(capped.entries.map((e) => e.kind), ["ended", "stalled"]);
    const card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Review", "stalled"]);
    const { reason, cap } = await stallOf(s);
    assert.deepEqual(cap, { exit: "Review", outcome: "failed", rounds: 3, maxRounds: 3, to: "Build" });
    assert.ok(reason.startsWith('max_rounds: the failed exit of "Review" has sent the card to "Build" 3 times on this trip; its max_rounds is 3. '), reason);
    assert.match(reason, RESULT);
    assert.equal(entry(capped, "stalled")!.reason, reason);
    assert.equal((await s.board.needsHuman({ cardId: s.cardId }))[0].reason, reason);
    assert.equal(launchesOf(s, "verify"), 0);
    assert.deepEqual(s.launcher.running(), []);
    const last = (await s.board.listTransitions(s.cardId)).at(-1)!;
    assert.deepEqual([last.outcome, last.fromStage, last.toStage, last.reportOutcome], ["stalled", "Review", "Review", null]);
    const routed = (await s.board.listTransitions(s.cardId)).filter((t) => t.outcome === "routed");
    assert.deepEqual(routed.map((t) => [t.fromStage, t.toStage, t.reportOutcome]), Array(3).fill(["Review", "Build", "failed"]));
    await assertRecordedOutcomes(s);

    // status's needs list names the card as stalled, with the reason under it.
    const shown = await cli(s.dir, ["status"]);
    assert.equal(shown.code, 0, shown.err);
    assert.match(shown.out, /^needs you\ncard 1 {2}Review {2}stalled {2}since .+ {2}Two judges\n {4}max_rounds: the failed exit of "Review" has sent the card to "Build" 3 times on this trip; its max_rounds is 3\. The run's result: run ses_[0-9a-f]+ ended with exit code 1\n {4}\$ nexus transit retry 1\n/);

    // status --json carries the reason too.
    const status = await cli(s.dir, ["status", "--json"]);
    assert.equal(status.code, 0, status.err);
    const needsPerson = (JSON.parse(status.out) as { needsPerson: { card: { number: number }; reason: string }[] }).needsPerson;
    assert.deepEqual(needsPerson.map((n) => n.card.number), [1]);
    assert.ok(needsPerson[0].reason.startsWith('max_rounds: the failed exit of "Review"'), needsPerson[0].reason);

    // The stall is a card-stalled event in the board's event log.
    const logs = await cli(s.dir, ["logs", "1"]);
    assert.equal(logs.code, 0, logs.err);
    const stalledLine = logs.out.split("\n").find((line) => line.includes("card-stalled"));
    assert.ok(stalledLine !== undefined, logs.out);
    assert.ok(stalledLine.includes("rounds 3 of 3 for Review failed, to Build"), stalledLine);
    assert.ok(stalledLine.endsWith("(needs a person)"), stalledLine);
  } finally {
    await s.board.close();
  }
});

test("(b) with Review passing, Verify's third failure stalls the card in Verify: two rounds of its max_rounds 2", async () => {
  const s = await setup({ review: 3, verify: 2 });
  try {
    for (let round = 1; round <= 2; round++) assert.equal(entry(await rejectAt(s, "Verify"), "routed")?.to, "Build", `round ${round}`);
    const capped = await rejectAt(s, "Verify");
    assert.deepEqual(capped.entries.map((e) => e.kind), ["ended", "stalled"]);
    const card = await s.board.getCard(s.cardId);
    assert.deepEqual([card.stage, card.status], ["Verify", "stalled"]);
    const { reason, cap } = await stallOf(s);
    assert.deepEqual(cap, { exit: "Verify", outcome: "failed", rounds: 2, maxRounds: 2, to: "Build" });
    assert.ok(reason.startsWith('max_rounds: the failed exit of "Verify" has sent the card to "Build" 2 times on this trip; its max_rounds is 2. '), reason);
    assert.deepEqual(await used(s), { Review: 0, Verify: 2 });
    await assertRecordedOutcomes(s);
  } finally {
    await s.board.close();
  }
});

test("(c) mixed: the judges' rounds are counted apart; Review stalls on its fourth failure with Verify at 1", async () => {
  const s = await setup({ review: 3, verify: 2 });
  try {
    await rejectAt(s, "Review");
    await rejectAt(s, "Review");
    assert.equal(entry(await rejectAt(s, "Verify"), "routed")?.to, "Build");
    assert.deepEqual(await used(s), { Review: 2, Verify: 1 });
    assert.equal(entry(await rejectAt(s, "Review"), "routed")?.to, "Build", "Review's round 3");
    const capped = await rejectAt(s, "Review");
    assert.equal(entry(capped, "stalled")?.stage, "Review");
    const { cap } = await stallOf(s);
    assert.deepEqual(cap, { exit: "Review", outcome: "failed", rounds: 3, maxRounds: 3, to: "Build" });
    assert.deepEqual(await used(s), { Review: 3, Verify: 1 });
    await assertRecordedOutcomes(s);
  } finally {
    await s.board.close();
  }
});

test("(d) control: with no max_rounds, Build's max_visits 6 stalls the sixth failure with today's reason and cap", async () => {
  const s = await setup({ buildMaxVisits: 6 });
  try {
    for (let round = 1; round <= 5; round++) assert.equal(entry(await rejectAt(s, "Review"), "routed")?.to, "Build", `round ${round}`);
    const capped = await rejectAt(s, "Review");
    assert.deepEqual(capped.entries.map((e) => e.kind), ["ended", "stalled"]);
    const { reason, cap } = await stallOf(s);
    assert.deepEqual(cap, { stage: "Build", visits: 6, maxVisits: 6, to: "Build" });
    assert.ok(reason.startsWith('max_visits: entering "Build" again would be visit 7; its max_visits is 6. '), reason);
    assert.match(reason, RESULT);
    assert.equal(cappedExits(s.preset).length, 0);
  } finally {
    await s.board.close();
  }
});

test("(e) a person's mv back to Build starts a new trip: the next Review failure routes, and show counts 1 of 3", async () => {
  const s = await setup({ review: 3, verify: 2 });
  try {
    for (let round = 1; round <= 4; round++) await rejectAt(s, "Review");
    assert.equal((await s.board.getCard(s.cardId)).status, "stalled");
    const before = await cli(s.dir, ["show", "1"], SHOW);
    assert.equal(before.code, 0, before.err);
    assert.equal(before.out.split("\n")[2], "rounds   Review failed: 3 of 3 · Verify failed: 0 of 2");

    const moved = await cli(s.dir, ["mv", "1", "Build", "--yes"]);
    assert.equal(moved.code, 0, moved.err + moved.out);
    const back = (await s.board.listTransitions(s.cardId)).at(-1)!;
    assert.deepEqual([back.outcome, back.fromStage, back.toStage, back.reportOutcome], ["reversed", "Review", "Build", null]);
    assert.deepEqual(await used(s), { Review: 0, Verify: 0 });

    await s.engine.tick(); // Build is dispatched again.
    const routed = entry(await rejectAt(s, "Review"), "routed");
    assert.equal(routed?.to, "Build");
    const shown = await cli(s.dir, ["show", "1"], SHOW);
    assert.equal(shown.code, 0, shown.err);
    const lines = shown.out.split("\n");
    assert.match(lines[1], /^stage {4}Build · /);
    assert.equal(lines[2], "rounds   Review failed: 1 of 3 · Verify failed: 0 of 2");
  } finally {
    await s.board.close();
  }
});

test("(f) a person's forward mv from Build to Verify does not reset Review's count", async () => {
  const s = await setup({ review: 3, verify: 2 });
  try {
    await rejectAt(s, "Review");
    await rejectAt(s, "Review");
    // Build fails with no exit for failed: the card stalls in Build, for a person to move.
    assert.equal(entry(await end(s, "Build", 1), "stalled")?.stage, "Build");
    const moved = await cli(s.dir, ["mv", "1", "Verify"]);
    assert.equal(moved.code, 0, moved.err + moved.out);
    const on = (await s.board.listTransitions(s.cardId)).at(-1)!;
    assert.deepEqual([on.outcome, on.fromStage, on.toStage], ["manual", "Build", "Verify"]);
    assert.deepEqual(await used(s), { Review: 2, Verify: 0 });

    await s.engine.tick(); // Verify is dispatched.
    assert.equal(entry(await end(s, "Verify", 1), "routed")?.to, "Build");
    assert.equal(entry(await rejectAt(s, "Review"), "routed")?.to, "Build", "Review's round 3");
    const capped = await rejectAt(s, "Review");
    assert.equal(entry(capped, "stalled")?.stage, "Review");
    const stalls = (await s.board.listEvents({ cardId: s.cardId })).filter((e) => e.kind === "card-stalled");
    assert.deepEqual((stalls.at(-1)!.payload as { cap: unknown }).cap, { exit: "Review", outcome: "failed", rounds: 3, maxRounds: 3, to: "Build" });
    assert.deepEqual(await used(s), { Review: 3, Verify: 1 });
  } finally {
    await s.board.close();
  }
});
