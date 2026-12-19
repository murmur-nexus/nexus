// A git-clone board with `fetch: true` whose origin cannot be read: the card
// waits, it does not stall. Each tick releases the claim and prints a `waiting`
// line, one `workspace-fetch-failed` event stands for the streak, `show` prints
// it, and once origin answers the next tick dispatches from origin's commit.
// Real git, real /bin/sh scripts; the pure pieces too (`standingFetchFailure`,
// the tick line, the show workspace line).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { openBoard, type BoardEvent, type BoardService } from "../src/transit/board/index.js";
import { defaultInterventionDeps, type InterventionContext } from "../src/transit/intervene/context.js";
import { formatEventLine } from "../src/transit/intervene/eventLine.js";
import { formatShow, loadShow, showBaseOf, type ShowView } from "../src/transit/intervene/read.js";
import type { Preset } from "../src/transit/preset/index.js";
import { createTickEngine, formatEntry, standingFetchFailure, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo } from "./support/gitRepo.js";
import { NO_EFFECTS } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

// Every git in this process, the provider's and the test's, runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-fetchwait-git-")));
fs.writeFileSync(path.join(GIT_HOME, "gitconfig"), "");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: path.join(GIT_HOME, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
});
const made: string[] = [GIT_HOME];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function showContext(board: BoardService, preset: Preset | null, projectDir: string): InterventionContext {
  return { board, preset, projectDir, command: "show", actor: "test", deps: { ...defaultInterventionDeps(), ...NO_EFFECTS } };
}

async function showLines(board: BoardService, preset: Preset, projectDir: string, cardId: string): Promise<string[]> {
  return formatShow(await loadShow(showContext(board, preset, projectDir), await board.getCard(cardId)));
}

