// `nexus transit status`: it opens with the needs list (3b81edc6): every card
// that waits on a person, each with the first line of why and the commands that
// move it on; `nothing needs you` when there are none. Then the running cards.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { openBoard, type BoardEvent, type BoardService, type Card, type Transition, type TransitionOutcome } from "../src/transit/board/index.js";
import { TRANSIT_USAGE, TRANSIT_USAGE_HINT } from "../src/transit/usage.js";
import { runTransitCli } from "../src/transit/cli.js";
import { createTickEngine, stopScriptGroup } from "../src/transit/run/index.js";
import { readResolved } from "../src/transit/resolved.js";
import { cardJson } from "../src/transit/json.js";
import { CAPACITY_WAITING_HEADER, DEPENDENCY_WAITING_HEADER, LOCK_WAITING_HEADER } from "../src/transit/statusView.js";
import { automaticEntry, findWaiting, mayBeWaiting, readStatusPreset, readWaiting, waitingDetail, type StatusPreset } from "../src/transit/waiting.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli, patchPreset } from "./support/intervene.js";
import { makeReportStore, NO_REPORT_STORE } from "./support/reportStore.js";
import { fakeClock, makeProject } from "./support/transitBoard.js";
import { dispatchedScript, dmn, loadTestPreset, makeRunProject, makeTracksProject, rosterExec, seedCards } from "./support/transitRun.js";

// 2026-09-22 08:26:40 UTC
const T0 = 1_790_065_600_000;

async function status(cwd: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  return statusAt(undefined, cwd, ...args);
}

async function statusAt(now: number | undefined, cwd: string, ...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["status", ...args], { cwd, stdout, stderr, ...(now === undefined ? {} : { now: () => now }) });
  return { code, out, err };
}

async function emptyBoard(): Promise<{ dir: string; board: BoardService; clock: ReturnType<typeof fakeClock> }> {
  const dir = makeProject("transit-status");
  const clock = fakeClock(T0);
  return { dir, board: await openBoard({ projectDir: dir, clock }), clock };
}

/** A command and the line under it saying what it keeps and drops. */
type Way = readonly [command: string, effect: string];

/** One needs-list item as `status` prints it: its header, its why and one `$` line per command, each followed by its effect line. */
function needBlock(n: number, stage: string, kind: string, since: number, title: string, why: string, commands: readonly Way[]): string {
  return `card ${n}  ${stage}  ${kind}  since ${utc(since)}  ${title}\n    ${why}\n${commands.map(([c, e]) => `    $ ${c}\n      ${e}\n`).join("")}`;
}

/** `mv <n> <to>` one stage on from `from`. */
const FORWARD = (n: number, from: string, to: string): Way => [
  `nexus transit mv ${n} ${to}`,
  `drops nothing: keeps every commit, deliverable and ${from}'s conversation; ${to} runs next`,
];

/** `event <name> --card <n>`. */
const EVENT = (name: string, n: number): Way => [`nexus transit event ${name} --card ${n}`, `drops nothing: records ${name} on the card`];

/**
 * A stalled card's commands: retry, mv to `next` (none when null), park, for a card at
 * `stage` (a capsule on the tmpdir every project here has) whose preset's first stage is `first`.
 * `preset: false`: the list was worked out with no preset.
 */
const STALLED_MOVES = (n: number, next: string | null, at: { stage?: string; first?: string; preset?: boolean } = {}): Way[] => {
  const stage = at.stage ?? "Build";
  const preview = ` Preview: nexus transit retry ${n} --dry-run`;
  return [
    [
      `nexus transit retry ${n}`,
      at.preset === false
        ? `continues ${stage}'s session when it can; else drops this visit's work at ${stage}.${preview}`
        : `keeps everything if ${stage}'s session can be continued; else drops this visit's files and deliverables at ${stage} and starts a new conversation.${preview}`,
    ],
    ...(next === null ? [] : [FORWARD(n, stage, next)]),
    [`nexus transit park ${n}`, `drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry ${n}`],
  ];
};

const RESOLVED_WHY = "its needs-a-person item was resolved, but nothing runs a stalled card until a person moves it on";

test("S1: a card stalled by a failed run is listed with its reason and the commands that move it on; once resolved, it stays listed as resolved, with the same commands", async () => {
  const project = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }] });
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: project.dir, clock });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: "Teach the dog to sit", stage: "Build" }]);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  try {
    assert.deepEqual(await status(project.dir), { code: 0, out: "nothing needs you\n", err: "" });

    await engine.tick();
    clock.advance(90_000);
    launcher.end(0, { exitCode: 1, firstError: "error[E-RUN-040]: the task failed" });
    await engine.tick();
    const sessionId = launcher.launches[0].runId.sessionId;
    const reason = `run ${sessionId} ended with exit code 1: error[E-RUN-040]: the task failed`;
    const [item] = await board.needsHuman();
    assert.equal(item.reason, reason);

    const before = await board.listEvents();
    const shown = await status(project.dir);
    assert.deepEqual(shown, {
      code: 0,
      out: `needs you\n${needBlock(1, "Build", "stalled", item.since, "Teach the dog to sit", reason, STALLED_MOVES(1, "Check"))}`,
      err: "",
    });
    assert.equal(utc(item.since), "2026-09-22 08:28 UTC");
    assert.deepEqual(await board.listEvents(), before, "status writes nothing");

    // The same, from another directory with --project.
    assert.deepEqual(await status(path.dirname(project.dir), "--project", path.basename(project.dir)), shown);

    // resolve loads no preset, so its line cannot name the next stage.
    assert.deepEqual(await cli(project.dir, ["resolve", "1"]), {
      code: 0,
      out:
        "card 1 resolved; it stays stalled in Build; nothing runs it until a person moves it on: " +
        "nexus transit retry 1, nexus transit mv 1 <stage> or nexus transit park 1\n",
      err: "",
    });
    assert.equal((await board.getCard(card.cardId)).status, "stalled", "resolving does not move the card");
    const resolvedAt = (await board.listEvents({ cardId: card.cardId })).filter((e) => e.kind === "needs-human-resolved").at(-1)!.at;
    const afterResolve = await board.listEvents();
    assert.deepEqual(await status(project.dir), {
      code: 0,
      out: `needs you\n${needBlock(1, "Build", "stalled", resolvedAt, "Teach the dog to sit", RESOLVED_WHY, STALLED_MOVES(1, "Check"))}`,
      err: "",
    });
    assert.deepEqual(await board.listEvents(), afterResolve, "status writes nothing");
  } finally {
    await board.close();
  }
});

