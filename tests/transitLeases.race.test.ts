import { test } from "node:test";
import assert from "node:assert/strict";

import { CLAIM_GUARD, CLAIM_SQL } from "../src/transit/board/leaseStore.js";
import { checkRace, controlClaimSql, runClaimRace, type ClaimReply, type RaceRound } from "./support/claimRace.js";

// The atomic claim, proven against real processes: 8 daemons, 100 rounds, one
// key. TRANSIT_CLAIM_RACE_CONTROL=1 runs the main test with the claim's guard
// removed, which must make it fail; the last test runs that control every time.

const CHILDREN = 8;
const ROUNDS = 100;
const CONTROL = process.env.TRANSIT_CLAIM_RACE_CONTROL === "1";

test(
  `${CHILDREN} daemons race for one key over ${ROUNDS} rounds: exactly one winner each round, fence = round` +
    (CONTROL ? " [TRANSIT_CLAIM_RACE_CONTROL=1: claim guard removed, this must fail]" : ""),
  async (t) => {
    const outcome = await runClaimRace({ children: CHILDREN, rounds: ROUNDS, control: CONTROL });
    t.diagnostic(`busy outcomes retried: ${outcome.busy} over ${ROUNDS} rounds of ${CHILDREN} claimants`);
    const violations = checkRace(outcome.rounds, outcome.finalLease?.fence ?? null);
    assert.equal(
      violations.length,
      0,
      `the claim race went wrong (${violations.length} violations, first 20):\n${violations.slice(0, 20).join("\n")}`,
    );
    assert.equal(outcome.finalLease?.fence, ROUNDS);
    assert.equal(outcome.finalLease?.daemonId, null);
    assert.equal(outcome.leaseRows, 1, "one permanent row for the key");
  },
);

test("control: without its guard the claim lets several daemons win one round, and checkRace says so", async () => {
  const outcome = await runClaimRace({ children: CHILDREN, rounds: 3, control: true });
  const violations = checkRace(outcome.rounds, outcome.finalLease?.fence ?? null);
  assert.ok(violations.some((v) => /^round \d+: [2-9] winners/.test(v)), violations.join("\n"));
});

test("controlClaimSql removes exactly the guard", () => {
  const sql = controlClaimSql();
  assert.notEqual(sql, CLAIM_SQL);
  assert.ok(!sql.includes(CLAIM_GUARD));
  assert.equal(sql, CLAIM_SQL.replace(CLAIM_GUARD, "1"));
});

function reply(r: number, daemonId: string, outcome: Partial<ClaimReply>): ClaimReply {
  return { r, daemonId, claimed: false, busy: 0, ...outcome };
}

test("checkRace: accepts one winner per round, flags every other shape", () => {
  const good: RaceRound[] = [1, 2].map((r) => ({
    r,
    replies: [reply(r, "a", { claimed: true, fence: r }), reply(r, "b", { reason: "held" }), reply(r, "c", { reason: "busy" })],
  }));
  assert.deepEqual(checkRace(good, 2), []);
  assert.deepEqual(checkRace(good, 3), ["after round 2: final fence 3, expected 2"]);

  const bad: RaceRound[] = [
    { r: 1, replies: [reply(1, "a", { claimed: true, fence: 1 }), reply(1, "b", { claimed: true, fence: 2 })] },
    { r: 2, replies: [reply(2, "a", { reason: "held" })] },
    { r: 3, replies: [reply(3, "a", { claimed: true, fence: 3 }), reply(3, "b", { error: "boom" }), reply(3, "c", { reason: "project-capacity" })] },
  ];
  assert.deepEqual(checkRace(bad), [
    "round 1: 2 winners, expected exactly 1 (fences 1, 2)",
    "round 1: b won with fence 2, expected 1",
    "round 2: 0 winners, expected exactly 1",
    "round 3: b threw: boom",
    "round 3: c lost with reason project-capacity, expected held or busy",
  ]);
});
