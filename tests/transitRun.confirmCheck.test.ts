// A stage's confirm_check: the tick engine runs it while a card waits at an
// external_confirmation stage, records the stage's confirmed_by event on exit 0,
// and raises a person after failures in a row. Real board, fake launcher; the
// check runs through a real /bin/sh unless a test stubs the runner.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  CHECK_NOTE_MAX,
  CheckSchedule,
  checkRaiseReason,
  createTickEngine,
  judgeCheck,
  type ConfirmCheckEnd,
  type ConfirmCheckRequest,
  type ConfirmCheckRunner,
  type TickEngine,
  type TickEntry,
  type TickReport,
} from "../src/transit/run/index.js";
import { createWorkspaceProvider } from "../src/transit/workspace/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { fakeClock, type FakeClock } from "./support/transitBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type StageSpec } from "./support/transitRun.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";

const T0 = 1_790_000_000_000;
const EVERY_MS = 300_000;

interface Setup {
  dir: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: TickEngine;
  clock: FakeClock;
  workspaceRoot: string;
  cards: StoredCard[];
}

async function setup(spec: RunProjectSpec, cards: { title: string; stage: string }[], opts: { checks?: ConfirmCheckRunner } = {}): Promise<Setup> {
  const project = makeRunProject(spec);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const seeded = await seedCards(board, cards);
  const launcher = fakeLauncher();
  const clock = fakeClock(T0);
  const engine = await createTickEngine({
    reports: NO_REPORT_STORE,
    board,
    preset,
    projectDir: project.dir,
    launcher,
    daemonId: dmn(1),
    clock,
    ...(opts.checks ? { checks: opts.checks } : {}),
  });
  return { dir: project.dir, board, preset, launcher, engine, clock, workspaceRoot: project.workspaceRoot, cards: seeded };
}

/** Puts a seeded card into `awaiting` at its stage, as a reaped run would: status and a `card-awaiting` event. */
async function awaitAt(board: BoardService, cardId: string): Promise<void> {
  await board.write((tx) => {
    tx.setCardStatus(cardId, "awaiting");
    tx.appendEvent({ cardId, kind: "card-awaiting", payload: { confirmedBy: "pr-merged" }, needsHuman: false });
  });
}

function merge(check?: StageSpec["confirmCheck"], extra: Partial<StageSpec> = {}): StageSpec {
  return { name: "Merge", advanceOn: "external_confirmation", confirmedBy: "pr-merged", ...(check ? { confirmCheck: check } : {}), ...extra };
}

function kinds(report: TickReport): string[] {
  return report.entries.map((e) => e.kind);
}

function checked(report: TickReport): Extract<TickEntry, { kind: "checked" }>[] {
  return report.entries.filter((e): e is Extract<TickEntry, { kind: "checked" }> => e.kind === "checked");
}

/** A runner that answers each call with the next exit code of `codes` (stderr `gh: not logged in` on a failure), and records the requests. */
function stubRunner(codes: number[]): ConfirmCheckRunner & { calls: ConfirmCheckRequest[] } {
  const calls: ConfirmCheckRequest[] = [];
  const runner = (async (req: ConfirmCheckRequest): Promise<ConfirmCheckEnd> => {
    calls.push(req);
    const code = codes[calls.length - 1] ?? 1;
    return { exitCode: code, signal: null, timedOut: false, stdout: code === 0 ? "merged: https://example.test/pr/1\n" : "", stderr: code > 1 ? "gh: not logged in\n" : "" };
  }) as ConfirmCheckRunner & { calls: ConfirmCheckRequest[] };
  runner.calls = calls;
  return runner;
}

function tmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test("S3: a real check exits 1, 1, then 0; the third check records pr-merged and the same tick confirms the card to Done", async () => {
  const counter = path.join(tmp("nexus-check-counter-"), "n");
  const command = `n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'; if [ $n -ge 3 ]; then echo; echo "  merged after $n  "; exit 0; fi; exit 1`;
  const s = await setup({ stages: [merge({ command }), { name: "Done", roster: null }] }, [{ title: "Merge me", stage: "Merge" }]);
  const [c] = s.cards;
  await s.engine.tick();
  s.launcher.end(0);
  // Reap leaves the card awaiting, and the check after it runs at once, in the same tick.
  const first = await s.engine.tick();
  assert.deepEqual(kinds(first), ["ended", "awaiting", "checked"]);
  assert.equal(checked(first)[0].result, "not-yet");
  assert.equal((await s.board.getCard(c.cardId)).status, "awaiting");
  const quiet = await s.engine.tick();
  assert.deepEqual(quiet, { entries: [], idle: true }, "not due again yet");
  s.clock.advance(EVERY_MS);
  const second = await s.engine.tick();
  assert.deepEqual(checked(second).map((e) => [e.result, e.exitCode]), [["not-yet", 1]]);
  assert.equal((await s.board.getCard(c.cardId)).status, "awaiting");

  s.clock.advance(EVERY_MS);
  const third = await s.engine.tick();
  assert.deepEqual(kinds(third), ["checked", "confirmed"]);
  const domain = (await s.board.listEvents({ cardId: c.cardId })).filter((e) => e.kind === "domain");
  assert.equal(domain.length, 1);
  assert.equal(domain[0].name, "pr-merged");
  assert.deepEqual(domain[0].payload, { note: "merged after 3", actor: dmn(1), source: "confirm_check", stage: "Merge" });
  assert.equal(domain[0].needsHuman, false);
  assert.deepEqual(third.entries[0], {
    kind: "checked",
    cardId: c.cardId,
    number: 1,
    stage: "Merge",
    confirmedBy: "pr-merged",
    result: "confirmed",
    exitCode: 0,
    signal: null,
    timedOut: false,
    note: "merged after 3",
    failure: null,
    eventId: domain[0].eventId,
    failures: 0,
    raised: false,
    everySecs: 300,
  });
  assert.deepEqual(third.entries[1], { kind: "confirmed", cardId: c.cardId, number: 1, stage: "Merge", to: "Done", eventId: domain[0].eventId });
  const advanced = (await s.board.listEvents({ cardId: c.cardId })).find((e) => e.kind === "card-advanced");
  assert.equal((advanced?.payload as { confirmationEventId: string }).confirmationEventId, domain[0].eventId);
  const card = await s.board.getCard(c.cardId);
  assert.deepEqual([card.stage, card.status], ["Done", "idle"]);

  // Done is no external_confirmation stage: nothing is checked again.
  s.clock.advance(EVERY_MS);
  assert.deepEqual(checked(await s.engine.tick()), []);
  assert.equal(fs.readFileSync(counter, "utf8").trim(), "3");
  await s.board.close();
});

test("S3 control: the same stage without confirm_check stays awaiting; no checked entry, no domain event", async () => {
  const runner = stubRunner([0]);
  const s = await setup({ stages: [merge(), { name: "Done", roster: null }] }, [{ title: "Merge me", stage: "Merge" }], { checks: runner });
  const [c] = s.cards;
  await awaitAt(s.board, c.cardId);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await s.engine.tick(), { entries: [], idle: true });
    s.clock.advance(EVERY_MS);
  }
  assert.equal(runner.calls.length, 0);
  assert.equal((await s.board.getCard(c.cardId)).status, "awaiting");
  assert.deepEqual((await s.board.listEvents({ cardId: c.cardId })).filter((e) => e.kind === "domain"), []);
  await s.board.close();
});

