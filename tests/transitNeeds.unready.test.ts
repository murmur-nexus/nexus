// The needs list's `unready` items: a capsule stage whose newest recorded verdict is not
// ready is listed once per cause, with mur's fix and the cards the engine would claim
// there. `needs` and `status` read the board's records: they run no mur and write nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { PassThrough } from "node:stream";

import { openBoard, type BoardService, type ReadinessFinding, type StageReadinessInput } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { formatNeeds, needsFrom, needsJson, readNeeds, type NeedsJson } from "../src/transit/needs.js";
import { createReadinessGate, NEXUS_LOGIN_MISSING, READINESS_RECHECK_MS } from "../src/transit/readiness/index.js";
import { unreadyCauses, type UnreadyAddress } from "../src/transit/readiness/unready.js";
import { MISSING_ARTIFACT_FINDING, READY, REFUSED_MISSING_ARTIFACT } from "./fixtures/murDoctorJson.js";
import { boardCounts } from "./support/boardTool.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { HOST, makeReadinessProject, manifestStage, REFUSED, reportFor, type ReadinessProject } from "./support/readiness.js";
import { dmn, loadTestPreset, seedCards, sourceRosterYaml } from "./support/transitRun.js";

const AT = Date.UTC(2026, 11, 19, 9, 0, 0);
const DAEMON = dmn(1);
const DONE = { name: "Done", executor: null, advance_on: "manual" };
const NEED_KEYS = ["kind", "card", "eventId", "since", "why", "commands", "effects", "notOffered"];
const DOCTOR_LINES = [
  "    $ nexus transit doctor",
  "      checks every capsule again from this shell and changes nothing on the board; the item goes once a driver's next check finds the capsule ready (a running daemon checks at least once a minute)",
];

let stub: InstalledMurStub | null = null;
test.afterEach(() => {
  stub?.restore();
  stub = null;
});

async function nexus(p: ReadinessProject, args: string[], extra: Partial<TransitCliIo> = {}): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli([...args, "--project", p.dir], {
    cwd: os.tmpdir(),
    stdout,
    stderr,
    interactive: false,
    hostName: HOST,
    host: null,
    cgroups: null,
    clock: () => AT,
    ...extra,
  });
  return { code, out, err };
}

async function needs(p: ReadinessProject): Promise<{ text: string; json: NeedsJson }> {
  const text = await nexus(p, ["needs"]);
  assert.equal(text.code, 0, text.err);
  const json = await nexus(p, ["needs", "--json"]);
  assert.equal(json.code, 0, json.err);
  return { text: text.out, json: JSON.parse(json.out) as NeedsJson };
}

async function withBoard<T>(p: ReadinessProject, fn: (board: BoardService) => Promise<T>): Promise<T> {
  const board = await openBoard({ projectDir: p.dir, clock: () => AT });
  try {
    return await fn(board);
  } finally {
    await board.close();
  }
}

const planProject = () => makeReadinessProject(["plan"], [manifestStage("Plan", "plan"), DONE]);

/** Plan on plan/murmur.yaml and Done, card 1 in Plan, and the stub's doctor answer for `plan`. */
async function planBoard(doctor: { exit: number; stdout?: string; stderr?: string }): Promise<ReadinessProject> {
  const p = planProject();
  await withBoard(p, (board) => seedCards(board, [{ title: "Plan card", stage: "Plan" }]));
  stub = installMurStub();
  stub.setDoctor(p.rosterDirs.plan, doctor);
  return p;
}

async function refusedPlan(): Promise<ReadinessProject> {
  const p = await planBoard({ exit: 1, stdout: REFUSED_MISSING_ARTIFACT });
  const tick = await nexus(p, ["tick"]);
  assert.equal(tick.code, 0, tick.err);
  return p;
}

const finding = (over: Partial<ReadinessFinding> = {}): ReadinessFinding => ({
  code: MISSING_ARTIFACT_FINDING.code,
  block: MISSING_ARTIFACT_FINDING.block,
  subject: MISSING_ARTIFACT_FINDING.subject,
  message: MISSING_ARTIFACT_FINDING.message,
  fix: MISSING_ARTIFACT_FINDING.fix,
  ...over,
});

