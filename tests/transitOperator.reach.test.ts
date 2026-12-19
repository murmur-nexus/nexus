// 0b5fdb5f: how fast the operator wakes and what it may do, both set by the preset.
// S6: under the grant `operator init` wrote from the preset's `operator:` block, a
//     board tool call restarts a conflicted card and its item closes.
// S7: the same operator cannot merge or pass a protected gate (control cases).
// S8: `nexus transit log --actor` lists each of its writes under its name.
// Real git, as restart resets the card's clone.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse } from "yaml";

import { openBoard, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import { boardToolActor } from "../src/transit/boardTool/call.js";
import { runTransitCli } from "../src/transit/cli.js";
import { OPERATOR_SHELL } from "../src/transit/operator/render.js";
import { createWorkspaceProvider } from "../src/transit/workspace/index.js";
import { SES, serve, type Served } from "./support/boardTool.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { NO_EFFECTS, patchPreset, plantEntry, produce, snapshot } from "./support/intervene.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";
import { FAKE_VERSIONS } from "./fixtures/operatorCapsule/values.js";

// The served commands make their providers with this process's environment: keep the user's git config out.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-reach-git-")));
fs.writeFileSync(path.join(GIT_HOME, "gitconfig"), "");
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: path.join(GIT_HOME, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
});
const MACHINE_FILE = path.join(GIT_HOME, "machine", "machine.sqlite");
const made: string[] = [GIT_HOME];
const servers: Served[] = [];
const stubs: InstalledMurStub[] = [];
after(async () => {
  for (const s of servers) await s.close();
  for (const s of stubs) s.restore();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const RELAY = "murmur/tool-transit-board-relay";
const WIDE = ["read", "retry", "rerun", "park", "resolve", "restart", "add", "dep", "log add"];
const DOOR = "http://127.0.0.1:9";

async function cli(dir: string, argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, {
    cwd: dir,
    stdout,
    stderr,
    interactive: false,
    machineFile: MACHINE_FILE,
    confirm: async (q) => assert.fail(`confirm was called: ${q}`),
    interventions: NO_EFFECTS,
  });
  return { code, out, err };
}

/** `nexus transit operator init --name ops` against a stub mur; returns stdout and the operator folder. */
async function operatorInit(dir: string): Promise<{ out: string; ops: string }> {
  const stub = installMurStub();
  stubs.push(stub);
  for (const ref of Object.keys(FAKE_VERSIONS)) stub.setInstall(ref, { name: ref, version: FAKE_VERSIONS[ref], runtime: ref.split("/")[1].split("-")[0] });
  try {
    const r = await cli(dir, ["operator", "init", "--name", "ops", "--project", dir]);
    assert.equal(r.code, 0, r.err);
    return { out: r.out, ops: path.join(dir, ".nexus", "transit", "operators", "ops") };
  } finally {
    stub.restore();
    stubs.splice(stubs.indexOf(stub), 1);
  }
}

/** The relay entry's `config:` of the murmur.yaml init wrote: the grant the board tool enforces. */
function initGrant(ops: string): Record<string, unknown> {
  const doc = parse(fs.readFileSync(path.join(ops, "murmur.yaml"), "utf8")) as { artifacts: { name: string; config?: Record<string, unknown> }[] };
  return doc.artifacts.find((a) => a.name === RELAY)!.config!;
}

async function registerOperator(board: BoardService, name: string, door = DOOR): Promise<void> {
  const event = await board.write((tx) =>
    tx.appendEvent({ cardId: null, kind: "subscriber-registered", payload: { name, door, events: ["escalation"], replaced: false, operator: true, actor: "t" } }),
  );
  await board.subscribe({ name, door, events: ["escalation"], actor: "t", registrationEventId: event.eventId, operator: true });
}

async function stallCard(board: BoardService, cardId: string, reason: string): Promise<void> {
  await board.write((tx) => {
    tx.setCardStatus(cardId, "stalled");
    tx.appendEvent({ cardId, kind: "card-stalled", payload: { reason }, needsHuman: true, reason });
  });
}

// ── S6–S8: a git-clone board under the init-written grant ──────────────────

interface World {
  dir: string;
  presetFile: string;
  repo: TestRepo;
  clone: string;
  /** Card 1, stalled at Ship: its pull request conflicts with main. */
  cardId: string;
}

/**
 * Intake (manual) → Plan → Ship → Merge (external_confirmation, pr-merged) → Done
 * on a git-clone of a real repository, with an `operator:` block of `verbs` and a
 * notify command. An operator `ops` is registered; card 1 entered Plan at the base,
 * committed, entered Ship and stalled there.
 */
async function world(name: string, verbs: string[]): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const clones = path.join(repo.parent, "clones");
  const p = makeRunProject({
    stages: [
      { name: "Intake", roster: null, advanceOn: "manual" },
      { name: "Plan" },
      { name: "Ship", reverseUnattended: true },
      { name: "Merge", script: true, advanceOn: "external_confirmation", confirmedBy: "pr-merged", reverseUnattended: true },
      { name: "Done", roster: null, advanceOn: "manual" },
    ],
    gitClone: { repo: repo.dir, base: clones },
  });
  made.push(p.dir, p.workspaceRoot);
  patchPreset(p.presetFile, (_stages, preset) => {
    preset.notify = { command: "true" };
    preset.operator = { verbs };
  });
  const board = await openBoard({ projectDir: p.dir });
  try {
    await registerOperator(board, "ops");
    const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Plan" }]);
    const provider = (await createWorkspaceProvider({ type: "git-clone", config: { repo: repo.dir, base: clones } }, { projectDir: p.dir, env: repo.env }))!;
    const { handle } = await provider.provision({ cardId: card.cardId, stage: "Plan" });
    const base = repo.git(["rev-parse", "HEAD"], handle.path);
    await plantEntry(board, card.cardId, { stage: "Plan", visit: 1, workspace: handle.path, commit: base });
    fs.writeFileSync(path.join(handle.path, "plan.md"), "plan\n");
    repo.git(["add", "plan.md"], handle.path);
    repo.git(["commit", "-qm", "Plan: the plan"], handle.path);
    const planned = repo.git(["rev-parse", "HEAD"], handle.path);
    await board.write((tx) => {
      tx.moveCard(card.cardId, { stage: "Ship" });
      tx.recordTransition({ cardId: card.cardId, fromStage: "Plan", toStage: "Ship", outcome: "advanced", actor: "test" });
    });
    await plantEntry(board, card.cardId, { stage: "Ship", visit: 1, workspace: handle.path, commit: planned });
    await produce(board, card.cardId, "Ship", [{ name: "ship-record" }]);
    await stallCard(board, card.cardId, "pull request conflicts with main");
    return { dir: p.dir, presetFile: p.presetFile, repo, clone: handle.path, cardId: card.cardId };
  } finally {
    await board.close();
  }
}

