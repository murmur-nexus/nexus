// preset-runtime-rust-sdlc's chain on a real tick engine: the installed preset's own top level keys and its real Sync script,
// with /bin/sh stand-ins for the other stages. Three cards, each depending on the one before, build on each other's pushed
// branches and land in order, also when the first is sent back and adds a commit or rewrites its branch.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { parse as parseYaml } from "yaml";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { createTickEngine, type TickEngine, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo } from "./support/gitRepo.js";
import { patchPreset } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { ENV, INSTALLED, TMP } from "./support/rustSdlcBoard.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

const BOARD = path.join(INSTALLED, ".nexus", "transit");
const made: string[] = [];
const cleanups: (() => Promise<void>)[] = [];
before(() => {
  // What the engine's git and scripts see: no configuration of the user's, and a `nexus` for the scripts' notes.
  const bin = path.join(TMP, "chain-bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "nexus"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  Object.assign(process.env, ENV, { PATH: `${bin}:${process.env.PATH}` });
});
after(async () => {
  for (const clean of cleanups) await clean();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

interface Installed {
  max_concurrent_capsules: number;
  queue_order: string;
  parent_reset: unknown;
  on_dropped_dependency: string;
  touch_lock: unknown;
  board_files: unknown;
  stages: ({ name: string } & Record<string, unknown>)[];
}

const TITLES = ["one", "two", "three"];

async function chain(name: string) {
  const installed = parseYaml(fs.readFileSync(path.join(BOARD, "preset.yaml"), "utf8")) as Installed;
  const repo = makeRepo(name);
  made.push(repo.parent);
  const base = path.join(repo.parent, "clones");
  const bare = path.join(repo.parent, "origin.git");
  repo.git(["clone", "-q", "--bare", repo.dir, bare], repo.parent);
  const url = pathToFileURL(bare).href;
  const gates = path.join(repo.parent, "gates");
  const work = path.join(repo.parent, "work");
  fs.mkdirSync(gates);
  fs.mkdirSync(work);
  const waits = (gate: string) => `while [ ! -e ${gates}/${gate}.$number ]; do sleep 0.05; done`;

  const project = makeRunProject({
    stages: [
      // Where Sync sends a card back to. Nothing runs here: the cards start at Sync.
      { name: "Plan", roster: null },
      { name: "Sync", script: true },
      { name: "Build", script: { apply: `sh ${work}/\${card_id}` } },
      { name: "Review", script: { apply: waits("review") } },
      { name: "Ship", script: true },
      { name: "Done", roster: null },
    ],
    parentReset: {},
    gitClone: { repo: repo.dir, base, config: { start_point: "main", fetch: true, origin: url, push: "stage" } },
  });
  made.push(project.dir, project.workspaceRoot);
  fs.cpSync(path.join(BOARD, "scripts"), path.join(path.dirname(project.presetFile), "scripts"), { recursive: true });
  patchPreset(project.presetFile, (stages, doc) => {
    const preset = doc as Record<string, unknown>;
    for (const key of ["max_concurrent_capsules", "queue_order", "parent_reset", "on_dropped_dependency", "touch_lock", "board_files"] as const) preset[key] = installed[key];
    const stage = (n: string) => stages.find((s) => s.name === n)!;
    const sync = installed.stages.find((s) => s.name === "Sync")!;
    for (const key of ["executor", "advance_on", "reverse_unattended", "on_outcome"]) stage("Sync")[key] = sync[key];
    stage("Build").merge_dependencies = true;
    stage("Build").concurrency = 3;
    stage("Review").concurrency = 3;
    // The check refuses the card once when the test put bad.<number> there.
    const check = `${waits("land")}; [ ! -e ${gates}/bad.$number ] || { rm ${gates}/bad.$number; echo refused >&2; exit 1; }`;
    Object.assign(stage("Ship"), { executor: { type: "merge_queue", target: "main", check, stack_dependencies: true }, concurrency: 4, on_outcome: { rejected: { return_to: "Build", max_rounds: 4 } } });
  });
  const board: BoardService = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const engine: TickEngine = await createTickEngine({ board, preset, projectDir: project.dir, launcher: fakeLauncher(), reports: NO_REPORT_STORE, daemonId: dmn(1), preflight: PASSING_PREFLIGHT });
  const cards = await seedCards(board, TITLES.map((title, i) => ({ title, stage: "Sync", dependsOn: i === 0 ? undefined : [i - 1] })));
  await board.write((tx) => cards.forEach((c) => tx.setCardTouches(c.cardId, ["CHANGELOG.md", "shared.txt"])));

  // Each Build adds its card's line to the shared file, once, and notes what it saw.
  const does = (i: number, sh = "") =>
    fs.writeFileSync(
      path.join(work, cards[i]!.cardId),
      `set -e\necho "$(git log --format=%s origin/main..HEAD | tr '\\n' ' ')" >> ${gates}/built.$number\n` +
        `grep -qx ${TITLES[i]} shared.txt 2>/dev/null || { echo ${TITLES[i]} >> shared.txt; git add shared.txt; git commit -qm ${TITLES[i]}; }\n${sh}\n`,
    );
  TITLES.forEach((_, i) => does(i));

  const entries: TickEntry[] = [];
  const tick = async () => void entries.push(...(await engine.tick()).entries);
  const release = (gate: string, ...numbers: number[]) => numbers.forEach((n) => fs.writeFileSync(path.join(gates, `${gate}.${n}`), ""));
  const w = {
    cards,
    does,
    gates,
    release,
    builds: (n: number) => (fs.existsSync(path.join(gates, `built.${n}`)) ? fs.readFileSync(path.join(gates, `built.${n}`), "utf8").trimEnd().split("\n") : []),
    stage: async (i: number) => (await board.getCard(cards[i]!.cardId))!.stage,
    events: async (i: number, kind: string) => (await board.listEvents({ cardId: cards[i]!.cardId })).filter((e) => e.kind === kind),
    landed: () => entries.flatMap((e) => (e.kind === "landed" ? [e.number] : [])),
    main: (file: string) => repo.git(["show", `main:${file}`], bare).split("\n"),
    /** The cards of main's merges, oldest first, by what each brought to the shared file. */
    order: () =>
      repo
        .git(["log", "--first-parent", "--reverse", "--merges", "--format=%H", "main"], bare)
        .split("\n")
        .map((c) => repo.git(["show", `${c}:shared.txt`], bare).split("\n").length),
    until: async (done: () => boolean | Promise<boolean>, what: string) => {
      const end = Date.now() + 60_000;
      while (!(await done())) {
        assert.ok(Date.now() < end, `timed out waiting for ${what}: ${JSON.stringify(entries.filter((e) => e.kind !== "queued").slice(-12))} ${JSON.stringify((await board.listCards()).map((c) => [c.number, c.stage, c.status]))}`);
        await new Promise((r) => setTimeout(r, 40));
        await tick();
      }
    },
    allDone: async () => (await board.listCards()).every((c) => c.stage === "Done"),
  };
  cleanups.push(async () => {
    for (const gate of ["review", "land"]) release(gate, ...cards.map((c) => c.number));
    await engine.drain().catch(() => undefined);
    await board.close();
  });
  return w;
}

/** All three wait in Ship's queue, then card 1's check refuses it and its next Build does `again`. */
async function sentBack(name: string, again: string) {
  const w = await chain(name);
  w.release("review", 1, 2, 3);
  await w.until(async () => (await w.stage(2)) === "Ship", "the third card to queue");
  assert.deepEqual(w.landed(), []);
  w.does(0, again);
  fs.writeFileSync(path.join(w.gates, "bad.1"), "");
  w.release("land", 1, 2, 3);
  await w.until(w.allDone, "every card to land");
  assert.deepEqual(w.landed(), [1, 2, 3]);
  return w;
}

// Side by side, or the file runs into the runner's time limit.
describe("preset-runtime-rust-sdlc chain", { concurrency: true }, () => {
  test("the second card builds on the first while it is still in review, and the three land in order", async () => {
    const w = await chain("rsdlc-chain");
    await w.until(async () => w.builds(2).length > 0, "card 2 to build");
    assert.equal(await w.stage(0), "Review");
    assert.deepEqual(w.landed(), []);
    assert.equal(w.builds(2)[0]!.trim(), "one", "card 2 starts on card 1's commit");

    w.release("review", 1, 2, 3);
    w.release("land", 1, 2, 3);
    await w.until(w.allDone, "every card to land");
    assert.deepEqual(w.landed(), [1, 2, 3]);
    assert.deepEqual(w.main("shared.txt"), TITLES);
    assert.deepEqual(w.order(), [1, 2, 3]);
  });

  test("the first card returns to Build and adds a commit: the cards behind go back, merge it and still land after it", async () => {
    const w = await sentBack("rsdlc-chain-commit", "echo fixed > fix.txt; git add fix.txt; git commit -qm fix");
    assert.equal(w.builds(1).length, 2);
    for (const i of [1, 2]) {
      assert.ok((await w.events(i, "card-parent-reset")).length > 0, `card ${i + 1} was sent back`);
      assert.match(w.builds(i + 1).at(-1)!, /fix/, `card ${i + 1} built on the new commit`);
    }
    assert.deepEqual(w.main("fix.txt"), ["fixed"]);
    assert.deepEqual(w.main("shared.txt"), TITLES);
  });

  test("the first card's branch is rewritten: the cards behind are built again and still land after it", async () => {
    const w = await sentBack("rsdlc-chain-rewrite", "git reset -q --hard HEAD~1; echo one > shared.txt; git add shared.txt; git commit -qm one-again");
    assert.ok((await w.events(1, "dependency-rebuild")).length > 0, "card 2 was built again");
    assert.match(w.builds(2).at(-1)!, /one-again/);
    assert.deepEqual(w.main("shared.txt"), TITLES);
  });
});