function record(address: string, folder: string, over: Partial<StageReadinessInput> = {}): StageReadinessInput {
  const [stage, track] = address.split(".");
  return { address, stage, track: track ?? null, host: HOST, verdict: "refused", capsule: `roster rosters/${folder}`, errors: [finding()], warnings: 0, reason: null, ...over };
}

const ready = (address: string, folder: string) => record(address, folder, { verdict: "ready", errors: [] });

// ── S1 ──────────────────────────────────────────────────────────────────────

test("S1: a refused Plan with a card in it is listed with mur's reason, its fix and the card, running no mur and writing nothing", async () => {
  const p = await refusedPlan();
  const calls = stub!.calls().length;
  const before = boardCounts(p.dir);

  const { text, json } = await needs(p);
  assert.equal(
    text,
    [
      "needs you",
      "stage Plan  unready  since 2026-12-19 09:00 UTC",
      `    refused on ${HOST}: E-RUN-008 murmur/tool-git@0.3.0 — missing`,
      "    Fix: mur install murmur/tool-git@0.3.0",
      "    Plan  roster rosters/plan  holds card 1",
      ...DOCTOR_LINES,
      "",
    ].join("\n"),
  );

  assert.equal(json.notComputed, null);
  assert.equal(json.needs.length, 1);
  const [need] = json.needs;
  assert.deepEqual(Object.keys(need), [...NEED_KEYS, "unready"]);
  assert.equal(need.kind, "unready");
  assert.equal(need.card, null);
  assert.equal(need.eventId, null);
  assert.equal(need.since, AT);
  assert.deepEqual(need.commands, ["nexus transit doctor"]);
  assert.equal(need.effects.length, 1);
  assert.deepEqual(need.notOffered, []);
  const unready = need.unready!;
  assert.deepEqual(Object.keys(unready), ["verdict", "host", "code", "block", "subject", "message", "fixes", "stages"]);
  assert.deepEqual(
    { ...unready, stages: unready.stages.map((s) => ({ ...s, cards: s.cards.map((c) => c.number) })) },
    {
      verdict: "refused",
      host: HOST,
      code: "E-RUN-008",
      block: "artifacts",
      subject: "murmur/tool-git@0.3.0",
      message: "murmur/tool-git@0.3.0 — missing",
      fixes: ["mur install murmur/tool-git@0.3.0"],
      stages: [{ address: "Plan", stage: "Plan", track: null, capsule: "roster rosters/plan", checkedAt: AT, cards: [1] }],
    },
  );

  assert.equal(stub!.calls().length, calls, "needs ran no mur");
  assert.deepEqual(boardCounts(p.dir), before, "needs wrote nothing");
});

// ── S2 ──────────────────────────────────────────────────────────────────────

test("S2: once the same gate's next check finds Plan ready, the item is gone", async () => {
  const p = planProject();
  const preset = await loadTestPreset(p.presetFile);
  await withBoard(p, async (board) => {
    await seedCards(board, [{ title: "Plan card", stage: "Plan" }]);
    const list = async () => formatNeeds(await readNeeds(board, { projectDir: p.dir, presetFile: p.presetFile, now: AT }));
    let now = AT;
    const gate = createReadinessGate({
      board,
      preset,
      projectDir: p.dir,
      file: p.presetFile,
      reloader: null,
      reloads: { usePreset: () => undefined },
      engine: { holdDispatching: () => undefined },
      io: { stdout: new PassThrough(), stderr: new PassThrough() },
      host: HOST,
      daemonId: DAEMON,
      rerun: "nexus transit daemon",
      check: async () => reportFor(preset, p.dir),
      now: () => now,
    });
    await gate.start(reportFor(preset, p.dir, { Plan: REFUSED }));
    const first = await list();
    assert.match(first, /^needs you\nstage Plan {2}unready /);
    assert.ok(first.includes("    Fix: mur install murmur/tool-git@0.3.0\n"), first);

    now += READINESS_RECHECK_MS;
    await gate.beforeTick();
    assert.equal(await list(), "nothing needs you\n");
  });
});

// ── S3 ──────────────────────────────────────────────────────────────────────

function unready(address: string, errors: ReadinessFinding[], over: Partial<UnreadyAddress> = {}): UnreadyAddress {
  return { address, stage: address, track: null, capsule: `roster rosters/${address}`, host: HOST, verdict: "refused", checkedAt: AT, errors, reason: null, ...over };
}