test("each item is a header, the first line of its reason and its commands, in since order", async () => {
  const { dir, board, clock } = await emptyBoard();
  try {
    const [one, two] = await board.write((tx) => [
      tx.createCard({ title: "First card", stage: "Build" }),
      tx.createCard({ title: "Second card", stage: "Review" }),
    ]);
    await board.write((tx) => {
      tx.setCardStatus(two.cardId, "complete");
      tx.appendEvent({ cardId: two.cardId, kind: "card-held", needsHuman: true, reason: "raised first" });
    });
    clock.advance(60_000);
    await board.write((tx) => {
      tx.setCardStatus(one.cardId, "stalled");
      tx.appendEvent({ cardId: one.cardId, kind: "card-stalled", needsHuman: true, reason: "line one\n  line two, indented\n\nline four " });
    });
    const shown = await status(dir);
    assert.equal(shown.code, 0);
    assert.equal(shown.err, "");
    // No preset here: a held card's commands fall back to resolve, a stalled card's are retry and park,
    // and the stalled card says why no forward move is named.
    assert.equal(
      shown.out,
      "needs you\n" +
        "card 2  Review  manual  since 2026-09-22 08:26 UTC  Second card\n" +
        "    raised first\n" +
        "    $ nexus transit resolve 2\n" +
        "      drops nothing: ends the needs-a-person item; the card stays where it is\n" +
        "card 1  Build  stalled  since 2026-09-22 08:27 UTC  First card\n" +
        "    line one\n" +
        "    $ nexus transit retry 1\n" +
        "      continues Build's session when it can; else drops this visit's work at Build. Preview: nexus transit retry 1 --dry-run\n" +
        "    $ nexus transit park 1\n" +
        "      drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry 1\n" +
        `    not offered: the forward mv: no preset at ${path.join(dir, ".nexus", "transit", "preset.yaml")}; name one with --preset\n`,
    );
  } finally {
    await board.close();
  }
});

test("an empty board prints exactly nothing needs you", async () => {
  const { dir, board } = await emptyBoard();
  await board.write((tx) => tx.createCard({ title: "idle", stage: "Build" }));
  await board.close();
  assert.deepEqual(await status(dir), { code: 0, out: "nothing needs you\n", err: "" });
});

test("a project with no board exits 1 and creates nothing", async () => {
  const dir = makeProject("transit-status");
  const contentFile = path.join(dir, ".nexus", "transit", "board", "content.doltlite");
  assert.deepEqual(await status(dir), {
    code: 1,
    out: "",
    err: `nexus transit: no board in ${dir}: ${contentFile} does not exist\n`,
  });
  assert.deepEqual(fs.readdirSync(dir), [], "no .nexus was created");

  const missing = path.join(dir, "does-not-exist");
  const gone = await status(dir, "--project", missing);
  assert.equal(gone.code, 1);
  assert.equal(gone.err, `nexus transit: no board in ${missing}: ${path.join(missing, ".nexus", "transit", "board", "content.doltlite")} does not exist\n`);
  assert.equal(fs.existsSync(missing), false);
});

