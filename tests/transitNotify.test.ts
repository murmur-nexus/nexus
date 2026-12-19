// A preset's `notify:` command: run on the host once per card and state
// entered, recorded as `card-notified`, by `tick`, `run` and `daemon`. Every
// command here is real /bin/sh writing under the test's project.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { openBoard, type BoardEvent, type BoardService, type Card, type Transition } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import {
  createNotifier,
  NOTIFY_TIMEOUT_SECS,
  notifyEnv,
  notifyFailure,
  notifyStates,
  notifiedKeys,
  type NotifyResult,
} from "../src/transit/notify.js";
import type { Preset } from "../src/transit/preset/index.js";
import { createTickEngine, formatEntry, runDaemon, type TickReport } from "../src/transit/run/index.js";
import { findWaiting, readWaitingFacts, waitingDetail } from "../src/transit/waiting.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli, patchPreset } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type SeedCard, type StageSpec } from "./support/transitRun.js";

const LOG_COMMAND = 'echo "$state|$number|$stage|$reason" >> "$board/notify.log"';
const STALLING: StageSpec[] = [{ name: "Build", script: { apply: "echo boom >&2; exit 1" } }, { name: "Done", roster: null }];

async function project(stages: StageSpec[], cards: SeedCard[], notify?: Record<string, unknown>) {
  const p = makeRunProject({ stages, workspace: "none" });
  if (notify !== undefined) patchPreset(p.presetFile, (_stages, preset) => void (preset.notify = notify));
  const board = await openBoard({ projectDir: p.dir });
  const seeded = await seedCards(board, cards);
  await board.close();
  return { ...p, cards: seeded };
}

async function withBoard<T>(dir: string, fn: (board: BoardService) => Promise<T>): Promise<T> {
  const board = await openBoard({ projectDir: dir });
  try {
    return await fn(board);
  } finally {
    await board.close();
  }
}

function logLines(dir: string, file = "notify.log"): string[] {
  const at = path.join(dir, file);
  if (!fs.existsSync(at)) return [];
  return fs.readFileSync(at, "utf8").split("\n").filter((l) => l !== "");
}

async function notifiedEvents(dir: string): Promise<BoardEvent[]> {
  return withBoard(dir, async (board) => (await board.listEvents()).filter((e) => e.kind === "card-notified"));
}

const tick = (dir: string) => cli(dir, ["tick", "--project", dir]);

function notifiedLines(out: string): string[] {
  return out.split("\n").filter((l) => l.startsWith("notified "));
}

/** S1's board after its tick. */
async function stalledBoard(opts: { title?: string; command?: string } = {}) {
  const p = await project(STALLING, [{ title: opts.title ?? "Stall me", stage: "Build" }], { command: opts.command ?? LOG_COMMAND });
  const run = await tick(p.dir);
  assert.equal(run.code, 0, run.err);
  return { ...p, run };
}

test("S1: a stalled card runs the notify command once, with the reason status prints", async () => {
  const p = await stalledBoard();
  const lines = logLines(p.dir);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /^needs_human\|1\|Build\|the apply script of "Build" failed \(exit 1\): boom; its output is in \S+$/);

  const status = await cli(p.dir, ["status", "--project", p.dir]);
  assert.equal(status.code, 0, status.err);
  const shown = status.out.split("\n");
  const header = shown.findIndex((l) => l.startsWith("card 1  Build  stalled"));
  assert.ok(header >= 0, status.out);
  assert.equal(lines[0].split("|").slice(3).join("|"), shown[header + 1].slice(4));

  const out = p.run.out.split("\n");
  const stalled = out.findIndex((l) => l.startsWith("stalled    card 1  Build  "));
  const notified = out.findIndex((l) => l.startsWith('notified   card 1  Build  needs_human: the apply script of "Build" failed (exit 1)'));
  assert.ok(stalled >= 0 && notified > stalled, p.run.out);

  await withBoard(p.dir, async (board) => {
    const [item] = await board.needsHuman();
    const events = await board.listEvents({ cardId: p.cards[0].cardId });
    const last = events[events.length - 1];
    assert.equal(last.kind, "card-notified");
    assert.equal(last.needsHuman, false);
    const payload = last.payload as Record<string, unknown>;
    assert.equal(payload.state, "needs_human");
    assert.equal(payload.key, `needs_human:${item.sinceEventId}`);
    assert.equal(payload.ok, true);
    assert.equal(payload.reason, item.reason);
    assert.equal(events.filter((e) => e.kind === "card-notified").length, 1);
  });
});

