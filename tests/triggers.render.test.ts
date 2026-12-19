// S9: the strip above the prompt, and the blocks and lines a trigger commits.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  triggerApprovalWarning,
  triggerChangeLine,
  triggerExpiredBlock,
  triggerFiredBlock,
  triggerListLines,
  triggerShowLines,
  triggerStripLines,
  visibleCommand,
} from "../src/triggers/render.js";
import type { TriggerRecord, TriggerState } from "../src/triggers/record.js";
import { formatResetTime } from "../src/quotaWindows.js";
import { visibleWidth } from "../src/tui/index.js";
import { stripAnsi } from "./support/triggers.js";

const NOW = Date.UTC(2026, 10, 22, 12, 0, 0);

function rec(id: string, over: Partial<TriggerRecord> = {}, state: TriggerState = "waiting"): TriggerRecord {
  return {
    v: 1,
    id,
    label: "wait for /tmp/done",
    origin: "person",
    scope: "project",
    owner: null,
    state,
    source: { kind: "command", command: "test -f /tmp/done", cwd: "/work", everyMs: 5_000 },
    condition: { kind: "exit-zero" },
    action: { kind: "tell-person" },
    lifetime: { forMs: 1_200_000, deadlineAt: NOW + 1_200_000 },
    createdAt: NOW,
    startedAt: NOW,
    endedAt: null,
    checks: 0,
    lastExit: null,
    lastOutput: null,
    lastCheckAt: null,
    fires: 0,
    nextDueAt: null,
    pendingWake: null,
    shownAt: null,
    boardCursor: null,
    history: [],
    ...over,
  };
}

describe("the strip", () => {
  test("no live trigger: no row at all", () => {
    assert.deepEqual(triggerStripLines([], NOW, 80), []);
    assert.deepEqual(triggerStripLines([rec("t1", {}, "fired"), rec("t2", {}, "cancelled")], NOW, 80), []);
  });

  test("one waiting trigger after 3 checks: one row with id, label, interval, end and count", () => {
    const t = rec("t1", { checks: 3, lastExit: 1 });
    const rows = triggerStripLines([t], NOW, 120).map(stripAnsi);
    assert.equal(rows.length, 1);
    assert.equal(rows[0], `  ⧖ t1 wait for /tmp/done · every 5s · ends ${formatResetTime(t.lifetime.deadlineAt, NOW)} · 3 checks · last exit 1`);
    const fresh = stripAnsi(triggerStripLines([rec("t1")], NOW, 120)[0]);
    assert.ok(fresh.endsWith("· 0 checks"), "no last exit before a check finished");
  });

  test("awaiting approval: amber, with the command that approves it", () => {
    const rows = triggerStripLines([rec("t2", { label: "done file", origin: "capsule", startedAt: null }, "awaiting-approval")], NOW, 120);
    assert.equal(stripAnsi(rows[0]), "  ⧖ t2 done file · awaiting approval: /trigger approve t2");
    assert.ok(rows[0].startsWith("\x1b[38;5;214m"));
  });

  test("five live: three rows, then +2 more", () => {
    const five = [1, 2, 3, 4, 5].map((n) => rec(`t${n}`));
    const rows = triggerStripLines(five, NOW, 80).map(stripAnsi);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.slice(0, 3).map((r) => r.split(" ")[3]), ["t1", "t2", "t3"]);
    assert.equal(rows[3], "  +2 more · /trigger list");
  });

  test("every row fits the width, however narrow", () => {
    const many = [rec("t1", { label: "x".repeat(80), checks: 120, lastExit: 127 }), rec("t2", {}, "awaiting-approval"), rec("t3"), rec("t4")];
    for (const width of [10, 20, 40, 80]) {
      for (const row of triggerStripLines(many, NOW, width)) assert.ok(visibleWidth(row) <= width, `${width}: ${JSON.stringify(row)}`);
    }
  });

  test("a label holding control characters stays on one row", () => {
    const rows = triggerStripLines([rec("t1", { label: "a\nb\x1b[31mc" })], NOW, 80);
    assert.equal(rows.length, 1);
    assert.ok(!stripAnsi(rows[0]).includes("\n"));
  });
});

