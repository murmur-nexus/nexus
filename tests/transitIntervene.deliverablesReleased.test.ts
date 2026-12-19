// `deliverables` says whether a card's workspace was released, and by which
// stage, in its text and its --json: a workspace given back on purpose reads
// apart from one that was lost. Real /bin/sh scripts, the tmpdir provider.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { runDeliverables } from "../src/transit/intervene/commands.js";
import { defaultInterventionDeps, defaultRunScript, type InterventionContext } from "../src/transit/intervene/context.js";
import { loadDeliverables, utcMinute } from "../src/transit/intervene/read.js";
import { deliverablesJson } from "../src/transit/intervene/readJson.js";
import {
  cardWorkspaceStates,
  latestRelease,
  standingRelease,
  workspaceLine,
  type DeliverablesWorkspace,
  type StandingRelease,
} from "../src/transit/intervene/workspaceRelease.js";
import type { Preset } from "../src/transit/preset/index.js";
import { createTickEngine, formatEntry, type TickEngine, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli, NO_EFFECTS, produce } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const STAGES: StageSpec[] = [
  { name: "Backlog", roster: null },
  { name: "Build", script: { apply: 'printf "%s\\n" "$title" > "$workspace/note.txt"' }, reverseUnattended: true },
  { name: "Check", roster: null },
  { name: "Ship", roster: null, releaseWorkspace: true },
  { name: "Done", roster: null },
];

/** Ticks, waiting for runs in between, until `done` holds of every entry so far. */
async function tickUntil(engine: TickEngine, done: (all: TickEntry[]) => boolean, what: string, max = 20): Promise<TickEntry[]> {
  const all: TickEntry[] = [];
  for (let i = 0; i < max; i++) {
    all.push(...(await engine.tick()).entries);
    if (done(all)) return all;
    if (engine.inFlight().length > 0) await engine.whenAnyRunEnds();
  }
  assert.fail(`no ${what} after ${max} ticks: ${all.map(formatEntry).join("\n")}`);
}

const count = (kind: TickEntry["kind"], cardId: string, all: TickEntry[]) => all.filter((e) => e.kind === kind && "cardId" in e && e.cardId === cardId).length;

/** Cards 1 and 2 built at Build (each now at Check, its workspace holding note.txt), each with a `note.txt` deliverable from Build. */
async function fixture() {
  const project = makeRunProject({ stages: STAGES });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: dmn(1),
    preflight: PASSING_PREFLIGHT,
  });
  const [one, two] = await seedCards(board, [
    { title: "First", stage: "Build" },
    { title: "Second", stage: "Build" },
  ]);
  await tickUntil(engine, (all) => count("advanced", one.cardId, all) > 0 && count("advanced", two.cardId, all) > 0, "both Build runs");
  for (const card of [one, two]) {
    assert.equal((await board.getCard(card.cardId)).stage, "Check");
    await produce(board, card.cardId, "Build", [{ name: "note", uri: "note.txt" }]);
  }
  return { project, board, preset, engine, one, two, wsOf: (cardId: string) => path.join(project.workspaceRoot, cardId) };
}

async function json(dir: string, card: string): Promise<Record<string, any>> {
  const run = await cli(dir, ["deliverables", card, "--json"]);
  assert.equal(run.code, 0, run.err);
  return JSON.parse(run.out) as Record<string, any>;
}

async function text(dir: string, card: string): Promise<string[]> {
  const run = await cli(dir, ["deliverables", card]);
  assert.equal(run.code, 0, run.err);
  return run.out.trimEnd().split("\n");
}

const noteLine = (lines: string[]) => lines.find((l) => l.includes("note.txt"))!;

// ── S1 and S4: released at Ship, then moved back and provisioned again ──────

