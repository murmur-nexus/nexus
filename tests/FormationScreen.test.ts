import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import type { KeyEvent } from "../src/tui/keys.js";
import { FormationScreen } from "../src/screens/FormationScreen.js";
import type { FormationScreenOptions } from "../src/screens/FormationScreen.js";
import { ENDED_REASON, NOT_ANSWERING_REASON } from "../src/capsuleRegistry.js";
import type { CapsuleRecord, Formation, FormationMember } from "../src/capsuleRegistry.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";
import type { MemberState, MemberStateSource } from "../src/memberStates.js";
import type { FormationStopReport } from "../src/formationStop.js";
import type { WatchOutcome, WatchStart } from "../src/watchMode.js";
import { stripAnsi, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../src/tui/index.js";
import { memberDetailLines } from "../src/formationView.js";

class StubTerminal {
  width = 80;
  height = 24;
  writes: string[] = [];
  write(data: string): void { this.writes.push(data); }
  start(_onResize: () => void): void {}
  stop(): void {}
  addInputHandler(_handler?: InputHandler): void {}
}

function key(k: string, ctrl = false): KeyEvent {
  return { raw: k, key: k, ctrl, shift: false, alt: false };
}

const NOW = new Date("2026-10-22T12:00:00Z");
const FRM = formationId("c");
const plain = (lines: string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));

function member(formationId: string, name: string | undefined, record: Partial<CapsuleRecord>, status: FormationMember["status"] = "running"): FormationMember {
  const r = capsuleRecord({ formationId, ...(name === undefined ? {} : { formationMember: name }), ...record });
  return status === "running" ? { name, status, record: r } : { name, status, reason: NOT_ANSWERING_REASON, record: r };
}

// Members in readMachineCapsules's order: named by name, then unnamed.
const team: Formation = {
  formationId: FRM,
  members: [
    member(FRM, "coder", { sessionId: "ses_coder", capsuleName: "demo-coder", url: "localhost:41003" }, "not-answering"),
    member(FRM, "lead", { sessionId: "ses_lead", capsuleName: "demo-lead", url: "localhost:41001" }),
    member(FRM, undefined, { sessionId: "ses_help", capsuleName: "demo-helper", url: "localhost:41004" }),
  ],
  ended: { members: [{ name: "reviewer", sessionId: "ses_rev", reason: ENDED_REASON.gone_without_ending }], unreadableRoots: 0 },
};

function setup(formation: Formation, opts: Partial<FormationScreenOptions> = {}, height = 24) {
  const term = new StubTerminal();
  term.height = height;
  const tui = new TUI(term as unknown as Terminal);
  let listeners = 0;
  const originalAdd = tui.addInputListener.bind(tui);
  tui.addInputListener = (h: InputHandler) => { listeners++; originalAdd(h); };
  let renders = 0;
  const originalRender = tui.requestRender.bind(tui);
  tui.requestRender = (...args: Parameters<TUI["requestRender"]>) => { renders++; originalRender(...args); };

  const backs: true[] = [];
  const quits: true[] = [];
  const screen = new FormationScreen(tui, {
    formation,
    backLabel: "go back",
    now: NOW,
    onBack: () => { backs.push(true); },
    onQuit: () => { quits.push(true); },
    ...opts,
  });
  return {
    screen,
    press: (k: string, ctrl = false) => screen.handleKey(key(k, ctrl)),
    backs,
    quits,
    listeners: () => listeners,
    renders: () => renders,
  };
}

