// Moving a watch with Tab, and a watched member that ends, over a real loopback door
// through the real murmur-sdk-ts. Tab switches only from `watching`; a member that shut
// down, or whose watch ended with its process gone, hands the window back as `ended`.
// This file must never import the stream harness, which mocks the SDK away.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { App } from "../src/App.js";
import { TUI } from "../src/tui/tui.js";
import type { Terminal } from "../src/tui/terminal.js";
import { attachTarget, freshProcessState, processStartToken } from "../src/capsuleRegistry.js";
import type { CapsuleRecord, FormationMember } from "../src/capsuleRegistry.js";
import type { WatchOutcome } from "../src/watchMode.js";
import { startFakeDoor, statusFrame, type FakeDoor } from "./support/fakeDoor.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";
import { KeyTerminal } from "./support/keyTerminal.js";

const T = "mdt_switch_token_0123456789abcdef";
const FRM = formationId("7");
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const TAB_OFFER = "Tab for the next member";

let doors: FakeDoor[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let apps: any[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) app.detach({ kind: "detached" });
  for (const door of doors.splice(0)) await door.close();
});

async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// Tab reads each candidate's process before it switches, so a member it may switch to is
// this test process, which is alive; one it must pass over has a pid never allocated.
const LIVE = { pid: process.pid, processStart: processStartToken(process.pid)! };
const NEVER_PID = 0x7fffffff;

function member(name: string, live: boolean): FormationMember {
  return {
    name,
    status: "running",
    record: capsuleRecord({
      sessionId: `ses_${name}`,
      formationId: FRM,
      formationMember: name,
      ...(live ? LIVE : { pid: NEVER_PID, processStart: "irrelevant" }),
    }),
  };
}

const worker = member("worker", true);

