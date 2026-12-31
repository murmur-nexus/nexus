import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import { stripAnsi, visibleWidth } from "../src/tui/index.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import type { KeyEvent } from "../src/tui/keys.js";
import { SessionPickerScreen } from "../src/screens/SessionPickerScreen.js";
import { formatSessionsList } from "../src/resumeResolution.js";
import type { ResumableSession } from "../src/sessionCatalog.js";
import { ENDED_REASON, NOT_ANSWERING_REASON } from "../src/capsuleRegistry.js";
import type { CapsuleRecord, Formation, FormationMember } from "../src/capsuleRegistry.js";
import { formationId } from "./support/capsuleRecord.js";
import type { SessionPickerScreenOptions } from "../src/screens/SessionPickerScreen.js";
import type { MemberState, MemberStateSource } from "../src/memberStates.js";
import type { FormationStopReport } from "../src/formationStop.js";
import type { WatchOutcome } from "../src/watchMode.js";

class StubTerminal {
  width = 80;
  height = 24;
  writes: string[] = [];
  write(data: string): void { this.writes.push(data); }
  start(_onResize: () => void): void {}
  stop(): void {}
  addInputHandler(_handler?: InputHandler): void {}
}

function key(k: string): KeyEvent {
  return { raw: k, key: k, ctrl: false, shift: false, alt: false };
}

const NOW = new Date("2026-09-11T12:00:00Z");

function session(overrides: Partial<ResumableSession> = {}): ResumableSession {
  return {
    sessionId: "ses_01a09113a41171b6896ac2382526ac40",
    sessionIds: ["ses_01a09113a41171b6896ac2382526ac40"],
    contextId: "ctx_01a09113baa5765eb7e1bb3ee5a9e050",
    createdAt: new Date("2026-09-11T09:00:00Z"),
    firstPrompt: "what do you see",
    messageCount: 6,
    heldBy: "record",
    workdir: "/w",
    ...overrides,
  };
}

function running(sessionId: string): CapsuleRecord {
  return {
    sessionId,
    url: "127.0.0.1:40551",
    pid: 4821,
    processStart: "1000",
    capsuleName: "demo",
    capsuleVersion: "0.1.0",
    workdir: "/tmp/demo",
    outlivesLauncher: true,
    startedAt: "2026-01-01T00:00:00Z",
    status: "running",
    recordsDir: `/nowhere/${sessionId}`,
    formationEntry: false,
  };
}

function setup(sessions: ResumableSession[], height = 24, onStop?: SessionPickerScreenOptions["onStop"], extra: Partial<SessionPickerScreenOptions> = {}) {
  const term = new StubTerminal();
  term.height = height;
  const tui = new TUI(term as unknown as Terminal);

  let handler: InputHandler | undefined;
  const originalAdd = tui.addInputListener.bind(tui);
  tui.addInputListener = (h: InputHandler) => { handler = h; originalAdd(h); };

  const picked: ResumableSession[] = [];
  const cancels: true[] = [];
  const screen = new SessionPickerScreen(tui, {
    sessions,
    now: NOW,
    workdir: "/w",
    onPick: (s) => { picked.push(s); },
    onCancel: () => { cancels.push(true); },
    onStop,
    ...extra,
  });

  return { screen, press: (k: string) => handler!(key(k)), picked, cancels };
}