const missingKey = (subject: string, message: string, fix: string) => finding({ code: "E-CAP-014", block: "capabilities", subject, message, fix });

test("S3: one missing key on three capsules is one cause with three stages and each distinct fix", () => {
  const causes = unreadyCauses([
    unready("Plan", [missingKey("API_KEY", "needs 1 variable: API_KEY", "export API_KEY — declared by plan@0.1.0")], { checkedAt: AT + 5 }),
    unready("Build", [missingKey("API_KEY", "needs 2 variables: API_KEY, OTHER", "export API_KEY — declared by build@0.1.0")], { checkedAt: AT }),
    unready("Review", [missingKey("API_KEY", "needs 3 variables: API_KEY, OTHER, THIRD", "export API_KEY — declared by review@0.1.0")], { checkedAt: AT + 9 }),
  ]);
  assert.equal(causes.length, 1);
  assert.deepEqual(causes[0].stages.map((s) => s.address), ["Plan", "Build", "Review"]);
  assert.deepEqual(causes[0].fixes, ["plan", "build", "review"].map((c) => `export API_KEY — declared by ${c}@0.1.0`));
  assert.equal(causes[0].message, "needs 1 variable: API_KEY", "the first stage's message");
  assert.equal(causes[0].since, AT, "the earliest record");
});

test("S3: two missing keys are two causes; the same code and subject twice is one with both fixes", () => {
  const two = unreadyCauses([unready("Plan", [missingKey("KEY_A", "needs KEY_A, KEY_B", "export KEY_A"), missingKey("KEY_B", "needs KEY_A, KEY_B", "export KEY_B")])]);
  assert.deepEqual(two.map((c) => [c.subject, c.fixes, c.stages.length]), [
    ["KEY_A", ["export KEY_A"], 1],
    ["KEY_B", ["export KEY_B"], 1],
  ]);

  const one = unreadyCauses([unready("Plan", [missingKey("KEY_A", "needs KEY_A", "first fix"), missingKey("KEY_A", "needs KEY_A", "second fix"), missingKey("KEY_A", "needs KEY_A", "  ")])]);
  assert.equal(one.length, 1);
  assert.deepEqual(one[0].fixes, ["first fix", "second fix"], "a blank fix is left out");
  assert.equal(one[0].stages.length, 1, "a stage appears once per cause");
});

test("S3: nexus's login finding adds its fix to mur's, and is a cause of its own only without one", () => {
  const login = finding({ code: NEXUS_LOGIN_MISSING, block: "login", subject: "claude-code", message: "not logged in", fix: "claude auth login" });
  const loggedOut = finding({ code: "E-RUN-064", block: "inference", subject: "claude", message: "claude is logged out", fix: "log in to claude" });
  const joined = unreadyCauses([unready("Plan", [loggedOut, login])]);
  assert.equal(joined.length, 1);
  assert.equal(joined[0].code, "E-RUN-064");
  assert.deepEqual(joined[0].fixes, ["log in to claude", "claude auth login"]);

  assert.deepEqual(unreadyCauses([unready("Plan", [finding(), login])]).map((c) => c.code), ["E-RUN-008", NEXUS_LOGIN_MISSING]);
});

test("S3: with no subject the message tells causes apart; so do the host and the verdict", () => {
  const noSubject = (message: string) => finding({ subject: null, message });
  assert.deepEqual(unreadyCauses([unready("Plan", [noSubject("one"), noSubject("two")])]).map((c) => c.message), ["one", "two"]);
  assert.equal(unreadyCauses([unready("Plan", [finding()]), unready("Build", [finding()], { host: "host-b" })]).length, 2);

  const bare = unreadyCauses([unready("Plan", []), unready("Build", []), unready("Review", [], { verdict: "unchecked" })]);
  assert.deepEqual(
    bare.map((c) => [c.verdict, c.code, c.block, c.subject, c.message, c.fixes, c.stages.map((s) => s.address)]),
    [
      ["refused", null, null, null, "mur doctor refused it and named no error", [], ["Plan", "Build"]],
      ["unchecked", null, null, null, "not checked", [], ["Review"]],
    ],
  );
});

