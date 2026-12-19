// A card whose required document file is gone does not hold that kind: the
// `requires` rule refuses it at `enter` (mv, a tick's advance) and at
// `dispatch`, naming the deliverable, the stage that produced it and the path.
// Real tmpdir workspaces, real /bin/sh scripts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { formatWait } from "../src/transit/admission/index.js";
import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { createTickEngine, explainAdmission, formatEntry, type TickEntry } from "../src/transit/run/index.js";
import { cli, produce, snapshot } from "./support/intervene.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function project(design: StageSpec["script"] = undefined) {
  const p = makeRunProject({
    deliverableKinds: ["specification"],
    stages: [
      { name: "Backlog", roster: null },
      { name: "Design", produces: ["specification"], ...(design === undefined ? {} : { script: design }) },
      { name: "Work", requires: ["specification"] },
      { name: "Done", roster: null },
    ],
  });
  made.push(p.dir, p.workspaceRoot);
  return p;
}

const goneWait = (file: string) =>
  `requires: Work requires a deliverable kind the card does not hold: "specification"; its specification "spec.md" from Design is gone: ${file} does not exist; ` +
  `released when the file is put back or a run of Design attaches one again`;

/** The card's tmpdir workspace, with Design's `spec.md` attached and written there. */
async function specced(board: BoardService, root: string, cardId: string): Promise<string> {
  const ws = path.join(root, cardId);
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "spec.md"), "# Spec\n");
  await produce(board, cardId, "Design", [{ name: "spec.md", kind: "specification", uri: "spec.md" }]);
  return path.join(ws, "spec.md");
}

test("mv into Work refuses a card whose specification file was deleted, naming the path; put back, it moves", async () => {
  const p = project();
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Rate limits", stage: "Design" }]);
    const file = await specced(board, p.workspaceRoot, card.cardId);
    fs.rmSync(file);
    assert.ok(path.isAbsolute(file));
    const before = await snapshot(board, card.cardId);
    const refused = await cli(p.dir, ["mv", "1", "Work"]);
    assert.deepEqual(refused, { code: 1, out: "", err: `nexus transit mv: card 1 cannot enter Work: ${goneWait(file)}\n` });
    assert.deepEqual(await snapshot(board, card.cardId), before);

    const listed = await cli(p.dir, ["deliverables", "1"]);
    assert.match(listed.out, /spec\.md \(missing\)/);

    fs.writeFileSync(file, "# Spec\n");
    const moved = await cli(p.dir, ["mv", "1", "Work"]);
    assert.equal(moved.code, 0, moved.err);
    assert.equal((await board.getCard(card.cardId)).stage, "Work");
  } finally {
    await board.close();
  }
});

test("dispatch: an idle card in Work whose specification file is gone is explained with the same wait, and not launched", async () => {
  const p = project();
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Seeded", stage: "Work" }]);
    const file = await specced(board, p.workspaceRoot, card.cardId);
    fs.rmSync(file);
    const preset = await loadTestPreset(p.presetFile);
    const explained = await explainAdmission({ board, preset, cardId: card.cardId });
    assert.equal(explained?.point, "dispatch");
    assert.ok(explained && !explained.decision.admitted);
    assert.equal(formatWait(explained.decision.wait), goneWait(file));

    const launcher = fakeLauncher();
    const engine = await createTickEngine({ board, preset, projectDir: p.dir, launcher, reports: NO_REPORT_STORE, daemonId: dmn(1), preflight: PASSING_PREFLIGHT });
    const entries = (await engine.tick()).entries;
    const waiting = entries.find((e): e is Extract<TickEntry, { kind: "waiting" }> => e.kind === "waiting");
    assert.ok(waiting, entries.map(formatEntry).join("\n"));
    assert.equal(formatWait(waiting.wait), goneWait(file));
    assert.equal(launcher.launches.length, 0);
  } finally {
    await board.close();
  }
});

test("a tick advancing a card from Design whose specification was deleted writes card-waiting and leaves it complete in Design", async () => {
  // Design writes the spec, attaches it, then the file is deleted before the result is read.
  const p = project({ apply: 'cd "$workspace" && echo "# Spec" > spec.md && echo "specification spec.md" >> "$TRANSIT_DELIVERABLES" && rm spec.md' });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [card] = await seedCards(board, [{ title: "Deleted", stage: "Design" }]);
    const preset = await loadTestPreset(p.presetFile);
    const engine = await createTickEngine({ board, preset, projectDir: p.dir, launcher: fakeLauncher(), reports: NO_REPORT_STORE, daemonId: dmn(1), preflight: PASSING_PREFLIGHT });
    const all: TickEntry[] = [];
    for (let i = 0; i < 10 && !all.some((e) => e.kind === "waiting"); i++) {
      all.push(...(await engine.tick()).entries);
      if (engine.inFlight().length > 0) await engine.whenAnyRunEnds();
    }
    const file = path.join(p.workspaceRoot, card.cardId, "spec.md");
    const waiting = all.find((e): e is Extract<TickEntry, { kind: "waiting" }> => e.kind === "waiting");
    assert.ok(waiting, all.map(formatEntry).join("\n"));
    assert.equal(formatWait(waiting.wait), goneWait(file));
    const after = await board.getCard(card.cardId);
    assert.deepEqual([after.stage, after.status], ["Design", "complete"]);
    const [event] = (await board.listEvents({ cardId: card.cardId })).filter((e) => e.kind === "card-waiting");
    assert.equal((event.payload as { reason: string }).reason, goneWait(file));
    assert.deepEqual((await board.listDeliverables(card.cardId)).map((d) => d.name), ["spec.md"]);
  } finally {
    await board.close();
  }
});

test("a present file and an https uri are admitted", async () => {
  const p = project();
  const board = await openBoard({ projectDir: p.dir });
  try {
    const [here, web] = await seedCards(board, [
      { title: "Present", stage: "Design" },
      { title: "Web", stage: "Design" },
    ]);
    await specced(board, p.workspaceRoot, here.cardId);
    await produce(board, web.cardId, "Design", [{ name: "spec.md", kind: "specification", uri: "https://example.test/spec.md" }]);
    for (const n of ["1", "2"]) {
      const moved = await cli(p.dir, ["mv", n, "Work"]);
      assert.equal(moved.code, 0, moved.err);
    }
    assert.deepEqual([(await board.getCard(here.cardId)).stage, (await board.getCard(web.cardId)).stage], ["Work", "Work"]);
  } finally {
    await board.close();
  }
});