describe("the blocks", () => {
  test("the fire block: bold title, the check and when, and the last output", () => {
    const t = rec("t1", { state: "fired", checks: 3, lastExit: 0, lastOutput: "ready", endedAt: NOW + 14_000 });
    const rows = triggerFiredBlock(t, 80);
    assert.ok(rows[0].startsWith("\x1b[1m"));
    assert.deepEqual(rows.map(stripAnsi), ["  ● trigger fired · t1 wait for /tmp/done", "    check 3 exited 0 · 14s after it started", "    last output: ready"]);
    assert.equal(triggerFiredBlock({ ...t, lastOutput: null }, 80).length, 2);
  });

  test("the timeout notice", () => {
    const t = rec("t1", { state: "expired", checks: 120, lastExit: 1, lastOutput: "missing" });
    assert.deepEqual(triggerExpiredBlock(t, 100).map(stripAnsi), [
      "  ◇ trigger ended at its deadline without firing · t1 wait for /tmp/done",
      "    120 checks · last exit 1 · last output: missing",
    ]);
  });

  test("the change line names both checks", () => {
    const t = rec("t1", { checks: 4, lastExit: 127, lastOutput: "sh: nope: not found" });
    assert.equal(triggerChangeLine(t, 1), "t1 wait for /tmp/done: check 4 exited 127 (check 3 exited 1) · sh: nope: not found");
  });

  test("the approval warning shows the exact command, where it runs, and how to answer", () => {
    const t = rec("t1", { origin: "capsule", source: { kind: "command", command: `test -f "x y"; echo $HOME\n\trm -rf ~\x07`, cwd: "/work", everyMs: 5_000 } }, "awaiting-approval");
    const w = triggerApprovalWarning(t);
    assert.ok(w.detail.includes(`command: test -f "x y"; echo $HOME\\n\\trm -rf ~\\x07`), w.detail);
    assert.ok(w.detail.includes("/work"));
    assert.ok(w.detail.includes("every 5s"));
    assert.ok(w.detail.includes("20m"));
    assert.ok(w.detail.includes("on this host, as you, outside the capsule"));
    assert.ok(w.detail.includes("/trigger approve t1"));
    assert.ok(w.detail.includes("/trigger refuse t1"));
    assert.ok(w.title.includes("t1"));
  });

  test("visibleCommand escapes control characters and nothing else", () => {
    assert.equal(visibleCommand(`a\nb\tc\rd\x1be\x7ff\u0085 "q" 'r' \\n é`), `a\\nb\\tc\\x0dd\\x1be\\x7ff\\x85 "q" 'r' \\n é`);
    assert.equal(visibleCommand("ls ‮txt.exe"), "ls \\u202etxt.exe");
  });
});