test("S12: a preset without notify writes no card-notified event, prints no notified line, and reads nothing", async () => {
  const p = await project(STALLING, [{ title: "Quiet", stage: "Build" }]);
  const run = await tick(p.dir);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /^stalled {4}card 1 {2}Build/m);
  assert.deepEqual(notifiedLines(run.out), []);
  assert.deepEqual(await notifiedEvents(p.dir), []);

  const preset = await loadTestPreset(p.presetFile);
  assert.equal(preset.notify, null);
  const untouchable = new Proxy({} as BoardService, {
    get: (_t, name) => () => assert.fail(`the notifier read the board (${String(name)})`),
  });
  assert.deepEqual(await createNotifier({ board: untouchable, projectDir: p.dir, preset }).pass(), []);
});

test("S2: a second pass, in-process and by tick, does not notify again", async () => {
  const p = await stalledBoard();
  await withBoard(p.dir, async (board) => {
    const preset = await loadTestPreset(p.presetFile);
    const engine = await createTickEngine({
      board,
      preset,
      projectDir: p.dir,
      launcher: fakeLauncher(),
      reports: NO_REPORT_STORE,
      daemonId: dmn(2),
      preflight: PASSING_PREFLIGHT,
    });
    const notifier = createNotifier({ board, projectDir: p.dir, preset });
    const reports: TickReport[] = [];
    const stop = new AbortController();
    await runDaemon(engine, {
      onReport: (r) => {
        reports.push(r);
        if (reports.length === 2) stop.abort();
      },
      intervalSecs: 0.01,
      signal: stop.signal,
      notify: () => notifier.pass(),
      onError: (err) => assert.fail(String(err)),
    });
    assert.ok(reports.length >= 2);
    assert.deepEqual(reports.flatMap((r) => r.entries).filter((e) => e.kind === "notified" || e.kind === "warning"), []);
  });
  const again = await tick(p.dir);
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(notifiedLines(again.out), []);
  assert.equal(logLines(p.dir).length, 1);
  assert.equal((await notifiedEvents(p.dir)).length, 1);
});

test("S3: a new notifier on a reopened board, and run, do not repeat it", async () => {
  const p = await stalledBoard();
  await withBoard(p.dir, async (board) => {
    const notifier = createNotifier({ board, projectDir: p.dir, preset: await loadTestPreset(p.presetFile) });
    assert.deepEqual(await notifier.pass(), []);
  });
  const run = await cli(p.dir, ["run", "--project", p.dir]);
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(notifiedLines(run.out), []);
  assert.equal(logLines(p.dir).length, 1);
});

test("S4: control: the card stalls anew and is told again, with the new item's key", async () => {
  const p = await stalledBoard();
  const cardId = p.cards[0].cardId;
  const first = (await withBoard(p.dir, (board) => board.needsHuman()))[0];
  await withBoard(p.dir, (board) => board.write((tx) => void tx.setCardStatus(cardId, "idle")));
  const run = await tick(p.dir);
  assert.equal(run.code, 0, run.err);
  assert.equal(notifiedLines(run.out).length, 1, run.out);
  const lines = logLines(p.dir);
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.match(lines[1], /^needs_human\|1\|Build\|/);
  const second = (await withBoard(p.dir, (board) => board.needsHuman()))[0];
  assert.notEqual(second.sinceEventId, first.sinceEventId);
  const keys = (await notifiedEvents(p.dir)).map((e) => (e.payload as { key: string }).key);
  assert.deepEqual(keys, [`needs_human:${first.sinceEventId}`, `needs_human:${second.sinceEventId}`]);
});

test("S5: a further raise refreshes the open item and is not a new entry", async () => {
  const p = await stalledBoard();
  const cardId = p.cards[0].cardId;
  const before = (await withBoard(p.dir, (board) => board.needsHuman()))[0];
  await withBoard(p.dir, (board) =>
    board.write((tx) => void tx.appendEvent({ cardId, kind: "domain", name: "ci-failed", needsHuman: true, reason: "CI failed again" })),
  );
  const run = await tick(p.dir);
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(notifiedLines(run.out), []);
  assert.equal(logLines(p.dir).length, 1);
  const [item] = await withBoard(p.dir, (board) => board.needsHuman());
  assert.equal(item.reason, "CI failed again");
  assert.equal(item.since, before.since);
  assert.equal(item.sinceEventId, before.sinceEventId);
});