test("S4: a check runs on first sight, then only once `every` has passed since the last", async () => {
  const runner = stubRunner([]);
  const s = await setup({ stages: [merge({ command: "exit 1", every: "5m" }), { name: "Done", roster: null }] }, [{ title: "a", stage: "Merge" }], {
    checks: runner,
  });
  await awaitAt(s.board, s.cards[0].cardId);
  await s.engine.tick();
  assert.equal(runner.calls.length, 1);
  await s.engine.tick();
  assert.equal(runner.calls.length, 1, "not again in the same instant");
  s.clock.advance(EVERY_MS - 1000);
  assert.deepEqual(checked(await s.engine.tick()), []);
  assert.equal(runner.calls.length, 1, "not before five minutes");
  s.clock.advance(1000);
  const due = checked(await s.engine.tick());
  assert.deepEqual(due.map((e) => e.result), ["not-yet"]);
  assert.equal(runner.calls.length, 2);
  assert.equal(runner.calls[0].timeoutSecs, 60, "timeout_secs defaults to 60");
  await s.board.close();
});

test("S5: every third failure in a row raises a person once, never while an item is open; a not-yet resets the streak", async () => {
  const runner = stubRunner([3, 3, 3, 3, 3, 3, 3, 3]);
  const s = await setup({ stages: [merge({ command: "gh pr list", every: "5m" }), { name: "Done", roster: null }] }, [{ title: "a", stage: "Merge" }], {
    checks: runner,
  });
  const [c] = s.cards;
  await awaitAt(s.board, c.cardId);
  const entries: Extract<TickEntry, { kind: "checked" }>[] = [];
  for (let i = 0; i < 5; i++) {
    entries.push(...checked(await s.engine.tick()));
    s.clock.advance(EVERY_MS);
  }
  assert.deepEqual(entries.map((e) => [e.failures, e.raised]), [[1, false], [2, false], [3, true], [4, false], [5, false]]);
  assert.equal(entries[0].failure, "exit 3: gh: not logged in");
  let raises = (await s.board.listEvents({ cardId: c.cardId })).filter((e) => e.kind === "error");
  assert.equal(raises.length, 1);
  const raise = raises[0];
  assert.equal(raise.needsHuman, true);
  assert.equal(
    raise.reason,
    checkRaiseReason({ confirmedBy: "pr-merged", stage: "Merge", number: 1, failures: 3, lastFailure: "exit 3: gh: not logged in", everySecs: 300 }),
  );
  assert.match(raise.reason!, /^confirm_check for "pr-merged" has failed 3 times in a row on card 1 in Merge \(last: exit 3: gh: not logged in\); the card still waits, and the check runs every 5m\. Fix the check, or record the event by hand: nexus transit event pr-merged --card 1$/);
  assert.deepEqual(raise.payload, {
    stage: "Merge",
    confirmedBy: "pr-merged",
    check: {
      command: "gh pr list",
      failures: [
        { at: T0, failure: "exit 3: gh: not logged in" },
        { at: T0 + EVERY_MS, failure: "exit 3: gh: not logged in" },
        { at: T0 + 2 * EVERY_MS, failure: "exit 3: gh: not logged in" },
      ],
    },
  });
  assert.equal((await s.board.getCard(c.cardId)).status, "awaiting", "a raise leaves the card waiting");
  assert.equal((await s.board.needsHuman({ cardId: c.cardId })).length, 1);

  // A person resolves the item; the streak goes on, and the next multiple of three raises again.
  await s.board.resolveNeedsHuman(c.cardId, { actor: "tester" });
  const after: Extract<TickEntry, { kind: "checked" }>[] = [];
  for (let i = 0; i < 3; i++) {
    after.push(...checked(await s.engine.tick()));
    s.clock.advance(EVERY_MS);
  }
  assert.deepEqual(after.map((e) => [e.failures, e.raised]), [[6, true], [7, false], [8, false]]);
  raises = (await s.board.listEvents({ cardId: c.cardId })).filter((e) => e.kind === "error");
  assert.equal(raises.length, 2);
  assert.equal((await s.board.getCard(c.cardId)).status, "awaiting");
  await s.board.close();
});