test("usage: a positional or an unknown flag exits 2 with a pointer to --help; --help prints the usage", async () => {
  const dir = makeProject("transit-status");
  for (const args of [["card-1"], ["--frobnicate"], ["--project"]]) {
    const run = await status(dir, ...args);
    assert.equal(run.code, 2, args.join(" "));
    assert.equal(run.out, "");
    assert.match(run.err, /^nexus transit status: /);
    assert.equal(run.err.split("\n").length, 3, run.err);
    assert.ok(run.err.endsWith(`\n${TRANSIT_USAGE_HINT}\n`), run.err);
    assert.ok(!run.err.includes("Usage"));
  }
  const help = await status(dir, "--help");
  assert.deepEqual(help, { code: 0, out: TRANSIT_USAGE, err: "" });
  assert.match(TRANSIT_USAGE, /^ {4}status {3}First the needs list, as nexus transit needs prints it; then the items with the operators;$/m);
  assert.match(TRANSIT_USAGE, /\$ nexus transit status \[--project <dir>\]/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

// ── The running section ──────────────────────────────────────────────────

async function runningProject(cards: number) {
  const project = makeRunProject({ stages: [{ name: "Build", concurrency: 3 }, { name: "Check" }] });
  // The board's own clock is real, so its leases are live for the CLI's board too.
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  await seedCards(board, Array.from({ length: cards }, (_, i) => ({ title: `Card ${i + 1}`, stage: "Build" })));
  const launcher = fakeLauncher();
  const store = makeReportStore();
  const engine = await createTickEngine({ reports: store.reader, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  await engine.tick();
  const claims = new Map<number, number>();
  for (const card of await board.listCards()) {
    const claimed = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-claimed")!;
    claims.set(card.number, claimed.at);
  }
  return { project, board, launcher, store, claims };
}

test("a running card shows how long it has run and its capsule's last progress note", async () => {
  const r = await runningProject(1);
  try {
    const now = r.claims.get(1)! + 14 * 60_000;
    r.store.write(r.launcher.launches[0].reportSessionId, {
      progress: [{ at: new Date(now - 20_000).toISOString(), note: "running integration tests" }],
    });
    const shown = await statusAt(now, r.project.dir);
    assert.equal(shown.code, 0, shown.err);
    assert.equal(shown.out, "nothing needs you\n\nrunning\ncard 1  Build  running 14m  last progress 20s ago: running integration tests\n");
    assert.ok(shown.out.endsWith("\nrunning\ncard 1  Build  running 14m  last progress 20s ago: running integration tests\n"));
  } finally {
    await r.board.close();
  }
});

test("running lines by card number: no file says no progress reported; a concluded file says what it reported", async () => {
  const r = await runningProject(3);
  try {
    const now = Math.max(...r.claims.values()) + 90_000;
    const byCard = new Map(r.launcher.launches.map((l) => [Number(/Card (\d+):/.exec(l.kind === "single" ? l.request.briefing : "")?.[1]), l]));
    r.store.write(byCard.get(3)!.reportSessionId, { outcome: "success", summary: "Built.", reported_at: new Date(now - 30_000).toISOString() });
    const shown = await statusAt(now, r.project.dir);
    const lines = shown.out.split("\n");
    assert.deepEqual(lines.slice(0, 3), ["nothing needs you", "", "running"]);
    assert.match(lines[3], /^card 1 {2}Build {2}running 1m {2}no progress reported$/);
    assert.match(lines[4], /^card 2 {2}Build {2}running 1m {2}no progress reported$/);
    assert.match(lines[5], /^card 3 {2}Build {2}running 1m {2}reported success 30s ago$/);
    assert.equal(lines.length, 7);
  } finally {
    await r.board.close();
  }
});

test("a claim recorded with no report key says it was dispatched before transit recorded where its report is", async () => {
  const project = makeRunProject({ stages: [{ name: "Build" }] });
  const board = await openBoard({ projectDir: project.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Old run", stage: "Build" }]);
    const claim = await board.claim({ cardId: card.cardId, track: "Build", daemonId: dmn(3), ttlMs: 600_000, capsules: 1 });
    assert.ok(claim.claimed);
    await board.writeFenced(claim.run, (tx) =>
      tx.appendEvent({ cardId: card.cardId, kind: "card-claimed", payload: { track: "Build", fence: claim.run.fence, sessionId: "ses_old" } }),
    );
    const claimed = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-claimed")!;
    const shown = await statusAt(claimed.at + 3_700_000, project.dir);
    assert.equal(
      shown.out,
      "nothing needs you\n\nrunning\ncard 1  Build  running 1h01m  progress not readable: the run was dispatched before transit recorded where its report is\n",
    );
  } finally {
    await board.close();
  }
});

test("S12: a running script shows its id and output file, and status runs no mur", async () => {
  const s = await dispatchedScript("sleep 60");
  try {
    const claimed = (await s.board.listEvents({ cardId: s.card.cardId })).find((e) => e.kind === "card-claimed")!;
    const shown = await statusAt(claimed.at + 75_000, s.project.dir);
    assert.equal(shown.code, 0, shown.err);
    assert.equal(shown.out, `nothing needs you\n\nrunning\ncard 1  Build  running 1m  script ${s.scriptId}, output in ${s.output}\n`);
  } finally {
    await stopScriptGroup(s.scriptId);
    await s.engine.drain();
    await s.board.close();
  }
});

// ── Cards waiting on a person (the needs list's manual and confirm items) ──

const APPROVE_STAGES = [{ name: "Build" }, { name: "Approve", roster: null }, { name: "Ship" }] as const;

function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** One card run at Build to success, so the tick engine advanced it to Approve, where nothing runs. */
async function heldAtApprove() {
  const project = makeRunProject({ stages: [...APPROVE_STAGES] });
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: project.dir, clock });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: "Teach the dog to stay", stage: "Build" }]);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  await engine.tick();
  clock.advance(120_000);
  launcher.end(0, {});
  await engine.tick();
  const now = await board.getCard(card.cardId);
  assert.deepEqual([now.stage, now.status], ["Approve", "idle"]);
  const advanced = (await board.listTransitions(card.cardId)).at(-1)!;
  assert.equal(advanced.outcome, "advanced");
  return { project, board, card, advancedAt: advanced.at };
}

test("S1: a card a run advanced to a stage where nothing runs is listed as manual, with the mv that moves it on", async () => {
  const h = await heldAtApprove();
  try {
    const before = await h.board.listEvents();
    const shown = await statusAt(T0 + 300_000, h.project.dir);
    assert.deepEqual(shown, {
      code: 0,
      out: `needs you\n${needBlock(1, "Approve", "manual", h.advancedAt, "Teach the dog to stay", '"Approve" runs nothing and moves on by hand', [FORWARD(1, "Approve", "Ship")])}`,
      err: "",
    });
    assert.deepEqual(await h.board.listEvents(), before, "status writes nothing");
    assert.deepEqual(await h.board.needsHuman(), [], "status raises nothing");
  } finally {
    await h.board.close();
  }
});

test("S2: cards a person put at the manual stage (import, mv) are not listed", async () => {
  const project = makeRunProject({ stages: [...APPROVE_STAGES] });
  const board = await openBoard({ projectDir: project.dir });
  let ids: string[];
  try {
    const made = await board.write((tx) => [
      tx.createCard({ title: "Imported at Approve", stage: "Approve" }),
      tx.createCard({ title: "Moved by mv", stage: "Build" }),
      tx.createCard({ title: "Moved again", stage: "Build" }),
    ]);
    ids = made.map((c) => c.cardId);
  } finally {
    await board.close();
  }
  const moved = await cli(project.dir, ["mv", ids[1], "Approve", "--yes"]);
  assert.equal(moved.code, 0, moved.err);
  const movedAgain = await cli(project.dir, ["mv", ids[2], "Approve", "--yes"]);
  assert.equal(movedAgain.code, 0, movedAgain.err);
  const check = await openBoard({ projectDir: project.dir });
  try {
    for (const id of ids) assert.deepEqual([(await check.getCard(id)).stage, (await check.getCard(id)).status], ["Approve", "idle"]);
  } finally {
    await check.close();
  }
  assert.deepEqual(await status(project.dir), { code: 0, out: "nothing needs you\n", err: "" });
});

/** One card run at Test to success: it waits in awaiting for its confirming event. */
async function awaitingAtTest(test: Record<string, unknown> = {}) {
  const project = makeRunProject({
    stages: [{ name: "Test", advanceOn: "external_confirmation", confirmedBy: "pr-merged", ...test }, { name: "Done", roster: null }],
  });
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: project.dir, clock });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: "Ship the leash API", stage: "Test" }]);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  await engine.tick();
  clock.advance(60_000);
  launcher.end(0, {});
  await engine.tick();
  assert.equal((await board.getCard(card.cardId)).status, "awaiting");
  const awaiting = (await board.listEvents({ cardId: card.cardId })).find((e) => e.kind === "card-awaiting")!;
  return { project, board, card, clock, awaitingAt: awaiting.at };
}

/** The awaiting card's confirm item: the event that confirms it, then the mv past it (`commands` overrides both). */
function waitingBlock(since: number, detail: string, commands: readonly Way[] = [EVENT("pr-merged", 1), FORWARD(1, "Test", "Done")]): string {
  return `needs you\n${needBlock(1, "Test", "confirm", since, "Ship the leash API", detail, commands)}`;
}

test("S3: an awaiting card is a confirm item naming the event it waits for, the time left before its confirmation_timeout, and the event command", async () => {
  const a = await awaitingAtTest({ confirmationTimeout: "7d" });
  try {
    const before = await a.board.listEvents();
    const shown = await statusAt(a.awaitingAt + 3_600_000, a.project.dir);
    assert.deepEqual(shown, {
      code: 0,
      out: waitingBlock(a.awaitingAt, `waits for a "pr-merged" event; times out in 6d23h (confirmation_timeout 7d0h)`),
      err: "",
    });
    assert.deepEqual(await a.board.listEvents(), before, "status writes nothing");
    assert.deepEqual(await a.board.needsHuman(), []);
  } finally {
    await a.board.close();
  }
});