test("S6: a failing command is a warning; the tick's other work stands and it is not retried", async () => {
  const p = await project(
    [
      { name: "Build", script: { apply: "exit 0" } },
      { name: "Check", script: { apply: '[ "$number" = 1 ] && { echo boom >&2; exit 1; }; exit 0' } },
      { name: "Done", roster: null },
    ],
    [
      { title: "One", stage: "Check" },
      { title: "Two", stage: "Check" },
      { title: "Three", stage: "Build" },
    ],
    { command: 'echo "notify broke for $number" >&2; exit 3' },
  );
  const first = await tick(p.dir);
  assert.equal(first.code, 0, first.err);
  const cards = await withBoard(p.dir, (board) => board.listCards());
  const at = (n: number) => cards.find((c) => c.number === n)!;
  assert.deepEqual([at(1).stage, at(1).status], ["Check", "stalled"]);
  assert.equal(at(2).stage, "Done");
  assert.equal(at(3).stage, "Check");
  assert.match(first.out, /^stalled {4}card 1 {2}Check/m);
  assert.match(first.out, /^advanced {3}card 2 {2}Check {2}to Done$/m);
  assert.match(first.out, /^advanced {3}card 3 {2}Build {2}to Check$/m);
  const warnings = first.out.split("\n").filter((l) => l.startsWith("warning "));
  assert.deepEqual(warnings, ["warning    stage Check  the notify command for card 1 (needs_human) failed (exit 3): notify broke for 1"]);

  const [event] = await notifiedEvents(p.dir);
  const payload = event.payload as Record<string, unknown>;
  assert.equal(event.cardId, at(1).cardId);
  assert.equal(payload.ok, false);
  assert.equal(payload.exitCode, 3);
  assert.equal(payload.firstError, "notify broke for 1");
  assert.equal(payload.timedOut, false);

  const second = await tick(p.dir);
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /^dispatched card 3 {2}Check/m);
  assert.doesNotMatch(second.out, /^warning /m);
  assert.equal((await notifiedEvents(p.dir)).length, 1);
});

test("S7: a command that hangs is ended at its bound, its whole group with it", async () => {
  const p = await project(STALLING, [{ title: "Hang", stage: "Build" }], { command: 'echo $$ > "$board/pgid"; sleep 30 & sleep 30' });
  const cardId = p.cards[0].cardId;
  await withBoard(p.dir, async (board) => {
    await board.write((tx) => void tx.appendEvent({ cardId, kind: "domain", name: "ci-failed", needsHuman: true, reason: "CI failed" }));
    const notifier = createNotifier({ board, projectDir: p.dir, preset: await loadTestPreset(p.presetFile), timeoutMs: 300 });
    const started = Date.now();
    const entries = await notifier.pass();
    const took = Date.now() - started;
    assert.ok(took < 8_000, `took ${took} ms`);
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.equal(entry.kind, "warning");
    assert.ok(entry.kind === "warning" && entry.message.endsWith("failed (timed out after 0.3s)"), JSON.stringify(entry));
    assert.equal(formatEntry(entry), "warning    stage Build  the notify command for card 1 (needs_human) failed (timed out after 0.3s)");
    const pgid = Number(fs.readFileSync(path.join(p.dir, "pgid"), "utf8").trim());
    assert.ok(pgid > 1);
    assert.throws(() => process.kill(-pgid, 0), (err: NodeJS.ErrnoException) => err.code === "ESRCH");
    const event = (await board.listEvents({ cardId })).find((e) => e.kind === "card-notified")!;
    assert.equal((event.payload as { timedOut: boolean }).timedOut, true);
  });
});