describe("S5: FormationScreen", () => {
  test("registers no input listener of its own", () => {
    const { listeners } = setup(team);
    assert.equal(listeners(), 0);
  });

  test("the header names the members and the full id, with the half-gone summary in yellow", () => {
    const { screen } = setup(team);
    const raw = screen.render(80);
    assert.equal(plain(raw)[1], "Team coder, lead, +1 unnamed");
    assert.equal(raw[2], `\x1b[2mteam ${FRM} · \x1b[0m\x1b[33m2 running · 1 not answering · 1 ended\x1b[0m`);
  });

  test("a team whose listed members all run has its summary drawn with no colour, never green", () => {
    const allRunning: Formation = { formationId: FRM, members: [team.members[1]], ended: { members: [], unreadableRoots: 0 } };
    assert.equal(setup(allRunning).screen.render(80)[2], `\x1b[2mteam ${FRM} · \x1b[0m1 running\x1b[0m`);
  });

  test("rows: members in order with what they run and their state, then the ended member, dimmed", () => {
    const { screen } = setup(team);
    const raw = screen.render(80);
    const lines = plain(raw);
    const at = (s: string) => lines.findIndex((l) => l.includes(s));
    assert.ok(at("coder ") < at("lead ") && at("lead ") < at("unnamed member") && at("unnamed member") < at("reviewer"), lines.join("\n"));
    assert.equal(lines[at("coder ")], "› coder           runs demo-coder@0.1.0   ● not answering");
    assert.equal(lines[at("lead ")], "  lead            runs demo-lead@0.1.0    ● running");
    assert.equal(lines[at("unnamed member")], "  unnamed member  runs demo-helper@0.1.0  ● running");
    assert.equal(lines[at("reviewer")], "  reviewer        ended");
    assert.ok(raw[at("coder ")].includes("\x1b[33m● not answering"));
    assert.ok(raw[at("lead ")].includes("\x1b[32m● running"));
    assert.ok(raw[at("reviewer")].startsWith("\x1b[2m"));
    const note = "Ended members are the ones mur found; a member that left no record or trace where mur looks is not shown.";
    const noteRows = rowsOf(raw, note);
    assert.equal(lines[raw.indexOf(noteRows[0]) - 1], "", "the note follows a blank under the rows");
    for (const row of noteRows) assert.ok(row.startsWith("\x1b[2m"), "dim");
  });

  test("the note says when mur could not read where it looks for ended members", () => {
    const unread: Formation = { ...team, ended: { members: team.ended!.members, unreadableRoots: 2 } };
    const lines = setup(unread).screen.render(80);
    assert.ok(whole(lines, 80).includes("mur could not read 2 places it looks for members that have ended, so some may not be shown."), whole(lines, 80));
  });

  test("from a mur that does not report ended members: ended unknown in the header, no ended row, and the note says so", () => {
    const unknown: Formation = { ...team, ended: undefined };
    const raw = setup(unknown).screen.render(80);
    const lines = plain(raw);
    assert.equal(raw[2], `\x1b[2mteam ${FRM} · \x1b[0m\x1b[33m2 running · 1 not answering · ended unknown\x1b[0m`);
    assert.ok(!lines.some((l) => l.includes("reviewer")), lines.join("\n"));
    assert.ok(lines.includes("This mur does not report members that have ended, so none is shown."), lines.join("\n"));
  });

  test("coder's details say it is not answering and why", () => {
    const { screen, press } = setup(team);
    assert.deepEqual(press("enter"), { consume: true });
    const lines = plain(screen.render(80));
    assert.equal(lines[1], "coder");
    assert.ok(lines.includes(`Status   not answering: ${NOT_ANSWERING_REASON}`), lines.join("\n"));
    assert.ok(lines.includes("Address  localhost:41003"));
    assert.equal(lines.at(-1), "Esc to go back to the team.");
  });

  test("reviewer's details say it ended", () => {
    const { screen, press } = setup(team);
    for (let i = 0; i < 3; i++) press("down");
    press("enter");
    const lines = plain(screen.render(80));
    assert.equal(lines[1], "reviewer");
    assert.ok(lines.includes(`Status   ended: ${ENDED_REASON.gone_without_ending}`), lines.join("\n"));
    assert.ok(lines.includes("Session  ses_rev"), lines.join("\n"));
    assert.ok(lines.includes(`Team     ${FRM}`), lines.join("\n"));
    assert.ok(!lines.some((l) => l.startsWith("Address")));
  });

  test("moving past either end stays on the list, and j/k and the wheel move too", () => {
    const { screen, press } = setup(team);
    press("up");
    press("j");
    press("wheeldown");
    press("k");
    press("wheelup");
    press("down");
    for (let i = 0; i < 10; i++) press("down");
    assert.ok(plain(screen.render(80)).some((l) => l.startsWith("› reviewer")));
  });

  test("Esc from details returns to the list; Esc on the list calls onBack", () => {
    const { screen, press, backs } = setup(team);
    press("enter");
    press("escape");
    assert.equal(backs.length, 0);
    assert.ok(plain(screen.render(80))[1].startsWith("Team "));
    press("escape");
    assert.equal(backs.length, 1);
  });

  test("q and Ctrl+C call onQuit from either view, and every handled key renders", () => {
    const { press, quits, renders } = setup(team);
    assert.deepEqual(press("q"), { consume: true });
    press("enter");
    assert.deepEqual(press("c", true), { consume: true });
    assert.equal(quits.length, 2);
    assert.equal(renders(), 3);
  });

  test("the footer follows backLabel", () => {
    assert.equal(plain(setup(team).screen.render(80)).at(-1), "Up/down to choose · Enter for details · Esc to go back.");
    assert.equal(
      plain(setup(team, { backLabel: "quit" }).screen.render(80)).at(-1),
      "Up/down to choose · Enter for details · Esc to quit.",
    );
  });

  test("two members on the same capsule are told apart by name", () => {
    const other = formationId("d");
    const twins: Formation = {
      formationId: other,
      members: [
        member(other, "w1", { sessionId: "ses_w1", capsuleName: "demo-worker" }),
        member(other, "w2", { sessionId: "ses_w2", capsuleName: "demo-worker" }),
      ],
      ended: { members: [], unreadableRoots: 0 },
    };
    const { screen, press } = setup(twins);
    const lines = plain(screen.render(80));
    assert.ok(lines.includes("› w1  runs demo-worker@0.1.0  ● running"), lines.join("\n"));
    assert.ok(lines.includes("  w2  runs demo-worker@0.1.0  ● running"));
    press("down");
    press("enter");
    const details = plain(screen.render(80));
    assert.equal(details[1], "w2");
    assert.ok(details.includes("Session  ses_w2"));
  });

  test("a team without a lead: no (lead) and no Role line in any view", () => {
    const { screen, press } = setup(team);
    const seen = [...screen.render(80)];
    for (let i = 0; i < 4; i++) {
      press("enter");
      seen.push(...screen.render(80));
      press("escape");
      press("down");
    }
    for (const line of plain(seen)) {
      assert.ok(!line.includes("(lead)"), line);
      assert.ok(!line.startsWith("Role"), line);
      assert.doesNotMatch(line, /entry member/i, line);
    }
  });

  test("the lead is marked on its row and in the title, and only its details have a Role line", () => {
    const led: Formation = {
      ...team,
      members: [team.members[0], member(FRM, "lead", { ...team.members[1].record, formationEntry: true }), team.members[2]],
      entryMember: "lead",
    };
    const { screen, press } = setup(led);
    const lines = plain(screen.render(80));
    assert.equal(lines[1], "Team lead (lead), coder, +1 unnamed");
    const row = lines.find((l) => l.includes("runs demo-lead@0.1.0"));
    assert.equal(row, "  lead (lead)     runs demo-lead@0.1.0    ● running");
    assert.ok(lines.includes("› coder           runs demo-coder@0.1.0   ● not answering"), lines.join("\n"));
    assert.ok(lines.includes("  reviewer        ended"), lines.join("\n"));

    const roles: string[][] = [];
    for (let i = 0; i < 4; i++) {
      press("enter");
      const details = plain(screen.render(80));
      roles.push([details[1], ...details.filter((l) => l.startsWith("Role"))]);
      press("escape");
      press("down");
    }
    assert.deepEqual(roles, [
      ["coder"],
      ["lead", "Role     lead: the team's task goes to it"],
      ["unnamed member"],
      ["reviewer"],
    ]);
  });

  test("a list taller than the terminal windows to keep the selection on screen", () => {
    const many: Formation = {
      formationId: FRM,
      members: Array.from({ length: 30 }, (_, i) => member(FRM, `m${String(i).padStart(2, "0")}`, { sessionId: `ses_${i}` })),
      ended: { members: [], unreadableRoots: 0 },
    };
    const { screen, press } = setup(many, {}, 16);
    const first = plain(screen.render(80));
    assert.ok(first.length <= 16, `rendered ${first.length} rows into a 16-row terminal`);
    assert.ok(first.some((l) => /↓ \d+ below/.test(l)));
    for (let i = 0; i < 20; i++) press("down");
    const scrolled = plain(screen.render(80));
    assert.ok(scrolled.length <= 16);
    assert.ok(scrolled.some((l) => l.startsWith("› m20")), scrolled.join("\n"));
    assert.ok(scrolled.some((l) => /↑ \d+ above/.test(l)));
  });
});

