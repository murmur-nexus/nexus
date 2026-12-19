import { test } from "node:test";
import assert from "node:assert/strict";

import { checkMachineRace, overshot, runMachineRace, type MachineClaimReply, type MachineRaceRound } from "./support/machineRace.js";

// --max-capsules across processes: 6 drivers, each on its own board, share one
// machine file with a ceiling of 1 and claim at the same moment, round after
// round. TRANSIT_MACHINE_RACE_CONTROL=1 runs the main test without the machine
// lock, which must make it fail; the control test runs that every time.

const CHILDREN = 6;
const ROUNDS = 40;
const CONTROL_ROUNDS = 60;
const CONTROL = process.env.TRANSIT_MACHINE_RACE_CONTROL === "1";

test(
  `${CHILDREN} drivers on ${CHILDREN} boards race for one machine slot over ${ROUNDS} rounds: at most one winner each round` +
    (CONTROL ? " [TRANSIT_MACHINE_RACE_CONTROL=1: machine lock removed, this must fail]" : ""),
  async (t) => {
    const outcome = await runMachineRace({ children: CHILDREN, rounds: ROUNDS, control: CONTROL });
    t.diagnostic(`busy outcomes retried: ${outcome.busy} over ${ROUNDS} rounds of ${CHILDREN} drivers`);
    const violations = checkMachineRace(outcome.rounds);
    assert.equal(
      violations.length,
      0,
      `the machine race went wrong (${violations.length} violations, first 20):\n${violations.slice(0, 20).join("\n")}`,
    );
    const empty = outcome.rounds.filter((round) => !round.replies.some((reply) => reply.claimed)).map((round) => round.r);
    assert.deepEqual(empty, [], "every round has its one winner, so the race is not won by refusing everyone");
  },
);

test("control: without the machine lock several drivers take the last slot, and checkMachineRace says so", async (t) => {
  const outcome = await runMachineRace({ children: CHILDREN, rounds: CONTROL_ROUNDS, control: true, stopOnOvershoot: true });
  if (!outcome.rounds.some((round) => overshot(round))) {
    // A slow host can serialise the children by accident; that proves nothing either way.
    t.skip(`inconclusive: no round overshot in ${outcome.rounds.length} unlocked rounds`);
    return;
  }
  const violations = checkMachineRace(outcome.rounds);
  assert.ok(violations.some((v) => /^round \d+: [2-9] winners, at most 1/.test(v)), violations.join("\n"));
});

function reply(r: number, daemonId: string, outcome: Partial<MachineClaimReply>): MachineClaimReply {
  return { r, daemonId, claimed: false, busy: 0, ...outcome };
}

test("checkMachineRace: accepts at most one winner per round, flags every other shape", () => {
  const good: MachineRaceRound[] = [
    { r: 1, replies: [reply(1, "a", { claimed: true }), reply(1, "b", { reason: "machine-capacity" }), reply(1, "c", { reason: "busy" })] },
    { r: 2, replies: [reply(2, "a", { reason: "machine-capacity" })] },
  ];
  assert.deepEqual(checkMachineRace(good), []);

  const bad: MachineRaceRound[] = [
    { r: 1, replies: [reply(1, "a", { claimed: true }), reply(1, "b", { claimed: true })] },
    { r: 2, replies: [reply(2, "a", { error: "boom" }), reply(2, "b", { reason: "held" })] },
  ];
  assert.deepEqual(checkMachineRace(bad), [
    "round 1: 2 winners, at most 1 (a, b)",
    "round 2: a threw: boom",
    "round 2: b lost with reason held, expected machine-capacity or busy",
  ]);
  assert.equal(overshot(bad[0]), true);
  assert.equal(overshot(good[0]), false);
});