test("S8: waiting tells about a manual wait and an awaiting card, with status's detail line", async () => {
  const manualStages: StageSpec[] = [
    { name: "Build", script: { apply: "exit 0" } },
    { name: "Approve", roster: null },
    { name: "Ship", script: { apply: "exit 0" } },
    { name: "Done", roster: null },
  ];
  const awaitingStages: StageSpec[] = [
    { name: "Test", script: { apply: "exit 0" }, advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmationTimeout: "7d" },
    { name: "Done", roster: null },
  ];
  const cases = [
    { stages: manualStages, stage: "Build", expect: /^waiting\|1\|Approve\|"Approve" runs nothing and moves on by hand: nexus transit mv 1 Ship$/ },
    { stages: awaitingStages, stage: "Test", expect: /^waiting\|1\|Test\|waits for a "pr-merged" event; times out in .+$/ },
  ];
  for (const c of cases) {
    const p = await project(c.stages, [{ title: "Wait", stage: c.stage }], { command: LOG_COMMAND, on: ["waiting"] });
    const run = await tick(p.dir);
    assert.equal(run.code, 0, run.err);
    const lines = logLines(p.dir);
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0], c.expect);
    const preset = await loadTestPreset(p.presetFile);
    const [w] = await withBoard(p.dir, async (board) => findWaiting(preset, await readWaitingFacts(board)));
    assert.equal(lines[0].split("|").slice(3).join("|"), waitingDetail(w, Date.now()));
    assert.equal(notifiedLines(run.out).length, 1, run.out);
    const again = await tick(p.dir);
    assert.equal(again.code, 0, again.err);
    assert.equal(logLines(p.dir).length, 1);

    const plain = await project(c.stages, [{ title: "Wait", stage: c.stage }], { command: LOG_COMMAND });
    assert.equal((await tick(plain.dir)).code, 0);
    assert.deepEqual(logLines(plain.dir), []);
  }
});

test("S9: done tells about a card a run finished, never one a person placed", async () => {
  const p = await project([{ name: "Build", script: { apply: "exit 0" } }, { name: "Done", roster: null }], [{ title: "Run me", stage: "Build" }], {
    command: LOG_COMMAND,
    on: ["done"],
  });
  await withBoard(p.dir, (board) => board.write((tx) => void tx.createCard({ title: "Imported done", stage: "Done" })));
  const run = await tick(p.dir);
  assert.equal(run.code, 0, run.err);
  assert.deepEqual(logLines(p.dir), ['done|1|Done|reached "Done"']);
  assert.equal((await tick(p.dir)).code, 0);
  assert.deepEqual(logLines(p.dir), ['done|1|Done|reached "Done"']);
});

test("S10: the command's environment and directory; values reach it only as data", async () => {
  process.env.NOTIFY_TEST_TOKEN = "t0k";
  try {
    const title = `it's "quoted" $(touch pwned)`;
    const p = await stalledBoard({ title, command: 'env > "$board/env-$number"; pwd > "$board/pwd-$number"' });
    const env = fs.readFileSync(path.join(p.dir, "env-1"), "utf8").split("\n");
    const [item] = await withBoard(p.dir, (board) => board.needsHuman());
    for (const want of [
      `card_id=${p.cards[0].cardId}`,
      "number=1",
      `title=${title}`,
      "stage=Build",
      `reason=${item.reason}`,
      `board=${p.dir}`,
      "state=needs_human",
      "NOTIFY_TEST_TOKEN=t0k",
    ]) {
      assert.ok(env.includes(want), `${want} in env-1`);
    }
    assert.equal(fs.readFileSync(path.join(p.dir, "pwd-1"), "utf8").trim(), p.dir);
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === "pwned") found.push(path.join(dir, e.name));
        if (e.isDirectory()) walk(path.join(dir, e.name));
      }
    };
    walk(p.dir);
    assert.deepEqual(found, []);
  } finally {
    delete process.env.NOTIFY_TEST_TOKEN;
  }
});