describe("S8: w watches a running member", () => {
  const WFRM = formationId("d");
  const lead = member(WFRM, "lead", { sessionId: "ses_lead", capsuleName: "demo-lead", url: "localhost:41001" });
  const coder = member(WFRM, "coder", { sessionId: "ses_coder", capsuleName: "demo-coder", url: "localhost:41003" }, "not-answering");
  // readMachineCapsules's order: by name, so coder (0), lead (1), then reviewer ended (2).
  const crew: Formation = {
    formationId: WFRM,
    members: [coder, lead],
    ended: { members: [{ name: "reviewer", sessionId: "ses_rev", reason: ENDED_REASON.gone_without_ending }], unreadableRoots: 0 },
  };

  function watchSetup(withWatch = true) {
    const calls: FormationMember[] = [];
    let settle: ((o: import("../src/watchMode.js").WatchOutcome) => void) | undefined;
    const onWatch = (m: FormationMember) => {
      calls.push(m);
      return new Promise<import("../src/watchMode.js").WatchOutcome>((resolve) => { settle = resolve; });
    };
    const ctx = setup(crew, withWatch ? { onWatch } : {});
    return { ...ctx, calls, settle: (o: import("../src/watchMode.js").WatchOutcome) => settle!(o) };
  }
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  test("w on lead hands lead's own member to onWatch; keys while it is pending pass through and change nothing", async () => {
    const { screen, press, calls, settle, backs, quits } = watchSetup();
    press("down"); // lead
    assert.deepEqual(press("w"), { consume: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0], lead);
    assert.equal(calls[0].record, lead.record, "the record itself, never a copy");

    const before = screen.render(80);
    for (const k of ["down", "up", "enter", "escape", "q", "w"]) {
      assert.equal(press(k), undefined, `${k} is not consumed while the watch is up`);
    }
    assert.equal(press("c", true), undefined);
    assert.deepEqual(screen.render(80), before);
    assert.deepEqual(backs, []);
    assert.deepEqual(quits, []);
    assert.equal(calls.length, 1);

    settle({ kind: "detached" });
    await flush();
    const after = plain(screen.render(80));
    assert.ok(after.some((l) => l.startsWith("› lead")), after.join("\n"));
    assert.deepEqual(press("down"), { consume: true }, "keys are the screen's again");
  });

  test("w on a member that is not answering, or has ended, says so and calls nothing", () => {
    const { screen, press, calls } = watchSetup();
    press("w"); // coder
    assert.ok(plain(screen.render(80)).includes("coder is not answering, so there is nothing to watch."));
    press("down");
    press("down"); // reviewer
    assert.ok(!plain(screen.render(80)).some((l) => l.includes("nothing to watch")), "the next key cleared it");
    press("w");
    assert.ok(plain(screen.render(80)).includes("reviewer has ended, so there is nothing to watch."));
    assert.deepEqual(calls, []);
  });

  test("a watch that failed says why, until the next key", async () => {
    const { screen, press, settle } = watchSetup();
    press("down");
    press("w");
    settle({ kind: "failed", reason: "door said no" });
    await flush();
    const raw = screen.render(80);
    const footer = assertFooter(raw, 80, "Up/down to choose · Enter for details · w to watch · s to steer · Esc to go back.");
    assert.equal(plain(raw).at(-footer.length - 1), "Could not watch lead: door said no");
    press("up");
    assert.ok(!plain(screen.render(80)).some((l) => l.includes("Could not watch")));
  });

  test("w on the details view watches the member shown", () => {
    const { screen, press, calls } = watchSetup();
    press("down");
    press("enter");
    assert.equal(plain(screen.render(80)).at(-1), "w to watch · s to steer · Esc to go back to the team.");
    press("w");
    assert.deepEqual(calls, [lead]);
  });

  test("the footer offers w only on a running member, and only with onWatch", () => {
    const { screen, press } = watchSetup();
    assert.equal(plain(screen.render(80)).at(-1), "Up/down to choose · Enter for details · Esc to go back.", "coder is not answering");
    press("down");
    assertFooter(screen.render(80), 80, "Up/down to choose · Enter for details · w to watch · s to steer · Esc to go back.");
    press("down");
    assert.equal(plain(screen.render(80)).at(-1), "Up/down to choose · Enter for details · Esc to go back.", "reviewer has ended");

    const quitting = setup(crew, { backLabel: "quit", onWatch: async () => ({ kind: "detached" }) });
    quitting.press("down");
    assertFooter(quitting.screen.render(80), 80, "Up/down to choose · Enter for details · w to watch · s to steer · Esc to quit.");

    const without = watchSetup(false);
    without.press("down");
    assert.equal(plain(without.screen.render(80)).at(-1), "Up/down to choose · Enter for details · Esc to go back.");
    without.press("w");
    without.press("enter");
    assert.equal(plain(without.screen.render(80)).at(-1), "Esc to go back to the team.");
  });
});

describe("s steers a running member: the watch opens on the steer question", () => {
  // S8's crew: coder (0, not answering), lead (1), then reviewer ended (2).
  const WFRM = formationId("d");
  const lead = member(WFRM, "lead", { sessionId: "ses_lead", capsuleName: "demo-lead", url: "localhost:41001" });
  const coder = member(WFRM, "coder", { sessionId: "ses_coder", capsuleName: "demo-coder", url: "localhost:41003" }, "not-answering");
  const crew: Formation = {
    formationId: WFRM,
    members: [coder, lead],
    ended: { members: [{ name: "reviewer", sessionId: "ses_rev", reason: ENDED_REASON.gone_without_ending }], unreadableRoots: 0 },
  };

  function steerSetup(opts: Partial<FormationScreenOptions> = {}) {
    const calls: { member: FormationMember; start: WatchStart | undefined }[] = [];
    let settle: ((o: WatchOutcome) => void) | undefined;
    const onWatch: NonNullable<FormationScreenOptions["onWatch"]> = (m, _next, start) => {
      calls.push({ member: m, start });
      return new Promise<WatchOutcome>((resolve) => { settle = resolve; });
    };
    const ctx = setup(crew, { onWatch, ...opts });
    return { ...ctx, calls, settle: (o: WatchOutcome) => settle!(o) };
  }
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  test("S1: s on lead in the list hands lead itself to onWatch with askSteer; keys pass while it is up; back on lead after", async () => {
    const { screen, press, calls, settle, backs, quits } = steerSetup();
    press("down"); // lead
    assert.deepEqual(press("s"), { consume: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].member, lead);
    assert.equal(calls[0].member.record, lead.record, "the record itself, never a copy");
    assert.equal(calls[0].start?.askSteer, true);

    for (const k of ["down", "up", "enter", "escape", "q", "w", "s", "x", "tab"]) {
      assert.equal(press(k), undefined, `${k} is not consumed while the watch is up`);
    }
    assert.deepEqual(backs, []);
    assert.deepEqual(quits, []);
    assert.equal(calls.length, 1);

    settle({ kind: "detached" });
    await flush();
    const after = plain(screen.render(80));
    assert.ok(after.some((l) => l.startsWith("› lead")), after.join("\n"));
  });

  test("S1: w on lead carries no askSteer", () => {
    const { press, calls } = steerSetup();
    press("down");
    press("w");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].member, lead);
    assert.ok(!calls[0].start?.askSteer, "w opens watching");
  });

  test("S2: s in lead's details steers lead; the footer offers it after w", () => {
    const { screen, press, calls } = steerSetup();
    press("down");
    press("enter");
    assert.equal(plain(screen.render(80)).at(-1), "w to watch · s to steer · Esc to go back to the team.");
    assert.deepEqual(press("s"), { consume: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].member, lead);
    assert.equal(calls[0].start?.askSteer, true);
  });

  test("S3: s on a member not answering, or ended, says there is nothing to steer and calls nothing", () => {
    const { screen, press, calls } = steerSetup();
    assert.deepEqual(press("s"), { consume: true }); // coder
    assert.ok(plain(screen.render(80)).includes("coder is not answering, so there is nothing to steer."));
    press("down");
    press("down"); // reviewer
    assert.ok(!plain(screen.render(80)).some((l) => l.includes("nothing to steer")), "the next key cleared it");
    press("s");
    assert.ok(plain(screen.render(80)).includes("reviewer has ended, so there is nothing to steer."));
    press("enter");
    assert.ok(!plain(screen.render(80)).some((l) => l.includes("nothing to steer")), "the next key cleared it");
    press("s");
    assert.ok(plain(screen.render(80)).includes("reviewer has ended, so there is nothing to steer."), "in details too");
    assert.deepEqual(calls, []);
  });

  test("S3: without onWatch, s does nothing", () => {
    const { screen, press } = setup(crew);
    press("down");
    assert.equal(press("s"), undefined);
    assert.ok(!plain(screen.render(80)).some((l) => l.includes("steer")));
  });

  test("S4: the footers offer s right after w, only where w is offered", () => {
    const { screen, press } = steerSetup();
    assert.doesNotMatch(plain(screen.render(80)).at(-1)!, /w to watch|s to steer/, "coder is not answering");
    press("down");
    assertFooter(screen.render(80), 80, "Up/down to choose · Enter for details · w to watch · s to steer · Esc to go back.");
    press("down");
    assert.doesNotMatch(plain(screen.render(80)).at(-1)!, /w to watch|s to steer/, "reviewer has ended");

    const quitting = steerSetup({ backLabel: "quit" });
    quitting.press("down");
    assertFooter(quitting.screen.render(80), 80, "Up/down to choose · Enter for details · w to watch · s to steer · Esc to quit.");

    const stopping = steerSetup({ onStop: async () => ({ stopped: true, lines: [] }) });
    stopping.press("down");
    assertFooter(
      stopping.screen.render(80),
      80,
      "Up/down to choose · Enter for details · w to watch · s to steer · x to stop the team · Esc to go back.",
    );

    const without = setup(crew);
    without.press("down");
    assert.doesNotMatch(plain(without.screen.render(80)).at(-1)!, /w to watch|s to steer/);
    without.press("enter");
    assert.equal(plain(without.screen.render(80)).at(-1), "Esc to go back to the team.");
  });
});