test("S1: a card that passed a releasing stage is marked released with that stage; S4: moving back clears the mark once the workspace is made again", async () => {
  const { project, board, engine, one, wsOf } = await fixture();
  try {
    const ws = wsOf(one.cardId);
    assert.equal((await cli(project.dir, ["mv", "1", "Ship", "--yes"])).code, 0);
    await tickUntil(engine, (all) => count("released", one.cardId, all) > 0, "release of card 1 at Ship");
    const moved = await cli(project.dir, ["mv", "1", "Done", "--yes"]);
    assert.equal(moved.code, 0, moved.err);
    assert.equal(fs.existsSync(ws), false);

    const [event] = (await board.listEvents({ cardId: one.cardId })).filter((e) => e.kind === "workspace-released");
    const release = { stage: "Ship", at: event.at, path: ws, kind: "tmpdir", archived: false };

    const doc = await json(project.dir, "1");
    assert.deepEqual(Object.keys(doc), ["card", "kind", "all", "workspaceReleased", "workspaces", "deliverables", "hidden"]);
    assert.deepEqual(doc.workspaceReleased, release);
    assert.deepEqual(Object.keys(doc.workspaceReleased), ["stage", "at", "path", "kind", "archived"]);
    assert.deepEqual(doc.workspaces, [{ path: ws, kind: "tmpdir", state: "released", released: release }]);
    assert.deepEqual(Object.keys(doc.workspaces[0]), ["path", "kind", "state", "released"]);
    assert.equal(doc.deliverables.length, 1);
    const entry = doc.deliverables[0];
    assert.deepEqual(Object.keys(entry).slice(-4), ["path", "missing", "otherContent", "workspaceReleased"]);
    assert.equal(entry.path, path.join(ws, "note.txt"));
    assert.equal(entry.missing, true);
    assert.deepEqual(entry.workspaceReleased, release);

    const lines = await text(project.dir, "1");
    assert.equal(lines[0], `workspace released at Ship ${utcMinute(event.at)} · was ${ws}`);
    assert.ok(noteLine(lines).endsWith("(workspace released at Ship)"), noteLine(lines));
    assert.ok(!lines.some((l) => l.includes("(missing)")), lines.join("\n"));
    assert.ok(!lines.some((l) => l.includes("Done")), "the releasing stage is named, not the card's current one");

    // S4: back to Build. Before a tick nothing has made the workspace again.
    const back = await cli(project.dir, ["mv", "1", "Build", "--yes"], { interventions: { runScript: defaultRunScript } });
    assert.equal(back.code, 0, back.err + back.out);
    assert.equal((await board.getCard(one.cardId)).stage, "Build");
    const before = await json(project.dir, "1");
    assert.deepEqual(before.workspaceReleased, release);
    assert.equal(before.workspaces[0].state, "released");

    const dispatched = (await engine.tick()).entries.filter((e) => e.kind === "dispatched" && e.cardId === one.cardId);
    assert.equal(dispatched.length, 1, "one tick dispatches Build");
    const again = await json(project.dir, "1");
    assert.equal(again.workspaceReleased, null);
    assert.deepEqual(again.workspaces, [{ path: ws, kind: "tmpdir", state: "present", released: null }]);
    assert.ok(again.deliverables.length > 0);
    for (const d of again.deliverables) assert.equal(d.workspaceReleased, null);
    assert.equal((await text(project.dir, "1"))[0], `workspace present · ${ws}`);
    await engine.drain();
  } finally {
    await board.close();
  }
});

// ── S2 and S3: present, then lost by hand ───────────────────────────────────

test("S2: a workspace not released reads present and its paths exist; S3: a folder removed by hand reads missing, never released", async () => {
  const { project, board, engine, two, wsOf } = await fixture();
  try {
    const ws = wsOf(two.cardId);
    const doc = await json(project.dir, "2");
    assert.equal(doc.workspaceReleased, null);
    assert.deepEqual(doc.workspaces, [{ path: ws, kind: "tmpdir", state: "present", released: null }]);
    assert.ok(doc.deliverables.length > 0);
    for (const d of doc.deliverables) {
      assert.ok(fs.existsSync(d.path), d.path);
      assert.equal(d.missing, false);
      assert.equal(d.workspaceReleased, null);
    }
    const lines = await text(project.dir, "2");
    assert.equal(lines[0], `workspace present · ${ws}`);
    assert.ok(!lines.some((l) => l.includes("(missing)") || l.includes("released")), lines.join("\n"));

    // S3: the folder goes, the provider's record stays.
    fs.rmSync(ws, { recursive: true, force: true });
    assert.ok(fs.existsSync(path.join(project.workspaceRoot, ".nexus-transit", `${two.cardId}.json`)));
    const lost = await json(project.dir, "2");
    assert.equal(lost.workspaceReleased, null);
    assert.deepEqual(lost.workspaces, [{ path: ws, kind: "tmpdir", state: "missing", released: null }]);
    assert.equal(lost.deliverables[0].missing, true);
    assert.equal(lost.deliverables[0].workspaceReleased, null);
    const lostLines = await text(project.dir, "2");
    assert.equal(lostLines[0], `workspace missing · ${ws}`);
    assert.ok(noteLine(lostLines).endsWith("(missing)"), noteLine(lostLines));
    await engine.drain();
  } finally {
    await board.close();
  }
});