test("S11: the daemon notifies once notify is written into its preset, and not before", async () => {
  const p = await project(STALLING, [{ title: "Stall me", stage: "Build" }]);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const daemon = runTransitCli(["daemon", "--project", p.dir, "--interval", "1"], { cwd: p.dir, stdout, stderr, interactive: false });
  const until = async (what: string, ok: () => boolean) => {
    const by = Date.now() + 20_000;
    while (!ok()) {
      if (Date.now() > by) assert.fail(`timed out waiting for ${what}\nstdout:\n${out}\nstderr:\n${err}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  try {
    await until("the stall", () => /^stalled {4}card 1/m.test(out));
    // A pass after the stall has run without a notify.
    await new Promise((r) => setTimeout(r, 1_500));
    assert.deepEqual(logLines(p.dir), []);
    patchPreset(p.presetFile, (_stages, preset) => void (preset.notify = { command: LOG_COMMAND }));
    await until("the reload", () => /^preset {5}reloaded from /m.test(out));
    await until("the notification", () => logLines(p.dir).length > 0);
  } finally {
    process.emit("SIGINT");
  }
  assert.equal(await daemon, 0, err);
  assert.equal(logLines(p.dir).length, 1);
  assert.match(logLines(p.dir)[0], /^needs_human\|1\|Build\|the apply script of "Build" failed/);
  const lines = out.split("\n");
  const reloaded = lines.findIndex((l) => l.startsWith("preset     reloaded"));
  const notified = lines.findIndex((l) => l.startsWith("notified   card 1  Build  needs_human: "));
  assert.ok(reloaded >= 0 && notified > reloaded, out);
});

// ── The pure parts ───────────────────────────────────────────────────────────

const PRESET_STAGES = [
  { name: "Build", index: 0, work: { kind: "single" } },
  { name: "Done", index: 1, work: { kind: "none" } },
];

function fakePreset(on: ("needs_human" | "waiting" | "done")[]): Preset {
  return { stages: PRESET_STAGES, notify: { command: "true", on } } as unknown as Preset;
}

function fakeCard(over: Partial<Card> = {}): Card {
  return { cardId: "crd_1", number: 1, title: "T", stage: "Done", status: "idle", archivedAt: null, updatedAt: 1, running: false, ...over } as Card;
}

function transition(outcome: Transition["outcome"], at: number): Transition {
  return { transitionId: `trn_${outcome}`, cardId: "crd_1", toStage: "Done", outcome, at } as Transition;
}

function completed(at: number): BoardEvent {
  return { eventId: "evt_done", cardId: "crd_1", kind: "card-completed", at } as BoardEvent;
}

test("done: the later of the last transition and card-completed decides, the event on a tie", () => {
  const states = (transitions: Transition[], events: BoardEvent[], card = fakeCard()) =>
    notifyStates({ preset: fakePreset(["done"]), needsHuman: [], waiting: [], finished: [{ card, transitions, events }], now: 0 }).map((s) => s.key);
  assert.deepEqual(states([transition("advanced", 5)], []), ["done:trn_advanced"]);
  assert.deepEqual(states([transition("routed", 5)], []), ["done:trn_routed"]);
  assert.deepEqual(states([transition("manual", 5)], []), []);
  assert.deepEqual(states([], []), []);
  assert.deepEqual(states([transition("manual", 5)], [completed(5)]), ["done:evt_done"]);
  assert.deepEqual(states([transition("manual", 6)], [completed(5)]), []);
  assert.deepEqual(states([transition("advanced", 5)], [], fakeCard({ archivedAt: 9 })), []);
  assert.deepEqual(states([transition("advanced", 5)], [], fakeCard({ stage: "Build" })), []);
});

test("notifyFailure, notifiedKeys and notifyEnv", () => {
  const r = (over: Partial<NotifyResult>): NotifyResult => ({ ok: false, exitCode: null, signal: null, timedOut: false, firstError: null, ...over });
  assert.equal(NOTIFY_TIMEOUT_SECS, 30);
  assert.equal(notifyFailure(r({ exitCode: 2 }), 30_000), "failed (exit 2)");
  assert.equal(notifyFailure(r({ exitCode: 2, firstError: "no" }), 30_000), "failed (exit 2): no");
  assert.equal(notifyFailure(r({ signal: "SIGKILL" }), 30_000), "failed (signal SIGKILL)");
  assert.equal(notifyFailure(r({ timedOut: true, signal: "SIGTERM" }), 30_000), "failed (timed out after 30s)");
  assert.equal(notifyFailure(r({ timedOut: true, firstError: "x" }), 300), "failed (timed out after 0.3s): x");
  assert.equal(notifyFailure(r({ firstError: "spawn /bin/sh ENOENT" }), 300), "did not start: spawn /bin/sh ENOENT");

  const keys = notifiedKeys([
    { kind: "card-notified", cardId: "crd_1", payload: { key: "needs_human:evt_a" } },
    { kind: "card-notified", cardId: null, payload: { key: "x" } },
    { kind: "card-stalled", cardId: "crd_1", payload: { key: "y" } },
  ] as BoardEvent[]);
  assert.deepEqual([...keys], ["crd_1\nneeds_human:evt_a"]);

  const env = notifyEnv({ PATH: "/bin", title: "old", state: "x" }, { card: fakeCard({ number: 7, title: "New" }), state: "done", key: "k", reason: "a\nb" }, "/p");
  assert.deepEqual(env, { PATH: "/bin", card_id: "crd_1", number: "7", title: "New", stage: "Done", reason: "a\nb", board: "/p", state: "done" });
});