describe("Tab and Shift+Tab move the selection, wrapping", () => {
  const WFRM = formationId("d");
  const crew: Formation = {
    formationId: WFRM,
    members: [
      member(WFRM, "coder", { sessionId: "ses_coder", capsuleName: "demo-coder" }, "not-answering"),
      member(WFRM, "lead", { sessionId: "ses_lead", capsuleName: "demo-lead" }),
    ],
    ended: { members: [{ name: "reviewer", sessionId: "ses_rev", reason: ENDED_REASON.gone_without_ending }], unreadableRoots: 0 },
  };
  const TAB: KeyEvent = { raw: "\t", key: "tab", ctrl: false, shift: false, alt: false };
  const SHIFT_TAB: KeyEvent = { raw: "\x1b[Z", key: "tab", ctrl: false, shift: true, alt: false };
  const selectedRow = (screen: FormationScreen) => plain(screen.render(80)).find((l) => l.startsWith("› "));

  test("S5: Tab goes down through every row, ended ones included, and wraps to the top", () => {
    const { screen } = setup(crew);
    assert.match(selectedRow(screen)!, /^› coder /);
    for (const name of ["lead", "reviewer", "coder"]) {
      assert.deepEqual(screen.handleKey(TAB), { consume: true });
      assert.match(selectedRow(screen)!, new RegExp(`^› ${name} `));
    }
  });

  test("S5: Shift+Tab goes up, and wraps from the top to the last row", () => {
    const { screen } = setup(crew);
    assert.deepEqual(screen.handleKey(SHIFT_TAB), { consume: true });
    assert.match(selectedRow(screen)!, /^› reviewer /);
    assert.deepEqual(screen.handleKey(SHIFT_TAB), { consume: true });
    assert.match(selectedRow(screen)!, /^› lead /);
  });

  test("S5: in details Tab does nothing and the details stay up", () => {
    const { screen, press } = setup(crew);
    press("down");
    press("enter");
    const before = plain(screen.render(80));
    assert.equal(screen.handleKey(TAB), undefined);
    assert.equal(screen.handleKey(SHIFT_TAB), undefined);
    assert.deepEqual(plain(screen.render(80)), before);
    assert.equal(before[1], "lead");
  });

  test("S5: on a list taller than the terminal, Tab from the last row brings the first into view", () => {
    const many: Formation = {
      formationId: FRM,
      members: Array.from({ length: 30 }, (_, i) => member(FRM, `m${String(i).padStart(2, "0")}`, { sessionId: `ses_${i}` })),
      ended: { members: [], unreadableRoots: 0 },
    };
    const { screen } = setup(many, {}, 16);
    screen.handleKey(SHIFT_TAB);
    const bottom = plain(screen.render(80));
    assert.ok(bottom.length <= 16);
    assert.ok(bottom.some((l) => l.startsWith("› m29")), bottom.join("\n"));
    assert.ok(!bottom.some((l) => /^[› ] m00 /.test(l)), "row 0 is scrolled out of view");
    assert.deepEqual(screen.handleKey(TAB), { consume: true });
    const top = plain(screen.render(80));
    assert.ok(top.length <= 16);
    assert.ok(top.some((l) => l.startsWith("› m00")), top.join("\n"));
  });
});

// ── 845ec14c: live states, stopping the team, and what a watch hands back ──────

/** A MemberStateSource answering from a map, recording every call. */
function fakeSource(initial: Record<string, MemberState> = {}) {
  const states = new Map<string, MemberState>(Object.entries(initial));
  const calls: string[] = [];
  let onChange: (() => void) | undefined;
  const source: MemberStateSource = {
    get: (id) => states.get(id),
    resume: (cb) => { calls.push("resume"); onChange = cb; },
    pause: () => { calls.push("pause"); },
    markEnded: (id, reason) => { calls.push(`markEnded ${id} ${reason}`); states.set(id, { kind: "ended", reason }); },
  };
  return { source, states, calls, change: () => onChange?.() };
}

const LFRM = formationId("e");
const coderM = member(LFRM, "coder", { sessionId: "ses_coder", capsuleName: "demo-coder" });
const leadM = member(LFRM, "lead", { sessionId: "ses_lead", capsuleName: "demo-lead" });
const reviewerM = member(LFRM, "reviewer", { sessionId: "ses_reviewer", capsuleName: "demo-reviewer" });
const workerM = member(LFRM, "worker", { sessionId: "ses_worker", capsuleName: "demo-worker" });
// readMachineCapsules's order: by name.
const live: Formation = { formationId: LFRM, members: [coderM, leadM, reviewerM, workerM], ended: { members: [], unreadableRoots: 0 } };
const busy = (): Record<string, MemberState> => ({
  ses_coder: { kind: "idle" },
  ses_lead: { kind: "working", tasks: 1 },
  ses_worker: { kind: "waiting", tasks: 1 },
});
const coderEnded = (): Record<string, MemberState> => ({ ...busy(), ses_coder: { kind: "ended", reason: "no process holds pid 7" } });
const rowOf = (raw: string[], name: string) => raw.find((l) => plain([l])[0].replace(/^[› ] /, "").startsWith(`${name} `))!;
const flushAll = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };

describe("S3: the list shows each member's state", () => {
  test("rows, summary and details read the source; reviewer, not probed yet, is checking", () => {
    const src = fakeSource(busy());
    const { screen, press } = setup(live, { states: src.source });
    assert.deepEqual(src.calls, ["resume"], "the screen starts its source");
    const raw = screen.render(80);
    assert.ok(rowOf(raw, "lead").includes("\x1b[32m● working\x1b[0m"), rowOf(raw, "lead"));
    assert.ok(rowOf(raw, "worker").includes("\x1b[35m● waiting for input\x1b[0m"), rowOf(raw, "worker"));
    assert.ok(rowOf(raw, "coder").includes("\x1b[2m● idle\x1b[0m"), rowOf(raw, "coder"));
    assert.ok(rowOf(raw, "reviewer").includes("\x1b[2m● checking…\x1b[0m"), rowOf(raw, "reviewer"));
    assert.equal(raw[2], `\x1b[2mteam ${LFRM} · \x1b[0m1 working · 1 waiting for input · 1 idle · 1 checking\x1b[0m`);
    for (const line of raw) {
      if (line.includes("\x1b[32m")) assert.ok(line === rowOf(raw, "lead"), `green outside a row's status: ${line}`);
    }

    for (let i = 0; i < 3; i++) press("down");
    press("enter");
    const details = plain(screen.render(80));
    assert.equal(details[1], "worker");
    assert.ok(details.includes("Status   waiting for input"), details.join("\n"));
  });

  test("a change the source reports is redrawn", () => {
    const src = fakeSource({});
    const { screen, renders } = setup(live, { states: src.source });
    assert.ok(plain([rowOf(screen.render(80), "lead")])[0].endsWith("● checking…"));
    const before = renders();
    src.states.set("ses_lead", { kind: "working", tasks: 2 });
    src.change();
    assert.ok(renders() > before);
    assert.ok(plain([rowOf(screen.render(80), "lead")])[0].endsWith("● working on 2 tasks"));
  });

  test("an ended member: its whole row dim, the summary yellow, and w says it has ended", () => {
    const src = fakeSource(coderEnded());
    const watches: FormationMember[] = [];
    const { screen, press } = setup(live, { states: src.source, onWatch: async (m) => { watches.push(m); return { kind: "detached" }; } });
    const raw = screen.render(80);
    const coder = rowOf(raw, "coder");
    assert.ok(coder.startsWith("\x1b[2m") && plain([coder])[0].endsWith("ended"), JSON.stringify(coder));
    assert.equal(plain([coder])[0], "› coder     runs demo-coder@0.1.0     ended");
    assert.ok(raw[2].includes("\x1b[33m") && raw[2].includes("1 ended"), raw[2]);
    press("w");
    assert.ok(plain(screen.render(80)).includes("coder has ended, so there is nothing to watch."));
    assert.deepEqual(watches, []);
  });
});

describe("S4: stopping the team asks first, names the team and the count, and reports what mur said", () => {
  function stopSetup(initial: Record<string, MemberState> = coderEnded(), extra: Partial<FormationScreenOptions> = {}) {
    const src = fakeSource(initial);
    const stops: Formation[] = [];
    let settle: ((r: FormationStopReport) => void) | undefined;
    const onStop = (f: Formation) => {
      stops.push(f);
      return new Promise<FormationStopReport>((resolve) => { settle = resolve; });
    };
    const ctx = setup(live, { states: src.source, onStop, ...extra });
    return { ...ctx, src, stops, settle: (r: FormationStopReport) => settle!(r) };
  }
  const confirm = `Stop team ${LFRM}? mur stop will end its 3 members: lead, reviewer, worker. y to stop · any other key to keep it running`;

  test("x asks, n keeps it running, x y stops once; every key waits while it runs; the report; Enter and Esc", async () => {
    const s = stopSetup();
    assert.match(plain(s.screen.render(80)).at(-1)!, /x to stop the team · Esc to go back\.$/);
    assert.deepEqual(s.press("x"), { consume: true });
    const asked = s.screen.render(80);
    const askedRows = rowsOf(asked, confirm);
    assert.equal(asked.indexOf(askedRows[0]) + askedRows.length, asked.length - 1, "the question sits right above the footer");
    for (const row of askedRows) assert.ok(row.startsWith("\x1b[1m") && row.endsWith("\x1b[0m"), JSON.stringify(row));

    assert.deepEqual(s.press("n"), { consume: true });
    assert.ok(!whole(s.screen.render(80), 80).includes(squash(confirm)));
    assert.deepEqual(s.stops, []);

    s.press("x");
    s.press("y");
    assert.equal(s.stops.length, 1);
    assert.equal(s.stops[0], live);
    assert.deepEqual(s.src.calls, ["resume", "pause"]);

    const stopping = plain(s.screen.render(80));
    assert.ok(
      stopping.join(" ").includes(
        `Stopping team ${LFRM} with mur stop. Members its launcher started wind down within 40 seconds; ` +
          "a member started by hand is stopped on its own after that, which can take longer.",
      ),
      stopping.join("\n"),
    );
    const stopRows = stopping.slice(stopping.findIndex((l) => l.startsWith("Stopping team")));
    assert.ok(stopRows.length > 1 && stopRows.every((l) => l.length <= 80), "wrapped to the screen, not cut at its edge");
    assert.ok(!stopping.some((l) => l.includes("runs demo-")), "the list is replaced");
    for (const k of ["q", "escape", "enter", "x", "y"]) assert.deepEqual(s.press(k), { consume: true }, k);
    assert.deepEqual(s.press("c", true), { consume: true });
    assert.deepEqual(s.quits, []);
    assert.deepEqual(s.backs, []);
    assert.equal(s.stops.length, 1);

    s.settle({ stopped: true, lines: [`mur stop ended team ${LFRM}. It said:`, `  stopped:  ${LFRM}`] });
    await flushAll();
    const report = plain(s.screen.render(80));
    assert.deepEqual(report, [
      "",
      "Team coder, lead, reviewer, worker",
      `team ${LFRM} · stopped`,
      "──────────────────",
      `mur stop ended team ${LFRM}. It said:`,
      `  stopped:  ${LFRM}`,
      "",
      "Enter for the member list · Esc to go back.",
    ]);

    s.press("enter");
    assert.ok(plain(s.screen.render(80)).some((l) => l.includes("runs demo-lead")), "back on the list");
    assert.deepEqual(s.src.calls, ["resume", "pause", "resume"]);
    s.press("escape");
    assert.equal(s.backs.length, 1);
    assert.deepEqual(s.src.calls, ["resume", "pause", "resume", "pause"], "leaving pauses the source");
  });

  test("a stop that failed says not stopped; Esc from the report goes back, q quits", async () => {
    const s = stopSetup(coderEnded(), { backLabel: "quit" });
    s.press("x");
    s.press("y");
    s.settle({ stopped: false, lines: [`mur stop could not end team ${LFRM} (exit 1). It said:`, "  boom"] });
    await flushAll();
    const report = plain(s.screen.render(80));
    assert.equal(report[2], `team ${LFRM} · not stopped`);
    assert.ok(report.includes("  boom"));
    assert.equal(report.at(-1), "Enter for the member list · Esc to quit.");
    s.press("q");
    assert.equal(s.quits.length, 1);

    const t = stopSetup();
    t.press("x");
    t.press("y");
    t.settle({ stopped: false, lines: ["x"] });
    await flushAll();
    t.press("escape");
    assert.equal(t.backs.length, 1);
  });

  test("every member ended: nothing is asked", () => {
    const allEnded: Record<string, MemberState> = Object.fromEntries(
      live.members.map((m) => [m.record.sessionId, { kind: "ended", reason: "r" } as MemberState]),
    );
    const s = stopSetup(allEnded);
    teamEndedRows(s.screen.render(80));
    s.press("x");
    const lines = plain(s.screen.render(80));
    assert.ok(
      whole(s.screen.render(80), 80).includes(`Every member of team ${LFRM} listed here has ended, so there is nothing to stop.`),
      lines.join("\n"),
    );
    assert.ok(!lines.some((l) => l.startsWith("Stop team")));
    s.press("y");
    assert.deepEqual(s.stops, []);
  });

  test("x y, a stop mur reports done, then Enter: the round the source starts finds every member ended and the list says the team has ended", async () => {
    const s = stopSetup(busy());
    s.press("x");
    s.press("y");
    s.settle({ stopped: true, lines: [`mur stop ended team ${LFRM}. It said:`, `  stopped:  ${LFRM}`] });
    await flushAll();
    assert.ok(!plain(s.screen.render(80)).some((l) => l.includes("has ended: none")), "the report does not say it");
    for (const m of live.members) s.src.states.set(m.record.sessionId, { kind: "ended", reason: `no process holds pid ${m.record.pid}` });
    const resumes = s.src.calls.filter((c) => c === "resume").length;
    s.press("enter");
    assert.equal(s.src.calls.filter((c) => c === "resume").length, resumes + 1, "Enter resumes the source once");
    const raw = s.screen.render(80);
    const lines = plain(raw);
    assert.equal(lines[3], "──────────────────");
    const endedRows = teamEndedRows(raw);
    assert.equal(lines[4 + endedRows.length], "");
    assert.equal(lines.at(-1), "Up/down to choose · Enter for details · Esc to go back.");
  });

  test("one member left reads its 1 member; a not-answering one counts", () => {
    const one: Formation = { formationId: LFRM, members: [member(LFRM, "lead", { sessionId: "ses_lead" }, "not-answering")], ended: { members: [], unreadableRoots: 0 } };
    const src = fakeSource({});
    const { screen, press } = setup(one, { states: src.source, onStop: async () => ({ stopped: true, lines: [] }) });
    press("x");
    assert.ok(whole(screen.render(80), 80).includes(`Stop team ${LFRM}? mur stop will end its 1 member: lead. y to stop · any other key to keep it running`));
  });

  test("x on the details view does nothing; no onStop, no x in the footer", () => {
    const s = stopSetup();
    s.press("down");
    s.press("enter");
    assert.equal(s.press("x"), undefined);
    assert.ok(!plain(s.screen.render(80)).some((l) => l.startsWith("Stop team")));
    assert.deepEqual(s.stops, []);

    const without = setup(live, { states: fakeSource().source });
    assert.doesNotMatch(plain(without.screen.render(80)).at(-1)!, /x to stop/);
    assert.equal(without.press("x"), undefined);
  });
});