// ── S5: the standing-release rule ───────────────────────────────────────────

type Ev = Pick<BoardEvent, "kind" | "payload" | "at">;
const ev = (kind: string, payload: unknown, at: number): Ev => ({ kind, payload, at });
const rel = (p: string, at: number, extra: Record<string, unknown> = {}): Ev => ev("workspace-released", { stage: "Ship", path: p, kind: "tmpdir", ...extra }, at);

test("S5: standingRelease: the latest release of the path nothing ended since", () => {
  const P = "/w/x";
  assert.deepEqual(standingRelease([rel(P, 10)], P), { stage: "Ship", at: 10, path: P, kind: "tmpdir", archived: false });
  assert.deepEqual(standingRelease([rel(P, 10, { source: "archive" })], P)?.archived, true);
  assert.equal(standingRelease([rel("/w/other", 10)], P), null);
  assert.equal(standingRelease([], P), null);
  assert.equal(standingRelease([rel(P, 10), ev("card-restarted", {}, 11)], P), null);
  assert.equal(standingRelease([rel(P, 10), ev("workspace-entered", { stage: "Build", workspace: P }, 11)], P), null);
  assert.notEqual(standingRelease([rel(P, 10), ev("workspace-entered", { stage: "Build", workspace: "/w/other" }, 11)], P), null);
  for (const kind of ["workspace-restored", "workspace-unshelved", "workspace-shelved"]) {
    assert.equal(standingRelease([rel(P, 10), ev(kind, { stage: "Build", path: P }, 11)], P), null, kind);
    assert.notEqual(standingRelease([rel(P, 10), ev(kind, { stage: "Build", path: "/w/other" }, 11)], P), null, kind);
  }
  assert.equal(standingRelease([rel(P, 10, { stage: "Check" }), rel(P, 20)], P)?.at, 20);
  assert.deepEqual(standingRelease([rel(P, 10, { stage: "Check" }), rel(P, 20)], P)?.stage, "Ship");
  assert.equal(standingRelease([rel(P, 10), rel("/w/other", 20)], P)?.at, 10);
  // A malformed release is skipped, so an earlier well-formed one stands.
  assert.equal(standingRelease([rel(P, 10), rel(P, 20, { stage: 3 })], P)?.at, 10);
  assert.equal(standingRelease([rel(P, 20, { stage: null })], P), null);
  assert.equal(standingRelease([ev("workspace-released", { stage: "Ship", path: 7 }, 20)], P), null);
  assert.equal(standingRelease([ev("workspace-released", null, 20)], P), null);
  assert.equal(standingRelease([rel(P, 10, { kind: 5 })], P)?.kind, "unknown");
  assert.equal(standingRelease([ev("workspace-released", { stage: "Ship", path: P }, 10)], P)?.kind, "unknown");
});

// ── S6: the workspace line ──────────────────────────────────────────────────

const AT = Date.UTC(2026, 11, 6, 15, 40, 12);
const release = (p: string, extra: Partial<StandingRelease> = {}): StandingRelease => ({ stage: "Ship", at: AT, path: p, kind: "tmpdir", archived: false, ...extra });
const held = (p: string, state: DeliverablesWorkspace["state"]): DeliverablesWorkspace => ({ path: p, kind: "tmpdir", state, released: null });
const gone = (p: string, extra: Partial<StandingRelease> = {}): DeliverablesWorkspace => ({ path: p, kind: "tmpdir", state: "released", released: release(p, extra) });

