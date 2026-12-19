// ddeef8b7: every refusal of `nexus transit board restore`. Each exits 1 (2 for usage),
// ends with "nothing was restored", and leaves the target tree byte-for-byte as it was:
// the project folder and the clones folder beside it, walked and hashed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";

import { makeWorld, treeFingerprint, useHome, type BackupWorld } from "./support/boardBackup.js";
import { cli, type CliRun } from "./support/intervene.js";

let world: BackupWorld | null = null;
let restoreEnv: (() => void) | null = null;
after(() => {
  restoreEnv?.();
  if (world !== null) fs.rmSync(world.root, { recursive: true, force: true });
});

function ok(run: CliRun, what: string): CliRun {
  assert.equal(run.code, 0, `${what}: exit ${run.code}\n${run.out}\n${run.err}`);
  return run;
}

let w: BackupWorld;
/** A plain backup of a board whose card 1 sits at Check with its clone present. */
let bk: string;
let id: string;
let copies = 0;

before(async () => {
  w = makeWorld("board-backup-restore-refusals");
  world = w;
  restoreEnv = useHome(w.homeA);
  ok(await cli(w.projA, ["add", "one"]), "add");
  ok(await cli(w.projA, ["tick"]), "tick");
  id = (JSON.parse((await cli(w.projA, ["show", "1", "--json"])).out) as { card: { cardId: string } }).card.cardId;
  bk = path.join(w.root, "bk");
  ok(await cli(w.projA, ["board", "backup", bk]), "backup");
  restoreEnv();
  restoreEnv = useHome(w.homeB);
});

/** A fresh copy of the backup to damage. */
function copyOfBackup(): string {
  copies += 1;
  const to = path.join(w.root, `bk-copy-${copies}`);
  fs.cpSync(bk, to, { recursive: true });
  return to;
}

/** The fingerprint of `home` (the project folders and the clones beside them), once closed doltlite connections have been collected. */
async function settled(home: string): Promise<Map<string, string>> {
  v8.setFlagsFromString("--expose-gc");
  (vm.runInNewContext("gc") as () => void)();
  await new Promise((r) => setTimeout(r, 100));
  return treeFingerprint(home, (rel) => rel === "tmp" || rel.startsWith("tmp/"));
}

async function refused(opts: { cwd: string; argv: string[]; wants: (string | RegExp)[]; code?: number; home?: string }): Promise<CliRun> {
  const home = opts.home ?? w.homeB;
  const before = await settled(home);
  const run = await cli(opts.cwd, ["board", ...opts.argv]);
  const what = `${opts.argv.join(" ")}: ${run.err}`;
  assert.equal(run.code, opts.code ?? 1, what);
  for (const want of opts.wants) {
    if (typeof want === "string") assert.ok(run.err.includes(want), `${what}\nwants: ${want}`);
    else assert.match(run.err, want, what);
  }
  if ((opts.code ?? 1) === 1) assert.equal(run.err.trimEnd().split("\n").at(-1), "nothing was restored", what);
  assert.equal(run.out, "", what);
  assert.deepEqual(await settled(home), before, `${what}: the target changed`);
  return run;
}

test("usage errors exit 2", async () => {
  for (const [argv, want] of [
    [["restore"], "nexus transit board restore: name the backup folder"],
    [["restore", bk, bk], "nexus transit board restore: takes one backup folder, got 2"],
    [["restore", bk, "--move"], "nexus transit board restore: --move applies to backup"],
    [["restore", bk, "--bogus"], "nexus transit board restore: "],
    [["restore", bk, "--reason", ""], "nexus transit board restore: --reason needs text"],
  ] as const) {
    await refused({ cwd: w.projB, argv: [...argv], wants: [want], code: 2 });
  }
});

