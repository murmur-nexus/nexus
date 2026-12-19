// A stage with `release_workspace: true` gives a card's workspace back: each
// tick tears it down through its provider's own teardown, frees its budget place
// for a dispatch in the same tick, and records where it was. A provider's refusal
// keeps the workspace and raises a person once per resolve. Real /bin/sh scripts,
// real git for the git-clone provider.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService, type Card, type Lease } from "../src/transit/board/index.js";
import { defaultInterventionDeps, defaultRunScript, type InterventionContext } from "../src/transit/intervene/context.js";
import { formatShow, loadShow, utcMinute } from "../src/transit/intervene/read.js";
import { providerKey, type Preset } from "../src/transit/preset/index.js";
import {
  createTickEngine,
  formatEntry,
  formatQuiet,
  keptBranchOf,
  keptReason,
  presetProviders,
  releaseCandidates,
  releasedProviders,
  releaseWorkspaces,
  WorkspaceHolders,
  type TickEngine,
  type TickEntry,
} from "../src/transit/run/index.js";
import { chatHolds, holdCardForChat } from "../src/transit/run/chatHold.js";
import { createWorkspaceProvider, type WorkspaceProvider } from "../src/transit/workspace/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli, NO_EFFECTS, setStageKeys } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type StageSpec } from "./support/transitRun.js";

// Every git in this process, the providers' and the scripts', runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-release-git-")));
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

const RELEASE_STAGES = (build: StageSpec["script"] = true, release = true): StageSpec[] => [
  { name: "Backlog", roster: null },
  { name: "Build", script: build, reverseUnattended: true },
  { name: "Done", roster: null, ...(release ? { releaseWorkspace: true } : {}) },
];

/**
 * Build's apply: a commit of note.txt in the clone, then, unless the card's title
 * is `unpushed`, the remote-tracking ref a capsule's tool-github sets after a push.
 * A title of `dirty` also leaves an untracked stray.txt.
 */
const GIT_BUILD = [
  'cd "$workspace"',
  'printf "%s\\n" "$title" > note.txt',
  "git add note.txt",
  'git commit -qm "$title"',
  'if [ "$title" != unpushed ]; then git update-ref "refs/remotes/origin/transit/$card_id" HEAD; fi',
  'if [ "$title" = dirty ]; then echo stray > stray.txt; fi',
].join("\n");

