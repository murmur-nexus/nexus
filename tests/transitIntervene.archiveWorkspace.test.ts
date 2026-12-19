// `nexus transit archive` gives the card's workspace back: each workspace a
// provider of the preset holds for the card is torn down through the
// provider's own teardown, never reset or forced. A clean, pushed clone goes
// and its budget place frees; a clone holding work is kept, quoted, and keeps
// counting against the budget, as does any workspace an archived card still
// has. Archive again, once the work is dealt with, tears it down. Real /bin/sh
// scripts, real git for the git-clone provider.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent, type BoardService, type Card } from "../src/transit/board/index.js";
import { formatPlan, isDestructive, planArchive, type InterventionPlan, type PlannedRelease } from "../src/transit/intervene/plan.js";
import { defaultInterventionDeps, type InterventionContext } from "../src/transit/intervene/context.js";
import { cleanText, formatShow, loadShow, utcMinute } from "../src/transit/intervene/read.js";
import type { Preset } from "../src/transit/preset/index.js";
import { createTickEngine, formatEntry, type TickEngine, type TickEntry } from "../src/transit/run/index.js";
import { createWorkspaceProvider, type WorkspaceProvider } from "../src/transit/workspace/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli, NO_EFFECTS } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type SeedCard, type StageSpec } from "./support/transitRun.js";

// Every git in this process, the providers' and the scripts', runs without the user's own config.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-archive-ws-git-")));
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

/**
 * Build's apply: a commit of note.txt in the clone, then, unless the card's title
 * is `unpushed`, the remote-tracking ref a push sets. A title of `dirty` also
 * leaves an untracked stray.txt.
 */
const GIT_BUILD = [
  'cd "$workspace"',
  'printf "%s\\n" "$title" > note.txt',
  "git add note.txt",
  'git commit -qm "$title"',
  'if [ "$title" != unpushed ]; then git update-ref "refs/remotes/origin/transit/$card_id" HEAD; fi',
  'if [ "$title" = dirty ]; then echo stray > stray.txt; fi',
].join("\n");

/** Backlog and Done run nothing; Done does not release workspaces. */
const STAGES: StageSpec[] = [
  { name: "Backlog", roster: null },
  { name: "Build", script: { apply: GIT_BUILD }, reverseUnattended: true },
  { name: "Done", roster: null },
];

const RELEASED_KEYS = ["actor", "detail", "kept", "kind", "path", "provisionedAt", "provisionedBy", "source", "stage"];

async function setup(spec: Partial<RunProjectSpec> & { stages: StageSpec[] }) {
  const project = makeRunProject(spec);
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const engine = () =>
    createTickEngine({
      board,
      preset,
      projectDir: project.dir,
      launcher: fakeLauncher(),
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: PASSING_PREFLIGHT,
    });
  return { project, board, preset, engine };
}

/** A source checkout for the git-clone provider, and the base its clones go under. */
function source(): { repo: TestRepo; base: string } {
  const repo = makeRepo("archive-ws");
  made.push(repo.parent);
  return { repo, base: path.join(repo.parent, "clones") };
}

/** Ticks, waiting for runs in between, until every card in `ids` is in `stage` and nothing is in flight. */
async function settle(engine: TickEngine, board: BoardService, ids: string[], stage: string, max = 20): Promise<TickEntry[]> {
  const all: TickEntry[] = [];
  for (let i = 0; i < max; i++) {
    all.push(...(await engine.tick()).entries);
    if (engine.inFlight().length > 0) {
      await engine.whenAnyRunEnds();
      continue;
    }
    const cards = await Promise.all(ids.map((id) => board.getCard(id)));
    if (cards.every((c) => c.stage === stage)) return all;
  }
  assert.fail(`cards not all in ${stage} after ${max} ticks: ${all.map(formatEntry).join("\n")}`);
}

async function eventsOf(board: BoardService, cardId: string, kind: string): Promise<BoardEvent[]> {
  return (await board.listEvents({ cardId })).filter((e) => e.kind === kind);
}