test("a folder that is not a board backup, and a damaged backup, are refused", async () => {
  const empty = path.join(w.root, "not-a-backup");
  fs.mkdirSync(empty, { recursive: true });
  await refused({ cwd: w.projB, argv: ["restore", empty], wants: [`nexus transit board restore: ${empty} is not a board backup: it has no backup.json`] });
  const other = copyOfBackup();
  const manifest = JSON.parse(fs.readFileSync(path.join(other, "backup.json"), "utf8")) as Record<string, unknown>;
  fs.writeFileSync(path.join(other, "backup.json"), JSON.stringify({ ...manifest, format: "something-else" }));
  await refused({ cwd: w.projB, argv: ["restore", other], wants: [`is not a board backup: its format is "something-else", not "nexus-transit-board-backup"`] });
  fs.writeFileSync(path.join(other, "backup.json"), JSON.stringify({ ...manifest, version: 2 }));
  await refused({ cwd: w.projB, argv: ["restore", other], wants: ["is not a board backup: it is version 2; this nexus reads version 1"] });

  const flipped = copyOfBackup();
  const content = path.join(flipped, "content.doltlite");
  const bytes = fs.readFileSync(content);
  bytes[bytes.length - 1] ^= 0xff;
  fs.writeFileSync(content, bytes);
  await refused({ cwd: w.projB, argv: ["restore", flipped], wants: [`nexus transit board restore: the backup at ${flipped} is damaged: content.doltlite does not match its sha256`] });

  const removed = copyOfBackup();
  fs.rmSync(path.join(removed, "transit", "preset.yaml"));
  await refused({ cwd: w.projB, argv: ["restore", removed], wants: [`the backup at ${removed} is damaged: transit/preset.yaml is missing`] });

  const unlisted = copyOfBackup();
  fs.writeFileSync(path.join(unlisted, "transit", "extra.txt"), "extra\n");
  await refused({ cwd: w.projB, argv: ["restore", unlisted], wants: [`the backup at ${unlisted} is damaged: transit/extra.txt is not listed in backup.json`] });

  const linked = copyOfBackup();
  fs.symlinkSync("/etc/passwd", path.join(linked, "transit", "link"));
  await refused({ cwd: w.projB, argv: ["restore", linked], wants: [`the backup at ${linked} is damaged: transit/link is a symlink`] });

  const newer = copyOfBackup();
  fs.writeFileSync(path.join(newer, "backup.json"), JSON.stringify({ ...manifest, contentSchema: 999 }));
  await refused({ cwd: w.projB, argv: ["restore", newer], wants: [/the backup was taken by a newer nexus \(content schema 999, this nexus reads \d+\); upgrade nexus here first/] });
});

test("a project that already has a board, moved out or not, is refused", async () => {
  const B3 = path.join(w.homeB, "proj3");
  w.git(["clone", "-q", w.origin, B3], w.homeB);
  ok(await cli(B3, ["add", "own"]), "add own");
  const boardId = /brd_[0-9a-z]+/i.exec(ok(await cli(B3, ["log", "--json"]), "log").out)?.[0];
  await refused({ cwd: B3, argv: ["restore", bk], wants: [/already has a board \(brd_\S+\); restore into a project with no board/] });
  ok(await cli(B3, ["board", "backup", path.join(w.root, "bk-of-b3"), "--move"]), "move B3 out");
  const run = await refused({ cwd: B3, argv: ["restore", bk], wants: ["already has a board (", "; restore into a project with no board"] });
  if (boardId !== undefined) assert.ok(run.err.includes(boardId) || run.err.includes("brd_"), run.err);
  fs.rmSync(B3, { recursive: true, force: true });
});

test("a process file that differs from the backup's is refused, naming it", async () => {
  const preset = path.join(w.projB, ".nexus", "transit", "preset.yaml");
  const saved = fs.readFileSync(preset, "utf8");
  fs.writeFileSync(preset, `${saved}# changed here\n`);
  try {
    await refused({
      cwd: w.projB,
      argv: ["restore", bk],
      wants: ["nexus transit board restore: 1 file here differs from the backup's: .nexus/transit/preset.yaml; make this checkout match the one the backup came from, or move these files away"],
    });
  } finally {
    fs.writeFileSync(preset, saved);
  }
});

test("an occupied clone path or shelf entry is refused", async () => {
  const clone = path.join(w.homeB, "proj-clones", id);
  fs.mkdirSync(clone, { recursive: true });
  fs.writeFileSync(path.join(clone, "x"), "x\n");
  try {
    await refused({ cwd: w.projB, argv: ["restore", bk], wants: [`nexus transit board restore: card 1's workspace ${clone} is not empty here (foreign); move it away first`] });
  } finally {
    fs.rmSync(path.join(w.homeB, "proj-clones"), { recursive: true, force: true });
  }

  const shelf = path.join(w.homeB, "proj-clones", ".nexus-transit", "shelf");
  fs.mkdirSync(shelf, { recursive: true });
  fs.writeFileSync(path.join(shelf, `${id}.json`), "{}\n");
  try {
    await refused({ cwd: w.projB, argv: ["restore", bk], wants: [`nexus transit board restore: card 1's workspace ${clone} is not empty here (`] });
  } finally {
    fs.rmSync(path.join(w.homeB, "proj-clones"), { recursive: true, force: true });
  }
});

test("a missing project folder and a card's workspace as the project are refused", async () => {
  const missing = path.join(w.homeB, "nowhere");
  await refused({ cwd: w.homeB, argv: ["restore", bk, "--project", missing], wants: [`nexus transit board restore: there is no project folder at ${missing}`] });
  assert.equal(fs.existsSync(missing), false);
  const clone = path.join(w.homeA, "proj-clones", id);
  await refused({ cwd: clone, argv: ["restore", bk], home: w.homeA, wants: [`nexus transit board restore: ${clone} is card ${id}'s workspace, not a board's project`] });
});

test("after every refusal, the same backup still restores", async () => {
  const run = ok(await cli(w.projB, ["board", "restore", bk]), "restore");
  assert.match(run.out, /^restored board brd_/);
});