test("S3b: an awaiting card past its timeout, with no timeout, or at a stage that no longer confirms is listed; a confirmed one is the next tick's, not listed", async () => {
  const a = await awaitingAtTest({ confirmationTimeout: "7d" });
  try {
    const sevenDays = 7 * 86_400_000;
    assert.equal(
      (await statusAt(a.awaitingAt + sevenDays + 1000, a.project.dir)).out,
      waitingBlock(a.awaitingAt, `no "pr-merged" event in 7d0h; the next tick stalls it`),
    );
    // Exactly at the timeout it has not yet passed it.
    assert.equal(
      (await statusAt(a.awaitingAt + sevenDays, a.project.dir)).out,
      waitingBlock(a.awaitingAt, `waits for a "pr-merged" event; times out in 0s (confirmation_timeout 7d0h)`),
    );

    // The preset's timeout is the one that counts, not the one card-awaiting recorded.
    patchPreset(a.project.presetFile, (stages) => {
      delete stages[0].confirmation_timeout;
    });
    assert.equal(
      (await statusAt(a.awaitingAt + sevenDays + 1000, a.project.dir)).out,
      waitingBlock(a.awaitingAt, `waits for a "pr-merged" event; no confirmation_timeout`),
    );

    patchPreset(a.project.presetFile, (stages) => {
      stages[0].advance_on = "manual";
      delete stages[0].confirmed_by;
    });
    const unconfirmable = await statusAt(a.awaitingAt + 1000, a.project.dir);
    assert.equal(unconfirmable.err, "");
    assert.equal(
      unconfirmable.out,
      waitingBlock(
        a.awaitingAt,
        `nothing confirms it: "Test" does not advance on external_confirmation in this preset; nexus transit mv 1 Done moves it by hand`,
        [FORWARD(1, "Test", "Done")],
      ),
    );

    patchPreset(a.project.presetFile, (stages) => {
      stages[0].advance_on = "external_confirmation";
      stages[0].confirmed_by = "pr-merged";
    });
    a.clock.advance(3_600_000);
    const domain = await a.board.write((tx) => tx.appendEvent({ cardId: a.card.cardId, kind: "domain", name: "pr-merged" }));
    assert.equal((await statusAt(domain.at + 60_000, a.project.dir)).out, "nothing needs you\n", "the next tick moves a confirmed card on");
    assert.deepEqual(await a.board.needsHuman(), [], "no variant raised needs_human");
    assert.equal((await a.board.getCard(a.card.cardId)).status, "awaiting");
  } finally {
    await a.board.close();
  }
});

test("S6: with no preset, a broken one or a missing --preset, the list says why some waits were not computed; exit 0", async () => {
  const h = await heldAtApprove();
  try {
    const { dir, presetFile } = h.project;
    const notComputed = (why: string) => ({ code: 0, out: `some waits were not computed: ${why}\n`, err: "" });
    assert.deepEqual(await status(dir, "--preset", "/nonexistent.yaml"), notComputed("no preset at /nonexistent.yaml; name one with --preset"));
    fs.writeFileSync(presetFile, "version: 2\nstages: nope\n");
    assert.deepEqual(await status(dir), notComputed(`the preset ${presetFile} did not load`));
    fs.rmSync(presetFile);
    assert.deepEqual(await status(dir), notComputed(`no preset at ${presetFile}; name one with --preset`));
  } finally {
    await h.board.close();
  }
});

test("S7: with no candidate the preset is never read: a broken one changes nothing", async () => {
  const project = makeRunProject({ stages: [...APPROVE_STAGES] });
  fs.writeFileSync(project.presetFile, "version: 2\nstages: nope\n");
  const board = await openBoard({ projectDir: project.dir });
  await board.write((tx) => tx.createCard({ title: "Never moved", stage: "Approve" }));
  await board.close();
  assert.deepEqual(await status(project.dir), { code: 0, out: "nothing needs you\n", err: "" });
});

test("S8: a parked card is not listed; a card with an open needs_human item is listed once, as that item", async () => {
  const h = await heldAtApprove();
  try {
    await h.board.write((tx) => tx.setCardStatus(h.card.cardId, "parked"));
    assert.deepEqual(await status(h.project.dir), { code: 0, out: "nothing needs you\n", err: "" });

    await h.board.write((tx) => {
      tx.setCardStatus(h.card.cardId, "idle");
      tx.appendEvent({ cardId: h.card.cardId, kind: "card-held", needsHuman: true, reason: "look at this first" });
    });
    const [item] = await h.board.needsHuman();
    assert.deepEqual(await status(h.project.dir), {
      code: 0,
      out: `needs you\n${needBlock(1, "Approve", "manual", item.since, "Teach the dog to stay", "look at this first", [FORWARD(1, "Approve", "Ship")])}`,
      err: "",
    });
  } finally {
    await h.board.close();
  }
});

test("S9: the preset loads without mur doctor: a capsule that is not installed does not stop the list", async () => {
  const project = makeRunProject({
    stages: [{ name: "Build", roster: { capsule: "local/never-installed", version: "0.0.1" } }, { name: "Approve", roster: null }, { name: "Ship" }],
  });
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(T0) });
  try {
    await board.write((tx) => {
      const card = tx.createCard({ title: "Moved by hand-written board rows", stage: "Build" });
      tx.moveCard(card.cardId, { stage: "Approve" });
      tx.recordTransition({ cardId: card.cardId, fromStage: "Build", toStage: "Approve", outcome: "advanced", actor: "test" });
      tx.setCardStatus(card.cardId, "idle");
    });
    assert.deepEqual(await status(project.dir), {
      code: 0,
      out: `needs you\n${needBlock(1, "Approve", "manual", T0, "Moved by hand-written board rows", '"Approve" runs nothing and moves on by hand', [FORWARD(1, "Approve", "Ship")])}`,
      err: "",
    });
  } finally {
    await board.close();
  }
});

// ── Resolved stalled cards (the needs list's stalled items with no open item) ──

/** Cards stalled in Build (of Build, Check) with an open item each, raised at T0. */
async function stalledCards(titles: string[]) {
  const project = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }] });
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(T0) });
  const cards = await seedCards(board, titles.map((title) => ({ title, stage: "Build" })));
  for (const c of cards) {
    await board.write((tx) => {
      tx.setCardStatus(c.cardId, "stalled");
      tx.appendEvent({ cardId: c.cardId, kind: "card-stalled", needsHuman: true, reason: `${c.title} failed` });
    });
  }
  return { project, board, cards };
}

