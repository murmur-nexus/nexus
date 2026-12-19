// ddeef8b7: a board backup never holds a credential. SECRETxyz is planted in a
// subscriber's door, the board's target.json and cap.json, tool.key beside the machine
// file, the project's origin URL (and so each clone's origin and record), an
// http.extraHeader in the project's git config, a git-ignored .env in a clone, nexus's
// launch manifests and a .murmur folder under capsules/, and workspace-locations.json.
// No byte of any file under the backup holds it, git objects included, while the carried
// commit and uncommitted change are there. A clone with an http.extraHeader of its own is
// refused as untrusted, and nothing is written.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import { boardPaths } from "../src/transit/board/index.js";
import { toolKeyPath } from "../src/transit/boardTool/serve.js";
import { makeWorld, useHome, type BackupWorld } from "./support/boardBackup.js";
import { cli, type CliRun } from "./support/intervene.js";

const SECRET = "SECRETxyz";
let world: BackupWorld | null = null;
let restoreEnv: (() => void) | null = null;
const planted: string[] = [];
after(() => {
  restoreEnv?.();
  for (const file of planted) fs.rmSync(file, { force: true });
  if (world !== null) fs.rmSync(world.root, { recursive: true, force: true });
});

function ok(run: CliRun, what: string): CliRun {
  assert.equal(run.code, 0, `${what}: exit ${run.code}\n${run.out}\n${run.err}`);
  return run;
}