async function withBoard<T>(dir: string, fn: (board: BoardService) => Promise<T>): Promise<T> {
  const board = await openBoard({ projectDir: dir, mustExist: true });
  try {
    return await fn(board);
  } finally {
    await board.close();
  }
}

async function served(dir: string): Promise<Served> {
  const s = await serve(dir);
  servers.push(s);
  return s;
}

/** Every card's snapshot, to show a refused call changed nothing. */
async function boardSnapshot(dir: string): Promise<unknown> {
  return withBoard(dir, async (b) => {
    const cards: StoredCard[] = await b.listCards();
    return Promise.all(cards.map((c) => snapshot(b, c.cardId)));
  });
}

test("S6 + S8: the operator restarts the conflicted card, and the log lists each write under its name", async () => {
  const w = await world("reach-restart", WIDE);

  // main moves on under the card.
  fs.writeFileSync(path.join(w.repo.dir, "main.txt"), "main\n");
  w.repo.git(["add", "main.txt"]);
  w.repo.git(["commit", "-qm", "main moved on"]);
  const main = w.repo.git(["rev-parse", "HEAD"]);

  const { ops } = await operatorInit(w.dir);
  const grant = initGrant(ops);
  assert.deepEqual(grant.verbs, WIDE);
  assert.deepEqual(grant.protect, ["Intake", "Merge"]);

  const s = await served(w.dir);
  const second = await withBoard(w.dir, (b) => seedCards(b, [{ title: "Docs", stage: "Plan" }]));
  const answers = [
    await s.call(grant, { verb: "log add", card: 1, what: "main moved under card 1; restarting it at Plan", reason: "conflict with main" }),
    await s.call(grant, { verb: "dep", op: "add", card: second[0].number, on: 1, reason: "the docs follow the rate limits" }),
    await s.call(grant, { verb: "add", title: "Follow-up", reason: "found while diagnosing card 1" }),
    await s.call(grant, { verb: "restart", card: 1, to: "Plan", reason: "its branch no longer rebases on main" }),
  ];
  for (const a of answers) assert.ok(a.ok && !("pending" in a), JSON.stringify(a));
  const restart = answers[3];
  assert.ok(restart.ok);
  const actor = boardToolActor("ops-1", SES, "restart");
  const restarted = (restart.logged as { kind: string; actor: string }[]).find((e) => e.kind === "card-restarted");
  assert.ok(restarted !== undefined, JSON.stringify(restart.logged));
  assert.equal(restarted.actor, actor);
  const card = await withBoard(w.dir, (b) => b.getCard(w.cardId));
  assert.deepEqual([card.stage, card.status], ["Plan", "idle"]);
  assert.equal(w.repo.git(["rev-parse", "HEAD"], w.clone), main);

  assert.deepEqual(await withBoard(w.dir, (b) => b.needsHuman()), []);
  const status = await cli(w.dir, ["status", "--json", "--project", w.dir]);
  assert.equal(status.code, 0, status.err);
  // Nothing about card 1 needs a person; the only entry is the card the operator added into the protected Intake.
  const needs = (JSON.parse(status.out) as { needsYou: { needs: { kind: string; card: { number: number; title: string } | null }[] } }).needsYou.needs;
  assert.deepEqual(
    needs.map((n) => [n.kind, n.card?.title]),
    [["protected", "Follow-up"]],
  );

  // S8: the log lists exactly the four answers' entries, in order, under the operator's name.
  const expected = answers.flatMap((a) => (a.ok ? (a.logged as { eventId: string }[]) : []));
  assert.ok(expected.length >= 4, JSON.stringify(expected));
  const listed = await cli(w.dir, ["log", "--actor", "capsule ops-1 ", "--json", "--project", w.dir]);
  assert.equal(listed.code, 0, listed.err);
  const lines = listed.out.trim().split("\n").map((l) => JSON.parse(l) as { eventId: string; actor: string; kind: string });
  assert.deepEqual(
    lines.map((l) => l.eventId),
    expected.map((e) => e.eventId),
  );
  for (const l of lines) assert.match(l.actor, new RegExp(`^capsule ops-1 session ${SES} via nexus transit `));
  const text = await cli(w.dir, ["log", "--project", w.dir]);
  assert.equal(text.code, 0, text.err);
  // Each text line carries the actor right after its time.
  const opLines = text.out.split("\n").filter((l) => new RegExp(`^\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d UTC  capsule ops-1 session ${SES} via nexus transit `).test(l));
  assert.equal(opLines.length, lines.length, text.out);
  // No entry by another actor is returned.
  const other = await cli(w.dir, ["log", "--actor", "capsule someone-else ", "--json", "--project", w.dir]);
  assert.equal(other.out.trim(), "");
});