function recordFile(root: string, cardId: string): string {
  return path.join(root, ".nexus-transit", `${cardId}.json`);
}

async function showLines(board: BoardService, preset: Preset | null, projectDir: string, cardId: string): Promise<string[]> {
  const ctx: InterventionContext = { board, preset, projectDir, command: "show", actor: "test", deps: { ...defaultInterventionDeps(), ...NO_EFFECTS } };
  return formatShow(await loadShow(ctx, await board.getCard(cardId)));
}

const dispatchedIn = (entries: TickEntry[], cardId: string) => entries.some((e) => e.kind === "dispatched" && e.cardId === cardId);
const waitingIn = (entries: TickEntry[], cardId: string) =>
  entries.filter((e): e is Extract<TickEntry, { kind: "waiting" }> => e.kind === "waiting" && e.cardId === cardId);

const PLAN_GIT_CLONE = (ws: string) => `  tear down workspace ${ws} (git-clone) unless it holds uncommitted or unpushed work, which keeps it\n`;

/**
 * git-clone with `budget` (none when null): card 1 titled `title` built and
 * sitting in Done holding its clone. With `second`, card 2 sits idle in Build,
 * waiting on the budget. `more` seeds further cards after them.
 */
async function heldInDone(title: string, opts: { budget?: number | null; second?: boolean; more?: SeedCard[] } = {}) {
  const { repo, base } = source();
  const budget = opts.budget === undefined ? 1 : opts.budget;
  const s = await setup({ stages: STAGES, gitClone: { repo: repo.dir, base }, ...(budget === null ? {} : { workspaceBudget: budget }) });
  const seeds: SeedCard[] = [{ title, stage: "Build" }];
  if (opts.second ?? true) seeds.push({ title: "second", stage: "Build" });
  seeds.push(...(opts.more ?? []));
  const cards = await seedCards(s.board, seeds);
  const one = cards[0];
  const e = await s.engine();
  await settle(e, s.board, [one.cardId], "Done");
  return { ...s, repo, base, e, cards, one, ws: path.join(base, one.cardId) };
}

async function archivedCount(board: BoardService, cardId: string): Promise<number> {
  return (await eventsOf(board, cardId, "card-archived")).length;
}

function archivedPayload(event: BoardEvent): { workspaces: { released: unknown[]; kept: unknown[] } } {
  return event.payload as { workspaces: { released: unknown[]; kept: unknown[] } };
}

// ── git-clone, budget 1 ─────────────────────────────────────────────────────