test("S2: of two stalled cards, the resolved one is listed as resolved and the other with its reason; each once", async () => {
  const { project, board, cards } = await stalledCards(["Teach the dog to sit", "Teach the dog to stay"]);
  try {
    await board.resolveNeedsHuman(cards[1].cardId, { actor: "me" });
    const shown = await status(project.dir);
    const one = `card 1  Build  stalled  since ${utc(T0)}  Teach the dog to sit\n`;
    const two = `card 2  Build  stalled  since ${utc(T0)}  Teach the dog to stay\n`;
    assert.deepEqual(shown, {
      code: 0,
      out:
        "needs you\n" +
        needBlock(1, "Build", "stalled", T0, "Teach the dog to sit", "Teach the dog to sit failed", STALLED_MOVES(1, "Check")) +
        needBlock(2, "Build", "stalled", T0, "Teach the dog to stay", RESOLVED_WHY, STALLED_MOVES(2, "Check")),
      err: "",
    });
    assert.equal(shown.out.split(one).length - 1, 1);
    assert.equal(shown.out.split(two).length - 1, 1);
  } finally {
    await board.close();
  }
});

test("S2: resolved cards are sorted by when they were resolved, then number", async () => {
  const project = makeRunProject({ stages: [{ name: "Build" }, { name: "Check" }] });
  const clock = fakeClock(T0);
  const board = await openBoard({ projectDir: project.dir, clock });
  try {
    const cards = await seedCards(board, ["A", "B", "C"].map((title) => ({ title, stage: "Build" })));
    for (const c of cards) {
      await board.write((tx) => {
        tx.setCardStatus(c.cardId, "stalled");
        tx.appendEvent({ cardId: c.cardId, kind: "card-stalled", needsHuman: true, reason: "failed" });
      });
    }
    await board.resolveNeedsHuman(cards[2].cardId, { actor: "me" });
    await board.resolveNeedsHuman(cards[1].cardId, { actor: "me" });
    clock.advance(120_000);
    await board.resolveNeedsHuman(cards[0].cardId, { actor: "me" });
    const out = (await status(project.dir)).out;
    const order = [...out.matchAll(/^card (\d)  Build  stalled  since (.*?)  /gm)].map((m) => `${m[1]} ${m[2]}`);
    assert.deepEqual(order, [`2 ${utc(T0)}`, `3 ${utc(T0)}`, `1 ${utc(T0 + 120_000)}`]);
  } finally {
    await board.close();
  }
});

test("S3: parked, archived, idle and running cards are not listed; a board with no candidate prints the same bytes as before", async () => {
  const { project, board, cards } = await stalledCards(["Parked", "Archived", "Idle"]);
  try {
    for (const c of cards) await board.resolveNeedsHuman(c.cardId, { actor: "me" });
    await board.write((tx) => {
      tx.setCardStatus(cards[0].cardId, "parked");
      tx.archiveCard(cards[1].cardId);
      tx.setCardStatus(cards[2].cardId, "idle");
    });
    assert.deepEqual(await status(project.dir), { code: 0, out: "nothing needs you\n", err: "" });
  } finally {
    await board.close();
  }
});

test("S3: a running card is not listed; a stalled card's leftover lease is not a run, so it is listed as resolved and not as running", async () => {
  const r = await runningProject(2);
  try {
    const [, second] = await r.board.listCards();
    await r.board.write((tx) => {
      tx.setCardStatus(second.cardId, "stalled");
      tx.appendEvent({ cardId: second.cardId, kind: "card-stalled", needsHuman: true, reason: "failed" });
    });
    await r.board.resolveNeedsHuman(second.cardId, { actor: "me" });
    const since = (await r.board.listEvents({ cardId: second.cardId })).at(-1)!.at;
    const cards = await r.board.listCards();
    assert.deepEqual(cards.map((c) => [c.number, c.status, c.running]), [[1, "idle", true], [2, "stalled", false]]);
    const now = r.claims.get(1)! + 60_000;
    const shown = await statusAt(now, r.project.dir);
    assert.equal(shown.code, 0, shown.err);
    assert.equal(
      shown.out,
      `needs you\n${needBlock(2, "Build", "stalled", since, "Card 2", RESOLVED_WHY, STALLED_MOVES(2, "Check"))}` +
        "\nrunning\ncard 1  Build  running 1m  no progress reported\n",
    );
  } finally {
    await r.board.close();
  }
});

test("S5: with no preset or a broken one the waiting card is not computed and the resolved card is listed with the preset-free commands; exit 0", async () => {
  const h = await heldAtApprove();
  try {
    const { dir, presetFile } = h.project;
    // A second card, stalled in Build and resolved.
    const [stalled] = await seedCards(h.board, [{ title: "Teach the dog to sit", stage: "Build" }]);
    await h.board.write((tx) => {
      tx.setCardStatus(stalled.cardId, "stalled");
      tx.appendEvent({ cardId: stalled.cardId, kind: "card-stalled", needsHuman: true, reason: "failed" });
    });
    await h.board.resolveNeedsHuman(stalled.cardId, { actor: "me" });
    const since = (await h.board.listEvents({ cardId: stalled.cardId })).at(-1)!.at;
    const resolvedBlock = needBlock(stalled.number, "Build", "stalled", since, "Teach the dog to sit", RESOLVED_WHY, STALLED_MOVES(stalled.number, null, { preset: false }));
    const notComputed = (why: string) => ({
      code: 0,
      out: `needs you\n${resolvedBlock}    not offered: the forward mv: ${why}\nsome waits were not computed: ${why}\n`,
      err: "",
    });
    const broken = path.join(dir, "broken.yaml");
    fs.writeFileSync(broken, "version: 2\nstages: nope\n");
    assert.deepEqual(await status(dir, "--preset", broken), notComputed(`the preset ${broken} did not load`));
    fs.rmSync(presetFile);
    assert.deepEqual(await status(dir), notComputed(`no preset at ${presetFile}; name one with --preset`));
  } finally {
    await h.board.close();
  }
});