describe("the team has ended: every listed member ended", () => {
  const allEnded = (): Record<string, MemberState> =>
    Object.fromEntries(live.members.map((m) => [m.record.sessionId, { kind: "ended", reason: "no process holds pid 7" } as MemberState]));

  test("the line sits under the rule on the list, bold; the footer offers neither w nor x; details do not repeat it", () => {
    const src = fakeSource(allEnded());
    const { screen, press } = setup(live, {
      states: src.source,
      onWatch: async () => ({ kind: "detached" }),
      onStop: async () => ({ stopped: true, lines: [] }),
    });
    const raw = screen.render(80);
    const lines = plain(raw);
    assert.equal(lines[3], "──────────────────");
    const endedRows = teamEndedRows(raw);
    assert.equal(lines[4 + endedRows.length], "");
    const footer = lines.at(-1)!;
    assert.equal(footer, "Up/down to choose · Enter for details · Esc to go back.");
    assert.doesNotMatch(footer, /w to watch|s to steer|x to stop the team/);
    press("enter");
    assert.ok(!plain(screen.render(80)).some((l) => l.includes("has ended: none")));
  });

  test("the line takes a row from the list, so a short screen still fits", () => {
    const src = fakeSource(allEnded());
    // At 120 columns every line is one row, as the arithmetic of a 12-row screen expects.
    const short = setup(live, { states: src.source }, 12).screen.render(120);
    assert.equal(short.length, 12, `${short.length} rows on a 12-row screen`);
    // At 80 the line and the note take two rows each: 13 rows hold them and one member.
    const narrow = setup(live, { states: fakeSource(allEnded()).source }, 13).screen.render(80);
    assert.equal(narrow.length, 13, `${narrow.length} rows on a 13-row screen at 80 columns`);
    assert.equal(teamEndedRows(narrow).length, 2);
  });

  test("one member still working: no line", () => {
    const src = fakeSource({ ...allEnded(), ses_lead: { kind: "working", tasks: 1 } });
    const lines = plain(setup(live, { states: src.source }).screen.render(80));
    assert.ok(!lines.some((l) => l.includes("has ended: none")), lines.join("\n"));
    assert.equal(lines[4], "");
  });

  test("members only mur's census found ended do not end the team", () => {
    const lines = plain(setup(team).screen.render(80));
    assert.ok(!lines.some((l) => l.includes("has ended: none")), lines.join("\n"));
  });

  test("a watch on the last running member ends while the others have: the ended notice and the line", async () => {
    const src = fakeSource({ ...allEnded(), ses_worker: { kind: "working", tasks: 1 } });
    let settle: ((o: WatchOutcome) => void) | undefined;
    const { screen, press } = setup(live, {
      states: src.source,
      onWatch: () => new Promise<WatchOutcome>((resolve) => { settle = resolve; }),
      onStop: async () => ({ stopped: true, lines: [] }),
    });
    for (let i = 0; i < 3; i++) press("down"); // worker
    assert.ok(!plain(screen.render(80)).some((l) => l.includes("has ended: none")));
    press("w");
    settle!({ kind: "ended", reason: "it shut down", member: workerM });
    await flushAll();
    const lines = plain(screen.render(80));
    teamEndedRows(screen.render(80));
    assert.ok(lines.includes("worker ended while you were watching it: it shut down."), lines.join("\n"));
    assert.doesNotMatch(lines.at(-1)!, /x to stop the team/);
  });
});