test("S1: archiving a card with a clean, pushed clone tears it down, records it, and the card waiting on the budget runs", async () => {
  const { project, board, preset, base, e, cards, one, ws } = await heldInDone("pushed");
  try {
    const two = cards[1];
    assert.equal(waitingIn((await e.tick()).entries, two.cardId)[0]?.rule, "workspace-budget");

    const archive = await cli(project.dir, ["archive", "1", "--yes"]);
    assert.equal(archive.code, 0, archive.err);
    assert.ok(archive.out.includes(PLAN_GIT_CLONE(ws)), archive.out);
    assert.ok(archive.out.includes("  archive the card\n"), archive.out);
    assert.ok(archive.out.endsWith(`card 1 archived; its deliverables and notes stay\nworkspace ${ws} removed\n`), archive.out);
    assert.equal(fs.existsSync(ws), false);
    assert.equal(fs.existsSync(recordFile(base, one.cardId)), false);

    const released = await eventsOf(board, one.cardId, "workspace-released");
    assert.equal(released.length, 1);
    const payload = released[0].payload as Record<string, unknown>;
    assert.deepEqual(Object.keys(payload).sort(), RELEASED_KEYS);
    assert.deepEqual([payload.source, payload.stage, payload.kind, payload.path], ["archive", "Done", "git-clone", ws]);
    assert.equal(released[0].needsHuman, false);
    const [archived] = await eventsOf(board, one.cardId, "card-archived");
    assert.deepEqual(archivedPayload(archived).workspaces, { released: [{ path: ws, kind: "git-clone" }], kept: [] });

    const next = (await e.tick()).entries;
    assert.ok(dispatchedIn(next, two.cardId), next.map(formatEntry).join("\n"));
    assert.deepEqual(waitingIn(next, two.cardId), []);

    const lines = await showLines(board, preset, project.dir, one.cardId);
    assert.ok(lines.includes(`workspace released ${utcMinute(released[0].at)} · was ${ws}`), lines.join("\n"));
    assert.match(utcMinute(released[0].at), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
    await e.drain();
  } finally {
    await board.close();
  }
});

test("S2: an unpushed clone is kept, quoted, raises no person, still holds the budget, and show says so", async () => {
  const { project, board, preset, e, cards, one, ws } = await heldInDone("unpushed");
  try {
    const two = cards[1];
    const archive = await cli(project.dir, ["archive", "1", "--yes"]);
    assert.equal(archive.code, 0, archive.err);
    const message = `workspace ${ws} has 1 unpushed commit(s) on transit/${one.cardId} (1); push them, or reset the workspace and delete the refs that hold them, then tear it down again`;
    assert.ok(
      archive.out.endsWith(
        `card 1 archived; its deliverables and notes stay\nworkspace ${ws} kept: ${message}\n` +
          "it still holds a place in the git-clone workspace budget; once that is dealt with, nexus transit archive 1 tears it down\n",
      ),
      archive.out,
    );
    assert.notEqual((await board.getCard(one.cardId)).archivedAt, null);
    assert.equal(fs.existsSync(ws), true);
    const [archived] = await eventsOf(board, one.cardId, "card-archived");
    assert.deepEqual(archivedPayload(archived).workspaces, { released: [], kept: [{ path: ws, kind: "git-clone", refusal: "unpushed", message }] });
    assert.deepEqual(await eventsOf(board, one.cardId, "workspace-released"), []);
    assert.deepEqual(await eventsOf(board, one.cardId, "workspace-kept"), []);
    assert.deepEqual(await board.needsHuman({ cardId: one.cardId }), []);

    const [waiting] = waitingIn((await e.tick()).entries, two.cardId);
    assert.ok(
      waiting?.reason.startsWith(
        'workspace-budget: the git-clone workspace provider holds 1 of 1 workspaces (budget); held by #1 "unpushed" (Done, archived)',
      ),
      waiting?.reason,
    );
    const record = JSON.parse(fs.readFileSync(path.join(path.dirname(ws), ".nexus-transit", `${one.cardId}.json`), "utf8")) as { detail: Record<string, string> };
    const base = `base ${record.detail.baseCommit.slice(0, 12)} from HEAD in ${record.detail.repo}`;
    const lines = await showLines(board, preset, project.dir, one.cardId);
    assert.ok(lines.includes(`workspace ${ws} · present · ${base} · kept when the card was archived`), lines.join("\n"));
  } finally {
    await board.close();
  }
});

test("S3: once the kept clone is pushed, archive again tears it down without archiving twice, and the waiting card runs", async () => {
  const { project, board, repo, e, cards, one, ws } = await heldInDone("unpushed");
  try {
    const two = cards[1];
    assert.equal((await cli(project.dir, ["archive", "1", "--yes"])).code, 0);
    const archivedAt = (await board.getCard(one.cardId)).archivedAt;
    assert.ok(waitingIn((await e.tick()).entries, two.cardId).length > 0);

    repo.git(["update-ref", `refs/remotes/origin/transit/${one.cardId}`, "HEAD"], ws);
    const again = await cli(project.dir, ["archive", "1", "--yes"]);
    assert.equal(again.code, 0, again.err);
    assert.ok(again.out.includes(PLAN_GIT_CLONE(ws)), again.out);
    assert.ok(!again.out.includes("  archive the card"), again.out);
    assert.ok(again.out.endsWith(`card 1 is already archived\nworkspace ${ws} removed\n`), again.out);
    assert.equal(fs.existsSync(ws), false);
    assert.equal(await archivedCount(board, one.cardId), 1);
    const released = await eventsOf(board, one.cardId, "workspace-released");
    assert.equal(released.length, 1);
    assert.equal((released[0].payload as { source: string }).source, "archive");
    assert.equal((await board.getCard(one.cardId)).archivedAt, archivedAt);

    const next = (await e.tick()).entries;
    assert.ok(dispatchedIn(next, two.cardId), next.map(formatEntry).join("\n"));

    const third = await cli(project.dir, ["archive", "1"]);
    assert.deepEqual([third.code, third.out, third.err], [0, "card 1 is already archived\n", ""]);
    await e.drain();
  } finally {
    await board.close();
  }
});

test("S4: a clone with an untracked file is kept as dirty, naming the file, which stays", async () => {
  const { project, board, one, ws } = await heldInDone("dirty", { second: false });
  try {
    const archive = await cli(project.dir, ["archive", "1", "--yes"]);
    assert.equal(archive.code, 0, archive.err);
    assert.ok(
      archive.out.includes(
        `workspace ${ws} kept: workspace ${ws} has uncommitted changes in 1 path(s): stray.txt; commit or discard them, or reset the workspace, then tear it down again`,
      ),
      archive.out,
    );
    assert.equal(fs.readFileSync(path.join(ws, "stray.txt"), "utf8"), "stray\n");
    const [archived] = await eventsOf(board, one.cardId, "card-archived");
    assert.equal((archivedPayload(archived).workspaces.kept[0] as { refusal: string }).refusal, "dirty");
  } finally {
    await board.close();
  }
});

test("S5: control: unarchived, the holder is named plainly; archived on the board alone, it is named archived and nothing tears it down until archive", async () => {
  const { project, board, e, cards, one, ws } = await heldInDone("pushed");
  try {
    const two = cards[1];
    const [plain] = waitingIn((await e.tick()).entries, two.cardId);
    assert.ok(plain?.reason.includes('held by #1 "pushed" (Done);'), plain?.reason);
    assert.ok(!plain.reason.includes("archived"), plain.reason);
    assert.equal(fs.existsSync(ws), true);

    await board.write((tx) => tx.archiveCard(one.cardId));
    const ticked = (await e.tick()).entries;
    const [marked] = waitingIn(ticked, two.cardId);
    assert.ok(marked?.reason.includes('held by #1 "pushed" (Done, archived)'), marked?.reason);
    assert.deepEqual(
      ticked.filter((x) => "cardId" in x && x.cardId === one.cardId),
      [],
      "the release pass writes nothing for an archived card",
    );
    assert.deepEqual(await eventsOf(board, one.cardId, "workspace-released"), []);
    assert.equal(fs.existsSync(ws), true);

    const archive = await cli(project.dir, ["archive", "1", "--yes"]);
    assert.equal(archive.code, 0, archive.err);
    assert.ok(archive.out.includes("card 1 is already archived\n"), archive.out);
    assert.ok(archive.out.includes(`workspace ${ws} removed\n`), archive.out);
    const next = (await e.tick()).entries;
    assert.ok(dispatchedIn(next, two.cardId), next.map(formatEntry).join("\n"));
    await e.drain();
  } finally {
    await board.close();
  }
});

test("S6: a teardown is confirmed: without --yes and a terminal nothing changes; a card with no workspace archives without asking", async () => {
  const { project, board, one, ws, cards } = await heldInDone("pushed", {
    second: false,
    more: [
      { title: "spare", stage: "Backlog" },
      { title: "idle", stage: "Backlog" },
    ],
  });
  try {
    const refused = await cli(project.dir, ["archive", "1"]);
    assert.equal(refused.code, 1);
    assert.ok(refused.out.includes(PLAN_GIT_CLONE(ws)), refused.out);
    assert.match(refused.err, /pass --yes to do it without a terminal\. Nothing was changed\./);
    assert.equal((await board.getCard(one.cardId)).archivedAt, null);
    assert.equal(fs.existsSync(ws), true);

    const plain = await cli(project.dir, ["archive", "3"]);
    assert.deepEqual([plain.code, plain.out, plain.err], [0, "card 3 archived; its deliverables and notes stay\n", ""]);
    assert.notEqual((await board.getCard(cards[2].cardId)).archivedAt, null);
  } finally {
    await board.close();
  }
});

test("S7: with no preset read, archive tears nothing down and says any workspace stays", async () => {
  const { project, board, one, ws } = await heldInDone("pushed", { second: false });
  try {
    fs.renameSync(project.presetFile, `${project.presetFile}.away`);
    const archive = await cli(project.dir, ["archive", "1", "--yes"]);
    assert.deepEqual(
      [archive.code, archive.out, archive.err],
      [0, "card 1 archived; its deliverables and notes stay; no preset was read, so any workspace it has stays\n", ""],
    );
    assert.equal(fs.existsSync(ws), true);
    const [archived] = await eventsOf(board, one.cardId, "card-archived");
    assert.deepEqual(archivedPayload(archived).workspaces, { released: [], kept: [] });
  } finally {
    await board.close();
  }
});

test("a preset that does not load: archive warns on stderr, tears nothing down and archives", async () => {
  const { project, board, ws } = await heldInDone("pushed", { second: false });
  try {
    fs.writeFileSync(project.presetFile, "stages: not-a-list\n");
    const archive = await cli(project.dir, ["archive", "1", "--yes"]);
    assert.equal(archive.code, 0, archive.err);
    assert.equal(archive.out, "card 1 archived; its deliverables and notes stay; no preset was read, so any workspace it has stays\n");
    const warnings = archive.err.split("\n").filter((l) => l !== "");
    assert.ok(warnings.length >= 2 && warnings.every((l) => l.startsWith("warning: ")), archive.err);
    assert.equal(warnings.at(-1), `warning: the preset ${project.presetFile} did not load, so no workspace is torn down`);
    assert.equal(fs.existsSync(ws), true);
  } finally {
    await board.close();
  }
});

// ── Errors ──────────────────────────────────────────────────────────────────

/** The real provider, with `teardown` or `describe` replaced. */
function wrapping(replace: Partial<Pick<WorkspaceProvider, "teardown" | "describe">>): typeof createWorkspaceProvider {
  return async (spec, ctx) => {
    const real = await createWorkspaceProvider(spec, ctx);
    if (real === null) return null;
    return new Proxy(real, {
      get: (target, key, receiver) => (key in replace ? replace[key as keyof typeof replace] : Reflect.get(target, key, receiver)),
    });
  };
}

test("S9: a teardown that throws keeps the workspace with refusal error; a describe that throws while planning warns and archives", async () => {
  const { project, board, e, cards, one, ws } = await heldInDone("pushed", { budget: null });
  try {
    const two = cards[1];
    await settle(e, board, [two.cardId], "Done");
    const ws2 = path.join(path.dirname(ws), two.cardId);
    assert.equal(fs.existsSync(ws2), true);

    const failing = await cli(project.dir, ["archive", "1", "--yes"], {
      interventions: {
        workspace: wrapping({
          teardown: async () => {
            throw new Error("disk on fire");
          },
        }),
      },
    });
    assert.equal(failing.code, 0, failing.err);
    assert.notEqual((await board.getCard(one.cardId)).archivedAt, null);
    assert.ok(failing.out.includes(`workspace ${ws} kept: disk on fire\n`), failing.out);
    assert.ok(failing.out.includes("it stays on disk; once that is dealt with, nexus transit archive 1 tears it down\n"), failing.out);
    const [archived] = await eventsOf(board, one.cardId, "card-archived");
    assert.deepEqual(archivedPayload(archived).workspaces.kept, [{ path: ws, kind: "git-clone", refusal: "error", message: "disk on fire" }]);
    assert.equal(fs.existsSync(ws), true);

    const unreadable = await cli(project.dir, ["archive", "2", "--yes"], {
      interventions: {
        workspace: wrapping({
          describe: async () => {
            throw new Error("cannot stat");
          },
        }),
      },
    });
    assert.equal(unreadable.code, 0, unreadable.err);
    const warning = unreadable.err.split("\n").find((l) => l.startsWith("warning: card 2's git-clone workspace could not be read:"));
    assert.ok(warning?.endsWith("; it is not torn down"), unreadable.err);
    assert.notEqual((await board.getCard(two.cardId)).archivedAt, null);
    assert.equal(fs.existsSync(ws2), true);
    assert.deepEqual(await eventsOf(board, two.cardId, "workspace-released"), []);
  } finally {
    await board.close();
  }
});

test("archive seizes the card's stage keys, as delete does: an idle card in Build takes Build, a card in Done takes Done, and no daemon claims it during the teardown", async () => {
  const { project, board, preset, one, cards, ws } = await heldInDone("pushed");
  try {
    const two = cards[1];
    const ctx: InterventionContext = { board, preset, projectDir: project.dir, command: "archive", actor: "test", deps: { ...defaultInterventionDeps(), ...NO_EFFECTS } };
    const idle = await planArchive(ctx, { card: await board.getCard(two.cardId) });
    assert.equal(idle.kind, "plan");
    if (idle.kind === "plan") assert.deepEqual(idle.plan.keys, ["Build"]);
    const done = await planArchive(ctx, { card: await board.getCard(one.cardId) });
    assert.equal(done.kind, "plan");
    if (done.kind === "plan") {
      assert.deepEqual(done.plan.keys, ["Done"]);
      assert.equal(done.plan.releases.length, 1);
    }

    // A daemon's claim of card 1's key while its workspace is torn down is refused.
    const during: Awaited<ReturnType<BoardService["claim"]>>[] = [];
    const claiming: typeof createWorkspaceProvider = async (spec, wctx) => {
      const real = await createWorkspaceProvider(spec, wctx);
      if (real === null) return null;
      return new Proxy(real, {
        get: (target, key, receiver) =>
          key === "teardown"
            ? async (handle: Parameters<WorkspaceProvider["teardown"]>[0]) => {
                during.push(await board.claim({ cardId: one.cardId, track: "Done", daemonId: dmn(2), ttlMs: 60_000, capsules: 0 }));
                return target.teardown(handle);
              }
            : Reflect.get(target, key, receiver),
      });
    };
    const r = await cli(project.dir, ["archive", "1", "--yes"], { interventions: { workspace: claiming } });
    assert.equal(r.code, 0, r.err);
    assert.ok(r.out.endsWith(`workspace ${ws} removed\n`), r.out);
    assert.deepEqual(
      during.map((c) => (c.claimed ? "claimed" : c.reason)),
      ["held"],
    );
  } finally {
    await board.close();
  }
});

// ── After a release ─────────────────────────────────────────────────────────

test("S10: a workspace archive released provisions afresh from the source's new head", async () => {
  const { project, board, repo, base, one, ws } = await heldInDone("pushed", { second: false });
  try {
    assert.equal((await cli(project.dir, ["archive", "1", "--yes"])).code, 0);
    assert.equal(fs.existsSync(ws), false);
    const [released] = await eventsOf(board, one.cardId, "workspace-released");
    const oldBase = (released.payload as { detail: Record<string, string> }).detail.baseCommit;

    fs.writeFileSync(path.join(repo.dir, "two.txt"), "two\n");
    repo.git(["add", "two.txt"]);
    repo.git(["commit", "-q", "-m", "two"]);
    const newHead = repo.git(["rev-parse", "HEAD"]);

    const provider = (await createWorkspaceProvider({ type: "git-clone", config: { repo: repo.dir, base } }, { projectDir: project.dir }))!;
    const handle = provider.locate({ cardId: one.cardId, stage: "Build" });
    assert.equal((await provider.describe(handle)).state, "absent");
    await provider.provision({ cardId: one.cardId, stage: "Build" });
    const record = JSON.parse(fs.readFileSync(recordFile(base, one.cardId), "utf8")) as { detail: Record<string, string> };
    assert.equal(record.detail.baseCommit, newHead);
    assert.notEqual(record.detail.baseCommit, oldBase);
  } finally {
    await board.close();
  }
});

// ── tmpdir, budget 3: the manual's D.4 shape ────────────────────────────────

test("S12: three cards in Done hold a tmpdir budget of 3; archiving one removes its workspace and the fourth card runs", async () => {
  const s = await setup({
    stages: [
      { name: "Queue", roster: null },
      { name: "Feed", script: true },
      { name: "Done", roster: null },
    ],
    workspaceBudget: 3,
  });
  try {
    const cards = await seedCards(s.board, [
      { title: "a", stage: "Feed" },
      { title: "b", stage: "Feed" },
      { title: "c", stage: "Feed" },
      { title: "d", stage: "Feed" },
    ]);
    const e = await s.engine();
    await settle(e, s.board, cards.slice(0, 3).map((c) => c.cardId), "Done");
    const [waiting] = waitingIn((await e.tick()).entries, cards[3].cardId);
    assert.ok(waiting?.reason.includes("holds 3 of 3 workspaces"), waiting?.reason);

    const provider = (await createWorkspaceProvider({ type: "tmpdir", config: { root: s.project.workspaceRoot } }, { projectDir: s.project.dir }))!;
    const ws = provider.locate({ cardId: cards[0].cardId, stage: "Done" }).path;
    assert.equal(fs.existsSync(ws), true);
    const archive = await cli(s.project.dir, ["archive", "1", "--yes"]);
    assert.equal(archive.code, 0, archive.err);
    assert.ok(archive.out.includes(`  remove workspace ${ws} (tmpdir) and everything in it\n`), archive.out);
    assert.ok(archive.out.endsWith(`workspace ${ws} removed\n`), archive.out);
    assert.equal(fs.existsSync(ws), false);
    const next = (await e.tick()).entries;
    assert.ok(dispatchedIn(next, cards[3].cardId), next.map(formatEntry).join("\n"));
    await e.drain();
  } finally {
    await s.board.close();
  }
});

// ── The plan's words ────────────────────────────────────────────────────────

test("formatPlan: one tear-down line per release, by kind, a missing one forgotten; paths cleaned; a retry plan has no archive line", () => {
  const release = (kind: PlannedRelease["kind"], p: string, state: PlannedRelease["state"] = "present") =>
    ({ path: p, kind, state, budgeted: true, provider: {} as WorkspaceProvider, handle: { path: p } }) as PlannedRelease;
  const plan = {
    command: "archive",
    card: { number: 4, title: "T", stage: "Done", status: "idle" } as Card,
    seen: { stage: "Done", status: "idle", visit: 1, eventId: null },
    keys: [],
    stops: [],
    reverses: [],
    deliverables: [],
    cardDeliverables: [],
    notes: [],
    workspaces: [],
    releases: [
      release("git-clone", "/c/one"),
      release("git-worktree", "/w/two"),
      release("tmpdir", "/t/th\x1bree"),
      release("git-clone", "/c/gone", "missing"),
    ],
    move: null,
    status: null,
    archive: true,
    delete: null,
    keeps: [],
    warnings: [],
    write: "archive",
    presetFile: null,
    continues: null,
    degraded: null,
    note: null,
  } as InterventionPlan;
  assert.equal(isDestructive(plan), true);
  assert.deepEqual(formatPlan(plan), [
    'card 4 "T" — nexus transit archive will:',
    "  tear down workspace /c/one (git-clone) unless it holds uncommitted or unpushed work, which keeps it",
    "  tear down workspace /w/two (git-worktree) unless it holds uncommitted work or is locked, which keeps it",
    `  remove workspace ${cleanText("/t/th\x1bree")} (tmpdir) and everything in it`,
    "  forget workspace /c/gone (git-clone): its directory is already gone",
    "  archive the card",
  ]);
  assert.ok(!formatPlan(plan)[3].includes("\x1b"), "a path goes through cleanText");
  assert.ok(!formatPlan({ ...plan, archive: false }).includes("  archive the card"));
  assert.equal(isDestructive({ ...plan, releases: [] }), false);
});