test("S5: status reads the preset once when the waiting and the resolved sections both have a candidate, and not at all when neither does", async () => {
  const h = await heldAtApprove();
  try {
    // As runStatus builds it: one memoised loader shared by both sections.
    let calls = 0;
    let reads = 0;
    const sections = async () => {
      calls = 0;
      reads = 0;
      let loaded: Promise<StatusPreset> | undefined;
      const preset = () => {
        calls++;
        return (loaded ??= (reads++, readStatusPreset(h.project.presetFile)));
      };
      await readWaiting(h.board, { presetFile: h.project.presetFile, preset });
      return readResolved(h.board, { preset });
    };

    // No candidate in either section: a parked card.
    await h.board.write((tx) => tx.setCardStatus(h.card.cardId, "parked"));
    await sections();
    assert.deepEqual({ calls, reads }, { calls: 0, reads: 0 });

    // Both: the card waits at Approve again, and a second card is resolved and stalled.
    await h.board.write((tx) => tx.setCardStatus(h.card.cardId, "idle"));
    const [stalled] = await seedCards(h.board, [{ title: "Stalled", stage: "Build" }]);
    await h.board.write((tx) => {
      tx.setCardStatus(stalled.cardId, "stalled");
      tx.appendEvent({ cardId: stalled.cardId, kind: "card-stalled", needsHuman: true, reason: "failed" });
    });
    await h.board.resolveNeedsHuman(stalled.cardId, { actor: "me" });
    const resolved = await sections();
    assert.deepEqual({ calls, reads }, { calls: 2, reads: 1 }, "each section asks once; the file is read once");
    assert.equal(resolved.cards.length, 1);
    assert.notEqual(resolved.preset, null);
  } finally {
    await h.board.close();
  }
});

test("S5: the resolved card's preset loads without mur doctor: a capsule that is not installed does not stop it", async () => {
  const project = makeRunProject({
    stages: [{ name: "Build", roster: { capsule: "local/never-installed", version: "0.0.1" } }, { name: "Ship" }],
  });
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(T0) });
  try {
    const [c] = await seedCards(board, [{ title: "Stalled at an uninstalled capsule", stage: "Build" }]);
    await board.write((tx) => {
      tx.setCardStatus(c.cardId, "stalled");
      tx.appendEvent({ cardId: c.cardId, kind: "card-stalled", needsHuman: true, reason: "failed" });
    });
    await board.resolveNeedsHuman(c.cardId, { actor: "me" });
    assert.deepEqual(await status(project.dir), {
      code: 0,
      out: `needs you\n${needBlock(1, "Build", "stalled", T0, "Stalled at an uninstalled capsule", RESOLVED_WHY, STALLED_MOVES(1, "Ship"))}`,
      err: "",
    });
  } finally {
    await board.close();
  }
});

// ── waiting.ts on constructed inputs ─────────────────────────────────────

let made = 0;

function card(fields: Partial<Card> & { stage: string }): Card {
  made++;
  return {
    cardId: `crd_${String(made).padStart(32, "0")}`,
    boardId: "brd_test",
    number: made,
    title: `Card ${made}`,
    status: "idle",
    position: made,
    epic: null,
    legacyId: null,
    archivedAt: null,
    createdAt: T0,
    updatedAt: T0,
    dependsOn: [],
    touches: [],
    running: false,
    ...fields,
  };
}

function move(c: Card, fromStage: string | null, toStage: string | null, outcome: TransitionOutcome, at = T0): Transition {
  return {
    transitionId: `trn_${at}_${toStage}`,
    cardId: c.cardId,
    fromStage,
    fromTrack: null,
    toStage,
    toTrack: null,
    outcome,
    exit: null,
    chosenBy: null,
    reportId: null,
    reportOutcome: null,
    sessionId: null,
    formationId: null,
    scriptId: null,
    resultSummary: null,
    actor: "test",
    at,
  };
}

function event(c: Card, kind: string, at: number, eventId: string, name: string | null = null): BoardEvent {
  return { eventId, boardId: "brd_test", cardId: c.cardId, kind, name, payload: null, needsHuman: false, reason: null, at, actor: null, actorReason: null };
}

async function fivePreset() {
  const project = makeRunProject({
    stages: [
      { name: "Inbox", roster: null },
      { name: "Build" },
      { name: "Approve", roster: null },
      { name: "Test", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmationTimeout: "1h" },
      { name: "Done", roster: null },
    ],
  });
  return loadTestPreset(project.presetFile);
}

test("automaticEntry: only a run's move into the card's current stage counts", () => {
  const c = card({ stage: "Approve" });
  assert.equal(automaticEntry(c, []), null, "never moved");
  assert.equal(automaticEntry(c, [move(c, "Build", "Approve", "advanced", T0)])?.at, T0);
  assert.equal(automaticEntry(c, [move(c, "Build", "Approve", "routed", T0)])?.outcome, "routed");
  assert.equal(automaticEntry(c, [move(c, "Build", "Approve", "advanced"), move(c, "Approve", "Approve", "stalled", T0 + 1)])?.at, T0, "a stall is not an entry");
  for (const outcome of ["manual", "reversed"] as const) {
    assert.equal(automaticEntry(c, [move(c, "Build", "Approve", "advanced"), move(c, "Ship", "Approve", outcome, T0 + 1)]), null, outcome);
  }
  assert.equal(automaticEntry(card({ stage: "Ship" }), [move(c, "Build", "Approve", "advanced")]), null, "the entry is into another stage");
});

test("mayBeWaiting: needs no preset and drops archived, running, open and person-placed cards", () => {
  const ok = card({ stage: "Approve" });
  const entered = [move(ok, "Build", "Approve", "advanced")];
  assert.equal(mayBeWaiting({ card: ok, transitions: entered, events: [] }, new Set()), true);
  assert.equal(mayBeWaiting({ card: ok, transitions: entered, events: [] }, new Set([ok.cardId])), false);
  assert.equal(mayBeWaiting({ card: { ...ok, running: true }, transitions: entered, events: [] }, new Set()), false);
  assert.equal(mayBeWaiting({ card: { ...ok, archivedAt: T0 }, transitions: entered, events: [] }, new Set()), false);
  assert.equal(mayBeWaiting({ card: ok, transitions: [], events: [] }, new Set()), false);
  assert.equal(mayBeWaiting({ card: { ...ok, status: "complete" }, transitions: entered, events: [] }, new Set()), false);
  assert.equal(mayBeWaiting({ card: { ...ok, status: "awaiting" }, transitions: [], events: [] }, new Set()), true);
});

