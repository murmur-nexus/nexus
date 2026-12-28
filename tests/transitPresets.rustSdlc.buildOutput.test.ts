// 12b822cd: preset-runtime-rust-sdlc leaves no build output behind: Verify, on the installed board with a fake launcher.
// The regression comparison's folder is in transitPresets.rustSdlc.regressFolder.test.ts.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { createTickEngine, formatEntry, type TickEntry } from "../src/transit/run/index.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { cli, produce } from "./support/intervene.js";
import { makeReportStore, PASSING_PREFLIGHT, type ReportFileFields } from "./support/reportStore.js";
import { git, INSTALLED, TMP, write } from "./support/rustSdlcBoard.js";
import { dmn, loadTestPreset, seedCards } from "./support/transitRun.js";

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}
const tags = (dir: string): string[] => walk(dir).filter((f) => path.basename(f) === "CACHEDIR.TAG");

const VERIFICATION = "## Criteria\n\n| C1 |\n\n## Evidence\n\nran it\n\n## Verdict\n\nDone.\nTrack: Ship\n";
const PASSED: ReportFileFields = { outcome: "success", summary: "C1 holds.", deliverables: [{ name: "verification", kind: "verification", uri: "verification.md" }] };

/** A copy of the installed board with one card at Verify, driven by an engine whose sessions have real records folders. */
async function atVerify(name: string) {
  const dir = path.join(TMP, name);
  fs.cpSync(INSTALLED, dir, { recursive: true });
  git(dir, ["remote", "add", "origin", "https://example.invalid/tally.git"]);
  const board = await openBoard({ projectDir: dir });
  const preset = await loadTestPreset(path.join(dir, ".nexus", "transit", "preset.yaml"));
  const [{ cardId }] = await seedCards(board, [{ title: "Add --demo", stage: "Verify" }]);
  await produce(board, cardId, "Guard", [{ name: "guard", kind: "guard", uri: "guarded:1234567" }]);
  const launcher = fakeLauncher({ recordsDir: (sessionId) => path.join(dir, "records", sessionId) });
  const store = makeReportStore();
  after(() => fs.rmSync(store.stateDir, { recursive: true, force: true }));
  const engine = await createTickEngine({ board, preset, projectDir: dir, launcher, reports: store.reader, daemonId: dmn(1), preflight: PASSING_PREFLIGHT });
  return {
    dir,
    board,
    cardId,
    /** Dispatches a run of Verify, has it leave its files and `fields`, and ends it. */
    async run(fields: ReportFileFields) {
      const entries: TickEntry[] = [...(await engine.tick()).entries];
      const i = launcher.launches.length - 1;
      assert.equal(launcher.running().length, 1, entries.map(formatEntry).join("\n"));
      const launch = launcher.launches[i];
      assert.ok(launch.request.workdir);
      const workdir = launch.request.workdir;
      const session = path.join(dir, "records", launch.reportSessionId);
      const found = fs.existsSync(path.join(workdir, "verification.md"));
      write(path.join(session, "trace.jsonl"), "{}\n");
      for (const f of ["logs/run.log", "tmp/tgt-main/CACHEDIR.TAG", "tmp/tgt-main/debug/tally", "tmp/tgt-result/CACHEDIR.TAG"]) write(path.join(session, f), "x\n");
      write(path.join(workdir, "result", "target", "CACHEDIR.TAG"), "x\n");
      write(path.join(workdir, "verification.md"), VERIFICATION);
      store.write(launch.reportSessionId, fields);
      launcher.end(i);
      entries.push(...(await engine.drain()).entries);
      const card = await board.getCard(cardId);
      return { session, workdir, found, at: [card.stage, card.status], entries };
    },
  };
}

test("S3: a Verify that succeeds leaves its report, trace and logs and no target folder, and the card is at Ship", async () => {
  const w = await atVerify("verify-passes");
  const r = await w.run(PASSED);
  assert.deepEqual(r.at, ["Ship", "idle"], r.entries.map(formatEntry).join("\n"));
  assert.deepEqual([...tags(r.session), ...tags(r.workdir)], []);
  assert.deepEqual(walk(r.session).map((f) => path.relative(r.session, f)).sort(), ["logs/run.log", "trace.jsonl"]);
  assert.equal(fs.readFileSync(path.join(r.workdir, "verification.md"), "utf8"), VERIFICATION);
  assert.deepEqual(r.entries.filter((e) => e.kind === "warning"), []);
  await w.board.close();
});

test("S10: a blocked Verify is retried in the same workspace, finds what the first run wrote, and the card moves to Ship", async () => {
  const w = await atVerify("verify-retried");
  const first = await w.run({ ...PASSED, outcome: "blocked", summary: "the host record is missing" });
  assert.deepEqual(first.at, ["Verify", "stalled"]);
  assert.deepEqual([...tags(first.session), ...tags(first.workdir)], []);
  const retried = await cli(w.dir, ["retry", "1", "--yes"], { interventions: { getConversation: async () => ({ messages: [] }) } });
  assert.equal(retried.code, 0, retried.err);
  const second = await w.run(PASSED);
  assert.deepEqual([second.at, second.workdir, second.found], [["Ship", "idle"], first.workdir, true]);
  assert.notEqual(second.session, first.session);
  for (const dir of [first.session, second.session, second.workdir]) assert.deepEqual(tags(dir), []);
  await w.board.close();
});