describe("c42b9327: clock and wake rows", () => {
  const every = (over: Partial<TriggerRecord> = {}) =>
    rec("t1", {
      label: "every 5m",
      source: { kind: "clock", clock: { kind: "every", everyMs: 300_000 } },
      condition: { kind: "due" },
      action: { kind: "wake", prompt: "say the time", conversation: null },
      lifetime: { forMs: 8 * 3_600_000, deadlineAt: NOW + 8 * 3_600_000 },
      nextDueAt: NOW + 600_000,
      fires: 2,
      ...over,
    });

  test("a waking repeating clock: next, ends, fires and the cost, with no source said twice", () => {
    const t = every();
    const row = stripAnsi(triggerStripLines([t], NOW, 200)[0]);
    assert.equal(row, `  ⧖ t1 every 5m · next ${formatResetTime(NOW + 600_000, NOW)} · ends ${formatResetTime(t.lifetime.deadlineAt, NOW)} · 2 fires · wakes the model each fire`);
    const labelled = stripAnsi(triggerStripLines([every({ label: "deploy" })], NOW, 200)[0]);
    assert.ok(labelled.startsWith("  ⧖ t1 deploy · every 5m · next "), labelled);
  });

  test("cron says its expression; at says its time; a clock that only tells the person drops the wake part", () => {
    const cron = every({ label: "standup", source: { kind: "clock", clock: { kind: "cron", expr: "0 9 * * 1-5", tz: "Europe/Amsterdam" } } });
    const cronRow = stripAnsi(triggerStripLines([cron], NOW, 200)[0]);
    assert.ok(cronRow.startsWith("  ⧖ t1 standup · cron 0 9 * * 1-5 · next "), cronRow);
    assert.ok(cronRow.endsWith("· wakes the model each fire"));
    const at = every({ label: "standup", source: { kind: "clock", clock: { kind: "at", at: NOW + 3_600_000 } }, fires: 0, nextDueAt: NOW + 3_600_000 });
    assert.equal(stripAnsi(triggerStripLines([at], NOW, 200)[0]), `  ⧖ t1 standup · at ${formatResetTime(NOW + 3_600_000, NOW)} · wakes the model`);
    const tell = every({ action: { kind: "tell-person" } });
    assert.ok(!stripAnsi(triggerStripLines([tell], NOW, 200)[0]).includes("wakes"));
  });

  test("a command trigger that wakes adds 'wakes the model once'; a held wake adds 'wake held'", () => {
    const cmd = rec("t1", { action: { kind: "wake", prompt: "go", conversation: null }, checks: 1, lastExit: 1 });
    assert.ok(stripAnsi(triggerStripLines([cmd], NOW, 200)[0]).endsWith("· last exit 1 · wakes the model once"));
    const held = every({ history: [{ at: NOW, event: "fired", detail: null, dueAt: NOW, ranAt: NOW }, { at: NOW, event: "wake-held", detail: null }] });
    assert.ok(stripAnsi(triggerStripLines([held], NOW, 200)[0]).endsWith("· wakes the model each fire · wake held"));
  });

  test("the approval block of a clock-and-wake request: the source, the prompt made visible, the cost", () => {
    const t = every({ origin: "capsule", startedAt: null, nextDueAt: null, fires: 0, action: { kind: "wake", prompt: "summarise the log\nnow", conversation: null } });
    const w = triggerApprovalWarning(t);
    assert.equal(w.title, "trigger t1: something in the work folder asks for a trigger on a clock");
    assert.ok(w.detail.includes("source:  every 5m"), w.detail);
    assert.ok(w.detail.includes("wake:    summarise the log\\nnow"), w.detail);
    assert.ok(w.detail.includes("wakes the capsule each time it fires; each wake is a model turn"), w.detail);
    const cron = every({ origin: "capsule", startedAt: null, source: { kind: "clock", clock: { kind: "cron", expr: "0 9 * * 1-5", tz: "Europe/Amsterdam" } } });
    assert.ok(triggerApprovalWarning(cron).detail.includes("source:  cron 0 9 * * 1-5 (Europe/Amsterdam)"));
    const cmd = rec("t2", { origin: "capsule", startedAt: null, action: { kind: "wake", prompt: "go", conversation: null } });
    assert.ok(triggerApprovalWarning(cmd).detail.includes("wakes the capsule once"));
  });

  test("a tell-person --at with its default label: no dangling separator on the strip or in list", () => {
    const due = NOW + 3_600_000;
    const at = formatResetTime(due, NOW);
    const t = every({ id: "t2", label: `at ${at}`, source: { kind: "clock", clock: { kind: "at", at: due } }, action: { kind: "tell-person" }, fires: 0, nextDueAt: due });
    assert.equal(stripAnsi(triggerStripLines([t], NOW, 200)[0]), `  ⧖ t2 at ${at}`);
    assert.deepEqual(triggerListLines([t], NOW), [`t2  waiting  at ${at}`]);
  });

  test("an ended clock with its default label says its source once in list", () => {
    const ended = every({ id: "t5", action: { kind: "tell-person" }, fires: 3, nextDueAt: null, endedAt: NOW, lifetime: { forMs: 900_000, deadlineAt: NOW } }, );
    ended.state = "expired";
    assert.deepEqual(triggerListLines([ended], NOW), [`t5  expired  every 5m · expired ${formatResetTime(NOW, NOW)} · 3 fires`]);
    const labelled = { ...ended, label: "tick" };
    assert.deepEqual(triggerListLines([labelled], NOW), [`t5  expired  tick · every 5m · expired ${formatResetTime(NOW, NOW)} · 3 fires`]);
  });
});