test("S4 findWaiting: a routed entry into stage 0 or an advance into a terminal stage is not waiting; a routed one into a manual stage is", async () => {
  const preset = await fivePreset();
  const intake = card({ stage: "Inbox" });
  const done = card({ stage: "Done" });
  const approve = card({ stage: "Approve" });
  const building = card({ stage: "Build" });
  const found = findWaiting(preset, [
    { card: intake, transitions: [move(intake, "Build", "Inbox", "routed")], events: [] },
    { card: done, transitions: [move(done, "Test", "Done", "advanced")], events: [] },
    { card: approve, transitions: [move(approve, "Build", "Approve", "routed", T0 + 5)], events: [] },
    { card: building, transitions: [move(building, "Inbox", "Build", "advanced")], events: [] },
  ]);
  assert.deepEqual(found, [{ kind: "manual", card: approve, since: T0 + 5, next: "Test", unblock: null }]);
});

test("findWaiting: awaiting cards take the event and timeout from the preset; unconfirmable ones name the next stage; sorted by since then number", async () => {
  const preset = await fivePreset();
  const waiting = card({ stage: "Test", status: "awaiting", updatedAt: T0 + 50 });
  const confirmed = card({ stage: "Test", status: "awaiting" });
  const lost = card({ stage: "Gone", status: "awaiting", updatedAt: T0 + 10 });
  const atApprove = card({ stage: "Approve", status: "awaiting", updatedAt: T0 + 10 });
  const found = findWaiting(preset, [
    { card: waiting, transitions: [], events: [event(waiting, "card-awaiting", T0 + 20, "evt_2")] },
    {
      card: confirmed,
      transitions: [],
      events: [
        event(confirmed, "domain", T0 + 1, "evt_1", "pr-merged"),
        event(confirmed, "card-awaiting", T0 + 2, "evt_3"),
        event(confirmed, "domain", T0 + 30, "evt_4", "pr-merged"),
      ],
    },
    { card: lost, transitions: [], events: [] },
    { card: atApprove, transitions: [], events: [] },
  ]);
  assert.deepEqual(found, [
    { kind: "awaiting", card: confirmed, since: T0 + 2, unblock: null, confirmedBy: "pr-merged", timeoutSecs: 3600, confirmedAt: T0 + 30, checkEverySecs: null },
    { kind: "unconfirmable", card: lost, since: T0 + 10, next: null, unblock: null },
    { kind: "unconfirmable", card: atApprove, since: T0 + 10, next: "Test", unblock: null },
    { kind: "awaiting", card: waiting, since: T0 + 20, unblock: null, confirmedBy: "pr-merged", timeoutSecs: 3600, confirmedAt: null, checkEverySecs: null },
  ]);
});

test("findWaiting: an awaiting card at a stage with a confirm_check carries its interval", async () => {
  const project = makeRunProject({
    stages: [
      { name: "Build" },
      { name: "Test", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmCheck: { command: "exit 1", every: "2m" } },
      { name: "Done", roster: null },
    ],
  });
  const preset = await loadTestPreset(project.presetFile);
  const waiting = card({ stage: "Test", status: "awaiting" });
  const [found] = findWaiting(preset, [{ card: waiting, transitions: [], events: [] }]);
  assert.equal(found.kind === "awaiting" ? found.checkEverySecs : undefined, 120);
});

test("waitingDetail: the line a waiting card's needs item says, by kind and time", () => {
  const c = card({ stage: "Test", status: "awaiting", number: 7, title: "Seven" });
  const awaiting = { kind: "awaiting", card: c, since: T0, unblock: null, confirmedBy: "pr-merged", timeoutSecs: 3600, confirmedAt: null, checkEverySecs: null } as const;
  assert.equal(waitingDetail({ ...awaiting, confirmedAt: T0 + 120_000 }, T0 + 7_200_000), `a "pr-merged" event arrived ${utc(T0 + 120_000)}; the next tick moves it on`);
  assert.equal(waitingDetail({ ...awaiting, timeoutSecs: null }, T0), 'waits for a "pr-merged" event; no confirmation_timeout');
  assert.equal(waitingDetail(awaiting, T0 + 3_600_001), 'no "pr-merged" event in 1h00m; the next tick stalls it');
  assert.equal(waitingDetail(awaiting, T0 + 600_000), 'waits for a "pr-merged" event; times out in 50m (confirmation_timeout 1h00m)');
  // A stage with a confirm_check says how often it is checked; both tails stay.
  const checked = { ...awaiting, checkEverySecs: 300 };
  assert.equal(waitingDetail(checked, T0 + 600_000), 'waits for a "pr-merged" event, checked every 5m by confirm_check; times out in 50m (confirmation_timeout 1h00m)');
  assert.equal(waitingDetail({ ...checked, timeoutSecs: null, checkEverySecs: 30 }, T0), 'waits for a "pr-merged" event, checked every 30s by confirm_check; no confirmation_timeout');
  assert.equal(
    waitingDetail({ kind: "unconfirmable", card: c, since: T0, next: null, unblock: null }, T0),
    'nothing confirms it: "Test" does not advance on external_confirmation in this preset; nexus transit mv 7 <stage> moves it by hand',
  );
  const m = card({ stage: "Approve", number: 8, title: "Eight" });
  assert.equal(waitingDetail({ kind: "manual", card: m, since: T0, next: "Ship", unblock: null }, T0), '"Approve" runs nothing and moves on by hand: nexus transit mv 8 Ship');
});

test("a card a judge's max_rounds stalled is listed as stalled, its max_rounds: reason under it", async () => {
  const project = makeTracksProject({
    manifests: ["build", "review"],
    stages: [
      { name: "Build", executor: rosterExec("build"), advance_on: "executor_success" },
      { name: "Review", executor: rosterExec("review"), advance_on: "executor_success", on_outcome: { failed: { return_to: "Build", max_rounds: 1 } } },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  });
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(T0) });
  const preset = await loadTestPreset(project.presetFile);
  await seedCards(board, [{ title: "Judged twice", stage: "Build" }]);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: project.dir, launcher, daemonId: dmn(1) });
  try {
    await engine.tick(); // Build
    for (const exitCode of [0, 1, 0, 1]) {
      launcher.end(launcher.running()[0], { exitCode });
      await engine.tick();
    }
    const reviewRun = launcher.launches.at(-1)!.runId.sessionId;
    const reason =
      `max_rounds: the failed exit of "Review" has sent the card to "Build" 1 times on this trip; its max_rounds is 1. ` +
      `The run's result: run ${reviewRun} ended with exit code 1`;
    assert.deepEqual(await status(project.dir), {
      code: 0,
      out: `needs you\n${needBlock(1, "Review", "stalled", T0, "Judged twice", reason, STALLED_MOVES(1, "Done", { stage: "Review" }))}`,
      err: "",
    });
  } finally {
    await board.close();
  }
});

