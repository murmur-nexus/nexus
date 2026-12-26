// 322f83ba: preset-runtime-rust-sdlc: a plan that splits the request passes Plan without a contract, and Route creates the
// child cards. The installed Plan stage under a fake launcher and the package's own route.sh, on one board.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { createTickEngine, formatEntry, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { makeReportStore, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { git, installOnly, world, write } from "./support/rustSdlcGithub.js";
import { dmn, loadTestPreset } from "./support/transitRun.js";

installOnly("true");

const INDEX_TS = path.resolve(import.meta.dirname, "..", "src", "index.ts");
const SAVED = { ...process.env };
function restoreEnv(): void {
  for (const key of Object.keys(process.env)) if (!(key in SAVED)) delete process.env[key];
  Object.assign(process.env, SAVED);
}
after(restoreEnv);

const SPLIT_PLAN = "# Plan\n\nSplit: yes\n";
const CONTRACT = "| C1 | new | the program prints a report |\n";
const brief = (title: string) => `# ${title}\n\n${title}, and nothing else.\n`;

/** A board with one card at Plan, and what its planner leaves: `files` in `.transit/`, and `kinds` attached from there. */
async function planned(name: string, files: Record<string, string>, kinds: string[], body: (w: Awaited<ReturnType<typeof run>>) => Promise<void>): Promise<void> {
  let board: BoardService | undefined;
  try {
    const w = await run(name, files, kinds, (b) => (board = b));
    await body(w);
  } finally {
    await board?.close();
    restoreEnv();
  }
}

async function run(name: string, files: Record<string, string>, kinds: string[], opened: (board: BoardService) => void) {
  const w = world(name);
  // The git-clone provider and route.sh fetch from the bare repository on this disk.
  git(w.project, ["remote", "set-url", "origin", `file://${w.github.remote}`]);
  // route.sh adds the children with this checkout's nexus. Its notes on the card (`log add`) are not under test, and each would start another one.
  write(path.join(w.github.bin, "nexus"), `#!/bin/sh\n[ "$2" = log ] && exit 0\nexec "${process.execPath}" --import "${import.meta.resolve("tsx")}" "${INDEX_TS}" "$@"\n`, 0o755);
  // The engine and its scripts read process.env; the engine sets the variables of a card itself.
  const env = { ...w.env };
  for (const key of ["workspace", "card_id", "number", "title", "commit_type", "TRANSIT_DELIVERABLES", "TRANSIT_CO_AUTHOR"]) delete env[key];
  Object.assign(process.env, env);

  const board = await openBoard({ projectDir: w.project });
  opened(board);
  const preset = await loadTestPreset(path.join(w.board, "preset.yaml"));
  const { cardId } = await board.write((tx) => {
    const card = tx.createCard({ title: "Apply pins", stage: "Plan" });
    tx.setField(card.cardId, { name: "request", type: "text", value: "Three things." });
    return card;
  });
  const launcher = fakeLauncher();
  const store = makeReportStore();
  after(() => fs.rmSync(store.stateDir, { recursive: true, force: true }));
  const engine = await createTickEngine({ board, preset, projectDir: w.project, launcher, reports: store.reader, daemonId: dmn(1), preflight: PASSING_PREFLIGHT });
  const entries: TickEntry[] = [...(await engine.tick()).entries];
  const said = () => entries.map(formatEntry).join("\n");
  assert.equal(launcher.launches.length, 1, said());
  const [launch] = launcher.launches;
  assert.ok(launch.request.workdir);
  for (const [rel, text] of Object.entries(files)) write(path.join(launch.request.workdir, ".transit", rel), text);
  store.write(launch.reportSessionId, {
    outcome: "success",
    summary: "Planned.",
    deliverables: kinds.map((kind) => ({ name: kind, kind, uri: `.transit/${kind}.md` })),
  });
  launcher.end(0);
  entries.push(...(await engine.drain()).entries);

  return {
    board,
    cardId,
    said,
    /** Where the card is, and the reason it last stalled. */
    async card() {
      const card = await board.getCard(cardId);
      const reasons = (await board.listEvents({ cardId, kinds: ["card-stalled"] })).map((e) => (e.payload as { reason: string }).reason);
      return { at: [card.stage, card.status], reasons };
    },
    /** Runs Route to its end. */
    async route() {
      entries.push(...(await engine.tick()).entries);
      assert.equal(engine.inFlight().length, 1, said());
      while (engine.inFlight().length > 0) {
        await engine.whenAnyRunEnds();
        entries.push(...(await engine.drain()).entries);
      }
      assert.equal(launcher.launches.length, 1, "Route is a script");
    },
  };
}

