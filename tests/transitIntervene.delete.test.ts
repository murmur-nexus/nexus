// `archive` and `delete` (S12): in-flight runs are stopped first; a deleted
// card is gone from every read, keeps its history, and frees nothing an
// import could collide with.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { cardsDir } from "../src/transit/cards/index.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { createWorkspaceProvider } from "../src/transit/workspace/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { assertAgrees, cli, produce } from "./support/intervene.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

test("S12: archive stops the run first; delete tears down, refuses unattended, and leaves only history", async () => {
  const p = makeRunProject({ stages: [{ name: "Work" }, { name: "Review", roster: null }] });
  const board = await openBoard({ projectDir: p.dir });
  try {
    const preset = await loadTestPreset(p.presetFile);
    const [running, doomed, dependent] = await seedCards(board, [
      { title: "Running", stage: "Work" },
      { title: "Doomed", stage: "Review" },
      { title: "Depends on doomed", stage: "Review", dependsOn: [1] },
    ]);
    const launcher = fakeLauncher();
    const engine = await createTickEngine({ reports: NO_REPORT_STORE, board, preset, projectDir: p.dir, launcher, daemonId: dmn(1) });
    await engine.tick();
    const formationId = launcher.launches[0].runId.formationId!;

    const provider = (await createWorkspaceProvider({ type: "tmpdir", config: { root: p.workspaceRoot } }, { projectDir: p.dir }))!;
    const { handle } = await provider.provision({ cardId: doomed.cardId, stage: "Review" });
    fs.writeFileSync(path.join(handle.path, "notes.md"), "n");
    await produce(board, doomed.cardId, "Work", [{ name: "patch" }]);
    await board.write((tx) => {
      tx.setCardStatus(doomed.cardId, "stalled");
      tx.appendEvent({ cardId: doomed.cardId, kind: "card-stalled", needsHuman: true, reason: "stuck" });
    });
    fs.mkdirSync(cardsDir(p.dir), { recursive: true });
    const cardFile = path.join(cardsDir(p.dir), `${doomed.cardId}.toml`);
    fs.writeFileSync(cardFile, `id = "${doomed.cardId}"\ntitle = "Doomed"\nstage = "Review"\n`);

    const asked: string[] = [];
    const archive = await cli(p.dir, ["archive", "1", "--yes"], {
      interventions: {
        stopFormation: async (id: string) => {
          asked.push(id);
          return { stopped: true, lines: [`stopped ${id}`] };
        },
      },
    });
    assert.equal(archive.code, 0, archive.err);
    assert.deepEqual(asked, [formationId]);
    // Card 1's dispatch provisioned a tmpdir workspace; archive removes it once the run has stopped.
    const runningWs = provider.locate({ cardId: running.cardId, stage: "Work" }).path;
    assert.ok(archive.out.includes(`  remove workspace ${runningWs} (tmpdir) and everything in it\n`), archive.out);
    assert.ok(archive.out.endsWith(`stopped ${formationId}\ncard 1 archived; its deliverables and notes stay\nworkspace ${runningWs} removed\n`), archive.out);
    assert.equal(fs.existsSync(runningWs), false);
    assert.notEqual((await board.findCard({ cardId: running.cardId }))!.archivedAt, null);
    assert.doesNotMatch((await cli(p.dir, ["status"])).out, /card 1 /);
    launcher.endAll();
    assert.ok((await engine.drain()).entries.some((e) => e.kind === "fenced-out" && e.number === 1));

    const unattended = await cli(p.dir, ["delete", "2"]);
    assert.equal(unattended.code, 1);
    assert.ok(unattended.out.includes(`  remove workspace ${handle.path} (tmpdir)`), unattended.out);
    assert.ok(unattended.out.includes(`  delete the card; card 3 "Depends on doomed" no longer depends on it`), unattended.out);
    assert.match(unattended.err, /pass --yes to do it without a terminal\. Nothing was changed\./);
    assert.ok(fs.existsSync(handle.path));

    const deleted = await cli(p.dir, ["delete", "2", "--yes"]);
    assert.equal(deleted.code, 0, deleted.err);
    assert.match(deleted.out, /card 2 deleted\n$/);
    assert.equal(fs.existsSync(handle.path), false);
    assert.doesNotMatch((await cli(p.dir, ["ls", "--all"])).out, /card 2 /);
    assert.deepEqual(await cli(p.dir, ["show", "2"]), { code: 1, out: "", err: "nexus transit show: no card 2 on the board\n" });
    assert.doesNotMatch((await cli(p.dir, ["status"])).out, /card 2 /);
    assert.deepEqual((await board.getCard(dependent.cardId)).dependsOn, []);
    assert.deepEqual(await board.deletedCard(doomed.cardId), { number: 2, deletedAt: (await board.deletedCard(doomed.cardId))!.deletedAt });

    const imported = await cli(p.dir, ["import"]);
    assert.equal(imported.code, 1);
    assert.ok(
      imported.err.includes(
        `${cardFile}: card ${doomed.cardId} (card 2) was deleted from this board; a card file cannot bring it back: give the file a new id, or remove it`,
      ),
      imported.err,
    );

    const history = await board.listEvents({ cardId: doomed.cardId });
    assert.equal(history.at(-1)!.kind, "card-deleted");
    assert.ok(history.some((e) => e.kind === "card-stalled"));
    assert.equal((await board.listReports(doomed.cardId)).length, 1);
    const fresh = await board.write((tx) => tx.createCard({ title: "Next", stage: "Work" }));
    assert.equal(fresh.number, 4);
    await assertAgrees(board);
  } finally {
    await board.close();
  }
});