describe("SessionPickerScreen", () => {
  test("lists sessions by their session id, with age, message count and first prompt", () => {
    const { screen } = setup([session()]);
    const joined = screen.render(80).join("\n");

    assert.ok(joined.includes("ses_01a09113a41171b6896ac2382526ac40"));
    assert.ok(joined.includes("3h ago"));
    assert.ok(joined.includes("6 messages"));
    assert.ok(joined.includes("what do you see"));
    // The context id is the wire detail behind the row, never the row's name.
    assert.ok(!joined.includes("ctx_"));
  });

  test("opens with the newest selected, so a bare Enter continues where the user last was", () => {
    const newest = session({ sessionId: "ses_newest" });
    const older = session({ sessionId: "ses_older" });
    const { screen, press, picked } = setup([newest, older]);

    const rows = screen.render(80);
    const marked = rows.find((line) => line.includes("›"));
    assert.ok(marked?.includes("ses_newest"));

    press("enter");
    assert.deepEqual(picked.map((s) => s.sessionId), ["ses_newest"]);
  });

  test("arrows move the selection and stop at both ends rather than wrapping", () => {
    const sessions = ["ses_1", "ses_2", "ses_3"].map((sessionId) => session({ sessionId }));
    const { screen, press, picked } = setup(sessions);

    const selected = () => screen.render(80).find((line) => line.includes("›")) ?? "";

    press("up"); // already at the top
    assert.ok(selected().includes("ses_1"));

    press("down");
    assert.ok(selected().includes("ses_2"));
    press("down");
    press("down"); // past the end
    assert.ok(selected().includes("ses_3"));

    press("up");
    assert.ok(selected().includes("ses_2"));

    press("enter");
    assert.deepEqual(picked.map((s) => s.sessionId), ["ses_2"]);
  });

  test("S13: a row filed under <dir>/workdir carries a dim workdir/ tag after the runs; a project-folder row none", () => {
    const { screen } = setup(
      [
        session({ sessionId: "ses_nested", sessionIds: ["ses_n2", "ses_nested"], workdir: "/p/workdir" }),
        session({ sessionId: "ses_own", workdir: "/p" }),
      ],
      24,
      undefined,
      { workdir: "/p" },
    );
    const rows = screen.render(100);
    const nested = rows.find((line) => line.includes("ses_nested")) ?? "";
    const own = rows.find((line) => line.includes("ses_own")) ?? "";
    assert.ok(nested.includes("\x1b[2m3h ago · 6 messages · 2 runs · workdir/\x1b[0m"), JSON.stringify(nested));
    assert.ok(!own.includes("workdir"), own);
  });

  test("a row standing for several runs says how many; a single-run row says nothing", () => {
    const { screen } = setup([
      session({ sessionId: "ses_continued", sessionIds: ["ses_third", "ses_second", "ses_continued"] }),
      session({ sessionId: "ses_once" }),
    ]);
    const rows = screen.render(80);

    const continued = rows.find((line) => line.includes("ses_continued")) ?? "";
    assert.ok(continued.includes("3 runs"));
    // The row is named by the run that started the conversation, not the latest.
    assert.ok(!rows.join("\n").includes("ses_third"));

    const once = rows.find((line) => line.includes("ses_once")) ?? "";
    assert.ok(!once.includes("run"));
  });

  test("a conversation whose capsule is still running is marked, and the rest are not", () => {
    const { screen } = setup([
      session({ sessionId: "ses_live", running: running("ses_live") }),
      session({ sessionId: "ses_cold" }),
    ]);
    const rows = screen.render(80);

    assert.ok((rows.find((line) => line.includes("ses_live")) ?? "").includes("running"));
    assert.ok(!(rows.find((line) => line.includes("ses_cold")) ?? "").includes("running"));
  });

  test("Esc cancels instead of picking", () => {
    const { press, picked, cancels } = setup([session()]);
    press("escape");
    assert.equal(picked.length, 0);
    assert.equal(cancels.length, 1);
  });

  test("a list taller than the terminal windows to fit, and follows the selection down", () => {
    const sessions = Array.from({ length: 40 }, (_, i) => session({ sessionId: `ses_${String(i).padStart(2, "0")}` }));
    const { screen, press } = setup(sessions, 20);

    const first = screen.render(80);
    assert.ok(first.length <= 20, `rendered ${first.length} rows into a 20-row terminal`);
    assert.ok(first.join("\n").includes("older"), "says how many rows are off-screen");

    for (let i = 0; i < 12; i++) press("down");
    const scrolled = screen.render(80).join("\n");
    assert.ok(scrolled.includes("ses_12"), "the selected row is on screen");
    assert.ok(scrolled.includes("newer"), "and says how many are above it");
  });

  test("x stops a running capsule, but only on the second press", async () => {
    const stopped: string[] = [];
    const { screen, press } = setup(
      [session({ sessionId: "ses_live", running: running("ses_live") })],
      24,
      async (s) => {
        stopped.push(s.sessionId);
        return { sessions: [session({ sessionId: "ses_live" })] }; // the row, no longer running
      },
    );

    press("x");
    assert.deepEqual(stopped, [], "the first press only asks");
    assert.match(screen.render(80).join("\n"), /Press x again to stop/);

    press("x");
    assert.deepEqual(stopped, ["ses_live"]);
    // Named while SIGTERM is outstanding, since the capsule answers at its own pace.
    assert.match(screen.render(80).join("\n"), /stopping/);

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const after = screen.render(80).join("\n");
    assert.ok(!after.includes("running"), "the row is no longer marked running");
    assert.ok(after.includes("ses_live"), "and is still there to resume");
  });

  test("the stop's line is drawn directly above the footer, and the next key clears it", async () => {
    const line = "stopped ses_live: its door canceled no task; the process ended on SIGTERM";
    const { screen, press } = setup(
      [session({ sessionId: "ses_live", running: running("ses_live") }), session({ sessionId: "ses_old" })],
      24,
      async () => ({ sessions: [session({ sessionId: "ses_live" }), session({ sessionId: "ses_old" })], notice: line }),
    );
    press("x");
    press("x");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const rows = screen.render(80);
    const at = rows.findIndex((r) => r.includes(line));
    assert.ok(at >= 0, rows.join("\n"));
    assert.equal(at, rows.length - 2, "one line, directly above the footer");
    assert.match(rows[rows.length - 1], /Up\/down to choose/);
    assert.equal(rows[at], `\x1b[2m${line}\x1b[0m`, "dim when the capsule was stopped");

    press("down");
    const after = screen.render(80);
    assert.ok(!after.some((r) => r.includes(line)), "the next key clears it");
    assert.ok(after.join("\n").includes("› ses_old"), "and still does what it does");
  });

  test("a stop that could not stop the capsule is drawn in yellow", async () => {
    const line = "could not stop ses_live: its door canceled no task; the process is still running: pid 4821 is not ours";
    const { screen, press } = setup([session({ sessionId: "ses_live", running: running("ses_live") })], 24, async () => ({
      sessions: [session({ sessionId: "ses_live", running: running("ses_live") })],
      notice: line,
    }));
    press("x");
    press("x");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const rows = screen.render(200);
    assert.equal(rows[rows.length - 2], `\x1b[33m${line}\x1b[0m`);
  });

  test("a stop's line too long for the terminal wraps over rows directly above the footer, whole", async () => {
    const id = "ses_01a19deb0000000000000000000000ab";
    const line = `stopped ${id}: its door canceled no task; the process ended on SIGTERM`;
    // More sessions than fit, so the list is windowed and must leave the wrapped rows their room.
    const older = Array.from({ length: 12 }, (_, i) => session({ sessionId: `ses_old${i}` }));
    const { screen, press } = setup(
      [session({ sessionId: id, running: running(id) }), ...older],
      24,
      async () => ({ sessions: [session({ sessionId: id }), ...older], notice: line }),
    );
    press("x");
    press("x");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const rows = screen.render(40);
    assert.ok(rows.length <= 24, `${rows.length} rows fit a 24-row terminal`);
    const footerAt = rows.findIndex((r) => stripAnsi(r).startsWith("Up/down to choose"));
    assert.ok(footerAt > 0, rows.join("\n"));
    const first = rows.findIndex((r) => stripAnsi(r).startsWith("stopped"));
    assert.ok(first >= 0, rows.join("\n"));
    const noticeRows = rows.slice(first, footerAt);
    assert.ok(noticeRows.length >= 2, "wrapped over two or more rows");
    for (const r of noticeRows) {
      assert.ok(visibleWidth(r) <= 40, `fits 40: ${JSON.stringify(r)}`);
      assert.ok(r.startsWith("\x1b[2m") && r.endsWith("\x1b[0m"), `dim: ${JSON.stringify(r)}`);
    }
    assert.equal(noticeRows.map((r) => stripAnsi(r).trim()).join(" "), line);
    for (const r of rows.slice(footerAt)) assert.ok(visibleWidth(r) <= 40);
  });

  test("a could-not-stop line wraps yellow, and so does the armed footer", async () => {
    const id = "ses_01a19deb0000000000000000000000ab";
    const line = `could not stop ${id}: its door canceled no task; the process is still running: pid 4821 is not ours`;
    const { screen, press } = setup([session({ sessionId: id, running: running(id) })], 24, async () => ({
      sessions: [session({ sessionId: id, running: running(id) })],
      notice: line,
    }));
    press("x");
    const armed = screen.render(40);
    const armedAt = armed.findIndex((r) => stripAnsi(r).startsWith("Press x again"));
    assert.ok(armedAt >= 0, armed.join("\n"));
    const armedRows = armed.slice(armedAt);
    assert.ok(armedRows.length >= 2, "the armed footer wraps");
    for (const r of armedRows) {
      assert.ok(visibleWidth(r) <= 40);
      assert.ok(r.startsWith("\x1b[33m") && r.endsWith("\x1b[0m"), `yellow: ${JSON.stringify(r)}`);
    }
    assert.equal(armedRows.map((r) => stripAnsi(r).trim()).join(" "), `Press x again to stop the capsule running ${id}.`);

    press("x");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const rows = screen.render(40);
    assert.ok(rows.length <= 24);
    const first = rows.findIndex((r) => stripAnsi(r).startsWith("could not stop"));
    const footerAt = rows.findIndex((r) => stripAnsi(r).startsWith("Up/down to choose"));
    assert.ok(first >= 0 && footerAt > first, rows.join("\n"));
    const noticeRows = rows.slice(first, footerAt);
    assert.ok(noticeRows.length >= 2);
    for (const r of noticeRows) {
      assert.ok(visibleWidth(r) <= 40);
      assert.ok(r.startsWith("\x1b[33m") && r.endsWith("\x1b[0m"), `yellow: ${JSON.stringify(r)}`);
    }
    assert.equal(noticeRows.map((r) => stripAnsi(r).trim()).join(" "), line);
  });

  test("moving the selection takes back an armed stop", async () => {
    const stopped: string[] = [];
    const { screen, press } = setup(
      [
        session({ sessionId: "ses_one", running: running("ses_one") }),
        session({ sessionId: "ses_two", running: running("ses_two") }),
      ],
      24,
      async (s) => { stopped.push(s.sessionId); return { sessions: [] }; },
    );

    press("x");
    press("down");
    assert.doesNotMatch(screen.render(80).join("\n"), /Press x again/);
    press("x"); // arms the row now selected, rather than completing the old one
    assert.deepEqual(stopped, []);

    press("x");
    assert.deepEqual(stopped, ["ses_two"], "the capsule stopped is the one in hand");
  });

  test("x does nothing on a row with no capsule running, and the footer does not offer it", () => {
    const stopped: string[] = [];
    const { screen, press } = setup([session({ sessionId: "ses_cold" })], 24, async (s) => {
      stopped.push(s.sessionId);
      return { sessions: [] };
    });

    press("x");
    press("x");
    assert.deepEqual(stopped, []);
    assert.doesNotMatch(screen.render(80).join("\n"), /x stop/);
  });

  test("the footer offers the stop key only while a running row is selected", () => {
    const { screen, press } = setup([
      session({ sessionId: "ses_live", running: running("ses_live") }),
      session({ sessionId: "ses_cold" }),
    ]);

    assert.match(screen.render(80).join("\n"), /x stop its capsule/);
    press("down");
    assert.doesNotMatch(screen.render(80).join("\n"), /x stop its capsule/);
  });

  test("an empty list says so rather than drawing an empty frame", () => {
    const { screen } = setup([]);
    const joined = screen.render(80).join("\n");
    assert.match(joined, /no session/i);
    assert.ok(joined.includes("nexus --url <address>"));
    assert.ok(joined.includes("Press any key to exit."));
  });

  test("S6: an empty list names an unrecorded capsule with the same line as the piped listing", () => {
    const rec = { ...running("ses_x"), capsuleName: "nexus-capsule", url: "localhost:41731" };
    const { screen } = setup([], 24, undefined, { unrecorded: [rec], workdir: "/w" });
    const plain = screen.render(80).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    const piped = formatSessionsList([], NOW, { workdir: "/w", unrecorded: [rec] });
    const line = piped.find((l) => l.includes("nexus --url localhost:41731"));
    assert.ok(line);
    assert.ok(plain.includes(line));
    assert.ok(plain.includes("Press any key to exit."));
  });

  test("a fenced first prompt is stripped before it reaches a row", () => {
    const { screen } = setup([
      session({ firstPrompt: "<untrusted-content source=task:event>\nread the manifest\n</untrusted-content>" }),
    ]);
    const joined = screen.render(80).join("\n");
    assert.ok(joined.includes("read the manifest"));
    assert.ok(!joined.includes("untrusted-content"));
  });

  test("control characters in a first prompt never reach its row", () => {
    const { screen } = setup([session({ firstPrompt: "read\x1b[2J the\x1b]0;x\x07 whole\x07\x9b\r\nmanifest" })]);
    const rows = screen.render(80).map((row) => row.replace(/\x1b\[[0-9;]*m/g, ""));
    for (const row of rows) assert.doesNotMatch(row, /[\x00-\x1f\x7f-\x9f]/);
    assert.ok(rows.includes("    read the whole manifest"), rows.join("\n"));
  });
});

describe("S4: the Teams section", () => {
  const FRM = formationId("a");
  const HALF = formationId("b");
  const plain = (lines: string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));

  function teamMember(formationId: string, name: string, sessionId: string, status: FormationMember["status"] = "running"): FormationMember {
    const record: CapsuleRecord = {
      ...running(sessionId),
      capsuleName: `demo-${name}`,
      startedAt: "2026-09-11T11:00:00Z",
      formationId,
      formationMember: name,
    };
    return status === "running" ? { name, status, record } : { name, status, reason: NOT_ANSWERING_REASON, record };
  }

  const whole: Formation = {
    formationId: FRM,
    members: [teamMember(FRM, "lead", "ses_lead"), teamMember(FRM, "worker", "ses_work")],
    ended: { members: [], unreadableRoots: 0 },
  };
  const halfGone: Formation = {
    formationId: HALF,
    members: [teamMember(HALF, "lead", "ses_l2"), teamMember(HALF, "worker", "ses_w2", "not-answering")],
    ended: { members: [], unreadableRoots: 0 },
  };

  function teamSetup(sessions: ResumableSession[], formations: Formation[], extra: Partial<SessionPickerScreenOptions> = {}) {
    const stopped: string[] = [];
    const ctx = setup(sessions, 24, async (s) => { stopped.push(s.sessionId); return { sessions }; }, { formations, workdir: "/w", ...extra });
    return { ...ctx, stopped };
  }

  test("Teams come first, then this project's sessions, and the session is selected", () => {
    const { screen } = teamSetup([session({ sessionId: "ses_mine" })], [whole]);
    const lines = plain(screen.render(80));
    const teams = lines.indexOf("Teams running on this machine");
    const sessions = lines.indexOf("Sessions of this project");
    assert.ok(teams > 0 && sessions > teams, lines.join("\n"));
    assert.equal(lines[teams + 1], "  lead, worker  ● 2 running");
    assert.equal(lines[teams + 2], `    team ${FRM} · started 1h ago`);
    assert.equal(lines[sessions - 1], "");
    assert.ok(lines[sessions + 1].startsWith("› ses_mine"), lines[sessions + 1]);
    assert.match(lines.at(-1)!, /Enter to resume/);
  });

  test("a team with a lead names it first, marked (lead)", () => {
    const LED = formationId("f");
    const lead = teamMember(LED, "lead", "ses_l5");
    const led: Formation = {
      formationId: LED,
      members: [{ ...lead, record: { ...lead.record, formationEntry: true } }, teamMember(LED, "worker", "ses_w5")],
      ended: { members: [], unreadableRoots: 0 },
      entryMember: "lead",
    };
    const { screen } = teamSetup([session()], [led]);
    const lines = plain(screen.render(80));
    const row = lines.find((l) => l.includes("● 2 running"));
    assert.ok(row?.includes("lead (lead), worker  ● "), lines.join("\n"));
    const wholeLines = plain(teamSetup([session()], [whole]).screen.render(80));
    assert.ok(!wholeLines.some((l) => l.includes("(lead)")), "no lead, no mark");
  });

  test("a team whose listed members all run is drawn with no colour, never green; a half-gone one yellow, with the counts that say so", () => {
    const { screen } = teamSetup([session()], [whole, halfGone]);
    const raw = screen.render(80);
    const wholeRow = raw.find((l) => l.includes("● 2 running"));
    const halfRow = raw.find((l) => l.includes("● 1 running · 1 not answering"));
    assert.equal(wholeRow, "  lead, worker  ● 2 running\x1b[0m");
    assert.ok(halfRow?.includes("\x1b[33m● 1 running · 1 not answering"), halfRow);
  });

  test("a team with a member mur's census found ended counts it, yellow; one from a mur with no census says ended unknown, uncoloured", () => {
    const ENDED = formationId("c");
    const UNKNOWN = formationId("d");
    const withEnded: Formation = {
      formationId: ENDED,
      members: [teamMember(ENDED, "lead", "ses_l3"), teamMember(ENDED, "worker", "ses_w3")],
      ended: { members: [{ name: "reviewer", sessionId: "ses_r3", reason: ENDED_REASON.gone_without_ending }], unreadableRoots: 0 },
    };
    const unknown: Formation = {
      formationId: UNKNOWN,
      members: [teamMember(UNKNOWN, "lead", "ses_l4"), teamMember(UNKNOWN, "worker", "ses_w4")],
      ended: undefined,
    };
    const { screen } = teamSetup([session()], [withEnded, unknown]);
    const raw = screen.render(80);
    const endedRow = raw.find((l) => l.includes("● 2 running · 1 ended"));
    const unknownRow = raw.find((l) => l.includes("● 2 running · ended unknown"));
    assert.equal(endedRow, "  lead, worker  \x1b[33m● 2 running · 1 ended\x1b[0m");
    assert.equal(unknownRow, "  lead, worker  ● 2 running · ended unknown\x1b[0m");
  });

  test("up then Enter opens the team's members without picking anything; Esc comes back to the team", () => {
    const { screen, press, picked, cancels } = teamSetup([session({ sessionId: "ses_mine" })], [whole]);
    press("up");
    assert.match(plain(screen.render(80)).at(-1)!, /Enter to see its members · Esc to quit\./);
    assert.deepEqual(press("enter"), { consume: true });
    const members = plain(screen.render(80));
    assert.ok(members.includes("Team lead, worker"), members.join("\n"));
    assert.ok(members.some((l) => l.includes("lead") && l.includes("runs demo-lead@0.1.0") && l.includes("● running")));
    assert.match(members.at(-1)!, /Esc to go back\.$/);
    assert.deepEqual(picked, []);

    press("escape");
    assert.equal(cancels.length, 0, "Esc in the team goes back, it does not quit");
    const back = plain(screen.render(80));
    assert.ok(back.includes("› lead, worker  ● 2 running"), back.join("\n"));
  });

  test("x on a team does nothing", () => {
    const { screen, press, stopped } = teamSetup([session({ sessionId: "ses_live", running: running("ses_live") })], [whole]);
    press("up");
    const before = screen.render(80);
    press("x");
    press("x");
    assert.deepEqual(stopped, []);
    assert.deepEqual(screen.render(80), before);
  });

  test("inside an opened team, Enter on a member shows its details and neither picks nor stops", () => {
    const { screen, press, picked, stopped } = teamSetup([session({ sessionId: "ses_live", running: running("ses_live") })], [whole]);
    press("up");
    press("enter");
    press("down");
    press("enter");
    const details = plain(screen.render(80));
    assert.ok(details.includes("worker"), details.join("\n"));
    assert.ok(details.some((l) => l.startsWith("Session") && l.includes("ses_work")));
    press("x");
    press("x");
    press("enter");
    assert.deepEqual(picked, []);
    assert.deepEqual(stopped, []);
  });

  test("q inside an opened team quits the picker", () => {
    const { press, cancels } = teamSetup([session()], [whole]);
    press("up");
    press("enter");
    press("q");
    assert.equal(cancels.length, 1);
  });

  test("down from the team, then Enter, picks the session", () => {
    const { press, picked } = teamSetup([session({ sessionId: "ses_mine" })], [whole]);
    press("up");
    press("down");
    press("enter");
    assert.deepEqual(picked.map((s) => s.sessionId), ["ses_mine"]);
  });

  test("with no sessions, the team is selected and the empty state sits under Sessions of this project", () => {
    const rec = { ...running("ses_x"), capsuleName: "solo", url: "localhost:41731" };
    const { screen, press, picked } = teamSetup([], [whole], { unrecorded: [rec] });
    const lines = plain(screen.render(80));
    const sessions = lines.indexOf("Sessions of this project");
    assert.ok(lines.indexOf("Teams running on this machine") > 0);
    assert.ok(lines.includes("› lead, worker  ● 2 running"), lines.join("\n"));
    assert.equal(lines[sessions + 1], "No session of this project has a conversation to continue.");
    assert.ok(lines.includes("  solo  nexus --url localhost:41731"));
    assert.doesNotMatch(lines.join("\n"), /Press any key to exit/);
    press("enter");
    assert.deepEqual(picked, []);
    assert.ok(plain(screen.render(80)).includes("Team lead, worker"));
  });

  test("after a stop, the teams stay and the cursor stays on the same session", async () => {
    const live = session({ sessionId: "ses_live", running: running("ses_live") });
    const other = session({ sessionId: "ses_other" });
    const { screen, press } = teamSetup([other, live], [whole]);
    press("down");
    press("x");
    press("x");
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    screen.setSessions([session({ sessionId: "ses_new" }), other, session({ sessionId: "ses_live" })]);
    const lines = plain(screen.render(80));
    assert.ok(lines.includes("Teams running on this machine"));
    assert.ok(lines.some((l) => l.startsWith("› ses_live")), lines.join("\n"));
  });

  test("a long combined list windows to the terminal and counts what is above and below", () => {
    const many = Array.from({ length: 20 }, (_, i) => session({ sessionId: `ses_${String(i).padStart(2, "0")}` }));
    const { screen, press } = setup(many, 20, undefined, { formations: [whole, halfGone] });
    const first = plain(screen.render(80));
    assert.ok(first.length <= 20, `rendered ${first.length} rows into a 20-row terminal`);
    assert.ok(first.some((l) => l.startsWith("› ses_00")), "the first session is selected and on screen");
    assert.ok(first.some((l) => /↓ \d+ below/.test(l)));
    for (let i = 0; i < 15; i++) press("down");
    const scrolled = plain(screen.render(80));
    assert.ok(scrolled.length <= 20);
    assert.ok(scrolled.some((l) => l.startsWith("› ses_15")), scrolled.join("\n"));
    assert.ok(scrolled.some((l) => /↑ \d+ above/.test(l)));
    assert.ok(!scrolled.includes("Teams running on this machine"), "no Teams heading over session rows");
  });
});