function of<K extends TickEntry["kind"]>(entries: TickEntry[], kind: K): Extract<TickEntry, { kind: K }>[] {
  return entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

// ── S10: the engine and the read side ───────────────────────────────────────

test("S10: a failed fetch waits and retries each tick, writes one event per streak, and dispatches once origin answers", async () => {
  const repo = makeRepo("fetchwait");
  made.push(repo.parent);
  const base = path.join(repo.parent, "clones");
  const bare = path.join(repo.parent, "origin.git");
  const url = pathToFileURL(bare).href;
  const project = makeRunProject({
    stages: [
      { name: "Build", script: true },
      { name: "Done", roster: null },
    ],
    gitClone: { repo: repo.dir, base, config: { fetch: true, origin: url } },
  });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  try {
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
    const [one] = await seedCards(board, [{ title: "Fetch", stage: "Build" }]);
    const clonePath = path.join(base, one.cardId);
    let firstReason: string | null = null;

    for (const n of [1, 2]) {
      const entries = (await engine.tick()).entries;
      const waits = of(entries, "fetch-waiting");
      assert.equal(waits.length, 1, `tick ${n}: ${entries.map(formatEntry).join("\n")}`);
      const wait = waits[0];
      assert.deepEqual(
        { cardId: wait.cardId, number: wait.number, stage: wait.stage, address: wait.address },
        { cardId: one.cardId, number: 1, stage: "Build", address: "Build" },
      );
      assert.match(wait.reason, new RegExp(`^start point "HEAD" could not be fetched from ${url}: `));
      if (firstReason === null) firstReason = wait.reason;
      assert.equal(wait.reason, firstReason, "the same failure each tick");
      assert.equal(formatEntry(wait), `waiting    card 1  Build  ${wait.reason}; the next tick tries again`);
      assert.equal(of(entries, "stalled").length + of(entries, "dispatched").length, 0, entries.map(formatEntry).join("\n"));

      const card = await board.getCard(one.cardId);
      assert.deepEqual({ stage: card.stage, status: card.status, running: card.running }, { stage: "Build", status: "idle", running: false });
      // The claim was released: its row stays, held by nobody.
      assert.deepEqual(await board.liveLeases(), []);
      assert.ok((await board.listLeases()).every((l) => l.daemonId === null && l.expiresAt === null));
      assert.deepEqual(await board.needsHuman({ cardId: one.cardId }), []);
      const events = await board.listEvents({ cardId: one.cardId });
      assert.deepEqual(events.filter((e) => e.kind === "error" || e.kind === "card-stalled"), []);
      assert.equal(fs.existsSync(clonePath), false);
      assert.equal(fs.existsSync(path.join(base, ".nexus-transit", `${one.cardId}.json`)), false);
      assert.equal(fs.existsSync(path.join(base, ".nexus-transit", `${one.cardId}.staging`)), false);

      const failed = events.filter((e) => e.kind === "workspace-fetch-failed");
      assert.equal(failed.length, 1, `tick ${n}: one event for the streak`);
      assert.deepEqual(failed[0].payload, { stage: "Build", track: null, reason: firstReason, actor: dmn(1) });
      assert.equal(failed[0].needsHuman, false);
      assert.match(formatEventLine(failed[0]), new RegExp(`  workspace-fetch-failed  Build · start point "HEAD" could not be fetched from ${url}: .*  by ${dmn(1)}$`));

      const lines = await showLines(board, preset, project.dir, one.cardId);
      assert.ok(lines.includes(`waiting  ${firstReason}; the next tick tries again`), lines.join("\n"));
    }

    // Origin appears, one commit beyond the checkout.
    repo.git(["clone", "-q", "--bare", repo.dir, bare], repo.parent);
    const other = path.join(repo.parent, "other");
    repo.git(["clone", "-q", url, other], repo.parent);
    fs.writeFileSync(path.join(other, "merged.txt"), "m\n");
    repo.git(["add", "merged.txt"], other);
    repo.git(["commit", "-q", "-m", "merged"], other);
    repo.git(["push", "-q", "origin", "main"], other);
    const newer = repo.git(["rev-parse", "HEAD"], other);
    const checkoutHead = repo.git(["rev-parse", "HEAD"]);

    const third = (await engine.tick()).entries;
    assert.equal(of(third, "dispatched").length, 1, third.map(formatEntry).join("\n"));
    assert.equal(of(third, "fetch-waiting").length, 0);
    assert.equal(repo.git(["rev-parse", "HEAD"], clonePath), newer);
    assert.equal(repo.git(["rev-parse", "HEAD"]), checkoutHead, "the checkout stays where it was");
    await engine.drain();

    const lines = await showLines(board, preset, project.dir, one.cardId);
    const wsLine = lines.find((l) => l.startsWith("workspace "));
    assert.equal(wsLine, `workspace ${clonePath} · present · base ${newer.slice(0, 12)} from HEAD fetched from ${url}`);
    assert.ok(!lines.some((l) => l.startsWith("waiting  ")), lines.join("\n"));
    assert.equal((await board.listEvents({ cardId: one.cardId })).filter((e) => e.kind === "workspace-fetch-failed").length, 1);
  } finally {
    board.close();
  }
});

// ── standingFetchFailure ────────────────────────────────────────────────────

let n = 0;
function ev(kind: string, payload: unknown = {}): BoardEvent {
  n += 1;
  return {
    eventId: `evt_${n}`,
    boardId: "brd_1",
    cardId: "crd_1",
    kind,
    name: null,
    payload,
    needsHuman: false,
    reason: null,
    at: n,
  } as BoardEvent;
}

const failed = (stage: string, reason = "r") => ev("workspace-fetch-failed", { stage, track: null, reason, actor: "dmn_1" });

test("standingFetchFailure: the latest failure at the address stands until a move, run or intervention event", () => {
  assert.equal(standingFetchFailure([], "Build"), null);
  const a = failed("Build", "first");
  const b = failed("Build", "second");
  assert.equal(standingFetchFailure([ev("card-created"), a], "Build"), a);
  assert.equal(standingFetchFailure([a, b], "Build"), b);
  assert.equal(standingFetchFailure([a], "Test"), null, "another address");
  assert.equal(standingFetchFailure([a, failed("Test")], "Build"), null, "a failure at another address since");
  // Events that say nothing about where the card is leave it standing.
  for (const kind of ["card-updated", "card-notified", "domain", "card-waiting"]) assert.equal(standingFetchFailure([a, ev(kind)], "Build"), a, kind);
  for (const kind of [
    "workspace-entered",
    "card-claimed",
    "card-advanced",
    "card-routed",
    "card-moved",
    "card-rerun",
    "card-restarted",
    "card-retried",
    "card-stalled",
    "card-archived",
  ]) {
    assert.equal(standingFetchFailure([a, ev(kind)], "Build"), null, kind);
    assert.equal(standingFetchFailure([a, ev(kind), b], "Build"), b, `${kind} then a new failure`);
  }
  assert.equal(standingFetchFailure([failed("Build.api")], "Build.api")?.kind, "workspace-fetch-failed");
});

// ── show's workspace line ───────────────────────────────────────────────────

test("show's workspace line names the base: fetched from a redacted URL, in the checkout, or a worktree's repo; none without a base", () => {
  const view = (workspace: ShowView["workspace"]): ShowView => ({
    card: { cardId: "crd_x", number: 7, title: "T", stage: "Build", status: "idle", running: false, legacyId: null, epic: null, archivedAt: null, touches: [] as string[] } as ShowView["card"],
    track: null,
    visit: 1,
    chosen: null,
    open: null,
    resolved: null,
    ways: null,
    notOffered: null,
    waiting: null,
    workspace,
    runBlock: [],
    changedWhileRunning: null,
    fields: [],
    dependencies: [],
    deliverables: [],
    hidden: 0,
    notes: [],
    lastReport: null,
    events: [],
    rounds: [],
  });
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const fetched = showBaseOf({ repo: "/src/proj", baseCommit: sha, startPoint: "HEAD", fetchedFrom: "https://u:pw@github.com/o/r.git", fetchedRef: "refs/heads/main" });
  assert.deepEqual(fetched, { commit: sha, startPoint: "HEAD", from: "https://***@github.com/o/r.git", fetched: true });
  assert.equal(
    formatShow(view({ state: "present", path: "/w/crd_x", base: fetched }))[3],
    "workspace /w/crd_x · present · base 0123456789ab from HEAD fetched from https://***@github.com/o/r.git",
  );
  const local = showBaseOf({ repo: "/src/proj", branch: "transit/crd_x", baseCommit: sha, startPoint: "main", origin: "x" });
  assert.equal(formatShow(view({ state: "missing", path: "/w/crd_x", base: local }))[3], "workspace /w/crd_x · missing · base 0123456789ab from main in /src/proj");
  // A git-worktree record carries the same keys.
  const worktree = showBaseOf({ repo: "/src/proj", branch: "transit/crd_x", baseCommit: sha, startPoint: "HEAD", createdBranch: "true" });
  assert.equal(formatShow(view({ state: "present", path: "/w/crd_x", base: worktree }))[3], "workspace /w/crd_x · present · base 0123456789ab from HEAD in /src/proj");
  // No base: as before; foreign: never a base.
  assert.equal(showBaseOf({}), null);
  assert.equal(formatShow(view({ state: "present", path: "/w/crd_x", base: null }))[3], "workspace /w/crd_x · present");
  assert.equal(formatShow(view({ state: "foreign", path: "/w/crd_x", base: local }))[3], "workspace /w/crd_x · foreign");
});