test("S3: several stages share one header; control characters go from the text and stay in the JSON, and a fix's line breaks become spaces", async () => {
  const p = makeReadinessProject(["plan", "build"], [manifestStage("Plan", "plan"), manifestStage("Build", "build"), DONE]);
  const preset = await loadTestPreset(p.presetFile);
  const error = finding({ message: "gone\x1b[31m red", fix: "first\nsecond" });
  const view = needsFrom({
    now: AT,
    items: [],
    resolved: [],
    waiting: [],
    created: [],
    preset: { ok: true, preset },
    protect: new Map(),
    unready: { causes: unreadyCauses([unready("Plan", [error]), unready("Build", [error])]), held: new Map() },
  });
  const lines = formatNeeds(view).split("\n");
  assert.equal(lines[1], "stages Plan, Build  unready  since 2026-12-19 09:00 UTC");
  assert.equal(lines[2], `    refused on ${HOST}: E-RUN-008 gone red`);
  assert.equal(lines[3], "    Fix: first second");
  const json = needsJson(view).needs[0].unready!;
  assert.equal(json.message, error.message);
  assert.deepEqual(json.fixes, ["first\nsecond"]);
});

// ── S4 ──────────────────────────────────────────────────────────────────────

test("S4: the cards held are the ones the engine would claim; a refused stage with no card is listed too", async () => {
  const p = makeReadinessProject(["plan", "fe", "be", "empty"], [
    manifestStage("Plan", "plan"),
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
    manifestStage("Empty", "empty"),
    DONE,
  ]);
  await withBoard(p, async (board) => {
    const [, running, parked, archived, person] = await seedCards(board, [
      { title: "Idle", stage: "Plan" },
      { title: "Running", stage: "Plan" },
      { title: "Parked", stage: "Plan" },
      { title: "Archived", stage: "Plan" },
      { title: "Needs a person", stage: "Plan" },
      { title: "Fans out", stage: "Fan" },
      { title: "Idle too", stage: "Plan" },
    ]);
    await board.write((tx) => {
      tx.setCardStatus(parked.cardId, "parked");
      tx.archiveCard(archived.cardId);
      tx.appendEvent({ cardId: person.cardId, kind: "error", payload: {}, needsHuman: true, reason: "look at it" });
    });
    const claimed = await board.claim({ cardId: running.cardId, track: "Plan", daemonId: DAEMON, ttlMs: 3_600_000, capsules: 1 });
    assert.ok(claimed.claimed, JSON.stringify(claimed));
    await board.recordStageReadiness([record("Plan", "plan"), record("Fan.fe", "fe", { errors: [finding({ subject: "other/tool@1.0.0" })] }), ready("Fan.be", "be"), record("Empty", "empty", { errors: [finding({ subject: "third/tool@1.0.0" })] })], DAEMON);
  });

  const { text, json } = await needs(p);
  const items = json.needs.filter((n) => n.kind === "unready");
  assert.deepEqual(
    items.flatMap((n) => n.unready!.stages.map((s) => [s.address, s.track, s.cards.map((c) => c.number)])),
    [
      ["Plan", null, [1, 7]],
      ["Fan.fe", "fe", [6]],
      ["Empty", null, []],
    ],
  );
  assert.ok(text.includes("    Plan  roster rosters/plan  holds card 1, card 7\n"), text);
  assert.ok(text.includes("    Fan.fe  roster rosters/fe  holds card 6\n"), text);
  assert.ok(text.includes("    Empty  roster rosters/empty  holds no card\n"), text);
  assert.deepEqual(json.needs.filter((n) => n.kind !== "unready").map((n) => [n.kind, n.card?.number]), [["needs-person", 5]]);
});

// ── S5 ──────────────────────────────────────────────────────────────────────

test("S5: with every newest verdict ready, the list is what it is with no verdict", async () => {
  const p = planProject();
  await withBoard(p, async (board) => {
    await seedCards(board, [{ title: "Plan card", stage: "Plan" }]);
    // An older refusal, from this host and from another, is not the newest word.
    await board.recordStageReadiness([record("Plan", "plan")], DAEMON);
    await board.recordStageReadiness([record("Plan", "plan", { host: "host-b" })], DAEMON);
    await board.recordStageReadiness([ready("Plan", "plan")], DAEMON);
  });
  assert.equal((await nexus(p, ["needs"])).out, "nothing needs you\n");
  assert.equal((await nexus(p, ["needs", "--json"])).out, '{"needs":[],"notComputed":null}\n');
  assert.equal((await nexus(p, ["status"])).out.split("\n")[0], "nothing needs you");
  assert.deepEqual(JSON.parse((await nexus(p, ["status", "--json"])).out).needsYou, { needs: [], notComputed: null });

  await withBoard(p, async (board) => {
    const card = (await board.findCard({ number: 1 }))!;
    await board.write((tx) => {
      tx.setCardStatus(card.cardId, "stalled");
      tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", payload: {}, needsHuman: true, reason: "it broke" });
    });
  });
  const { json } = await needs(p);
  assert.deepEqual(json.needs.map((n) => [n.kind, Object.keys(n)]), [["stalled", NEED_KEYS]]);
});