test("S7: under the init-written grant the operator cannot merge, confirm a merge, or pass a protected gate; refusals change nothing", async () => {
  const w = await world("reach-controls", WIDE);
  const { ops } = await operatorInit(w.dir);
  const wide = initGrant(ops);
  const s = await served(w.dir);

  // Card 2 awaiting the merge at Merge.
  const merging = await withBoard(w.dir, async (b) => {
    const [c] = await seedCards(b, [{ title: "Merging", stage: "Merge" }]);
    await b.write((tx) => tx.setCardStatus(c.cardId, "awaiting"));
    return c;
  });

  const refused = async (grant: Record<string, unknown>, input: Record<string, unknown>, code: string, message: RegExp): Promise<void> => {
    const before = await boardSnapshot(w.dir);
    const answer = await s.call(grant, { reason: "control", ...input });
    assert.ok(!answer.ok, JSON.stringify(answer));
    assert.equal(answer.error.code, code, JSON.stringify(answer));
    assert.match(answer.error.message, message);
    assert.deepEqual(await boardSnapshot(w.dir), before, JSON.stringify(input));
  };

  // 1. event is not granted by the wide block.
  await refused(wide, { verb: "event", name: "pr-merged", card: merging.number }, "not-granted", /event is not granted to capsule ops-1/);
  // 6. merge is no verb at all.
  await refused(wide, { verb: "merge", card: merging.number }, "unknown-verb", /"merge" is not a board tool verb/);
  // 5. restart cannot send a card into the protected Intake.
  await refused(wide, { verb: "restart", card: 1, to: "Intake" }, "protected-stage", /card 1 cannot enter Intake: Intake is a protected stage in this capsule's grant/);

  // 8. add with no stage places the card in the protected first stage.
  const added = await s.call(wide, { verb: "add", title: "New idea", reason: "seen in a log" });
  assert.ok(added.ok, JSON.stringify(added));
  const newCard = await withBoard(w.dir, async (b) => (await b.listCards()).find((c) => c.title === "New idea")!);
  assert.equal(newCard.stage, "Intake");

  // 7. the manifest holds no GitHub tool and the shell has no pushing program.
  const manifest = parse(fs.readFileSync(path.join(ops, "murmur.yaml"), "utf8")) as { artifacts: { name: string }[]; capabilities: { shell: { allow: string[] } } };
  assert.ok(!manifest.artifacts.some((a) => a.name.includes("tool-github")), JSON.stringify(manifest.artifacts));
  assert.deepEqual(manifest.capabilities.shell.allow, [...OPERATOR_SHELL]);
  assert.deepEqual(OPERATOR_SHELL, ["git", "cat", "ls", "head", "tail", "wc", "grep", "find", "sed", "diff"]);

  // A block granting act: init refreshes its own file with the new grant.
  patchPreset(w.presetFile, (_stages, preset) => void (preset.operator = { verbs: ["read", "act", "author", "log add"] }));
  const reinit = await operatorInit(w.dir);
  assert.match(reinit.out, /^refreshed .*murmur\.yaml$/m);
  const act = initGrant(ops);
  assert.deepEqual(act.verbs, ["read", "act", "author", "log add"]);
  assert.deepEqual(act.protect, ["Intake", "Merge"]);

  // 2. event under act still cannot confirm the merge: Merge is protected.
  await refused(act, { verb: "event", name: "pr-merged", card: merging.number }, "protected-stage", new RegExp(`card ${merging.number} cannot leave Merge forward: Merge is a protected stage in this capsule's grant`));
  // 3. mv from Ship past Merge.
  await refused(act, { verb: "mv", card: 1, to: "Done" }, "protected-stage", /card 1 cannot pass Merge on its way to Done: Merge is a protected stage in this capsule's grant/);
  // 4. mv into Intake.
  await refused(act, { verb: "mv", card: 1, to: "Intake" }, "protected-stage", /card 1 cannot enter Intake: Intake is a protected stage in this capsule's grant/);
  // 8. the added card cannot leave Intake forward.
  await refused(act, { verb: "mv", card: newCard.number, to: "Plan" }, "protected-stage", new RegExp(`card ${newCard.number} cannot leave Intake forward`));

  // Refused calls wrote no log entry: the only operator entries are the add's.
  const listed = await cli(w.dir, ["log", "--actor", "capsule ops-1 ", "--json", "--project", w.dir]);
  const kinds = listed.out.trim().split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { kind: string }).kind);
  assert.deepEqual(kinds, (added.ok ? (added.logged as { kind: string }[]) : []).map((e) => e.kind));
});