test("S5: failures broken by a not-yet (3, 3, 1, 3, 3) never raise", async () => {
  const runner = stubRunner([3, 3, 1, 3, 3]);
  const s = await setup({ stages: [merge({ command: "x" }), { name: "Done", roster: null }] }, [{ title: "a", stage: "Merge" }], { checks: runner });
  const [c] = s.cards;
  await awaitAt(s.board, c.cardId);
  const entries: Extract<TickEntry, { kind: "checked" }>[] = [];
  for (let i = 0; i < 5; i++) {
    entries.push(...checked(await s.engine.tick()));
    s.clock.advance(EVERY_MS);
  }
  assert.deepEqual(entries.map((e) => [e.result, e.failures, e.raised]), [
    ["failed", 1, false],
    ["failed", 2, false],
    ["not-yet", 0, false],
    ["failed", 1, false],
    ["failed", 2, false],
  ]);
  assert.deepEqual(await s.board.listEvents({ cardId: c.cardId, needsHuman: true }), []);
  await s.board.close();
});

test("S6: a timeout and a signal fail the check; exit 0 with no stdout records the event with no note", async () => {
  const s = await setup(
    {
      stages: [
        { name: "Slow", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmCheck: { command: "sleep 30", timeoutSecs: 1 } },
        { name: "Killed", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmCheck: { command: "kill -9 $$" } },
        { name: "Quiet", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmCheck: { command: "exit 0" } },
        { name: "Done", roster: null },
      ],
    },
    [
      { title: "slow", stage: "Slow" },
      { title: "killed", stage: "Killed" },
      { title: "quiet", stage: "Quiet" },
    ],
  );
  for (const c of s.cards) await awaitAt(s.board, c.cardId);
  const report = await s.engine.tick();
  const byStage = new Map(checked(report).map((e) => [e.stage, e]));
  const slow = byStage.get("Slow")!;
  assert.deepEqual([slow.result, slow.timedOut, slow.failure], ["failed", true, "timed out after 1s"]);
  const killed = byStage.get("Killed")!;
  assert.deepEqual([killed.result, killed.exitCode, killed.signal, killed.failure], ["failed", null, "SIGKILL", "by SIGKILL"]);
  const quiet = byStage.get("Quiet")!;
  assert.deepEqual([quiet.result, quiet.note], ["confirmed", null]);
  const domain = (await s.board.listEvents({ cardId: s.cards[2].cardId })).find((e) => e.kind === "domain");
  assert.deepEqual(domain?.payload, { note: null, actor: dmn(1), source: "confirm_check", stage: "Quiet" });
  assert.ok(kinds(report).includes("confirmed"));
  await s.board.close();
});

test("S7: the check runs in the card's present workspace with the script environment, else in the project directory; it never makes one", async () => {
  const out = tmp("nexus-check-env-");
  const command = `printf '%s\\n' "$PWD" "$workspace" "$card_id" "$number" "$title" "$stage" "$ticket" > '${out}'/card-$number; exit 1`;
  const s = await setup(
    {
      cardFields: ["ticket"],
      stages: [
        merge({ command }),
        { name: "Bare", advanceOn: "external_confirmation", confirmedBy: "pr-merged", workspace: "none", confirmCheck: { command } },
        { name: "Done", roster: null },
      ],
    },
    [
      { title: "In a workspace", stage: "Merge" },
      { title: "In none", stage: "Bare" },
    ],
  );
  const [ws, bare] = s.cards;
  await s.board.write((tx) => tx.setField(ws.cardId, { name: "ticket", type: "text", value: "T-1" }));
  for (const c of s.cards) await awaitAt(s.board, c.cardId);
  const provider = (await createWorkspaceProvider({ type: "tmpdir", config: { root: s.workspaceRoot } }, { projectDir: s.dir }))!;
  const { handle } = await provider.provision({ cardId: ws.cardId, stage: "Merge" });
  const bareHandle = provider.locate({ cardId: bare.cardId, stage: "Bare" });

  await s.engine.tick();
  const project = fs.realpathSync(s.dir);
  const lines = (n: number) => fs.readFileSync(path.join(out, `card-${n}`), "utf8").split("\n").slice(0, 7);
  assert.deepEqual(lines(1), [fs.realpathSync(handle.path), handle.path, ws.cardId, "1", "In a workspace", "Merge", "T-1"]);
  assert.deepEqual(lines(2), [project, "", bare.cardId, "2", "In none", "Bare", ""]);
  assert.equal(fs.existsSync(bareHandle.path), false, "provider none: nothing was made");

  // The workspace is removed: the check runs in the project directory, and nothing makes it again.
  fs.rmSync(handle.path, { recursive: true, force: true });
  s.clock.advance(EVERY_MS);
  await s.engine.tick();
  assert.deepEqual(lines(1).slice(0, 2), [project, ""]);
  assert.equal(fs.existsSync(handle.path), false);
  await s.board.close();
});