describe("45684a52: who runs it, nearness, late fires, and where a check runs", () => {
  test("S9: list adds the scope and who runs it", () => {
    const status = new Map<string, import("../src/triggers/record.js").TriggerRunBy>([
      ["t1", { kind: "this-window" }],
      ["t2", { kind: "window", pid: 4123, host: null }],
      ["t3", { kind: "daemon", pid: 5521, host: "vm1" }],
      ["t4", { kind: "paused", scope: "session" }],
    ]);
    const lines = triggerListLines([rec("t1"), rec("t2"), rec("t3"), rec("t4", { scope: "session" })], NOW, { status });
    assert.ok(lines[0].endsWith(" · project · run by this window"), lines[0]);
    assert.ok(lines[1].endsWith(" · project · run by a nexus window (pid 4123)"), lines[1]);
    assert.ok(lines[2].endsWith(" · project · run by the transit daemon (pid 5521) on vm1"), lines[2]);
    assert.ok(lines[3].endsWith(" · session · paused: the window that owns it is gone; the next runner ends it"), lines[3]);
    const ended = triggerListLines([rec("t5", { endedAt: NOW }, "fired")], NOW, { status: new Map() });
    assert.ok(ended[0].endsWith(" · project"), ended[0]);
  });

  test("S10: a row 5 min from a 30 m deadline is amber and says how to renew; the strip says who runs a row", () => {
    const near = rec("t1", { lifetime: { forMs: 1_800_000, deadlineAt: NOW + 300_000 } });
    const row = triggerStripLines([near], NOW, 200, new Map([["t1", { kind: "this-window" } as const]]))[0];
    assert.ok(row.startsWith("\x1b[38;5;214m"), JSON.stringify(row));
    assert.ok(stripAnsi(row).endsWith("· renew: /trigger renew t1"), stripAnsi(row));
    const far = triggerStripLines([rec("t1")], NOW, 200, new Map([["t1", { kind: "daemon", pid: 1, host: null } as const]]))[0];
    assert.ok(far.startsWith("\x1b[2m"));
    assert.ok(stripAnsi(far).endsWith("· run by the daemon"), stripAnsi(far));
    const paused = triggerStripLines([rec("t1")], NOW, 200, new Map([["t1", { kind: "paused", scope: "project" } as const]]))[0];
    assert.ok(stripAnsi(paused).endsWith("· paused"));
    const changed = triggerStripLines([rec("t1")], NOW, 200, new Map([["t1", { kind: "changed" } as const]]))[0];
    assert.ok(stripAnsi(changed).endsWith("· changed outside nexus"));
  });

  test("S17: the help, the shell usage and the approval block say where a check runs", async () => {
    const words = await import("../src/triggers/words.js");
    const where = "environment and credentials of the nexus window or transit daemon that runs it";
    assert.ok(words.HELP_LINES.includes(where), words.HELP_LINES);
    assert.ok(words.CLI_USAGE.includes(where), words.CLI_USAGE);
    assert.ok(words.CLI_USAGE.includes("--scope project|session"));
    assert.ok(words.CLI_USAGE.includes("renew"));
    const detail = triggerApprovalWarning(rec("t1", { origin: "capsule", startedAt: null }, "awaiting-approval")).detail.split("\n");
    assert.ok(detail.includes("It runs on this host, as you, outside the capsule, with the environment of the nexus window or transit daemon that runs it."), detail.join("\n"));
  });

  test("a late fire's show line, and its wake message", async () => {
    const { triggerShowLines } = await import("../src/triggers/render.js");
    const { wakeOf } = await import("../src/triggers/wake.js");
    const due = NOW + 20 * 60_000;
    const fired = rec("t1", {
      source: { kind: "clock", clock: { kind: "every", everyMs: 300_000 } },
      condition: { kind: "due" },
      action: { kind: "wake", prompt: "go", conversation: "ctx_A" },
      fires: 1,
      history: [{ at: due + 190_000, event: "fired", detail: "fire 1", dueAt: due, ranAt: due + 190_000, missed: 4, firstDueAt: NOW + 5 * 60_000 }],
    });
    assert.ok(triggerShowLines(fired, NOW).some((l) => /fired {2}due \d\d:\d\d:\d\d · ran \d\d:\d\d:\d\d \(late by 18m 10s, 4 missed\)/.test(l)));
    assert.ok(wakeOf(fired)!.text.includes(", late by 18m 10s, 4 due times missed: fire 1, every 5m"), wakeOf(fired)!.text);
  });
});