describe("S8: watching from the picker's Teams section", () => {
  const FRM = formationId("e");
  function teamMember(name: string, sessionId: string): FormationMember {
    const record: CapsuleRecord = { ...running(sessionId), capsuleName: `demo-${name}`, formationId: FRM, formationMember: name };
    return { name, status: "running", record };
  }
  const team: Formation = { formationId: FRM, members: [teamMember("lead", "ses_lead"), teamMember("worker", "ses_work")], ended: { members: [], unreadableRoots: 0 } };

  test("w in an opened team forwards (formation, member); the picker's listener consumes nothing while the watch is up", async () => {
    const calls: Array<[Formation, FormationMember]> = [];
    let settle: (() => void) | undefined;
    const { screen, press, picked, cancels } = setup([session({ sessionId: "ses_mine" })], 24, undefined, {
      formations: [team],
      onWatch: (f, m) => {
        calls.push([f, m]);
        return new Promise((resolve) => { settle = () => resolve({ kind: "detached" }); });
      },
    });
    press("up");
    press("enter");
    press("down"); // worker
    // The footer takes two rows at 80 columns once it offers s to steer as well.
    assert.match(screen.render(80).slice(-2).join(" "), /w to watch/);
    assert.deepEqual(press("w"), { consume: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], team);
    assert.equal(calls[0][1], team.members[1]);
    assert.equal(calls[0][1].record, team.members[1].record);

    for (const k of ["escape", "q", "enter", "up", "x", "w"]) assert.equal(press(k), undefined, k);
    assert.deepEqual(picked, []);
    assert.deepEqual(cancels, []);
    assert.equal(calls.length, 1);

    settle!();
    await new Promise((resolve) => setImmediate(resolve));
    const lines = screen.render(80).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
    assert.ok(lines.some((l) => l.startsWith("› worker")), lines.join("\n"));
    assert.deepEqual(press("escape"), { consume: true });
  });
});