// ── S6 ──────────────────────────────────────────────────────────────────────

test("S6: status opens with the same text and holds the same document", async () => {
  const p = await refusedPlan();
  const { text, json } = await needs(p);
  const status = await nexus(p, ["status"]);
  assert.equal(status.code, 0, status.err);
  assert.ok(status.out.startsWith(text), status.out);
  assert.deepEqual(JSON.parse((await nexus(p, ["status", "--json"])).out).needsYou, json);
  assert.equal(json.needs[0].kind, "unready");
});

// ── S7 ──────────────────────────────────────────────────────────────────────

for (const [what, doctor] of [
  ["exits 2", { exit: 2, stderr: "boom\n" }],
  ["prints no JSON", { exit: 0, stdout: "all good\n" }],
] as const) {
  test(`S7: a capsule whose doctor ${what} is listed as unchecked, with no fix`, async () => {
    const p = await planBoard(doctor);
    const tick = await nexus(p, ["tick"]);
    assert.equal(tick.code, 0, tick.err);
    const reason = await withBoard(p, async (board) => (await board.stageReadiness())[0].reason);
    assert.ok(reason, "the driver recorded why");

    const { text, json } = await needs(p);
    assert.equal(json.needs.length, 1);
    const [need] = json.needs;
    assert.ok(need.why.startsWith(`unchecked on ${HOST}: `), need.why);
    assert.ok(!text.includes("Fix:"), text);
    assert.ok(text.includes("holds card 1"), text);
    assert.equal(need.unready!.message, reason);
    assert.equal(need.unready!.verdict, "unchecked");
    assert.equal(need.unready!.code, null);
    assert.deepEqual(need.unready!.fixes, []);
  });
}

// ── S10 ─────────────────────────────────────────────────────────────────────

test("S10: without a preset that loads, the list says the stages were not worked out, never that nothing needs you", async () => {
  const p = await refusedPlan();
  const check = async () => {
    const { text, json } = await needs(p);
    assert.match(text, /^some waits were not computed: /);
    assert.ok(!text.includes("nothing needs you"), text);
    assert.deepEqual(json.needs, []);
    assert.equal(typeof json.notComputed, "string");
  };
  fs.rmSync(p.presetFile);
  await check();
  fs.writeFileSync(p.presetFile, "version: 2\nstages: nonsense\n");
  await check();
});

// ── S11 ─────────────────────────────────────────────────────────────────────

test("S11: a verdict for a capsule the stage no longer runs is not listed", async () => {
  const p = await refusedPlan();
  fs.mkdirSync(`${p.dir}/plan2`);
  fs.copyFileSync(`${p.dir}/plan/murmur.yaml`, `${p.dir}/plan2/murmur.yaml`);
  fs.mkdirSync(`${p.dir}/rosters/plan2`);
  fs.writeFileSync(`${p.dir}/rosters/plan2/roster.yaml`, sourceRosterYaml("../../plan2"));
  fs.writeFileSync(p.presetFile, fs.readFileSync(p.presetFile, "utf8").replace("../../rosters/plan", "../../rosters/plan2"));
  const { text, json } = await needs(p);
  assert.equal(text, "nothing needs you\n");
  assert.deepEqual(json, { needs: [], notComputed: null });
});

test("a fixed capsule is gone from the list after the next tick", async () => {
  const p = await refusedPlan();
  stub!.setDoctor(p.rosterDirs.plan, { exit: 0, stdout: READY });
  const tick = await nexus(p, ["tick"]);
  assert.equal(tick.code, 0, tick.err);
  assert.deepEqual((await needs(p)).json.needs.filter((n) => n.kind === "unready"), []);
});