test("S6: workspaceLine: one line, one part per workspace, author text cleaned", () => {
  assert.equal(workspaceLine([]), null);
  for (const state of ["present", "missing", "shelved", "foreign"] as const) assert.equal(workspaceLine([held("/w/x", state)]), `workspace ${state} · /w/x`);
  assert.equal(workspaceLine([gone("/w/x")]), "workspace released at Ship 2026-12-06 15:40 UTC · was /w/x");
  assert.equal(workspaceLine([gone("/w/x", { stage: "Done", archived: true })]), "workspace released when archived at Done 2026-12-06 15:40 UTC · was /w/x");
  assert.equal(workspaceLine([gone("/w/a"), held("/w/b", "present")]), "workspace released at Ship 2026-12-06 15:40 UTC · was /w/a; present · /w/b");
  assert.equal(workspaceLine([gone("/w/\x1b[31mx\x07", { stage: "Sh\x1b[1mip\n" })]), "workspace released at Ship 2026-12-06 15:40 UTC · was /w/x");
  assert.equal(workspaceLine([held("/w/\x00y", "present")]), "workspace present · /w/y");
});

test("latestRelease: the released entry with the greatest at, even beside a present workspace", () => {
  assert.equal(latestRelease([]), null);
  assert.equal(latestRelease([held("/w/a", "present")]), null);
  const later = gone("/w/b", { at: AT + 1 });
  assert.deepEqual(latestRelease([gone("/w/a"), held("/w/c", "present"), later]), later.released);
});

// ── S7: no workspace ────────────────────────────────────────────────────────

function io(): { io: TransitCliIo; out: () => string } {
  const stdout = new PassThrough();
  let out = "";
  stdout.on("data", (c) => (out += c));
  return { io: { cwd: process.cwd(), stdout, stderr: new PassThrough() }, out: () => out };
}

function context(board: BoardService, preset: Preset | null, projectDir: string): InterventionContext {
  return { board, preset, projectDir, command: "deliverables", actor: "test", deps: { ...defaultInterventionDeps(), ...NO_EFFECTS } };
}

test("S7: a card with no workspace, and a context with no preset, print as before: no workspace line, workspaces []", async () => {
  const project = makeRunProject({ stages: STAGES });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  try {
    const preset = await loadTestPreset(project.presetFile);
    const [card] = await seedCards(board, [{ title: "Never run", stage: "Backlog" }]);
    assert.equal((await cli(project.dir, ["deliverables", "1"])).out, "card 1 has no deliverables\n");
    const doc = await json(project.dir, "1");
    assert.equal(doc.workspaceReleased, null);
    assert.deepEqual(doc.workspaces, []);

    // With a deliverable, the output is the listing alone.
    await produce(board, card.cardId, "Build", [{ name: "spec" }]);
    const listed = await cli(project.dir, ["deliverables", "1"]);
    assert.equal(listed.out.split("\n")[0], "Build");

    const empty = context(board, null, project.dir);
    const fresh = await board.getCard(card.cardId);
    assert.deepEqual(await cardWorkspaceStates(empty, fresh, await board.listEvents({ cardId: card.cardId })), []);
    const { lines, hidden } = await loadDeliverables(empty, fresh);
    assert.equal(lines[0].workspaceReleased, null);
    const built = deliverablesJson(fresh, { kind: null, all: false }, lines, hidden, []);
    assert.equal(built.workspaceReleased, null);
    assert.deepEqual(built.workspaces, []);
    const viaNull = io();
    assert.equal(await runDeliverables(empty, viaNull.io, fresh), 0);
    const viaPreset = io();
    assert.equal(await runDeliverables(context(board, preset, project.dir), viaPreset.io, fresh), 0);
    assert.equal(viaNull.out(), viaPreset.out());
    assert.ok(!viaNull.out().startsWith("workspace"), viaNull.out());
    const none = io();
    const [other] = await seedCards(board, [{ title: "Bare", stage: "Backlog" }]);
    assert.equal(await runDeliverables(empty, none.io, await board.getCard(other.cardId)), 0);
    assert.equal(none.out(), "card 2 has no deliverables\n");
  } finally {
    await board.close();
  }
});
