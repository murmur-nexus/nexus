// S10: every `nexus transit` command refuses a card's workspace as its project,
// before any preset is loaded or any board file is made, so a clone holding the
// project's committed `.nexus/transit/` is never taken for a board.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { workspaceProjectRefusal } from "../src/transit/command.js";
import { findWorkspaceRecord, recordPath, writeRecord } from "../src/transit/workspace/records.js";
import { cid, writeCardFile } from "./support/cardFiles.js";
import { cli } from "./support/intervene.js";
import { makeProject } from "./support/transitBoard.js";
import { loadTestPreset } from "./support/transitRun.js";

const PRESET = `version: 2
name: Guard test
mode: transit
workspace_provider:
  type: none
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Done
    executor: null
    advance_on: manual
`;

const CARD = (id: string) => `id = "${id}"\ntitle = "Committed card"\n`;

/** `<tmp>/p-clones/<cardId>/` holding a committed-style `.nexus/transit/`, and its record when `record`. */
function makeWorkspace(cardId: string, opts: { preset?: string; record?: boolean } = {}): { tmp: string; base: string; dir: string } {
  const tmp = makeProject("ws-guard");
  const base = path.join(tmp, "p-clones");
  const dir = path.join(base, cardId);
  const transit = path.join(dir, ".nexus", "transit");
  fs.mkdirSync(transit, { recursive: true });
  fs.writeFileSync(path.join(transit, "preset.yaml"), opts.preset ?? PRESET);
  writeCardFile(path.join(transit, "cards"), cid(7), CARD(cid(7)));
  if (opts.record !== false) {
    fs.mkdirSync(path.join(base, ".nexus-transit"), { recursive: true });
    writeRecord(base, {
      version: 1,
      kind: "git-clone",
      cardId,
      path: dir,
      provisionedBy: "Design",
      provisionedAt: 1,
      detail: {},
    });
  }
  return { tmp, base, dir };
}

const refusalText = (dir: string, cardId: string) => `${dir} is card ${cardId}'s workspace, not a board's project`;

test("S10: every command refuses a card's workspace, from inside it and through --project, and makes nothing", async () => {
  const cardId = cid(1);
  const { tmp, dir } = makeWorkspace(cardId);
  await loadTestPreset(path.join(dir, ".nexus", "transit", "preset.yaml"));
  const out = path.join(tmp, "out");
  const commands = [["import"], ["tick"], ["status"], ["show", "1"]];
  for (const via of ["cwd", "--project"] as const) {
    for (const argv of commands) {
      const r = via === "cwd" ? await cli(dir, argv) : await cli(tmp, [...argv, "--project", dir]);
      const what = `${argv.join(" ")} via ${via}`;
      assert.equal(r.code, 1, `${what}: ${r.out}${r.err}`);
      assert.ok(r.err.includes(refusalText(dir, cardId)), `${what}: ${r.err}`);
      assert.ok(r.err.includes("run nexus transit from the project whose board made it"), `${what}: ${r.err}`);
      assert.equal(fs.existsSync(path.join(dir, ".nexus", "transit", "board")), false, what);
      assert.equal(fs.existsSync(path.join(dir, ".nexus", "transit", ".gitignore")), false, what);
      assert.equal(fs.existsSync(out), false, what);
    }
  }
  const tick = await cli(dir, ["tick"]);
  assert.ok(tick.err.startsWith(`nexus transit tick: ${refusalText(dir, cardId)}`), tick.err);
  const status = await cli(dir, ["status"]);
  assert.ok(status.err.startsWith(`nexus transit: ${refusalText(dir, cardId)}`), status.err);
});

test("S10: the refusal comes before the preset is loaded", async () => {
  const cardId = cid(2);
  const { dir } = makeWorkspace(cardId, { preset: "version: 2\nstages: [oops\n" });
  for (const argv of [["tick"], ["run"], ["daemon"], ["import"]]) {
    const r = await cli(dir, argv);
    assert.equal(r.code, 1, argv.join(" "));
    assert.ok(r.err.includes(refusalText(dir, cardId)), r.err);
    assert.equal(r.err.trim().split("\n").length, 1, `only the workspace line: ${r.err}`);
    assert.ok(!r.err.includes("did not load"), r.err);
  }
  assert.equal(fs.existsSync(path.join(dir, ".nexus", "transit", "board")), false);
  // Without the record the same preset is what tick trips on.
  const { base } = makeWorkspace(cid(6), { preset: "version: 2\nstages: [oops\n", record: false });
  const unguarded = await cli(path.join(base, cid(6)), ["tick"]);
  assert.equal(unguarded.code, 1);
  assert.ok(unguarded.err.includes("did not load"), unguarded.err);
});

test("S10 control: the same folder without a record is a project, and import makes its board", async () => {
  const cardId = cid(3);
  const { dir } = makeWorkspace(cardId, { record: false });
  assert.equal(workspaceProjectRefusal(dir), null);
  const r = await cli(dir, ["import"]);
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.existsSync(path.join(dir, ".nexus", "transit", "board", "content.doltlite")));
  assert.ok(fs.existsSync(path.join(dir, ".nexus", "transit", ".gitignore")));
});

test("findWorkspaceRecord: a card-id folder with a record beside it, whatever the record holds", () => {
  const tmp = makeProject("ws-find");
  const base = path.join(tmp, "p-clones");
  const plain = path.join(base, "not-a-card");
  const card = path.join(base, cid(4));
  fs.mkdirSync(plain, { recursive: true });
  fs.mkdirSync(card, { recursive: true });
  fs.mkdirSync(path.join(base, ".nexus-transit"), { recursive: true });
  fs.writeFileSync(path.join(base, ".nexus-transit", "not-a-card.json"), "{}");

  assert.equal(findWorkspaceRecord(plain), null, "a basename that is no card id");
  assert.equal(findWorkspaceRecord(card), null, "no record");
  assert.equal(findWorkspaceRecord(path.join(base, cid(5))), null, "a missing folder");

  const recordFile = recordPath(base, cid(4));
  fs.writeFileSync(recordFile, "");
  assert.deepEqual(findWorkspaceRecord(card), { cardId: cid(4), recordFile });
  fs.writeFileSync(recordFile, "{ not json");
  assert.deepEqual(findWorkspaceRecord(card), { cardId: cid(4), recordFile });

  const link = path.join(tmp, "link-to-workspace");
  fs.symlinkSync(card, link);
  assert.deepEqual(findWorkspaceRecord(link), { cardId: cid(4), recordFile });
  assert.ok(workspaceProjectRefusal(link)?.startsWith(`${link} is card ${cid(4)}'s workspace`));
});