// ── waiting on locks (aa055b4d) ─────────────────────────────────────────────

/**
 * Plan → Build → Review → Done (none), touch_lock Build to Done (or none):
 * #1 idle in Review, #2 idle in Build, #3 complete in Plan waiting to enter
 * Build, #4 complete in Plan with a disjoint declaration, #5 undeclared.
 */
async function lockBoard(touchLock: { from: string; until?: string } | null = { from: "Build", until: "Done" }) {
  const project = makeRunProject({
    ...(touchLock === null ? {} : { touchLock }),
    stages: [{ name: "Plan" }, { name: "Build" }, { name: "Review" }, { name: "Done", roster: null }],
  });
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(T0) });
  const ids = await board.write((tx) => {
    const one = tx.createCard({ title: "One", stage: "Review" });
    const two = tx.createCard({ title: "Two", stage: "Build" });
    const three = tx.createCard({ title: "Three", stage: "Plan", status: "complete" });
    const four = tx.createCard({ title: "Four", stage: "Plan", status: "complete" });
    const five = tx.createCard({ title: "Five", stage: "Plan", status: "complete" });
    tx.setCardTouches(one.cardId, ["src/a.rs"]);
    tx.setCardTouches(two.cardId, ["src/a.rs", "src/c.rs"]);
    tx.setCardTouches(three.cardId, ["src"]);
    tx.setCardTouches(four.cardId, ["docs"]);
    return [one, two, three, four, five].map((c) => c.cardId);
  });
  return { dir: project.dir, board, ids };
}

const RELEASE = "released when each reaches Done or a terminal stage, is archived, or moves back before Build";
const TWO_LINE = `#2 "Two" (Build): touch-lock: the card's paths overlap 1 card holding the touch lock (Build to Done): "src/a.rs"; held by #1 "One" (Review); ${RELEASE}`;
const THREE_LINE = `#3 "Three" (Plan, to enter Build): touch-lock: the card's paths overlap 2 cards holding the touch lock (Build to Done): "src"; held by #1 "One" (Review), #2 "Two" (Build); ${RELEASE}`;

test("status lists cards waiting on locks: an idle card at dispatch and a complete card waiting to enter, between dependencies and capacity", async () => {
  const s = await lockBoard();
  try {
    assert.equal(LOCK_WAITING_HEADER, "waiting on locks");
    const r = await status(s.dir);
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.includes(`\n${LOCK_WAITING_HEADER}\n${TWO_LINE}\n${THREE_LINE}\n`), r.out);
    assert.doesNotMatch(r.out, /#4 "Four"|#5 "Five"|#1 "One" \(Review\):/);
    // Its place: after dependencies, before capacity, whichever of them print.
    const at = (h: string) => r.out.indexOf(`\n${h}\n`);
    assert.ok(at(LOCK_WAITING_HEADER) > at(DEPENDENCY_WAITING_HEADER));
    assert.ok(at(CAPACITY_WAITING_HEADER) === -1 || at(CAPACITY_WAITING_HEADER) > at(LOCK_WAITING_HEADER));
  } finally {
    await s.board.close();
  }
});

test("status --json carries waitingOnLocks after waitingOnDependencies, with point, to, paths and heldBy", async () => {
  const s = await lockBoard();
  try {
    const r = await status(s.dir, "--json");
    assert.equal(r.code, 0, r.err);
    const doc = JSON.parse(r.out);
    const keys = Object.keys(doc);
    assert.equal(keys.indexOf("waitingOnLocks"), keys.indexOf("waitingOnDependencies") + 1);
    assert.equal(doc.waitingOnLocks.computed, true);
    const [two, three] = doc.waitingOnLocks.cards;
    assert.equal(doc.waitingOnLocks.cards.length, 2);
    const cardTwo = await s.board.getCard(s.ids[1]!);
    assert.deepEqual(two, {
      card: cardJson(cardTwo),
      track: null,
      point: "dispatch",
      to: "Build",
      reason: TWO_LINE.slice(TWO_LINE.indexOf("touch-lock:")),
      rule: "touch-lock",
      summary: 'the card\'s paths overlap 1 card holding the touch lock (Build to Done): "src/a.rs"',
      release: RELEASE.slice("released ".length),
      paths: ["src/a.rs"],
      heldBy: [{ cardId: s.ids[0], number: 1, title: "One", stage: "Review", archived: false }],
    });
    assert.deepEqual(two.card.touches, ["src/a.rs", "src/c.rs"], "cardJson carries touches");
    assert.equal(three.point, "enter");
    assert.equal(three.to, "Build");
    assert.equal(three.card.stage, "Plan");
    assert.deepEqual(three.paths, ["src"]);
    assert.deepEqual(three.heldBy.map((h: { number: number }) => h.number), [1, 2]);
    assert.deepEqual(doc.waitingOnDependencies, { computed: true, cards: [] });
  } finally {
    await s.board.close();
  }
});

test("only complete cards waiting to enter still compute the lock section", async () => {
  const project = makeRunProject({
    touchLock: { from: "Build" },
    stages: [{ name: "Plan" }, { name: "Build" }, { name: "Done", roster: null }],
  });
  const board = await openBoard({ projectDir: project.dir, clock: fakeClock(T0) });
  try {
    await board.write((tx) => {
      const holder = tx.createCard({ title: "Holder", stage: "Build", status: "complete" });
      const waiter = tx.createCard({ title: "Waiter", stage: "Plan", status: "complete" });
      tx.setCardTouches(holder.cardId, ["src"]);
      tx.setCardTouches(waiter.cardId, ["src/x"]);
    });
    const r = await status(project.dir);
    assert.ok(r.out.includes(`\n${LOCK_WAITING_HEADER}\n#2 "Waiter" (Plan, to enter Build): touch-lock: `), r.out);
    assert.ok(r.out.includes('(Build onward): "src/x"; held by #1 "Holder" (Build); released when each reaches a terminal stage, is archived, or moves back before Build'), r.out);
  } finally {
    await board.close();
  }
});

test("without touch_lock the lock section prints nothing and its JSON is an empty computed list", async () => {
  const s = await lockBoard(null);
  try {
    const r = await status(s.dir);
    assert.equal(r.code, 0, r.err);
    assert.doesNotMatch(r.out, new RegExp(LOCK_WAITING_HEADER));
    assert.deepEqual(JSON.parse((await status(s.dir, "--json")).out).waitingOnLocks, { computed: true, cards: [] });
  } finally {
    await s.board.close();
  }
});