test("S8: no check for an archived card, a wait already confirmed, or once dispatching has stopped", async () => {
  const runner = stubRunner([]);
  const s = await setup(
    { stages: [merge({ command: "exit 1" }), { name: "Done", roster: null }] },
    [
      { title: "archived", stage: "Merge" },
      { title: "confirmed", stage: "Merge" },
      { title: "waiting", stage: "Merge" },
    ],
    { checks: runner },
  );
  const [archived, confirmed, waiting] = s.cards;
  for (const c of s.cards) await awaitAt(s.board, c.cardId);
  await s.board.write((tx) => tx.archiveCard(archived.cardId));
  await s.board.write((tx) => tx.appendEvent({ cardId: confirmed.cardId, kind: "domain", name: "pr-merged" }));
  const report = await s.engine.tick();
  assert.deepEqual(runner.calls.map((r) => r.env.card_id), [waiting.cardId]);
  assert.deepEqual(kinds(report), ["checked", "confirmed"]);

  s.engine.stopDispatching();
  s.clock.advance(EVERY_MS);
  assert.deepEqual(kinds(await s.engine.tick()), []);
  assert.equal(runner.calls.length, 1);
  await s.board.close();
});

test("judgeCheck: timeout first, then exit 0 (note trimmed and cut), exit 1, another exit, a signal", () => {
  const end = (e: Partial<ConfirmCheckEnd>): ConfirmCheckEnd => ({ exitCode: null, signal: null, timedOut: false, stdout: "", stderr: "", ...e });
  assert.deepEqual(judgeCheck(end({ exitCode: 0, timedOut: true }), 60), { result: "failed", failure: "timed out after 60s" });
  assert.deepEqual(judgeCheck(end({ exitCode: 0, stdout: "\n  merged: u  \nmore\n" }), 60), { result: "confirmed", note: "merged: u" });
  assert.deepEqual(judgeCheck(end({ exitCode: 0, stdout: " \n" }), 60), { result: "confirmed", note: null });
  const long = judgeCheck(end({ exitCode: 0, stdout: "x".repeat(CHECK_NOTE_MAX + 10) }), 60);
  assert.equal(long.result === "confirmed" ? [...long.note!].length : 0, CHECK_NOTE_MAX);
  assert.ok(long.result === "confirmed" && long.note!.endsWith("…"));
  assert.deepEqual(judgeCheck(end({ exitCode: 1, stderr: "boom" }), 60), { result: "not-yet" });
  assert.deepEqual(judgeCheck(end({ exitCode: 3, stderr: "\ngh: not logged in\nmore" }), 60), { result: "failed", failure: "exit 3: gh: not logged in" });
  assert.deepEqual(judgeCheck(end({ exitCode: 127 }), 60), { result: "failed", failure: "exit 127" });
  assert.deepEqual(judgeCheck(end({ signal: "SIGTERM" }), 60), { result: "failed", failure: "by SIGTERM" });
});