test("a split with three briefs and no contract goes to Route, which creates the children, each after the one before", async () => {
  const files = { "plan.md": SPLIT_PLAN, "split/01.md": brief("Read pins"), "split/02.md": brief("Apply pins"), "split/03.md": brief("Document pins") };
  await planned("split-three", files, ["plan"], async (w) => {
    assert.deepEqual(await w.card(), { at: ["Route", "idle"], reasons: [] }, w.said());
    await w.route();
    assert.deepEqual(await w.card(), { at: ["Route", "awaiting"], reasons: [] }, w.said());
    assert.deepEqual((await w.board.listDeliverables(w.cardId)).filter((d) => d.kind === "split").map((d) => d.uri), ["split:2,3,4"]);
    const cards = (await w.board.listCards()).sort((a, b) => a.number - b.number);
    const number = new Map(cards.map((c) => [c.cardId, c.number]));
    assert.deepEqual(
      cards.slice(1).map((c) => [c.number, c.title, c.stage, c.epic, c.dependsOn.map((id) => number.get(id))]),
      [
        [2, "Read pins", "Intake", "card-1", []],
        [3, "Apply pins", "Intake", "card-1", [2]],
        [4, "Document pins", "Intake", "card-1", [3]],
      ],
    );
  });
});

test("a plan that does not split still needs a contract", async () => {
  await planned("split-no", { "plan.md": "# Plan\n\nSplit: no\n", "split/01.md": brief("Left over") }, ["plan"], async (w) => {
    const { at, reasons } = await w.card();
    assert.deepEqual(at, ["Plan", "stalled"], w.said());
    assert.equal(reasons.length, 1);
    assert.ok(reasons[0].startsWith('post_conditions failed: no deliverable of kind "contract" was attached'), reasons[0]);
  });
});

const NO_BRIEF = 'post_conditions failed: deliverable "plan" (plan) says "Split: yes", but no file with content matches .transit/split/*.md';

test("a split with no brief stalls at Plan, and the reason names what is missing", async () => {
  await planned("split-no-brief", { "plan.md": SPLIT_PLAN }, ["plan"], async (w) => {
    const { at, reasons } = await w.card();
    assert.deepEqual(at, ["Plan", "stalled"], w.said());
    assert.equal(reasons.length, 1);
    assert.ok(reasons[0].startsWith(NO_BRIEF), reasons[0]);
  });
});

test("a split with a contract and one empty brief stalls at Plan for the brief", async () => {
  await planned("split-empty-brief", { "plan.md": SPLIT_PLAN, "contract.md": CONTRACT, "split/01.md": "" }, ["plan", "contract"], async (w) => {
    const { at, reasons } = await w.card();
    assert.deepEqual(at, ["Plan", "stalled"], w.said());
    assert.equal(reasons.length, 1);
    assert.ok(reasons[0].startsWith(NO_BRIEF), reasons[0]);
  });
});

test("a brief with no title passes Plan and stalls at Route, which says what a brief needs", async () => {
  await planned("split-no-title", { "plan.md": SPLIT_PLAN, "split/01.md": "Read the pins.\n" }, ["plan"], async (w) => {
    assert.deepEqual(await w.card(), { at: ["Route", "idle"], reasons: [] }, w.said());
    await w.route();
    const { at, reasons } = await w.card();
    assert.deepEqual(at, ["Route", "stalled"], w.said());
    assert.equal(reasons.length, 1);
    assert.ok(reasons[0].includes("needs a '# title' line and a request body"), reasons[0]);
    assert.equal((await w.board.listCards()).length, 1);
  });
});
