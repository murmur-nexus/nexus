// `nexus transit attach`'s view: Track A's watch-only App, on a capsule that is no team's
// member (`formationId: null`) and whose Ctrl+C leaves (`exit: "leave"`). Over a real
// loopback door through the real murmur-sdk-ts: the words are the card's, and Ctrl+C
// sends no cancel and no stop. Then watchMember with no host to put back.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";

import { App } from "../src/App.js";
import { TUI } from "../src/tui/tui.js";
import type { Component } from "../src/tui/tui.js";
import type { Terminal } from "../src/tui/terminal.js";
import { attachTarget } from "../src/capsuleRegistry.js";
import type { Formation, FormationMember } from "../src/capsuleRegistry.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { watchMember } from "../src/memberWatch.js";
import type { WatchOutcome } from "../src/watchMode.js";
import { promptFrame, startFakeDoor, statusFrame, textFrame, type FakeDoor } from "./support/fakeDoor.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";
import { KeyTerminal } from "./support/keyTerminal.js";

const T = "mdt_card_watch_token_0123456789ab";
const plain = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

let doors: FakeDoor[] = [];
afterEach(async () => {
  for (const door of doors.splice(0)) await door.close();
});

async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function door(sessionId: string): Promise<FakeDoor> {
  const d = await startFakeDoor({
    sessionId,
    token: T,
    tasks: [{ id: "tsk_card1", state: "TASK_STATE_WORKING", timestamp: new Date(Date.now() - 60_000).toISOString() }],
    watchFrames: [statusFrame("tsk_card1", "TASK_STATE_WORKING"), textFrame("tsk_card1", "Reading the card.")],
    holdWatch: true,
  });
  doors.push(d);
  return d;
}

function tuiWithCommits() {
  const term = new KeyTerminal();
  const tui = new TUI(term as unknown as Terminal);
  const commits: string[] = [];
  const originalCommit = tui.commit.bind(tui);
  tui.commit = (lines: string[]) => {
    commits.push(...lines.map(plain));
    originalCommit(lines);
  };
  tui.start();
  return { term, tui, commits };
}

describe("a card's single capsule, watched", () => {
  test("opens with the card's words, draws [ctrl-c] leave, and Ctrl+C detaches without a stop or a cancel", async (t) => {
    const exits: unknown[] = [];
    t.mock.method(process, "exit", ((code: unknown) => { exits.push(code); }) as never);
    const d = await door("ses_card12");
    const { term, tui, commits } = tuiWithCommits();
    const record = capsuleRecord({ sessionId: "ses_card12", url: d.url.replace(/^http:\/\//, ""), pid: 0x7fffffff, doorToken: T });
    const detaches: WatchOutcome[] = [];
    const app = new App(tui, {
      watch: {
        target: attachTarget(record),
        member: "card 12",
        formationId: null,
        workdir: record.workdir,
        exit: "leave",
        onDetach: (o) => detaches.push(o),
      },
    });
    tui.addChild(app.root);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;

    await until(() => d.requests.some((r) => r.rpcMethod === "murmur.WatchSession"), "the watch");
    await until(() => commits.some((l) => l.startsWith("  Watching card 12 — ")), "the arrival block");
    assert.ok(commits.includes("  Watching card 12 — it is working on 1 task:"), commits.join("\n"));
    assert.ok(!commits.some((l) => l.includes("team")), "no line names a team");

    const frame = () => plain((appAny.sessionScreen?.render(term.width) ?? []).join("\n"));
    assert.match(frame(), /watching card 12 — nothing you type is sent · s to steer · Ctrl\+C to leave; it keeps running/);
    assert.match(frame(), /\[ctrl-c\] leave/);
    assert.doesNotMatch(frame(), /back to the team/);

    await until(() => appAny.memberConversation === "stateless", "the ack");
    term.press("s");
    assert.match(frame(), /Steer card 12\? card 12 starts every message from nothing/);
    term.press("n");

    assert.deepEqual(term.press("ctrl+c"), { consume: true });
    assert.deepEqual(detaches, [{ kind: "detached" }]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const methods = new Set(d.requests.filter((r) => r.httpMethod === "POST").map((r) => r.rpcMethod));
    for (const m of methods) assert.ok(["GetExtendedAgentCard", "ListTasks", "murmur.WatchSession"].includes(m!), `sent ${m}`);
    assert.deepEqual(exits, []);
  });
});

describe("the message a card's run was started with", () => {
  test("S8: the launch's own prompt stands as a user turn above the run's work", async () => {
    const d = await startFakeDoor({
      sessionId: "ses_card12",
      token: T,
      tasks: [],
      watchFrames: [
        promptFrame("tsk_card1", "Implement card 12.", { origin: "user", caller: null }),
        statusFrame("tsk_card1", "TASK_STATE_WORKING"),
        textFrame("tsk_card1", "Reading the card."),
        statusFrame("tsk_card1", "TASK_STATE_COMPLETED"),
      ],
      holdWatch: true,
    });
    doors.push(d);
    const { tui, commits } = tuiWithCommits();
    const record = capsuleRecord({ sessionId: "ses_card12", url: d.url.replace(/^http:\/\//, ""), pid: 0x7fffffff, doorToken: T });
    const app = new App(tui, {
      watch: { target: attachTarget(record), member: "card 12", formationId: null, exit: "leave", onDetach: () => {} },
    });
    tui.addChild(app.root);
    await until(() => commits.some((l) => l.includes("Reading the card.")), "the run's work");

    const rows = commits.join("\n");
    assert.ok(rows.indexOf("› Implement card 12.") >= 0, rows);
    assert.ok(rows.indexOf("› Implement card 12.") < rows.indexOf("Reading the card."), rows);
    assert.doesNotMatch(rows, /── task/);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (app as any).detach({ kind: "detached" });
  });
});

describe("watchMember with no host", () => {
  test("opens the watch on the TUI as it is, and adds nothing back when it ends", async () => {
    const frm = formationId("9");
    const d = await door("ses_worker");
    const { term, tui } = tuiWithCommits();
    const record = capsuleRecord({ sessionId: "ses_worker", url: d.url.replace(/^http:\/\//, ""), formationId: frm, formationMember: "worker", doorToken: T });
    const member: FormationMember = { name: "worker", status: "running", record };
    const formation: Formation = { formationId: frm, members: [member], ended: { members: [], unreadableRoots: 0 } };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const children = () => [...((tui as any).children as Component[])];

    const outcome = watchMember(tui, null, formation, member, { config: DEFAULT_CONFIG, exit: "leave" });
    await until(() => d.requests.some((r) => r.rpcMethod === "murmur.WatchSession"), "the watch");
    const footer = plain(children().flatMap((c) => c.render(term.width)).join("\n"));
    assert.match(footer, /\[ctrl-c\] leave/);
    assert.match(footer, /Ctrl\+C to leave; it keeps running/);

    term.press("ctrl+c");
    assert.deepEqual(await outcome, { kind: "detached", member });
    const left = children().flatMap((c) => c.render(term.width)).join("").trim();
    assert.equal(left, "", "nothing was put back");
  });
});