async function watchedLead(
  opts: {
    nextMember?: (after?: FormationMember) => FormationMember | undefined;
    record?: Partial<CapsuleRecord> & { url?: string };
    skipped?: readonly string[];
  } = {},
) {
  const door = await startFakeDoor({
    sessionId: "ses_lead",
    token: T,
    capsuleName: "demo-lead",
    tasks: [{ id: "tsk_1", state: "TASK_STATE_WORKING" }],
    watchFrames: [statusFrame("tsk_1", "TASK_STATE_WORKING")],
    holdWatch: true,
  });
  doors.push(door);

  const term = new KeyTerminal();
  term.width = 160;
  const tui = new TUI(term as unknown as Terminal);
  const commits: string[] = [];
  const originalCommit = tui.commit.bind(tui);
  tui.commit = (lines: string[]) => {
    commits.push(...lines.map(plain));
    originalCommit(lines);
  };
  tui.start();

  const detaches: WatchOutcome[] = [];
  const record = capsuleRecord({
    sessionId: "ses_lead",
    url: door.url.replace(/^http:\/\//, ""),
    pid: 0x7fffffff,
    formationId: FRM,
    formationMember: "lead",
    doorToken: T,
    ...opts.record,
  });
  const app = new App(tui, {
    watch: {
      target: attachTarget(record),
      member: "lead",
      formationId: FRM,
      onDetach: (o) => detaches.push(o),
      ...(opts.nextMember ? { nextMember: opts.nextMember } : {}),
      ...(opts.skipped ? { skipped: opts.skipped } : {}),
    },
  });
  tui.addChild(app.root);
  apps.push(app);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const appAny = app as any;

  await until(() => door.requests.some((r) => r.rpcMethod === "murmur.WatchSession"), "the watch");
  await until(() => appAny.taskState.status === "working", "the watched task");
  const frame = () => plain((appAny.sessionScreen?.render(term.width) ?? []).join("\n"));
  const ownerCalls = () =>
    door.requests.filter((r) => r.rpcMethod === "SendMessage" || r.rpcMethod === "CancelTask" || r.rpcMethod === "murmur.StopSession");
  return { door, term, tui, app: appAny, commits, detaches, frame, ownerCalls };
}

describe("S7: Tab moves the watch to the next member, and only from watching", () => {
  test("the line and footer offer Tab; Tab detaches once with the very member nextMember gave", async () => {
    const asked: true[] = [];
    const w = await watchedLead({ nextMember: () => { asked.push(true); return worker; } });
    assert.ok(w.frame().includes(`  watching lead — nothing you type is sent · s to steer · ${TAB_OFFER} · Ctrl+C to go back to the team`), w.frame());
    assert.ok(w.frame().includes("[tab] next member"), w.frame());
    assert.ok(w.frame().includes("[ctrl-c] back to the team"));

    w.term.press("tab");
    assert.equal(w.detaches.length, 1);
    const outcome = w.detaches[0] as { kind: "switch"; to: FormationMember; skipped: readonly string[] };
    assert.equal(outcome.kind, "switch");
    assert.equal(outcome.to, worker, "the very object nextMember returned");
    assert.deepEqual(outcome.skipped, []);
    assert.equal(asked.length, 1);
    assert.equal(w.term.press("ctrl+c"), undefined, "the App's bindings are gone");
    assert.equal(w.tui.historyLength, 0);
    assert.deepEqual(w.ownerCalls(), []);
  });

  test("Tab while asking whether to steer declines and stays; Tab while steering keeps the typed text", async () => {
    const w = await watchedLead({ nextMember: () => worker });
    w.term.press("s");
    assert.match(w.frame(), /Steer lead\?/);
    w.term.press("tab");
    assert.equal(w.app.watchPhase, "watching");
    assert.deepEqual(w.detaches, []);
    assert.ok(w.frame().includes(TAB_OFFER), w.frame());

    w.term.press("s");
    w.term.press("y");
    w.term.type("ab");
    w.term.press("tab");
    assert.equal(w.app.watchPhase, "steering");
    assert.deepEqual(w.detaches, []);
    assert.equal(w.app.inputValue, "ab");
    assert.ok(!w.frame().includes("[tab] next member"), w.frame());
    assert.ok(!w.frame().includes(TAB_OFFER));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(w.ownerCalls(), []);
  });

  test("with no other member running, Tab says so and the view stays", async () => {
    const w = await watchedLead({ nextMember: () => undefined });
    w.term.press("tab");
    assert.ok(w.commits.includes(`  No other member of team ${FRM} is running, so there is no one to switch to.`), w.commits.join("\n"));
    assert.deepEqual(w.detaches, []);
    assert.ok(w.frame().includes(TAB_OFFER));
    assert.deepEqual(w.ownerCalls(), []);
  });

  test("without nextMember, 1c3711cc's watching line and footer, and Tab does nothing", async () => {
    const w = await watchedLead();
    assert.ok(w.frame().includes("  watching lead — nothing you type is sent · s to steer · Ctrl+C to go back to the team"), w.frame());
    assert.ok(!w.frame().includes("[tab]"));
    w.term.press("tab");
    assert.deepEqual(w.detaches, []);
  });
});

describe("Tab passes over a member whose process has ended", () => {
  // The order the team view would give, wrapping: lead (watched) → worker → reviewer → lead.
  function walk(...order: FormationMember[]): (after?: FormationMember) => FormationMember | undefined {
    return (after) => {
      if (after === undefined) return order[0];
      const i = order.indexOf(after);
      return order[(i + 1) % order.length];
    };
  }
  const goneReason = (m: FormationMember) => {
    const proc = freshProcessState(m.record);
    assert.equal(proc.kind, "gone");
    return (proc as { reason: string }).reason;
  };
  const noOne = `  No other member of team ${FRM} is running, so there is no one to switch to.`;

  test("a gone worker, then a live reviewer: one line naming worker, and one switch to reviewer", async () => {
    const goneWorker = member("worker", false);
    const reviewer = member("reviewer", true);
    const w = await watchedLead({ nextMember: walk(goneWorker, reviewer) });
    w.term.press("tab");
    assert.ok(!w.commits.some((l) => l.includes("so Tab skipped it")), "the window being left says nothing of it");
    assert.equal(w.detaches.length, 1);
    const outcome = w.detaches[0] as { kind: "switch"; to: FormationMember; skipped: readonly string[] };
    assert.deepEqual(outcome, {
      kind: "switch",
      to: reviewer,
      skipped: [`worker has ended (${goneReason(goneWorker)}), so Tab skipped it.`],
    });
    assert.equal(outcome.to, reviewer, "the very object the walk gave");
    assert.ok(!w.commits.includes(noOne));
  });

  test("a window opened with skipped lines commits them before its arrival block", async () => {
    const line = "x has ended (r), so Tab skipped it.";
    const w = await watchedLead({ skipped: [line] });
    await until(() => w.commits.some((l) => l.startsWith("  Watching lead of team")), "the arrival block");
    const skip = w.commits.indexOf(`  ${line}`);
    const arrival = w.commits.findIndex((l) => l.startsWith("  Watching lead of team"));
    assert.ok(skip !== -1 && skip < arrival, w.commits.join("\n"));
    assert.equal(w.commits.filter((l) => l.includes("so Tab skipped it")).length, 1);
  });

  test("every other member gone: a line for each, then the no-one line, and the view stays", async () => {
    const goneWorker = member("worker", false);
    const goneReviewer = member("reviewer", false);
    const w = await watchedLead({ nextMember: walk(goneWorker, goneReviewer) });
    w.term.press("tab");
    const lines = w.commits.filter((l) => l.includes("so Tab skipped it") || l === noOne);
    assert.deepEqual(lines, [
      `  worker has ended (${goneReason(goneWorker)}), so Tab skipped it.`,
      `  reviewer has ended (${goneReason(goneReviewer)}), so Tab skipped it.`,
      noOne,
    ]);
    assert.deepEqual(w.detaches, []);
    assert.ok(w.frame().includes(TAB_OFFER));
  });

  test("a walk that comes back to the watched member ends there", async () => {
    const goneWorker = member("worker", false);
    const lead = member("lead", true);
    let asked = 0;
    const order = walk(goneWorker, lead);
    const w = await watchedLead({
      nextMember: (after) => {
        asked++;
        return order(after);
      },
    });
    w.term.press("tab");
    assert.equal(asked, 2, "worker, then lead, and no further");
    const lines = w.commits.filter((l) => l.includes("so Tab skipped it") || l === noOne);
    assert.deepEqual(lines, [`  worker has ended (${goneReason(goneWorker)}), so Tab skipped it.`, noOne]);
    assert.deepEqual(w.detaches, []);
  });
});

describe("S8: a member that ends while watched returns to the list", () => {
  test("capsule-closed: ended, it shut down, once", async (t) => {
    const exits: unknown[] = [];
    t.mock.method(process, "exit", ((code: unknown) => { exits.push(code); }) as never);
    const w = await watchedLead({ nextMember: () => worker });
    w.door.endWatch({ closed: true });
    await until(() => w.detaches.length > 0, "the detach");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(w.detaches, [{ kind: "ended", reason: "it shut down" }]);
    assert.deepEqual(exits, []);
  });

  test("the watch ends and the process is gone: ended, with the process check's reason", async (t) => {
    const exits: unknown[] = [];
    t.mock.method(process, "exit", ((code: unknown) => { exits.push(code); }) as never);
    const w = await watchedLead();
    w.door.endWatch();
    await until(() => w.detaches.length > 0, "the detach");
    assert.equal(w.detaches.length, 1);
    const outcome = w.detaches[0] as { kind: string; reason: string };
    assert.equal(outcome.kind, "ended");
    assert.match(outcome.reason, /no process holds pid 2147483647/);
    assert.deepEqual(exits, []);
  });

  test("the watch ends and the process lives: 1c3711cc's line, and the view stays", async (t) => {
    const exits: unknown[] = [];
    t.mock.method(process, "exit", ((code: unknown) => { exits.push(code); }) as never);
    const w = await watchedLead({ record: { pid: process.pid, processStart: processStartToken(process.pid)! } });
    w.door.endWatch();
    await until(() => w.commits.some((l) => l.includes("The watch on lead ended")), "the closed notice");
    assert.ok(w.commits.includes("  The watch on lead ended: its door closed the watch."), w.commits.join("\n"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(w.detaches, []);
    assert.ok(w.commits.some((l) => l.includes("Ctrl+C to go back to the team.")));
    assert.ok(w.app.sessionScreen !== null, "the view stays");
    assert.deepEqual(exits, []);
  });

  test("capsule-closed while steering: ended all the same", async (t) => {
    const exits: unknown[] = [];
    t.mock.method(process, "exit", ((code: unknown) => { exits.push(code); }) as never);
    const w = await watchedLead({ nextMember: () => worker });
    w.term.press("s");
    w.term.press("y");
    w.term.type("half a mess");
    assert.equal(w.app.watchPhase, "steering");
    w.door.endWatch({ closed: true });
    await until(() => w.detaches.length > 0, "the detach");
    assert.deepEqual(w.detaches, [{ kind: "ended", reason: "it shut down" }]);
    assert.deepEqual(w.ownerCalls(), []);
    assert.deepEqual(exits, []);
  });
});