describe("S10: the list takes the watch's outcome", () => {
  function outcomeSetup(initial: Record<string, MemberState> = busy()) {
    const src = fakeSource(initial);
    const calls: Array<{ member: FormationMember; next: (after: FormationMember) => FormationMember | undefined }> = [];
    let settle: ((o: WatchOutcome) => void) | undefined;
    const onWatch = (m: FormationMember, next: (after: FormationMember) => FormationMember | undefined) => {
      src.calls.push("onWatch");
      calls.push({ member: m, next });
      return new Promise<WatchOutcome>((resolve) => { settle = resolve; });
    };
    const ctx = setup(live, { states: src.source, onWatch });
    return { ...ctx, src, calls, settle: (o: WatchOutcome) => settle!(o) };
  }

  test("pause before onWatch, resume after; the selection follows the member watched last", async () => {
    const s = outcomeSetup();
    s.press("down"); // lead
    s.press("w");
    assert.equal(s.calls[0].member, leadM);
    assert.deepEqual(s.src.calls, ["resume", "pause", "onWatch"]);
    s.settle({ kind: "detached", member: workerM });
    await flushAll();
    assert.deepEqual(s.src.calls, ["resume", "pause", "onWatch", "resume"]);
    assert.ok(plain(s.screen.render(80)).some((l) => l.startsWith("› worker")));
  });

  test("a member that ended while watched: marked ended, said so, its row ended, until the next key clears the notice", async () => {
    const s = outcomeSetup();
    for (let i = 0; i < 3; i++) s.press("down"); // worker
    s.press("w");
    s.settle({ kind: "ended", reason: "it shut down", member: workerM });
    await flushAll();
    assert.ok(s.src.calls.includes("markEnded ses_worker it shut down"), s.src.calls.join(", "));
    assert.ok(s.src.calls.indexOf("markEnded ses_worker it shut down") < s.src.calls.lastIndexOf("resume"), "marked before the source resumes");
    const lines = plain(s.screen.render(80));
    assert.ok(lines.includes("worker ended while you were watching it: it shut down."), lines.join("\n"));
    assert.ok(lines.some((l) => l.startsWith("› worker") && l.endsWith("ended")), lines.join("\n"));
    s.press("up");
    assert.ok(!plain(s.screen.render(80)).some((l) => l.includes("while you were watching")));
  });

  test("the screen marks the row ended itself, whatever its source has caught up with", async () => {
    const src = fakeSource(busy());
    src.source.markEnded = () => {}; // a source slow to catch up
    let settle: ((o: WatchOutcome) => void) | undefined;
    const { screen, press } = setup(live, {
      states: src.source,
      onWatch: () => new Promise<WatchOutcome>((resolve) => { settle = resolve; }),
    });
    press("down");
    press("w");
    settle!({ kind: "ended", reason: "no process holds pid 1234", member: leadM });
    await flushAll();
    const lines = plain(screen.render(80));
    assert.ok(lines.some((l) => l.startsWith("› lead") && l.endsWith("ended")), lines.join("\n"));
    assert.ok(lines.includes("lead ended while you were watching it: no process holds pid 1234."));
    press("enter");
    assert.ok(plain(screen.render(80)).includes("Status   ended: no process holds pid 1234"));
  });

  test("nextMember skips the watched one, not-answering and ended members, and wraps", () => {
    const s = outcomeSetup({
      ses_coder: { kind: "not-answering", reason: "its door did not answer" },
      ses_reviewer: { kind: "ended", reason: "r" },
      ses_lead: { kind: "idle" },
      ses_worker: { kind: "working", tasks: 1 },
    });
    s.press("down");
    s.press("w");
    const next = s.calls[0].next;
    assert.equal(next(leadM), workerM, "coder and reviewer skipped");
    assert.equal(next(workerM), leadM, "wraps past the end, skipping coder");
    assert.equal(s.screen.nextWatchable(leadM), workerM);

    const lonely = fakeSource({ ses_coder: { kind: "ended", reason: "r" }, ses_reviewer: { kind: "ended", reason: "r" }, ses_worker: { kind: "not-answering", reason: "r" } });
    const alone = setup(live, { states: lonely.source });
    assert.equal(alone.screen.nextWatchable(leadM), undefined, "only lead is watchable");

    const all = setup(live, { states: fakeSource({}).source });
    assert.equal(all.screen.nextWatchable(workerM), coderM, "from the last member back to the first");
  });
});

// ── ef8e8f3f: hint, question and note lines wrap instead of being cut ──────────

const squash = (t: string) => t.replace(/\s+/g, " ").trim();

/** The words a terminal of `width` columns shows of `rows`, cut as `TUI.doRender` cuts them. */
function whole(rows: string[], width: number): string {
  return squash(
    rows
      .map((r) => stripAnsi(truncateToWidth(r, width)).trim())
      .filter((r) => r !== "")
      .join(" "),
  );
}

/** The consecutive rows that together read `sentence`, or a failed assertion. */
function rowsOf(rows: string[], sentence: string): string[] {
  const want = squash(sentence);
  for (let i = 0; i < rows.length; i++) {
    if (stripAnsi(rows[i]).trim() === "") continue;
    let joined = "";
    for (let j = i; j < rows.length; j++) {
      joined = squash(`${joined} ${stripAnsi(rows[j])}`);
      if (joined === want) return rows.slice(i, j + 1);
      if (joined.length >= want.length || !want.startsWith(joined)) break;
    }
  }
  assert.fail(`no rows read:\n${sentence}\nin:\n${plain(rows).join("\n")}`);
}

/** `sentence` is on screen whole at `width`, every one of its rows in `style`, none wider than `width`. */
function assertWhole(rows: string[], width: number, sentence: string, style: string): string[] {
  assert.ok(whole(rows, width).includes(squash(sentence)), `missing words of:\n${sentence}\nin:\n${whole(rows, width)}`);
  const own = rowsOf(rows, sentence);
  for (const row of own) {
    assert.ok(visibleWidth(row) <= width, `${visibleWidth(row)} columns: ${JSON.stringify(row)}`);
    if (style !== "") {
      assert.ok(row.startsWith(style), `styled ${JSON.stringify(style)}: ${JSON.stringify(row)}`);
      assert.ok(row.endsWith("\x1b[0m"), `reset: ${JSON.stringify(row)}`);
    }
  }
  return own;
}

/** `sentence` is the screen's footer: whole and dim at `width`, and its last rows. */
function assertFooter(rows: string[], width: number, sentence: string): string[] {
  const own = assertWhole(rows, width, sentence, DIM);
  assert.deepEqual(rows.slice(-own.length), own, "the footer is the last rows");
  return own;
}

/** No row but the header's title and team line, which stay cut on purpose, is wider than `width`. */
function assertFits(rows: string[], width: number): void {
  rows.forEach((row, i) => {
    if (i === 1 || i === 2) return;
    assert.ok(visibleWidth(row) <= width, `row ${i} is ${visibleWidth(row)} columns at ${width}: ${JSON.stringify(stripAnsi(row))}`);
  });
}

/** The team-has-ended line's rows: from row 4, under the rule, whole and bold on each row. */
function teamEndedRows(raw: string[]): string[] {
  const own = rowsOf(raw, `Team ${LFRM} has ended: none of its members is running.`);
  assert.equal(raw.indexOf(own[0]), 4, "under the rule");
  for (const row of own) assert.ok(row.startsWith("\x1b[1m") && row.endsWith("\x1b[0m"), `bold: ${JSON.stringify(row)}`);
  return own;
}

const LONG_NOTICE =
  "Could not watch lead: the door at localhost:41001 refused the connection twice, and nexus gave up after waiting thirty seconds for it.";

const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const YELLOW = "\x1b[33m";