async function setup(spec: Partial<RunProjectSpec> & { stages: StageSpec[] }) {
  const project = makeRunProject(spec);
  made.push(project.dir, project.workspaceRoot, project.otherWorkspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const engine = (opts: { preset?: Preset; workspace?: typeof createWorkspaceProvider } = {}) =>
    createTickEngine({
      board,
      preset: opts.preset ?? preset,
      projectDir: project.dir,
      launcher: fakeLauncher(),
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: PASSING_PREFLIGHT,
      ...(opts.workspace === undefined ? {} : { workspace: opts.workspace }),
    });
  return { project, board, preset, engine };
}

/** A source checkout for the git-clone provider, and the base its clones go under. */
function source(): { repo: TestRepo; base: string } {
  const repo = makeRepo("release");
  made.push(repo.parent);
  return { repo, base: path.join(repo.parent, "clones") };
}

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

const has = (kind: TickEntry["kind"], cardId?: string) => (all: TickEntry[]) =>
  all.some((e) => e.kind === kind && (cardId === undefined || ("cardId" in e && e.cardId === cardId)));

function of<K extends TickEntry["kind"]>(entries: TickEntry[], kind: K): Extract<TickEntry, { kind: K }>[] {
  return entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

async function eventsOf(board: BoardService, cardId: string, kind: string): Promise<BoardEvent[]> {
  return (await board.listEvents({ cardId })).filter((e) => e.kind === kind);
}

function recordFile(root: string, cardId: string): string {
  return path.join(root, ".nexus-transit", `${cardId}.json`);
}

function showContext(board: BoardService, preset: Preset | null, projectDir: string): InterventionContext {
  return { board, preset, projectDir, command: "show", actor: "test", deps: { ...defaultInterventionDeps(), ...NO_EFFECTS } };
}

async function showLines(board: BoardService, preset: Preset | null, projectDir: string, cardId: string): Promise<string[]> {
  return formatShow(await loadShow(showContext(board, preset, projectDir), await board.getCard(cardId)));
}

// ── tmpdir: the budget place comes back ─────────────────────────────────────

test("S2: a card reaching a release stage has its workspace torn down, and the card waiting on the budget runs", async () => {
  const { project, board, engine } = await setup({ stages: RELEASE_STAGES(), workspaceBudget: 1 });
  try {
    const [one, two] = await seedCards(board, [
      { title: "First", stage: "Build" },
      { title: "Second", stage: "Build" },
    ]);
    const e = await engine();
    const first = (await e.tick()).entries;
    const ws = of(first, "dispatched").find((d) => d.cardId === one.cardId)?.workspace;
    assert.ok(ws, first.map(formatEntry).join("\n"));
    assert.ok(of(first, "waiting").some((w) => w.cardId === two.cardId && w.rule === "workspace-budget"));

    const all = await tickUntil(e, has("released", one.cardId), "release of card 1");
    const released = of(all, "released");
    assert.deepEqual(released, [{ kind: "released", cardId: one.cardId, number: 1, stage: "Done", path: ws, provider: "tmpdir" }]);
    assert.equal(formatEntry(released[0]), `released   card 1  Done  workspace ${ws} removed`);
    assert.equal(fs.existsSync(ws), false);
    assert.equal(fs.existsSync(recordFile(project.workspaceRoot, one.cardId)), false);

    const events = await eventsOf(board, one.cardId, "workspace-released");
    assert.equal(events.length, 1);
    assert.equal(events[0].needsHuman, false);
    const payload = events[0].payload as Record<string, unknown>;
    assert.deepEqual(Object.keys(payload).sort(), ["actor", "detail", "kept", "kind", "path", "provisionedAt", "provisionedBy", "stage"]);
    assert.deepEqual(
      { stage: payload.stage, path: payload.path, kind: payload.kind, provisionedBy: payload.provisionedBy, kept: payload.kept, actor: payload.actor },
      { stage: "Done", path: ws, kind: "tmpdir", provisionedBy: "Build", kept: [], actor: dmn(1) },
    );
    assert.equal(typeof payload.provisionedAt, "number");

    // Card 2 was dispatched in the release's tick or the one after, never refused by the budget again.
    const after = all.slice(all.indexOf(released[0]));
    const more = after.some((x) => x.kind === "dispatched" && x.cardId === two.cardId) ? after : [...after, ...(await e.tick()).entries];
    assert.ok(more.some((x) => x.kind === "dispatched" && x.cardId === two.cardId), more.map(formatEntry).join("\n"));
    assert.ok(!more.some((x) => x.kind === "waiting" && x.cardId === two.cardId), more.map(formatEntry).join("\n"));
    await e.drain();
  } finally {
    await board.close();
  }
});

test("S3 control: without release_workspace the workspace stays, nothing is written, and the next card waits on the budget", async () => {
  const { project, board, engine } = await setup({ stages: RELEASE_STAGES(true, false), workspaceBudget: 1 });
  try {
    const [one, two] = await seedCards(board, [
      { title: "First", stage: "Build" },
      { title: "Second", stage: "Build" },
    ]);
    const e = await engine();
    const all = await tickUntil(e, has("advanced", one.cardId), "card 1 reaching Done");
    const ws = of(all, "dispatched")[0].workspace!;
    const waits = of([...all, ...(await e.tick()).entries], "waiting").filter((w) => w.cardId === two.cardId);
    assert.ok(waits.length > 0);
    assert.ok(
      waits.at(-1)!.reason.startsWith('workspace-budget: the tmpdir workspace provider holds 1 of 1 workspaces (budget); held by #1 "First" (Done)'),
      waits.at(-1)!.reason,
    );
    assert.equal(of(all, "released").length + of(all, "kept").length, 0);
    assert.equal(fs.existsSync(ws), true);
    assert.equal(fs.existsSync(recordFile(project.workspaceRoot, one.cardId)), true);
    assert.deepEqual(await eventsOf(board, one.cardId, "workspace-released"), []);
  } finally {
    await board.close();
  }
});

test("a preset with no release_workspace stage asks no provider anything in the release pass", async () => {
  const { project, board, engine } = await setup({ stages: RELEASE_STAGES(true, false) });
  try {
    const [card] = await seedCards(board, [{ title: "Done already", stage: "Done" }]);
    const provider = (await createWorkspaceProvider({ type: "tmpdir", config: { root: project.workspaceRoot } }, { projectDir: project.dir }))!;
    const { handle } = await provider.provision({ cardId: card.cardId, stage: "Build" });
    let describes = 0;
    const counting: typeof createWorkspaceProvider = async (spec, ctx) => {
      const made = (await createWorkspaceProvider(spec, ctx))!;
      return new Proxy(made, {
        get(target, key, receiver) {
          if (key === "describe") return (h: Parameters<WorkspaceProvider["describe"]>[0]) => (describes++, target.describe(h));
          return Reflect.get(target, key, receiver);
        },
      });
    };
    const e = await engine({ workspace: counting });
    assert.deepEqual((await e.tick()).entries, []);
    assert.equal(describes, 0);
    assert.equal(fs.existsSync(handle.path), true);
  } finally {
    await board.close();
  }
});

// ── git-clone: the provider decides ─────────────────────────────────────────

test("S4: a clean, pushed clone is torn down, its branch and base recorded; the source is unchanged and show says where it was", async () => {
  const { repo, base } = source();
  const { project, board, preset, engine } = await setup({ stages: RELEASE_STAGES({ apply: GIT_BUILD }), gitClone: { repo: repo.dir, base } });
  try {
    const sourceBefore = [repo.git(["rev-parse", "HEAD"]), repo.git(["status", "--porcelain"]), repo.git(["for-each-ref"])];
    const [card] = await seedCards(board, [{ title: "pushed", stage: "Build" }]);
    const e = await engine();
    const all = await tickUntil(e, has("released", card.cardId), "release");
    const ws = path.join(base, card.cardId);
    assert.equal(of(all, "dispatched")[0].workspace, ws);
    assert.deepEqual(of(all, "released"), [{ kind: "released", cardId: card.cardId, number: 1, stage: "Done", path: ws, provider: "git-clone" }]);
    assert.equal(fs.existsSync(ws), false);
    assert.equal(fs.existsSync(recordFile(base, card.cardId)), false);
    assert.deepEqual([repo.git(["rev-parse", "HEAD"]), repo.git(["status", "--porcelain"]), repo.git(["for-each-ref"])], sourceBefore);

    const [event] = await eventsOf(board, card.cardId, "workspace-released");
    const payload = event.payload as { kind: string; detail: Record<string, string>; provisionedBy: string };
    assert.equal(payload.kind, "git-clone");
    assert.equal(payload.provisionedBy, "Build");
    assert.equal(payload.detail.branch, `transit/${card.cardId}`);
    assert.equal(payload.detail.baseCommit, sourceBefore[0]);
    assert.match(payload.detail.head, /^[0-9a-f]{40}$/);

    const lines = await showLines(board, preset, project.dir, card.cardId);
    assert.ok(lines.includes(`workspace released ${utcMinute(event.at)} · was ${ws}`), lines.join("\n"));
    // Without a preset, the event alone says it.
    assert.ok((await showLines(board, null, project.dir, card.cardId)).includes(`workspace released ${utcMinute(event.at)} · was ${ws}`));
    const shown = await cli(project.dir, ["show", "1"]);
    assert.ok(shown.out.includes(`workspace released ${utcMinute(event.at)} · was ${ws}\n`), shown.out + shown.err);
  } finally {
    await board.close();
  }
});

test("S5: an unpushed clone is kept, raises a person once per resolve, keeps its budget place, and goes once pushed and resolved", async () => {
  const { repo, base } = source();
  const { project, board, engine } = await setup({
    stages: RELEASE_STAGES({ apply: GIT_BUILD }),
    gitClone: { repo: repo.dir, base },
    workspaceBudget: 1,
  });
  try {
    const [card, next] = await seedCards(board, [
      { title: "unpushed", stage: "Build" },
      { title: "pushed", stage: "Build" },
    ]);
    const ws = path.join(base, card.cardId);
    const e = await engine();
    const all = await tickUntil(e, has("kept", card.cardId), "kept");
    const head = repo.git(["rev-parse", "HEAD"], ws);
    assert.equal(fs.existsSync(recordFile(base, card.cardId)), true);
    const kept = of(all, "kept");
    assert.equal(kept.length, 1);
    assert.equal(kept[0].refusal, "unpushed");
    assert.match(kept[0].message, /^workspace .* has 1 unpushed commit\(s\) on /);
    assert.equal(formatEntry(kept[0]), `kept       card 1  Done  workspace ${ws} kept: ${kept[0].message}`);

    // The provider's own words, verbatim: a provider of its own refuses the same way.
    const provider = (await createWorkspaceProvider({ type: "git-clone", config: { repo: repo.dir, base } }, { projectDir: project.dir }))!;
    const again = await provider.teardown(provider.locate({ cardId: card.cardId, stage: "Done" }));
    assert.equal(again.outcome, "refused");
    assert.equal(again.outcome === "refused" ? again.message : "", kept[0].message);

    const events = await eventsOf(board, card.cardId, "workspace-kept");
    assert.equal(events.length, 1);
    assert.equal(events[0].needsHuman, true);
    assert.equal(events[0].reason, keptReason({ number: 1, kind: "git-clone", path: ws, stage: "Done", message: kept[0].message }));
    assert.ok(events[0].reason!.includes(kept[0].message));
    assert.ok(events[0].reason!.includes("nexus transit resolve 1"));
    const payload = events[0].payload as Record<string, unknown>;
    assert.deepEqual(
      { stage: payload.stage, path: payload.path, kind: payload.kind, refusal: payload.refusal, message: payload.message },
      { stage: "Done", path: ws, kind: "git-clone", refusal: "unpushed", message: kept[0].message },
    );
    assert.deepEqual((await board.needsHuman({ cardId: card.cardId })).map((i) => i.kind), ["workspace-kept"]);
    const status = await cli(project.dir, ["status"]);
    assert.match(status.out, /card 1 /);

    // Two more ticks: no second raise, the clone untouched, and card 2 still waits on the budget card 1 holds.
    const later = [...(await e.tick()).entries, ...(await e.tick()).entries];
    assert.equal(of(later, "kept").length, 0, later.map(formatEntry).join("\n"));
    assert.equal((await eventsOf(board, card.cardId, "workspace-kept")).length, 1);
    assert.equal(repo.git(["rev-parse", "HEAD"], ws), head);
    const waiting = of(later, "waiting").filter((w) => w.cardId === next.cardId);
    assert.ok(waiting.length > 0 && waiting.every((w) => w.rule === "workspace-budget"), later.map(formatEntry).join("\n"));

    repo.git(["update-ref", `refs/remotes/origin/transit/${card.cardId}`, "HEAD"], ws);
    await board.resolveNeedsHuman(card.cardId, { actor: "test" });
    const freed = (await e.tick()).entries;
    assert.deepEqual(of(freed, "released").map((r) => r.cardId), [card.cardId], freed.map(formatEntry).join("\n"));
    assert.equal(fs.existsSync(ws), false);
    assert.ok(freed.some((x) => x.kind === "dispatched" && x.cardId === next.cardId), freed.map(formatEntry).join("\n"));
    await e.drain();
  } finally {
    await board.close();
  }
});

test("S6: a clone with an untracked file is kept as dirty, naming the file, which stays", async () => {
  const { repo, base } = source();
  const { board, engine } = await setup({ stages: RELEASE_STAGES({ apply: GIT_BUILD }), gitClone: { repo: repo.dir, base } });
  try {
    const [card] = await seedCards(board, [{ title: "dirty", stage: "Build" }]);
    const e = await engine();
    const all = await tickUntil(e, has("kept", card.cardId), "kept");
    const ws = path.join(base, card.cardId);
    const [kept] = of(all, "kept");
    assert.equal(kept.refusal, "dirty");
    assert.match(kept.message, /uncommitted changes in 1 path\(s\): stray\.txt/);
    const [event] = await eventsOf(board, card.cardId, "workspace-kept");
    assert.deepEqual((event.payload as { paths: string[] }).paths, ["stray.txt"]);
    assert.equal(fs.readFileSync(path.join(ws, "stray.txt"), "utf8"), "stray\n");
  } finally {
    await board.close();
  }
});

// ── Holds ───────────────────────────────────────────────────────────────────

/** A card seeded in Done with a provisioned tmpdir workspace, as one that arrived before the key did. */
async function inDone(stages: StageSpec[] = RELEASE_STAGES()) {
  const s = await setup({ stages });
  const [card] = await seedCards(s.board, [{ title: "Arrived", stage: "Done" }]);
  const provider = (await createWorkspaceProvider({ type: "tmpdir", config: { root: s.project.workspaceRoot } }, { projectDir: s.project.dir }))!;
  const { handle } = await provider.provision({ cardId: card.cardId, stage: "Build" });
  return { ...s, card, ws: handle.path };
}

test("S7: a live chat hold keeps the card out of the pass; once left, the next tick releases it and leaves no hold", async () => {
  const { board, engine, card, ws } = await inDone();
  try {
    const held = holdCardForChat(board, card.cardId);
    assert.equal(held.kind, "held");
    const e = await engine();
    const first = (await e.tick()).entries;
    assert.deepEqual([...of(first, "released"), ...of(first, "kept")], []);
    assert.equal(fs.existsSync(ws), true);
    assert.deepEqual(await eventsOf(board, card.cardId, "workspace-released"), []);
    if (held.kind === "held") held.hold.release();
    assert.deepEqual(of((await e.tick()).entries, "released").map((r) => r.cardId), [card.cardId]);
    assert.equal(fs.existsSync(ws), false);
    assert.deepEqual(fs.readdirSync(path.join(board.paths.dir, "chat-holds")).filter((n) => !n.startsWith(".")), []);
  } finally {
    await board.close();
  }
});

test("S7: a live lease keeps the card out of the pass; once released, the next tick releases the workspace", async () => {
  const { board, engine, card, ws } = await inDone();
  try {
    const claim = await board.claim({ cardId: card.cardId, track: "Done", daemonId: dmn(9), ttlMs: 60_000, capsules: 0 });
    assert.ok(claim.claimed);
    const e = await engine();
    assert.deepEqual(of((await e.tick()).entries, "released"), []);
    assert.equal(fs.existsSync(ws), true);
    if (claim.claimed) await board.release(claim.run);
    assert.deepEqual(of((await e.tick()).entries, "released").map((r) => r.cardId), [card.cardId]);
    assert.equal(fs.existsSync(ws), false);
  } finally {
    await board.close();
  }
});

test("the release holds the card's chat hold while it tears down, and a teardown that throws is kept with refusal error", async () => {
  const { project, board, preset, card, ws } = await inDone();
  try {
    const real = (await createWorkspaceProvider({ type: "tmpdir", config: { root: project.workspaceRoot } }, { projectDir: project.dir }))!;
    let heldDuring: boolean | null = null;
    const watching = new Proxy(real, {
      get(target, key, receiver) {
        if (key === "teardown") {
          return (h: Parameters<WorkspaceProvider["teardown"]>[0]) => {
            heldDuring = chatHolds(board).get(card.cardId)?.pid === process.pid;
            return target.teardown(h);
          };
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const opts = { board, preset, actor: "test", inFlight: new Set<string>() };
    const failing = new Proxy(real, {
      get: (target, key, receiver) => (key === "teardown" ? async () => assert.fail("boom") : Reflect.get(target, key, receiver)),
    });
    const kept = await releaseWorkspaces({ ...opts, providerFor: async () => failing });
    assert.deepEqual(kept.map((e) => e.kind === "kept" && [e.refusal, e.message]), [["error", "boom"]]);
    assert.equal(fs.existsSync(ws), true);
    assert.deepEqual((await board.needsHuman({ cardId: card.cardId })).map((i) => i.kind), ["workspace-kept"]);
    assert.deepEqual(await releaseWorkspaces({ ...opts, providerFor: async () => watching }), []);
    await board.resolveNeedsHuman(card.cardId, { actor: "test" });
    const released = await releaseWorkspaces({ ...opts, providerFor: async () => watching });
    assert.deepEqual(released.map((e) => e.kind), ["released"]);
    assert.equal(heldDuring, true);
    assert.equal(chatHolds(board).size, 0);
  } finally {
    await board.close();
  }
});

test("existing cards: a card already in Done holding a workspace is released at the first tick after usePreset adds the key", async () => {
  const { project, board, engine, card, ws } = await inDone(RELEASE_STAGES(true, false));
  try {
    const e = await engine();
    assert.deepEqual((await e.tick()).entries, []);
    assert.equal(fs.existsSync(ws), true);
    setStageKeys(project.presetFile, { Done: { release_workspace: true } });
    e.usePreset(await loadTestPreset(project.presetFile));
    assert.deepEqual(of((await e.tick()).entries, "released").map((r) => r.cardId), [card.cardId]);
    assert.equal(fs.existsSync(ws), false);
  } finally {
    await board.close();
  }
});

// ── Going back ──────────────────────────────────────────────────────────────

test("S8: moved back after a release, the card gets a fresh clone from the source's new head, and a second release is recorded", async () => {
  const { repo, base } = source();
  const { project, board, preset, engine } = await setup({ stages: RELEASE_STAGES({ apply: GIT_BUILD }), gitClone: { repo: repo.dir, base } });
  try {
    const [card] = await seedCards(board, [{ title: "pushed", stage: "Build" }]);
    const ws = path.join(base, card.cardId);
    const e = await engine();
    await tickUntil(e, has("released", card.cardId), "first release");

    fs.writeFileSync(path.join(repo.dir, "c.txt"), "c\n");
    repo.git(["add", "c.txt"]);
    repo.git(["commit", "-q", "-m", "c"]);
    const newHead = repo.git(["rev-parse", "HEAD"]);
    const moved = await cli(project.dir, ["mv", "1", "Build", "--yes"], { interventions: { runScript: defaultRunScript } });
    assert.equal(moved.code, 0, moved.err + moved.out);
    assert.equal((await board.getCard(card.cardId)).stage, "Build");

    const dispatched = of((await e.tick()).entries, "dispatched");
    assert.deepEqual(dispatched.map((d) => d.workspace), [ws]);
    const record = JSON.parse(fs.readFileSync(recordFile(base, card.cardId), "utf8")) as { detail: Record<string, string> };
    assert.equal(record.detail.baseCommit, newHead);
    assert.ok((await showLines(board, preset, project.dir, card.cardId)).includes(`workspace ${ws} · present · base ${newHead.slice(0, 12)} from HEAD in ${repo.dir}`));

    await tickUntil(e, has("released", card.cardId), "second release");
    const events = await eventsOf(board, card.cardId, "workspace-released");
    assert.equal(events.length, 2);
    assert.equal((events[1].payload as { detail: Record<string, string> }).detail.baseCommit, newHead);
  } finally {
    await board.close();
  }
});

// ── keep_branch: a board that never pushes (1bb37af1) ─────────────────────

const KEEP_STAGES = (build: StageSpec["script"] = { apply: GIT_BUILD }, release: StageSpec["releaseWorkspace"] = { keep_branch: "source" }): StageSpec[] => [
  { name: "Backlog", roster: null },
  { name: "Build", script: build, reverseUnattended: true },
  { name: "Done", roster: null, releaseWorkspace: release },
];

/** GIT_BUILD, appending to note.txt, so a second visit to Build has something to commit. */
const GIT_BUILD_APPEND = GIT_BUILD.replace('> note.txt', '>> note.txt');

test("keep_branch S1: a card at Done with unpushed commits ends with its branch in the source checkout, its clone gone and its budget place free", async () => {
  const { repo, base } = source();
  const { project, board, preset, engine } = await setup({ stages: KEEP_STAGES(), gitClone: { repo: repo.dir, base }, workspaceBudget: 1 });
  try {
    const sourceBefore = [repo.git(["rev-parse", "HEAD"]), repo.git(["symbolic-ref", "HEAD"]), repo.git(["status", "--porcelain", "--untracked-files=all"])];
    const [one, two] = await seedCards(board, [
      { title: "unpushed", stage: "Build" },
      { title: "unpushed", stage: "Build" },
    ]);
    const ws = path.join(base, one.cardId);
    const ref = `refs/heads/transit/${one.cardId}`;
    const e = await engine();
    const all = await tickUntil(e, has("released", one.cardId), "release of card 1");
    assert.equal(of(all, "kept").length, 0, all.map(formatEntry).join("\n"));
    const tip = repo.git(["rev-parse", ref]);
    assert.equal(repo.git(["log", "--format=%s", "-1", ref]), "unpushed");
    const keptBranch = { ref, commit: tip, repo: repo.dir };
    const released = of(all, "released");
    assert.deepEqual(released, [{ kind: "released", cardId: one.cardId, number: 1, stage: "Done", path: ws, provider: "git-clone", keptBranch }]);
    assert.equal(formatEntry(released[0]), `released   card 1  Done  workspace ${ws} removed; work kept on ${ref} at ${tip.slice(0, 12)} in ${repo.dir}`);
    assert.equal(fs.existsSync(ws), false);
    assert.equal(fs.existsSync(recordFile(base, one.cardId)), false);
    assert.deepEqual([repo.git(["rev-parse", "HEAD"]), repo.git(["symbolic-ref", "HEAD"]), repo.git(["status", "--porcelain", "--untracked-files=all"])], sourceBefore);

    const [event] = await eventsOf(board, one.cardId, "workspace-released");
    const payload = event.payload as Record<string, unknown>;
    assert.deepEqual(payload.keptBranch, keptBranch);
    assert.deepEqual(Object.keys(payload).sort(), ["actor", "detail", "kept", "keptBranch", "kind", "path", "provisionedAt", "provisionedBy", "stage"]);
    assert.deepEqual(await eventsOf(board, one.cardId, "workspace-kept"), []);
    assert.deepEqual(await board.needsHuman(), []);

    const line = `workspace released ${utcMinute(event.at)} · was ${ws} · work kept on ${ref} at ${tip.slice(0, 12)} in ${repo.dir}`;
    assert.ok((await showLines(board, preset, project.dir, one.cardId)).includes(line));
    const shown = await cli(project.dir, ["show", "1"]);
    assert.ok(shown.out.includes(`${line}\n`), shown.out + shown.err);

    // Card 2 had waited on the budget; now it runs, and is released the same way.
    const rest = [...all, ...(await tickUntil(e, has("released", two.cardId), "release of card 2"))];
    assert.ok(rest.some((x) => x.kind === "dispatched" && x.cardId === two.cardId), rest.map(formatEntry).join("\n"));
    assert.equal(repo.git(["log", "--format=%s", "-1", `refs/heads/transit/${two.cardId}`]), "unpushed");
    assert.deepEqual(fs.readdirSync(base), [".nexus-transit"]);
    await e.drain();
  } finally {
    await board.close();
  }
});

test("keep_branch S2 control: with release_workspace: true the unpushed clone is kept, no source ref is written, and card 2 waits on the budget", async () => {
  const { repo, base } = source();
  const { board, engine } = await setup({ stages: KEEP_STAGES({ apply: GIT_BUILD }, true), gitClone: { repo: repo.dir, base }, workspaceBudget: 1 });
  try {
    const refsBefore = repo.git(["for-each-ref"]);
    const [one, two] = await seedCards(board, [
      { title: "unpushed", stage: "Build" },
      { title: "unpushed", stage: "Build" },
    ]);
    const e = await engine();
    const all = await tickUntil(e, has("kept", one.cardId), "kept");
    assert.deepEqual(of(all, "kept").map((k) => k.refusal), ["unpushed"]);
    assert.equal(of(all, "released").length, 0);
    assert.ok(fs.existsSync(path.join(base, one.cardId)));
    assert.equal(repo.git(["for-each-ref"]), refsBefore, "no source ref");
    const later = (await e.tick()).entries;
    const waiting = [...all, ...later].filter((x) => x.kind === "waiting" && x.cardId === two.cardId);
    assert.ok(waiting.length > 0 && waiting.every((w) => w.kind === "waiting" && w.rule === "workspace-budget"), later.map(formatEntry).join("\n"));
    assert.ok(![...all, ...later].some((x) => x.kind === "dispatched" && x.cardId === two.cardId));
    await e.drain();
  } finally {
    await board.close();
  }
});

test("keep_branch S3: a fetch git refuses keeps the clone and raises a person with git's words", async () => {
  const { repo, base } = source();
  const { project, board, engine } = await setup({ stages: KEEP_STAGES(), gitClone: { repo: repo.dir, base } });
  try {
    const [card] = await seedCards(board, [{ title: "unpushed", stage: "Build" }]);
    const ws = path.join(base, card.cardId);
    const branch = `transit/${card.cardId}`;
    const ref = `refs/heads/${branch}`;
    // The source already holds the ref, on a commit the card's branch will lack.
    const diverged = repo.git(["commit-tree", "-p", "HEAD", "-m", "elsewhere", "HEAD^{tree}"]);
    repo.git(["update-ref", ref, diverged]);

    const e = await engine();
    const all = await tickUntil(e, has("kept", card.cardId), "kept");
    const [kept] = of(all, "kept");
    assert.equal(kept.refusal, "keep-branch");
    assert.ok(kept.message.startsWith(`workspace ${ws}: its branch ${branch} could not be kept in ${repo.dir} as ${ref}: `), kept.message);
    assert.match(kept.message, /\[rejected\].*non-fast-forward/);
    assert.ok(kept.message.endsWith(`; make ${ref} free to take it (not checked out, and holding no commits ${branch} lacks), then tear it down again`));
    assert.equal(formatEntry(kept), `kept       card 1  Done  workspace ${ws} kept: ${kept.message}`);
    assert.equal(repo.git(["rev-parse", ref]), diverged, "the source ref is untouched");
    assert.ok(fs.existsSync(ws));
    const [event] = await eventsOf(board, card.cardId, "workspace-kept");
    assert.equal((event.payload as { refusal: string }).refusal, "keep-branch");
    assert.equal(event.reason, keptReason({ number: 1, kind: "git-clone", path: ws, stage: "Done", message: kept.message }));
    assert.deepEqual((await board.needsHuman({ cardId: card.cardId })).map((i) => i.kind), ["workspace-kept"]);
    assert.equal(of((await e.tick()).entries, "kept").length, 0, "one raise per resolve");

    repo.git(["update-ref", "-d", ref]);
    const resolved = await cli(project.dir, ["resolve", "1"]);
    assert.equal(resolved.code, 0, resolved.err + resolved.out);
    const freed = (await e.tick()).entries;
    const tip = repo.git(["rev-parse", ref]);
    assert.deepEqual(of(freed, "released"), [
      { kind: "released", cardId: card.cardId, number: 1, stage: "Done", path: ws, provider: "git-clone", keptBranch: { ref, commit: tip, repo: repo.dir } },
    ]);
    assert.equal(fs.existsSync(ws), false);
    assert.equal(repo.git(["log", "--format=%s", "-1", ref]), "unpushed");
    await e.drain();
  } finally {
    await board.close();
  }
});

test("keep_branch S6: moved back, the next clone starts from the kept branch, and finishing again fast-forwards it", async () => {
  const { repo, base } = source();
  const { project, board, preset, engine } = await setup({ stages: KEEP_STAGES({ apply: GIT_BUILD_APPEND }), gitClone: { repo: repo.dir, base } });
  try {
    const [card] = await seedCards(board, [{ title: "unpushed", stage: "Build" }]);
    const ws = path.join(base, card.cardId);
    const ref = `refs/heads/transit/${card.cardId}`;
    const e = await engine();
    await tickUntil(e, has("released", card.cardId), "first release");
    const first = repo.git(["rev-parse", ref]);
    // The source moves on; the card goes on from its own work.
    fs.writeFileSync(path.join(repo.dir, "c.txt"), "c\n");
    repo.git(["add", "c.txt"]);
    repo.git(["commit", "-q", "-m", "c"]);

    const moved = await cli(project.dir, ["mv", "1", "Build", "--yes"], { interventions: { runScript: defaultRunScript } });
    assert.equal(moved.code, 0, moved.err + moved.out);
    const dispatched = of((await e.tick()).entries, "dispatched");
    assert.deepEqual(dispatched.map((d) => d.workspace), [ws]);
    const record = JSON.parse(fs.readFileSync(recordFile(base, card.cardId), "utf8")) as { detail: Record<string, string> };
    assert.equal(record.detail.baseCommit, first);
    assert.equal(record.detail.startPoint, ref);
    assert.equal(repo.git(["merge-base", "--is-ancestor", first, "HEAD"], ws), "");
    assert.ok((await showLines(board, preset, project.dir, card.cardId)).includes(`workspace ${ws} · present · base ${first.slice(0, 12)} from ${ref} in ${repo.dir}`));

    const all = await tickUntil(e, has("released", card.cardId), "second release");
    const second = repo.git(["rev-parse", ref]);
    assert.notEqual(second, first);
    assert.equal(repo.git(["rev-parse", `${second}~1`]), first, "a fast-forward of the kept ref");
    assert.equal(repo.git(["log", "--format=%s", "-2", ref]), "unpushed\nunpushed");
    assert.equal(repo.git(["show", `${ref}:note.txt`]), "unpushed\nunpushed");
    assert.equal(of(all, "released")[0].keptBranch?.commit, second);
    const events = await eventsOf(board, card.cardId, "workspace-released");
    assert.equal(events.length, 2);
    assert.equal((events[1].payload as { keptBranch: { commit: string } }).keptBranch.commit, second);
    await e.drain();
  } finally {
    await board.close();
  }
});

test("keptBranchOf: the latest release's well-formed keptBranch, unless restart ran since; newest last, as the board lists them", () => {
  const kb = { ref: "refs/heads/transit/c1", commit: "a".repeat(40), repo: "/p" };
  const released = (keptBranch?: unknown) => ({ kind: "workspace-released", payload: keptBranch === undefined ? { path: "/w" } : { path: "/w", keptBranch } });
  const restarted = { kind: "card-restarted", payload: {} };
  const other = { kind: "card-moved", payload: {} };
  assert.equal(keptBranchOf([]), null);
  assert.equal(keptBranchOf([other]), null);
  assert.deepEqual(keptBranchOf([released(kb)]), kb);
  assert.deepEqual(keptBranchOf([released(kb), other]), kb, "later events of other kinds do not matter");
  assert.equal(keptBranchOf([released(kb), released()]), null, "the latest release kept no branch");
  assert.deepEqual(keptBranchOf([released(), released(kb)]), kb);
  assert.equal(keptBranchOf([released(kb), restarted]), null, "restart since the release");
  assert.deepEqual(keptBranchOf([restarted, released(kb)]), kb, "a release after restart");
  assert.equal(keptBranchOf([restarted]), null);
  for (const bad of [null, "refs/heads/x", [], {}, { ...kb, ref: "" }, { ...kb, commit: 1 }, { ref: kb.ref, commit: kb.commit }, { ...kb, repo: null }]) {
    assert.equal(keptBranchOf([released(bad)]), null, JSON.stringify(bad));
  }
  assert.deepEqual(keptBranchOf([released({ ...kb, extra: 1 })]), kb, "only ref, commit and repo are kept");
  assert.equal(keptBranchOf([{ kind: "workspace-released", payload: null }]), null);
});

// ── Pure parts ──────────────────────────────────────────────────────────────

test("releaseCandidates: release stages only, nothing holding the card, no open workspace-kept item; by stage, position, number", async () => {
  const p = makeRunProject({
    stages: [{ name: "Build", script: true }, { name: "Done", roster: null, releaseWorkspace: true }, { name: "Shelf", roster: null, releaseWorkspace: true }],
  });
  made.push(p.dir, p.workspaceRoot);
  const preset = await loadTestPreset(p.presetFile);
  let n = 0;
  const card = (stage: string, position: number, extra: Partial<Card> = {}): Card =>
    ({ cardId: `c${++n}`, number: n, stage, position, archivedAt: null, running: false, ...extra }) as Card;
  const cards = [
    card("Shelf", 1),
    card("Done", 2),
    card("Done", 1),
    card("Build", 1),
    card("Done", 3, { archivedAt: 1 }),
    card("Done", 4, { running: true }),
    card("Done", 5),
    card("Done", 6),
    card("Done", 7),
    card("Done", 8),
    card("Done", 1),
  ];
  const live = [{ cardId: "c7", track: "Done" } as Lease];
  const got = releaseCandidates({
    preset,
    cards,
    live,
    open: [
      { cardId: "c8", kind: "workspace-kept" },
      { cardId: "c2", kind: "card-stalled" },
    ],
    chatHeld: new Map([["c9", { pid: 1, startToken: null, cardId: "c9", startedAt: 0 }]]),
    inFlight: new Set(["c10"]),
  });
  assert.deepEqual(got.map((c) => c.cardId), ["c3", "c11", "c2", "c1"]);
  assert.deepEqual(presetProviders(preset).map((s) => s.type), ["tmpdir"]);
  const none = await loadTestPreset(makeRunProject({ stages: [{ name: "Done", roster: null }] }).presetFile);
  assert.deepEqual(releaseCandidates({ preset: none, cards, live: [], open: [], chatHeld: new Map(), inFlight: new Set() }), []);
});

test("formatEntry and formatQuiet for released and kept, and keptReason's words", () => {
  const ref = { cardId: "c1", number: 4, stage: "Done" };
  assert.equal(formatEntry({ kind: "released", ...ref, path: "/w/c1", provider: "git-clone" }), "released   card 4  Done  workspace /w/c1 removed");
  assert.equal(
    formatEntry({ kind: "kept", ...ref, path: "/w/c1", refusal: "dirty", message: "workspace /w/c1 has uncommitted changes" }),
    "kept       card 4  Done  workspace /w/c1 kept: workspace /w/c1 has uncommitted changes",
  );
  assert.equal(formatQuiet({}), "quiet      0 dispatched, 0 advanced, 0 completed, 0 stalled");
  assert.equal(formatQuiet({ released: 2, kept: 1 }), "quiet      0 dispatched, 0 advanced, 0 completed, 0 stalled, 2 released, 1 kept");
  assert.equal(
    keptReason({ number: 4, kind: "git-clone", path: "/w/c1", stage: "Done", message: "it is dirty" }),
    "card 4's git-clone workspace /w/c1 was kept when it entered Done: it is dirty. Once that is dealt with, run nexus transit resolve 4; the next pass tears it down again.",
  );
});

// ── A script stage that works in a provider of its own ─────────────────────

/** A gate file a held-open script waits for; `open()` lets every such script end. */
function gate(): { path: string; open: () => void } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-release-gate-")));
  made.push(dir);
  const file = path.join(dir, "go");
  return { path: file, open: () => fs.writeFileSync(file, "") };
}

const HELD = (file: string): string => `while [ ! -e '${file}' ]; do sleep 0.05; done`;

/**
 * Build (unlimited) in the board's provider, then Observe, a script stage with a tmpdir provider
 * of its own (`own-tmpdir`), running one card at a time, then Done, which releases.
 */
const OBSERVE_STAGES = (observe: Partial<StageSpec>, build: StageSpec["script"] = true): StageSpec[] => [
  { name: "Backlog", roster: null },
  { name: "Build", script: build, concurrency: "unlimited", reverseUnattended: true },
  { name: "Observe", workspace: "own-tmpdir", concurrency: 1, ...observe },
  { name: "Done", roster: null, releaseWorkspace: true },
];

/** Ticks, waiting only for runs that are not held open, until `done` holds of the entries so far. */
async function tickPolling(engine: TickEngine, done: (all: TickEntry[]) => Promise<boolean> | boolean, what: string, max = 60): Promise<TickEntry[]> {
  const all: TickEntry[] = [];
  for (let i = 0; i < max; i++) {
    all.push(...(await engine.tick()).entries);
    if (await done(all)) return all;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`no ${what} after ${max} ticks: ${all.map(formatEntry).join("\n")}`);
}

async function boardHolders(board: BoardService, preset: Preset, projectDir: string): Promise<ReadonlySet<string>> {
  const spec = preset.stages.find((s) => s.name === "Build")!.effectiveWorkspaceProvider;
  const holders = new WorkspaceHolders((p) => createWorkspaceProvider(p, { projectDir }));
  const count = await holders.count(spec, await board.listCards({ includeArchived: true }));
  assert.ok("holders" in count, JSON.stringify(count));
  return count.holders;
}

test("stage with work S7: cards at a releasing Observe hold no place in the board's budget, and a fourth card runs in Build at once", async () => {
  const g = gate();
  const { project, board, preset, engine } = await setup({
    stages: OBSERVE_STAGES({ script: { apply: HELD(g.path) }, releaseWorkspace: true }),
    workspaceBudget: 3,
  });
  const e = await engine();
  try {
    const observe = preset.stages.find((s) => s.name === "Observe")!;
    assert.deepEqual(releasedProviders(preset, observe).map(providerKey), [providerKey(preset.stages[1].effectiveWorkspaceProvider)]);
    const cards = await seedCards(board, [
      { title: "One", stage: "Build" },
      { title: "Two", stage: "Build" },
      { title: "Three", stage: "Build" },
    ]);
    const atObserve = async (): Promise<boolean> => (await board.listCards()).filter((c) => c.stage === "Observe").length === 3;
    const all = await tickPolling(
      e,
      async (xs) => (await atObserve()) && cards.every((c) => xs.some((x) => x.kind === "released" && x.cardId === c.cardId)),
      "three cards at Observe, each released",
    );
    const running = of(all, "dispatched").filter((d) => d.address === "Observe");
    assert.equal(running.length, 1, all.map(formatEntry).join("\n"));
    assert.equal(fs.existsSync(path.join(project.otherWorkspaceRoot, running[0].cardId)), true);
    assert.equal(running[0].workspace, path.join(project.otherWorkspaceRoot, running[0].cardId));

    assert.equal((await boardHolders(board, preset, project.dir)).size, 0);
    for (const card of cards) {
      const released = await eventsOf(board, card.cardId, "workspace-released");
      assert.equal(released.length, 1, card.title);
      const payload = released[0].payload as Record<string, unknown>;
      assert.deepEqual([payload.stage, payload.path], ["Observe", path.join(project.workspaceRoot, card.cardId)]);
      assert.equal(fs.existsSync(path.join(project.workspaceRoot, card.cardId)), false);
    }

    const [fourth] = await seedCards(board, [{ title: "Four", stage: "Build" }]);
    const next = (await e.tick()).entries;
    assert.ok(next.some((x) => x.kind === "dispatched" && x.cardId === fourth.cardId && x.address === "Build"), next.map(formatEntry).join("\n"));
    assert.ok(!next.some((x) => x.kind === "waiting" && x.cardId === fourth.cardId), next.map(formatEntry).join("\n"));
    assert.equal(fs.existsSync(path.join(project.otherWorkspaceRoot, running[0].cardId)), true);
  } finally {
    g.open();
    await e.drain();
    await board.close();
  }
});

test("stage with work S7 control: without release_workspace at Observe the three hold the budget and a fourth waits on it", async () => {
  const g = gate();
  const { project, board, preset, engine } = await setup({ stages: OBSERVE_STAGES({ script: { apply: HELD(g.path) } }), workspaceBudget: 3 });
  const e = await engine();
  try {
    await seedCards(board, [
      { title: "One", stage: "Build" },
      { title: "Two", stage: "Build" },
      { title: "Three", stage: "Build" },
    ]);
    const all = await tickPolling(e, async () => (await board.listCards()).filter((c) => c.stage === "Observe").length === 3, "three cards at Observe");
    assert.equal(of(all, "released").length, 0);
    assert.equal((await boardHolders(board, preset, project.dir)).size, 3);
    const [fourth] = await seedCards(board, [{ title: "Four", stage: "Build" }]);
    const next = (await e.tick()).entries;
    const waits = of(next, "waiting").filter((w) => w.cardId === fourth.cardId);
    assert.equal(waits.length, 1, next.map(formatEntry).join("\n"));
    assert.ok(waits[0].reason.startsWith("workspace-budget: the tmpdir workspace provider holds 3 of 3 workspaces (budget)"), waits[0].reason);
  } finally {
    g.open();
    await e.drain();
    await board.close();
  }
});

test("stage with work S8: the release precedes the dispatch in the same tick, and Observe's own workspace stays while the card is there", async () => {
  const { project, board, engine } = await setup({
    stages: OBSERVE_STAGES({ script: true, releaseWorkspace: true, advanceOn: "manual" }),
    workspaceBudget: 3,
  });
  const e = await engine();
  try {
    const [card] = await seedCards(board, [{ title: "One", stage: "Build" }]);
    // Build's run ends; the tick that brings the card into Observe releases it, then dispatches it there.
    const atObserve = (xs: TickEntry[]): number => xs.findIndex((x) => x.kind === "dispatched" && x.cardId === card.cardId && x.address === "Observe");
    let tick: TickEntry[] = [];
    for (let i = 0; i < 60 && atObserve(tick) < 0; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 50));
      tick = (await e.tick()).entries;
    }
    assert.ok(atObserve(tick) >= 0, "no dispatch at Observe");
    const released = tick.findIndex((x) => x.kind === "released" && x.cardId === card.cardId);
    assert.ok(released >= 0 && released < atObserve(tick), tick.map(formatEntry).join("\n"));
    const own = path.join(project.otherWorkspaceRoot, card.cardId);

    // The run ends and the card is held complete at Observe: several more passes leave its workspace there.
    await e.drain();
    const later: TickEntry[] = [];
    for (let i = 0; i < 3; i++) later.push(...(await e.tick()).entries);
    assert.equal((await board.getCard(card.cardId)).stage, "Observe");
    assert.equal(of(later, "released").length, 0, later.map(formatEntry).join("\n"));
    assert.equal(fs.existsSync(own), true);
    assert.deepEqual((await eventsOf(board, card.cardId, "workspace-released")).map((ev) => (ev.payload as { path: string }).path), [
      path.join(project.workspaceRoot, card.cardId),
    ]);
  } finally {
    await e.drain();
    await board.close();
  }
});

test("stage with work S9: a refused teardown at Observe keeps the clone, raises a person once, and the card runs there only after resolve", async () => {
  const { repo, base } = source();
  const { board, engine } = await setup({
    stages: OBSERVE_STAGES({ script: true, releaseWorkspace: true }, { apply: GIT_BUILD }),
    gitClone: { repo: repo.dir, base },
  });
  const e = await engine();
  try {
    const [card] = await seedCards(board, [{ title: "unpushed", stage: "Build" }]);
    const ws = path.join(base, card.cardId);
    const all = await tickUntil(e, has("kept", card.cardId), "kept");
    const head = repo.git(["rev-parse", "HEAD"], ws);
    assert.equal(of(all, "kept").length, 1);
    assert.equal(of(all, "kept")[0].stage, "Observe");
    assert.ok(!all.some((x) => x.kind === "dispatched" && x.address === "Observe"), all.map(formatEntry).join("\n"));
    assert.deepEqual((await board.needsHuman({ cardId: card.cardId })).map((i) => i.kind), ["workspace-kept"]);

    const later = (await e.tick()).entries;
    assert.equal(of(later, "kept").length, 0, later.map(formatEntry).join("\n"));
    assert.ok(!later.some((x) => x.kind === "dispatched"), later.map(formatEntry).join("\n"));
    assert.equal((await eventsOf(board, card.cardId, "workspace-kept")).length, 1);
    assert.equal(repo.git(["rev-parse", "HEAD"], ws), head);

    repo.git(["update-ref", `refs/remotes/origin/transit/${card.cardId}`, "HEAD"], ws);
    await board.resolveNeedsHuman(card.cardId, { actor: "test" });
    const freed = (await e.tick()).entries;
    assert.deepEqual(of(freed, "released").map((r) => r.cardId), [card.cardId], freed.map(formatEntry).join("\n"));
    assert.equal(fs.existsSync(ws), false);
    assert.ok(freed.some((x) => x.kind === "dispatched" && x.cardId === card.cardId && x.address === "Observe"), freed.map(formatEntry).join("\n"));
  } finally {
    await e.drain();
    await board.close();
  }
});

test("releasedProviders: every provider where nothing runs; at a stage with work, all but its own; a released spec in the stage's own directory is left alone", async () => {
  const { project, board, preset } = await setup({ stages: OBSERVE_STAGES({ script: true, releaseWorkspace: true }) });
  try {
    const [buildSpec, observeSpec] = [preset.stages[1].effectiveWorkspaceProvider, preset.stages[2].effectiveWorkspaceProvider];
    const done = preset.stages.find((s) => s.name === "Done")!;
    const observe = preset.stages.find((s) => s.name === "Observe")!;
    assert.deepEqual(releasedProviders(preset, done).map(providerKey).sort(), [providerKey(buildSpec), providerKey(observeSpec)].sort());
    assert.deepEqual(releasedProviders(preset, observe).map(providerKey), [providerKey(buildSpec)]);

    // Two keys, one directory: Observe's own spec names the board's root under another key.
    const shared = { ...observeSpec, config: { root: project.workspaceRoot, label: "observe" } };
    const twin: Preset = { ...preset, stages: preset.stages.map((s) => (s.name === "Observe" ? { ...s, effectiveWorkspaceProvider: shared } : s)) };
    const [card] = await seedCards(board, [{ title: "Shared", stage: "Observe" }]);
    const providerFor = (spec: Preset["stages"][number]["effectiveWorkspaceProvider"]) =>
      createWorkspaceProvider({ type: spec.type, config: { root: spec.config.root } }, { projectDir: project.dir });
    const provider = (await providerFor(buildSpec))!;
    const { handle } = await provider.provision({ cardId: card.cardId, stage: "Build" });
    const opts = { board, preset: twin, providerFor, actor: "test", inFlight: new Set<string>() };
    assert.deepEqual(await releaseWorkspaces(opts), []);
    assert.equal(fs.existsSync(handle.path), true);
  } finally {
    await board.close();
  }
});
