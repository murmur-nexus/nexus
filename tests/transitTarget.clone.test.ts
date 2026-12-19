// e0ba4e59 S1–S6: `nexus transit target provision --repo` makes the board folder a git
// clone of the project when it is absent or empty, keeps a clone of the same project as it
// is, refuses a folder holding anything else (other-project), hands a failed clone over to a
// person (kind clone, code git-clone) leaving nothing behind, and refuses a value that is
// not a git url or an absolute path. Every git url here is file://<bare repo>.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { shellQuote } from "../src/transit/host/shell.js";
import { readTargetRecord } from "../src/transit/target/record.js";
import { makeRepo } from "./support/gitRepo.js";
import { boardFingerprint, fakeDaemon, makeTargetLibrary, runTarget, treeFingerprint } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-clone-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const BOARDS = path.join(MACHINE_DIR, "boards");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const LIBRARY = makeTargetLibrary(TMP);

// The source project B (a bare repo with B's two commits) and another project C.
const SRC = makeRepo("target-clone-b");
const OTHER = makeRepo("target-clone-c");
const B = path.join(SRC.parent, "b.git");
const C = path.join(OTHER.parent, "c.git");
SRC.git(["clone", "-q", "--bare", SRC.dir, B], SRC.parent);
OTHER.git(["clone", "-q", "--bare", OTHER.dir, C], OTHER.parent);
const B_URL = `file://${B}`;
const B_HEAD = SRC.git(["rev-parse", "HEAD"]);

after(() => {
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  for (const d of [TMP, SRC.parent, OTHER.parent]) fs.rmSync(d, { recursive: true, force: true });
});

const daemon = fakeDaemon(4242);
/** The environment provision clones with: the test repo's, which keeps the user's git config out. */
const ENV = SRC.env;
const io = { cwd: TMP, machineFile: MACHINE_FILE, presetLibrary: LIBRARY, hostName: "host-a", target: { ...daemon.io, env: ENV } };

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const provision = (board: string, ...extra: string[]) => runTarget(["provision", "local", "--board", board, "--preset", "demo", ...extra], io);

/** The fingerprint of `dir` outside `.nexus/` and `.git/`: the checkout itself. */
function checkout(dir: string): string[] {
  return treeFingerprint(dir).filter((l) => !l.startsWith(".nexus/") && !l.startsWith(".git/"));
}

test("S1: a git url into an absent folder clones it, then installs into the clone", async () => {
  const project = path.join(BOARDS, "b1");
  const r = await provision("b1", "--repo", B_URL);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(git(["config", "--get", "remote.origin.url"], project), B_URL);
  assert.equal(git(["rev-parse", "HEAD"], project), B_HEAD);
  assert.ok(fs.existsSync(path.join(project, ".nexus", "transit", "preset.yaml")));
  assert.ok(fs.existsSync(path.join(project, "a.txt")) && fs.existsSync(path.join(project, "b.txt")));

  const keys = Object.keys(r.doc);
  assert.equal(keys[keys.indexOf("project") + 1], "repo");
  assert.equal(r.doc.repo, B_URL);
  assert.equal(r.doc.changes[0], `cloned ${B_URL} into ${project}`);
  assert.ok(!r.doc.changes.some((c: string) => c.startsWith("created the board folder")));
  assert.match(r.doc.changes.join("\n"), /installed demo 0\.1\.0 into /);
  assert.equal(r.doc.state, "ready", JSON.stringify(r.doc.handOver));
  assert.ok(r.doc.boardId.startsWith("brd_"));
  assert.equal(readTargetRecord(project)!.repo, B_URL);

  // status and teardown carry the record's repo.
  const status = await runTarget(["status", "local", "--board", "b1"], io);
  assert.equal(status.doc.repo, B_URL);
});

test("S2: an absolute path, and a ~/ path against the target's HOME, both clone; repo is as given", async () => {
  const abs = await provision("b2a", "--repo", B);
  assert.equal(abs.code, 0, abs.out + abs.err);
  assert.equal(abs.doc.repo, B);
  assert.equal(abs.doc.changes[0], `cloned ${B} into ${path.join(BOARDS, "b2a")}`);
  assert.equal(git(["rev-parse", "HEAD"], path.join(BOARDS, "b2a")), B_HEAD);

  const home = path.join(TMP, "scratch-home");
  fs.mkdirSync(home);
  git(["clone", "-q", "--bare", B, path.join(home, "proj.git")], TMP);
  const r = await runTarget(["provision", "local", "--board", "b2h", "--preset", "demo", "--repo", "~/proj.git"], { ...io, target: { ...io.target, env: { ...ENV, HOME: home } } });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.repo, "~/proj.git");
  assert.equal(r.doc.changes[0], `cloned ~/proj.git into ${path.join(BOARDS, "b2h")}`);
  assert.equal(readTargetRecord(path.join(BOARDS, "b2h"))!.repo, "~/proj.git");
  assert.equal(git(["config", "--get", "remote.origin.url"], path.join(BOARDS, "b2h")), path.join(home, "proj.git"));
});

test("S3: a folder already cloned from the same project is kept as it is", async () => {
  const project = path.join(BOARDS, "b3");
  fs.mkdirSync(BOARDS, { recursive: true });
  git(["clone", "-q", B, project], BOARDS);
  const before = checkout(project);
  await new Promise((r) => setTimeout(r, 20));
  const r = await provision("b3", "--repo", B_URL);
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(!r.doc.changes.some((c: string) => c.startsWith("cloned") || c.startsWith("created the board folder")), r.doc.changes.join("\n"));
  assert.deepEqual(checkout(project), before, "the checkout is untouched");
  assert.equal(r.doc.repo, B_URL);
  assert.ok(r.doc.boardId.startsWith("brd_"));
});

