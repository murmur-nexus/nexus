// 2b4995a2 S10–S12: `nexus transit target mv` and `retry` run the board's own commands on the
// target as the person who asked: the document's `card` says where the card is and what the
// command said, a dry run changes nothing, and each refusal is the board command's own, word
// for word. The daemon is a fake; script stages only, so no capsule or model is needed.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardEvent } from "../src/transit/board/index.js";
import { defaultRunScript } from "../src/transit/intervene/context.js";
import { cli, produce } from "./support/intervene.js";
import { dmn, seedCards } from "./support/transitRun.js";
import { boardFingerprint, fakeDaemon, runTarget, transportPackage, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-card-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const LIBRARY = path.join(TMP, "lib");
writePackage(LIBRARY, "transport", transportPackage());
writePackage(LIBRARY, "unattended", transportPackage("0.1.0", "unattended", "    reverse_unattended: true\n"));
after(() => {
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const daemon = fakeDaemon(5200);
const project = (board: string) => path.join(MACHINE_DIR, "boards", board);
const ioFor = (verb: "mv" | "retry") => ({ cwd: TMP, machineFile: MACHINE_FILE, presetLibrary: LIBRARY, hostName: "host-card", actor: `ada via nexus transit target ${verb}`, target: { ...daemon.io } });

async function provisioned(board: string, stage: string, opts: { preset?: string; stalled?: boolean; ran?: boolean } = {}): Promise<string> {
  const r = await runTarget(["provision", "local", "--board", board, "--preset", opts.preset ?? "transport"], ioFor("mv"));
  assert.equal(r.code, 0, r.out + r.err);
  const b = await openBoard({ projectDir: project(board), mustExist: true });
  try {
    const [card] = await seedCards(b, [{ title: "One", stage }]);
    if (opts.ran === true) await produce(b, card.cardId, stage, [{ name: "out.txt" }]);
    if (opts.stalled === true) {
      await b.write((tx) => {
        tx.setCardStatus(card.cardId, "stalled");
        tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", needsHuman: true, reason: "the script exited 1" });
      });
    }
    return card.cardId;
  } finally {
    await b.close();
  }
}

async function cardEvents(board: string, cardId: string): Promise<BoardEvent[]> {
  const b = await openBoard({ projectDir: project(board), mustExist: true });
  try {
    return await b.listEvents({ cardId });
  } finally {
    await b.close();
  }
}

async function ok(argv: string[]) {
  const r = await runTarget(argv, ioFor(argv[0] as "mv"));
  assert.equal(r.code, 0, `${argv.join(" ")}: ${r.out}${r.err}`);
  return r.doc;
}

test("S10: mv previews, moves and says who moved the card", async () => {
  const by = "ada via nexus transit target mv";
  const id = await provisioned("m1", "Backlog");
  const before = boardFingerprint(project("m1"));
  const preview = await ok(["mv", "local", "1", "Build", "--board", "m1", "--dry-run"]);
  assert.equal(preview.verb, "mv");
  assert.equal(preview.state, "ready");
  assert.deepEqual(preview.changes, []);
  const { lines, ...rest } = preview.card;
  assert.deepEqual(rest, { id, number: 1, stage: "Backlog", status: "idle", outcome: "dry-run", by, warnings: [] });
  assert.equal(lines[0], 'card 1 "One" — nexus transit mv will:');
  assert.equal(lines.at(-1), "dry run: nothing was changed");
  assert.deepEqual(boardFingerprint(project("m1")), before);

  const moved = await ok(["mv", "local", "1", "Build", "--board", "m1", "--reason", "approved"]);
  assert.deepEqual(moved.changes, ["moved card 1 to Build"]);
  assert.equal(moved.card.stage, "Build");
  assert.equal(moved.card.outcome, "done");
  assert.equal(moved.daemon.pid, 5200);
  assert.equal(moved.readiness, null);
  const event = (await cardEvents("m1", id)).find((e) => e.kind === "card-moved")!;
  assert.equal(event.actor, by);
  assert.equal(event.actorReason, "approved");

  const again = await ok(["mv", "local", id, "Build", "--board", "m1"]);
  assert.deepEqual(again.changes, []);
  assert.equal(again.card.outcome, "nothing");
  assert.deepEqual(again.card.lines, ["card 1 is already in Build"]);
  assert.deepEqual(daemon.signals, []);
});

test("S11: retry previews, then starts a stalled card again as the caller", async () => {
  const id = await provisioned("r1", "Build", { stalled: true });
  const before = boardFingerprint(project("r1"));
  const preview = await ok(["retry", "local", "1", "--board", "r1", "--dry-run"]);
  assert.equal(preview.card.outcome, "dry-run");
  assert.equal(preview.card.status, "stalled");
  assert.ok(preview.card.lines.some((l: string) => l.startsWith("drops: ")), preview.card.lines.join("\n"));
  assert.ok(preview.card.lines.some((l: string) => l.startsWith("conversation: ")));
  assert.equal(preview.card.lines.at(-1), "dry run: nothing was changed");
  assert.equal(preview.card.warnings.length, 1);
  assert.match(preview.card.warnings[0], /script/);
  assert.deepEqual(boardFingerprint(project("r1")), before);

  const retried = await ok(["retry", "local", "1", "--board", "r1"]);
  assert.deepEqual(retried.changes, ["retried card 1 in Build"]);
  assert.equal(retried.card.status, "idle");
  assert.equal(retried.card.by, "ada via nexus transit target retry");
  const events = await cardEvents("r1", id);
  const rerun = events.find((e) => e.kind === "card-rerun")!;
  assert.equal(rerun.actor, "ada via nexus transit target retry");
});

test("mv and retry hand over what status does", async () => {
  await provisioned("h1", "Backlog");
  const edited = path.join(project("h1"), ".nexus", "transit", "preset.yaml");
  fs.writeFileSync(edited, `# ours\n${fs.readFileSync(edited, "utf8")}`);
  await ok(["set", "local", "--board", "h1", "--set", "transport=set2-http"]);
  const status = (await runTarget(["status", "local", "--board", "h1"], ioFor("mv"))).doc;
  const moved = await ok(["mv", "local", "1", "Build", "--board", "h1"]);
  assert.equal(moved.state, "needs-person");
  assert.equal(moved.handOver.length, 1);
  assert.deepEqual(moved.handOver, status.handOver);
});

test("S12: mv and retry refuse as the board's own commands do, in the same words, and change nothing", async () => {
  await provisioned("x1", "Build", { ran: true });
  await provisioned("x2", "Build", { ran: true, preset: "unattended" });
  await provisioned("x3", "Backlog");
  // A card a run holds.
  const heldId = await provisioned("x4", "Build");
  const held = await openBoard({ projectDir: project("x4"), mustExist: true });
  const claim = await held.claim({ cardId: heldId, track: "Build", daemonId: dmn(1), ttlMs: 600_000, capsules: 0 });
  assert.ok(claim.claimed);
  await held.close();

  // The log a reverse script writes is named after the moment it was planned.
  const still = (text: string) => text.replace(/-reverse-\d+\.log/g, "-reverse-<at>.log");
  const same = async (board: string, verb: "mv" | "retry", words: string[], flags: string[], code: string, expected: RegExp) => {
    const what = `${verb} ${words.join(" ")} ${flags.join(" ")}`;
    const before = boardFingerprint(project(board));
    const own = await cli(TMP, [verb, ...words, ...flags, "--project", project(board)], { interventions: { runScript: defaultRunScript } });
    assert.equal(own.code, 1, `${what}: ${own.out}${own.err}`);
    const r = await runTarget([verb, "local", ...words, "--board", board, ...flags], ioFor(verb));
    assert.equal(r.code, 1, `${what}: ${r.out}`);
    assert.equal(r.doc.error.code, code, r.out);
    assert.equal(still(r.doc.error.message), still(own.out + own.err).trimEnd(), what);
    assert.match(r.doc.error.message, expected);
    assert.deepEqual(boardFingerprint(project(board)), before, `${what}: nothing changed`);
  };
  await same("x3", "mv", ["9", "Build"], [], "no-card", /^nexus transit mv: no card 9 on the board$/);
  await same("x3", "retry", ["9"], [], "no-card", /^nexus transit retry: no card 9 on the board$/);
  await same("x3", "mv", ["1", "Nowhere"], [], "failed", /Nowhere/);
  await same("x2", "mv", ["1", "Backlog"], [], "failed", /^card 1 "One" — nexus transit mv will:\n[^]*pass --yes to do it without a terminal/);
  await same("x1", "mv", ["1", "Backlog"], ["--yes"], "failed", /reverse_unattended: false[^]*\nto move it: a person runs nexus transit mv 1 Backlog$/);
  await same("x3", "retry", ["1"], [], "failed", /stage "Backlog" runs nothing, so there is nothing to retry/);
  await same("x4", "retry", ["1"], [], "failed", /card 1 is running at Build/);

  // With --yes the same move over a stage that allows it goes through.
  const back = await ok(["mv", "local", "1", "Backlog", "--board", "x2", "--yes"]);
  assert.deepEqual(back.changes, ["moved card 1 to Backlog"]);

  // The target's own two refusals.
  for (const argv of [["mv", "local", "1", "Build"], ["retry", "local", "1"]]) {
    const none = await runTarget([...argv, "--board", "never"], ioFor(argv[0] as "mv"));
    assert.equal(none.code, 1);
    assert.equal(none.doc.error.code, "no-board");
    assert.match(none.doc.error.message, /no board never on target local/);
  }
  assert.equal((await runTarget(["teardown", "local", "--board", "x3"], ioFor("mv"))).code, 0);
  const before = boardFingerprint(project("x3"));
  for (const argv of [["mv", "local", "1", "Build"], ["retry", "local", "1"]]) {
    const gone = await runTarget([...argv, "--board", "x3"], ioFor(argv[0] as "mv"));
    assert.deepEqual([gone.code, gone.doc], [1, { error: { code: "board-archived", message: "board x3 was torn down; nothing on it can be changed" } }]);
  }
  assert.deepEqual(boardFingerprint(project("x3")), before);
});