function filesUnder(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? filesUnder(full) : [full];
  });
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test("no credential reaches the backup, and the card's work does", async () => {
  const w = makeWorld("board-backup-credentials");
  world = w;
  restoreEnv = useHome(w.homeA);
  const A = w.projA;
  const paths = boardPaths(A);

  // The project's origin carries a password; each clone made from it carries it too.
  w.git(["remote", "set-url", "origin", `https://ops:${SECRET}@example.invalid/repo.git`], A);
  w.git(["config", "http.extraHeader", `Authorization: Bearer ${SECRET}`], A);
  ok(await cli(A, ["add", "one"]), "add one");
  ok(await cli(A, ["tick"]), "tick: card 1 builds in its clone");
  const idOf = async (n: number) => (JSON.parse((await cli(A, ["show", String(n), "--json"])).out) as { card: { cardId: string } }).card.cardId;
  const id1 = await idOf(1);
  const clone1 = path.join(w.homeA, "proj-clones", id1);
  assert.ok(w.git(["remote", "get-url", "origin"], clone1).includes(SECRET), "the clone's origin holds the secret");
  // Card 1's clone is shelved, its shelf record naming the origin with the secret.
  ok(await cli(A, ["park", "1"]), "park 1");
  ok(await cli(A, ["tick"]), "tick: shelve card 1");
  assert.equal(fs.existsSync(clone1), false, "card 1's clone is shelved");
  // Card 2's clone is present, with an uncommitted change and an ignored .env.
  ok(await cli(A, ["add", "two"]), "add two");
  ok(await cli(A, ["tick"]), "tick: card 2 builds in its clone");
  const id2 = await idOf(2);
  const clone2 = path.join(w.homeA, "proj-clones", id2);
  assert.match(w.git(["log", "--format=%s"], clone2), /^build two$/m);
  fs.appendFileSync(path.join(clone2, "README"), "uncommitted and carried\n");
  fs.appendFileSync(path.join(clone2, ".git", "info", "exclude"), ".env\n");
  fs.writeFileSync(path.join(clone2, ".env"), `TOKEN=${SECRET}\n`);

  ok(await cli(A, ["subscribe", "http://127.0.0.1:47123", "--name", "ops", "--events", "stalled"]), "subscribe");
  const leases = new Database(paths.leaseFile);
  leases.prepare("UPDATE subscribers SET door = ? WHERE name = 'ops'").run(`http://127.0.0.1:47123/?token=${SECRET}`);
  leases.close();
  write(paths.targetFile, JSON.stringify({ token: SECRET }));
  write(paths.capFile, JSON.stringify({ note: SECRET }));
  const toolKey = toolKeyPath(process.env);
  if (!fs.existsSync(toolKey)) {
    write(toolKey, `${SECRET}\n`);
    planted.push(toolKey);
  }
  const transit = paths.transitDir;
  write(path.join(transit, "capsules", "c", "murmur.yaml"), "name: local/c\n");
  write(path.join(transit, "capsules", "c", "murmur.nexus-launch.yaml"), `token: ${SECRET}\n`);
  write(path.join(transit, "capsules", "c", "murmur.nexus-model-sonnet.yaml"), `token: ${SECRET}\n`);
  write(path.join(transit, "capsules", "c", ".murmur", "state.json"), `{"token":"${SECRET}"}\n`);
  write(path.join(transit, "workspace-locations.json"), JSON.stringify({ version: 1, tmpdir: { root: `/tmp/${SECRET}` } }));

  // A clone with an http.extraHeader of its own is refused as untrusted, and nothing is written.
  w.git(["config", "http.extraHeader", `Authorization: Bearer ${SECRET}`], clone2);
  const refusedDir = path.join(w.root, "bk-refused");
  const refused = await cli(A, ["board", "backup", refusedDir]);
  assert.equal(refused.code, 1, refused.err);
  assert.match(refused.err, /card 2: workspace \S+ has git config nexus will not run git under: http\.extraheader/i);
  assert.equal(fs.existsSync(refusedDir), false);
  w.git(["config", "--unset", "http.extraHeader"], clone2);

  const bk = path.join(w.root, "bk");
  const backup = ok(await cli(A, ["board", "backup", bk]), "backup");
  for (const rel of ["capsules/c/murmur.nexus-launch.yaml", "capsules/c/murmur.nexus-model-sonnet.yaml", "capsules/c/.murmur/", "workspace-locations.json"]) {
    assert.ok(backup.out.includes(`left out   ${rel}: `), `${rel}: ${backup.out}`);
  }
  assert.ok(backup.out.includes("stays      leases, subscribers (ops), driver lock, chat holds, this host's workspaces"), backup.out);

  // No byte of any file holds the secret.
  for (const file of filesUnder(bk)) {
    assert.equal(fs.readFileSync(file).includes(Buffer.from(SECRET)), false, `${path.relative(bk, file)} holds the secret`);
  }
  // Nor any git object, packed or loose, read back whole.
  for (const id of [id1, id2]) {
    const repo = path.join(bk, "work", `${id}.git`);
    const objects = execFileSync("git", ["cat-file", "--batch-all-objects", "--batch"], { cwd: repo, maxBuffer: 1 << 26 });
    assert.ok(objects.length > 0, `${id}: no objects`);
    assert.equal(objects.includes(Buffer.from(SECRET)), false, `${id}: a git object holds the secret`);
    assert.equal(fs.existsSync(path.join(repo, "FETCH_HEAD")), false);
  }
  // The board's own folder stays behind: only its content is carried, as content.doltlite.
  const top = fs.readdirSync(bk).sort();
  assert.deepEqual(top, ["backup.json", "content.doltlite", "scripts", "transit", "work"]);
  assert.equal(fs.existsSync(path.join(bk, "transit", "board")), false);

  // The carried work: card 2's commit and its uncommitted change, in its pack.
  const repo2 = path.join(bk, "work", `${id2}.git`);
  const prefix = `refs/nexus-transit/shelf/${id2}`;
  assert.match(w.git(["log", "--format=%s", `${prefix}/HEAD`], repo2), /^build two$/m);
  assert.match(w.git(["show", `${prefix}/snapshot:README`], repo2), /uncommitted and carried/);
  assert.throws(() => w.git(["show", `${prefix}/snapshot:.env`], repo2), "an ignored file is not in the snapshot");
  const record = fs.readFileSync(path.join(bk, "work", `${id2}.json`), "utf8");
  for (const bad of ["example.invalid", "ops:", w.homeA]) assert.equal(record.includes(bad), false, `the pack record names ${bad}`);
});