describe("hint lines wrap to the width", () => {
  for (const width of [60, 80]) {
    test(`the ended note, all three wordings, at ${width}`, () => {
      const wordings: [Formation, string][] = [
        [team, "Ended members are the ones mur found; a member that left no record or trace where mur looks is not shown."],
        [
          { ...team, ended: { members: team.ended!.members, unreadableRoots: 2 } },
          "mur could not read 2 places it looks for members that have ended, so some may not be shown.",
        ],
        [{ ...team, ended: undefined }, "This mur does not report members that have ended, so none is shown."],
      ];
      for (const [f, note] of wordings) {
        const rows = setup(f).screen.render(width);
        assertFits(rows, width);
        const own = assertWhole(rows, width, note, DIM);
        assert.equal(rows[rows.indexOf(own[0]) - 1], "", "the note follows a blank under the rows");
      }
    });

    test(`the list footer offering w and x, with quit, at ${width}`, () => {
      const { screen, press } = setup(team, { backLabel: "quit", onWatch: async () => ({ kind: "detached" }), onStop: async () => ({ stopped: true, lines: [] }) });
      press("down"); // lead, running
      const rows = screen.render(width);
      assertFits(rows, width);
      const own = assertFooter(rows, width, "Up/down to choose · Enter for details · w to watch · s to steer · x to stop the team · Esc to quit.");
      assert.ok(own.length > 1, "99 columns take two rows");
    });

    test(`the stop question at ${width}`, () => {
      const { screen, press } = setup(live, { states: fakeSource(busy()).source, onStop: async () => ({ stopped: true, lines: [] }) });
      press("x");
      const rows = screen.render(width);
      assertFits(rows, width);
      const own = assertWhole(
        rows,
        width,
        `Stop team ${LFRM}? mur stop will end its 4 members: coder, lead, reviewer, worker. y to stop · any other key to keep it running`,
        BOLD,
      );
      assert.ok(own.length > 1);
    });

    test(`a long notice at ${width}`, () => {
      const { screen } = setup(team);
      screen.setNotice(LONG_NOTICE);
      assert.ok(LONG_NOTICE.length >= 120);
      const rows = screen.render(width);
      assertFits(rows, width);
      assert.ok(assertWhole(rows, width, LONG_NOTICE, YELLOW).length > 1);
    });

    test(`the team-ended line at ${width}`, () => {
      const allEnded = Object.fromEntries(live.members.map((m) => [m.record.sessionId, { kind: "ended", reason: "no process holds pid 7" } as MemberState]));
      const rows = setup(live, { states: fakeSource(allEnded).source }).screen.render(width);
      assertFits(rows, width);
      const own = assertWhole(rows, width, `Team ${LFRM} has ended: none of its members is running.`, BOLD);
      assert.equal(rows.indexOf(own[0]), 4, "under the rule");
      assert.equal(rows[4 + own.length], "", "then the blank");
    });
  }

  test("twelve members on a short screen with a notice and the stop question: the list makes room, the selection stays shown", () => {
    const TFRM = formationId("f");
    const names = Array.from({ length: 12 }, (_, i) => `w${String(i + 1).padStart(2, "0")}`);
    const team12: Formation = {
      formationId: TFRM,
      members: names.map((n) => member(TFRM, n, { sessionId: `ses_${n}`, capsuleName: `demo-${n}` })),
      ended: { members: [], unreadableRoots: 0 },
    };
    // Sixteen rows cannot hold this chrome at 60 columns (header 6, blank and note 3,
    // counter 1, notice 3, question 3, footer 2 = 18), so the screen is 20 rows tall.
    const height = 20;
    const { screen, press } = setup(team12, { onStop: async () => ({ stopped: true, lines: [] }), onWatch: async () => ({ kind: "detached" }), backLabel: "quit" }, height);
    const footer = "Up/down to choose · Enter for details · w to watch · s to steer · x to stop the team · Esc to quit.";
    for (let i = 0; i < 11; i++) {
      press("down");
      const rows = plain(screen.render(60));
      assert.ok(rows.some((l) => l.startsWith("› ")), `a selected row after ${i + 1} down`);
      assert.ok(rows.length <= height, `${rows.length} rows on a ${height}-row screen after ${i + 1} down`);
    }
    press("x");
    screen.setNotice(LONG_NOTICE);

    const raw = screen.render(60);
    const rows = plain(raw);
    assert.ok(raw.length <= height, `${raw.length} rows on a ${height}-row screen:\n${rows.join("\n")}`);
    assertFits(raw, 60);
    assert.equal(rows.at(-1), wrapTextWithAnsi(footer, 60).at(-1), "the footer's last row is the last row");
    assertWhole(raw, 60, footer, DIM);
    assertWhole(raw, 60, LONG_NOTICE, YELLOW);
    assertWhole(raw, 60, `Stop team ${TFRM}? mur stop will end its 12 members: ${names.join(", ")}. y to stop · any other key to keep it running`, BOLD);

    const memberRow = /^[› ] w\d\d /;
    const note = rows.findIndex((l) => l.startsWith("Ended members are"));
    assert.equal(rows[note - 1], "", "a blank above the note");
    assert.match(rows[note - 2], memberRow, "the blank sits under the member rows");
    assert.ok(rows.some((l) => l.startsWith("› w12 ")), "the selected last member is shown");

    const shown = rows.filter((l) => memberRow.test(l)).length;
    const counter = rows.find((l) => /↑ \d+ above|↓ \d+ below/.test(l)) ?? "";
    const above = Number(/↑ (\d+) above/.exec(counter)?.[1] ?? 0);
    const below = Number(/↓ (\d+) below/.exec(counter)?.[1] ?? 0);
    assert.ok(shown >= 1);
    assert.equal(above + below + shown, 12, `counter ${JSON.stringify(counter)} and ${shown} rows shown`);
  });

  for (const width of [60, 80]) {
    test(`details: the footer and a long notice whole, each detail row still one row, at ${width}`, () => {
      const { screen, press } = setup(team, { onWatch: async () => ({ kind: "detached" }) });
      press("down"); // lead, running
      press("enter");
      screen.setNotice(LONG_NOTICE);
      const rows = screen.render(width);
      assertWhole(rows, width, LONG_NOTICE, YELLOW);
      const own = assertWhole(rows, width, "w to watch · s to steer · Esc to go back to the team.", DIM);
      assert.deepEqual(rows.slice(-own.length), own);
      for (const detail of memberDetailLines(team, team.members[1], NOW, undefined)) {
        assert.ok(rows.includes(detail), `detail row drawn as one row: ${JSON.stringify(detail)}`);
      }
      const p = plain(rows);
      assert.equal(p.filter((l) => l.startsWith("Runs     ")).length, 1);
      assert.equal(p.filter((l) => l.startsWith("Folder   ")).length, 1);
    });

    test(`the stop report's lines and footer whole at ${width}`, async () => {
      let settle: ((r: FormationStopReport) => void) | undefined;
      const { screen, press } = setup(live, {
        backLabel: "quit",
        states: fakeSource(busy()).source,
        onStop: () => new Promise<FormationStopReport>((resolve) => { settle = resolve; }),
      });
      press("x");
      press("y");
      const first = `mur stop could not end team ${LFRM} (exit 1). It said, before it gave up on the members it could not reach:`;
      const second = `  error: member worker at localhost:41004 did not answer the stop request within the forty seconds mur waits for it`;
      assert.ok(first.length > 80 && second.length > 80);
      settle!({ stopped: false, lines: [first, second] });
      await flushAll();
      const rows = screen.render(width);
      assertFits(rows, width);
      assertWhole(rows, width, first, "");
      assertWhole(rows, width, second, "");
      const own = assertWhole(rows, width, "Enter for the member list · Esc to quit.", DIM);
      assert.deepEqual(rows.slice(-own.length), own);
    });
  }
});