describe("2afa6e32 S11: board sources and the transit-event action, as a person sees them", () => {
  const card = { cardId: "crd_1", number: 4, title: "Fix login" };
  const event3 = { cardId: "crd_3", number: 3, title: "Ship it" };
  const confirmsTest = { kind: "transit-event" as const, project: "/srv/app", name: "pr-merged", card: event3, confirms: { stage: "Test", to: "Done" }, raises: false };
  const board = (over: Partial<TriggerRecord> = {}): TriggerRecord =>
    rec("t3", {
      label: "card 4 reaches Review",
      source: { kind: "board", project: "/srv/app", card, everyMs: 30_000 },
      condition: { kind: "reaches-stage", stage: "Review" },
      lifetime: { forMs: 28_800_000, deadlineAt: NOW + 28_800_000 },
      checks: 5,
      lastOutput: "card 4 is in Work",
      ...over,
    });

  test("the strip and list: every, ends, checks and the last reading; an action adds → <name> or records … on card <n>", () => {
    const r = board({ action: confirmsTest });
    const ends = formatResetTime(NOW + 28_800_000, NOW);
    const [row] = triggerStripLines([r], NOW, 200).map(stripAnsi);
    assert.equal(row, `  ⧖ t3 card 4 reaches Review · every 30s · ends ${ends} · 5 checks · card 4 is in Work · → pr-merged`);
    const [line] = triggerListLines([r], NOW);
    assert.equal(line, `t3  waiting  card 4 reaches Review · every 30s · ends ${ends} · 5 checks · card 4 is in Work · records "pr-merged" on card 3`);
  });

  test("the fire block of a board source: the card that reached the stage, or the event that was recorded", () => {
    const fired = board({
      state: "fired",
      endedAt: NOW + 150_000,
      fires: 1,
      history: [{ at: NOW + 150_000, event: "fired", detail: "card 4 · Fix login reached Review (check 5)", dueAt: NOW + 150_000, ranAt: NOW + 150_000 }],
    });
    const rows = triggerFiredBlock(fired, 100).map(stripAnsi);
    assert.equal(rows[0], "  ● trigger fired · t3 card 4 reaches Review");
    assert.equal(rows[1].trim(), "card 4 · Fix login reached Review (check 5)");
    assert.match(rows[2].trim(), /^due \d\d:\d\d:\d\d · ran \d\d:\d\d:\d\d$/);
    const seen = board({
      label: `"pr-merged" on any card`,
      source: { kind: "board", project: "/srv/app", card: null, everyMs: 30_000 },
      condition: { kind: "event-recorded", name: "pr-merged" },
      state: "fired",
      history: [{ at: NOW, event: "fired", detail: `"pr-merged" was recorded on card 3 (evt_9) by ann via nexus transit event`, dueAt: NOW, ranAt: NOW }],
    });
    assert.equal(stripAnsi(triggerFiredBlock(seen, 120)[1]).trim(), `"pr-merged" was recorded on card 3 (evt_9) by ann via nexus transit event`);
  });

  test("the fire block of a transit-event action: the event command's lines verbatim; from history, its first line; a failure in warning colour with the by-hand command", () => {
    const fired = rec("t3", {
      label: "pr merged",
      action: confirmsTest,
      state: "fired",
      checks: 4,
      lastExit: 0,
      endedAt: NOW,
      history: [
        { at: NOW, event: "fired", detail: "check 4 exited 0", dueAt: NOW, ranAt: NOW },
        { at: NOW, event: "event-recorded", detail: "evt_7 on card 3" },
      ],
    });
    const lines = ['recorded "pr-merged" on card 3 (evt_7)', "card 3 was waiting for it in Test; the next tick confirms it and moves it on to Done"];
    const live = triggerFiredBlock(fired, 200, undefined, { ok: true, eventId: "evt_7", lines }).map((l) => stripAnsi(l).trim());
    assert.deepEqual(live.slice(-2), lines);
    assert.equal(stripAnsi(triggerFiredBlock(fired, 200).at(-1)!).trim(), 'recorded "pr-merged" on card 3 (evt_7)');
    const failed = { ...fired, history: [fired.history[0], { at: NOW, event: "event-not-recorded" as const, detail: "no board in /srv/app" }] };
    const raw = triggerFiredBlock(failed, 200);
    assert.deepEqual(raw.slice(-2).map((l) => stripAnsi(l).trim()), ["nothing was recorded: no board in /srv/app", "record it by hand: nexus transit event pr-merged --card 3 --project /srv/app"]);
    assert.ok(raw.slice(-2).every((l) => l.includes("\x1b[38;5;214m")), "warning colour");
    const quoted = { ...failed, action: { ...confirmsTest, project: "/srv/my app" } };
    assert.equal(stripAnsi(triggerFiredBlock(quoted, 200).at(-1)!).trim(), "record it by hand: nexus transit event pr-merged --card 3 --project '/srv/my app'");
  });

  test("the approval block: the title, the board source, the event line with its by-hand command, and each effect form", () => {
    const request = board({ state: "awaiting-approval", origin: "capsule", startedAt: null, action: confirmsTest, checks: 0, lastOutput: null });
    const { title, detail } = triggerApprovalWarning(request);
    assert.equal(title, "trigger t3: something in the work folder asks to record an event on a Transit board");
    const lines = detail.split("\n");
    assert.equal(lines[0], "source:  card 4 reaches Review on the board at /srv/app · checks every 30s");
    assert.equal(lines[1], `event:   records "pr-merged" on card 3 · Ship it, as you: nexus transit event pr-merged --card 3 --project /srv/app`);
    assert.equal(lines[2], "That can confirm card 3's wait in Test and move it on to Done.");
    assert.ok(lines.includes("approve: /trigger approve t3"), detail);
    const raises = triggerApprovalWarning({ ...request, action: { ...confirmsTest, name: "deploy-failed", confirms: null, raises: true } }).detail.split("\n")[2];
    assert.equal(raises, `That raises a person on card 3: the preset lists "deploy-failed" under domain_events.needs_human.`);
    const nothing = triggerApprovalWarning({ ...request, action: { ...confirmsTest, name: "zzz", confirms: null, raises: false } }).detail.split("\n")[2];
    assert.equal(nothing, `Nothing in the board's preset names "zzz": it confirms no wait and raises no one.`);
    const command = rec("t5", { state: "awaiting-approval", origin: "capsule", startedAt: null, action: confirmsTest });
    const c = triggerApprovalWarning(command);
    assert.equal(c.title, "trigger t5: something in the work folder asks to record an event on a Transit board");
    assert.ok(c.detail.startsWith("command: test -f /tmp/done\n"), c.detail);
    assert.ok(c.detail.includes("event:   records \"pr-merged\" on card 3"), c.detail);
    const watch = board({ state: "awaiting-approval", origin: "capsule", startedAt: null });
    assert.equal(triggerApprovalWarning(watch).title, "trigger t3: something in the work folder asks to watch a Transit board");
  });

  test("show: the board, what it waits for, the action, the last reading, and the event history lines", () => {
    const r = board({
      action: confirmsTest,
      history: [
        { at: NOW, event: "added", detail: null },
        { at: NOW + 60_000, event: "event-recorded", detail: "evt_7 on card 3" },
        { at: NOW + 60_000, event: "event-not-recorded", detail: "no board in /srv/app" },
      ],
    });
    const lines = triggerShowLines(r, NOW);
    assert.ok(lines.includes("source:      board /srv/app · card 4 · every 30s"), lines.join("\n"));
    assert.ok(lines.includes("waits for:   card 4 to reach Review"), lines.join("\n"));
    assert.ok(lines.includes(`action:      records "pr-merged" on card 3 · can confirm Test → Done`), lines.join("\n"));
    assert.ok(lines.includes("last reading: card 4 is in Work"), lines.join("\n"));
    assert.ok(lines.some((l) => /^  \d\d:\d\d \+1m  event-recorded  evt_7 on card 3$/.test(l)), lines.join("\n"));
    assert.ok(lines.some((l) => /^  \d\d:\d\d \+1m  event-not-recorded  no board in \/srv\/app$/.test(l)), lines.join("\n"));
  });

  test("the add answer's effect lines, and the daemon's lines", async () => {
    const { effectLines } = await import("../src/triggers/console.js");
    const words = await import("../src/triggers/words.js");
    const resolved = (event: { confirms: { stage: string; to: string | null } | null; raises: boolean; name?: string }) => ({
      project: "/srv/app",
      presetFile: "/srv/app/.nexus/transit/preset.yaml",
      card: null,
      event: { name: event.name ?? "pr-merged", card: event3, confirms: event.confirms, raises: event.raises, named: event.confirms !== null || event.raises },
    });
    assert.deepEqual(effectLines(resolved({ confirms: { stage: "Test", to: "Done" }, raises: false })), ["it can confirm card 3's wait in Test and move it on to Done"]);
    assert.deepEqual(effectLines(resolved({ confirms: { stage: "Ship", to: null }, raises: false })), ["it can confirm card 3's wait in Ship and complete it there"]);
    assert.deepEqual(effectLines(resolved({ confirms: null, raises: true, name: "deploy-failed" })), [`the preset lists "deploy-failed" under domain_events.needs_human: it raises a person on card 3`]);
    assert.deepEqual(effectLines(resolved({ confirms: null, raises: false, name: "zzz" })), [
      `nothing in the preset /srv/app/.nexus/transit/preset.yaml names "zzz": no stage's confirmed_by and no domain_events.needs_human entry`,
    ]);
    assert.equal(words.daemonRecorded("t3", "pr merged", 'recorded "pr-merged" on card 3 (evt_7)'), 'trigger t3 · pr merged: recorded "pr-merged" on card 3 (evt_7)');
    assert.equal(words.daemonNotRecorded("t3", "pr merged", "no board in /srv/app"), "trigger t3 · pr merged: nothing was recorded: no board in /srv/app");
    assert.equal(words.eventActor("ann", "t3"), "ann via nexus trigger t3");
    assert.equal(words.eventActor(null, "t3"), "nexus trigger t3");
    assert.equal(words.eventNote("t3", "pr merged", "check 4 of `gh pr view` exited 0"), "trigger t3 · pr merged: check 4 of `gh pr view` exited 0");
  });
});