test("CheckSchedule: due on first sight and after every; a new key starts over; retain forgets", () => {
  const sched = new CheckSchedule();
  assert.equal(sched.due("c1", "k", 0, 10), true);
  assert.equal(sched.record("c1", "k", { result: "failed", failure: "x" }, 0), 1);
  assert.equal(sched.due("c1", "k", 9_999, 10), false);
  assert.equal(sched.due("c1", "k", 10_000, 10), true);
  assert.equal(sched.record("c1", "k", { result: "failed", failure: "y" }, 10_000), 2);
  assert.equal(sched.due("c1", "other", 10_001, 10), true, "a new wait is due at once");
  assert.equal(sched.record("c1", "other", { result: "failed", failure: "z" }, 10_001), 1, "and counts from zero");
  assert.equal(sched.record("c1", "other", { result: "not-yet" }, 20_001), 0);
  sched.retain([]);
  assert.equal(sched.due("c1", "other", 20_002, 10), true);
});

test("S5 (8cd17a6f): a stage's unblock and its check's on_failure end the raise reason; the payload is unchanged", async () => {
  const runner = stubRunner([3, 3, 3]);
  const stage = merge(
    { command: "gh pr list", every: "5m", onFailure: { commands: ["bash .nexus/transit/replan.sh {{ card.number }}"], hide: ["event"] } },
    { unblock: { commands: ["nexus transit log --card {{card.number}}"], hide: ["mv"] } },
  );
  const s = await setup({ stages: [stage, { name: "Done", roster: null }] }, [{ title: "a", stage: "Merge" }], { checks: runner });
  const [c] = s.cards;
  await awaitAt(s.board, c.cardId);
  for (let i = 0; i < 3; i++) {
    await s.engine.tick();
    s.clock.advance(EVERY_MS);
  }
  const raises = (await s.board.listEvents({ cardId: c.cardId })).filter((e) => e.kind === "error");
  assert.equal(raises.length, 1);
  assert.equal(
    raises[0].reason,
    'confirm_check for "pr-merged" has failed 3 times in a row on card 1 in Merge (last: exit 3: gh: not logged in); the card still waits, ' +
      "and the check runs every 5m. Fix the check, or run: bash .nexus/transit/replan.sh 1; or run: nexus transit log --card 1",
  );
  assert.doesNotMatch(raises[0].reason!, /nexus transit event/);
  assert.deepEqual(raises[0].payload, {
    stage: "Merge",
    confirmedBy: "pr-merged",
    check: {
      command: "gh pr list",
      failures: [0, 1, 2].map((i) => ({ at: T0 + i * EVERY_MS, failure: "exit 3: gh: not logged in" })),
    },
  });
  await s.board.close();
});

test("checkRaiseReason: with neither commands nor hideEvent the text is today's; commands come before the event, which hideEvent drops", () => {
  const base = { confirmedBy: "pr-merged", stage: "Merge", number: 4, failures: 3, lastFailure: "exit 2", everySecs: 60 };
  const head = 'confirm_check for "pr-merged" has failed 3 times in a row on card 4 in Merge (last: exit 2); the card still waits, and the check runs every 1m.';
  assert.equal(checkRaiseReason(base), `${head} Fix the check, or record the event by hand: nexus transit event pr-merged --card 4`);
  assert.equal(checkRaiseReason({ ...base, commands: [], hideEvent: false }), checkRaiseReason(base));
  assert.equal(
    checkRaiseReason({ ...base, commands: ["a 4", "b"] }),
    `${head} Fix the check, or run: a 4; or run: b; or record the event by hand: nexus transit event pr-merged --card 4`,
  );
  assert.equal(checkRaiseReason({ ...base, commands: ["a 4"], hideEvent: true }), `${head} Fix the check, or run: a 4`);
  assert.equal(checkRaiseReason({ ...base, hideEvent: true }), `${head} Fix the check.`);
});