describe("S6: the picker forgets a team it stopped, and keeps one it could not", () => {
  const A = formationId("1");
  const B = formationId("2");
  const plain = (lines: string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
  function teamMember(frm: string, name: string, sessionId: string): FormationMember {
    const record: CapsuleRecord = { ...running(sessionId), capsuleName: `demo-${name}`, formationId: frm, formationMember: name };
    return { name, status: "running", record };
  }
  const first: Formation = { formationId: A, members: [teamMember(A, "lead", "ses_a1"), teamMember(A, "worker", "ses_a2")], ended: { members: [], unreadableRoots: 0 } };
  const second: Formation = { formationId: B, members: [teamMember(B, "coder", "ses_b1"), teamMember(B, "tester", "ses_b2")], ended: { members: [], unreadableRoots: 0 } };

  function stopSetup() {
    const sources: Array<{ formation: Formation; calls: string[] }> = [];
    const memberStates = (f: Formation): MemberStateSource => {
      const calls: string[] = [];
      sources.push({ formation: f, calls });
      const states = new Map<string, MemberState>();
      return {
        get: (id) => states.get(id),
        resume: () => { calls.push("resume"); },
        pause: () => { calls.push("pause"); },
        markEnded: (id, reason) => { states.set(id, { kind: "ended", reason }); },
      };
    };
    const stopCalls: Formation[] = [];
    let settle: ((r: FormationStopReport) => void) | undefined;
    const onStopFormation = (f: Formation) => {
      stopCalls.push(f);
      return new Promise<FormationStopReport>((resolve) => { settle = resolve; });
    };
    const stopped: string[] = [];
    const ctx = setup([session({ sessionId: "ses_mine", running: running("ses_mine") })], 30, async (s) => { stopped.push(s.sessionId); return { sessions: [] }; }, {
      formations: [first, second],
      memberStates,
      onStopFormation,
    });
    return { ...ctx, sources, stopCalls, stopped, settle: (r: FormationStopReport) => settle!(r) };
  }
  const flushAll = async () => { for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve)); };
  const teamRows = (lines: string[]) => lines.filter((l) => /^[› ] .*●/.test(l) && !l.includes("ses_"));

  test("a team stopped with exit 0 is gone on Esc; one whose stop failed stays; x on a team row still does nothing", async () => {
    const s = stopSetup();
    s.press("up");
    s.press("up"); // the first team
    s.press("enter");
    assert.equal(s.sources.length, 1);
    assert.equal(s.sources[0].formation, first);
    assert.deepEqual(s.sources[0].calls, ["resume"]);
    assert.match(plain(s.screen.render(80)).at(-1)!, /x to stop the team · Esc to go back\.$/);
    s.press("x");
    s.press("y");
    assert.deepEqual(s.stopCalls, [first]);
    s.settle({ stopped: true, lines: [`mur stop ended team ${A}. It said:`] });
    await flushAll();
    s.press("escape");
    assert.deepEqual(s.sources[0].calls, ["resume", "pause", "pause"], "paused at y, and again on leaving");
    const after = plain(s.screen.render(80));
    assert.ok(!after.some((l) => l.includes(A)), after.join("\n"));
    assert.deepEqual(teamRows(after), ["› coder, tester  ● 2 running"], "the selection is on a row that exists");

    s.press("enter"); // the remaining team
    assert.equal(s.sources.length, 2);
    assert.equal(s.sources[1].formation, second);
    s.press("x");
    s.press("y");
    s.settle({ stopped: false, lines: [`mur stop could not end team ${B} (exit 1). It said:`] });
    await flushAll();
    s.press("escape");
    assert.deepEqual(s.sources[1].calls, ["resume", "pause", "pause"]);
    const kept = plain(s.screen.render(80));
    assert.ok(kept.some((l) => l.includes(B)), kept.join("\n"));

    const before = s.screen.render(80);
    s.press("x");
    s.press("x");
    assert.deepEqual(s.stopped, []);
    assert.equal(s.stopCalls.length, 2);
    assert.deepEqual(s.screen.render(80), before);
  });

  test("q in an opened team pauses its source before the picker quits", () => {
    const s = stopSetup();
    s.press("up");
    s.press("enter");
    s.press("q");
    assert.equal(s.cancels.length, 1);
    assert.deepEqual(s.sources[0].calls, ["resume", "pause"]);
  });

  test("the picker forwards onWatch(formation, member, nextMember)", async () => {
    const calls: Array<[Formation, FormationMember, (after: FormationMember) => FormationMember | undefined]> = [];
    let settle: ((o: WatchOutcome) => void) | undefined;
    const { press } = setup([session()], 24, undefined, {
      formations: [first],
      onWatch: (f, m, next) => {
        calls.push([f, m, next]);
        return new Promise((resolve) => { settle = resolve; });
      },
    });
    press("up");
    press("enter");
    press("w");
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], first);
    assert.equal(calls[0][1], first.members[0]);
    assert.equal(calls[0][2](first.members[0]), first.members[1]);
    assert.equal(calls[0][2](first.members[1]), first.members[0]);
    settle!({ kind: "detached", member: first.members[1] });
    await flushAll();
  });
});