test("S4: a folder holding another project, plain files, a clone with no origin, or a board without --repo is refused, and nothing is written", async () => {
  fs.mkdirSync(BOARDS, { recursive: true });
  const cases: { board: string; make: (dir: string) => void | Promise<void>; holds: string }[] = [
    { board: "b4c", make: (dir) => void git(["clone", "-q", C, dir], BOARDS), holds: C },
    {
      board: "b4f",
      make: (dir) => {
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "notes.txt"), "mine\n");
      },
      holds: "no git clone",
    },
    {
      board: "b4n",
      make: (dir) => {
        git(["init", "-q", "-b", "main", dir], BOARDS);
        fs.writeFileSync(path.join(dir, "x.txt"), "x\n");
      },
      holds: "a git clone with no origin",
    },
    {
      board: "b4r",
      make: async () => {
        const made = await provision("b4r");
        assert.equal(made.code, 0, made.out + made.err);
      },
      holds: "no git clone",
    },
  ];
  for (const c of cases) {
    const project = path.join(BOARDS, c.board);
    await c.make(project);
    const hadRecord = readTargetRecord(project) !== null;
    const before = boardFingerprint(project);
    const starts = daemon.starts.length;
    await new Promise((r) => setTimeout(r, 20));
    const r = await provision(c.board, "--repo", B_URL);
    assert.equal(r.code, 1, `${c.board}: ${r.out}`);
    assert.equal(r.doc.error.code, "other-project");
    assert.equal(r.doc.error.message, `the board folder ${project} holds ${c.holds}, not ${B_URL}; tear the board down or choose another id`);
    assert.deepEqual(boardFingerprint(project), before, `${c.board}: nothing written`);
    assert.equal(daemon.starts.length, starts, `${c.board}: no daemon started`);
    if (!hadRecord) assert.ok(!fs.existsSync(path.join(project, ".nexus", "transit", "board", "target.json")));
  }
});

test("S5: a clone that fails is handed over, leaving no folder and no record; cloned by a person, provision goes on", async () => {
  const project = path.join(BOARDS, "b5");
  const missing = `file://${path.join(TMP, "missing.git")}`;
  const starts = daemon.starts.length;
  const r = await provision("b5", "--repo", missing);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "needs-person");
  assert.equal(r.doc.boardId, null);
  assert.equal(r.doc.repo, missing);
  assert.deepEqual(r.doc.changes, []);
  assert.deepEqual(r.doc.daemon, { running: false, pid: null, env: null, group: null });
  assert.equal(r.doc.handOver.length, 1);
  const item = r.doc.handOver[0];
  assert.deepEqual(
    { ...item, why: null },
    { kind: "clone", code: "git-clone", subject: missing, why: null, command: shellQuote(["git", "clone", "--", missing, project]), runOn: "host-a" },
  );
  assert.ok(item.why.startsWith(`git clone of ${missing} into ${project} failed: `), item.why);
  assert.ok(item.why.endsWith("; clone it on this host with this host's git credentials, then run provision again"), item.why);
  assert.ok(item.why.length > `git clone of ${missing} into ${project} failed: ; clone it`.length + 60, "git's own words are in it");
  assert.ok(!fs.existsSync(project), "no folder is left");
  assert.equal(daemon.starts.length, starts);

  // The same into an empty folder leaves it empty.
  fs.mkdirSync(project, { recursive: true });
  const empty = await provision("b5", "--repo", missing);
  assert.equal(empty.doc.state, "needs-person");
  assert.deepEqual(fs.readdirSync(project), []);
  fs.rmdirSync(project);

  git(["clone", "-q", B, project], BOARDS);
  const again = await provision("b5", "--repo", B_URL);
  assert.equal(again.code, 0, again.out + again.err);
  assert.ok(again.doc.boardId.startsWith("brd_"));
  assert.equal(readTargetRecord(project)!.repo, B_URL);
});

test("S6: a --repo that is not a git url or an absolute path is refused, as usage from flags and bad-request from a request", async () => {
  const values = ["", "-upload-pack=x", "relative/dir", "ext::sh -c x", "https://u:secret@github.com/a/x", "https://h/a\nb"];
  for (const [i, v] of values.entries()) {
    const board = `b6-${i}`;
    const flags = await provision(board, `--repo=${v}`);
    assert.equal(flags.code, 2, `${JSON.stringify(v)}: ${flags.out}`);
    assert.equal(flags.doc.error.code, "usage");
    assert.ok(!flags.out.includes("secret") && !flags.err.includes("secret"));
    assert.ok(!fs.existsSync(path.join(BOARDS, board)), "no folder is made");

    const request = JSON.stringify({ board, preset: { name: "demo", version: null }, repo: v });
    const piped = await runTarget(["provision", "local", "--request", "-"], { ...io, target: { ...io.target, stdin: Readable.from([request]) } });
    assert.equal(piped.code, 1, `${JSON.stringify(v)}: ${piped.out}`);
    assert.equal(piped.doc.error.code, "bad-request");
    assert.ok(!piped.out.includes("secret") && !piped.err.includes("secret"));
    assert.ok(!fs.existsSync(path.join(BOARDS, board)));
  }
  // The value given as its own word refuses the same way.
  const spaced = await provision("b6-x", "--repo", "relative/dir");
  assert.equal(spaced.code, 2);
  assert.match(spaced.doc.error.message, /relative path/);
});
