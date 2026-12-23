// 60418f45: `nexus transit target provision` with a packed preset from the mur store of the
// user nexus runs as, on the `local` target in process. S3 to S5: an archive that changed, is
// absent or needs a later mur or nexus is refused before anything is cloned, made or started.
// S7: the library form beside it. S8: a cloned repository never supplies the preset. S9, S10:
// a repeat provision and `set`, with the archive there and gone. S11: no temporary folder is
// left. The command target is transitTarget.packedCommand.test.ts.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MACHINE_INSTALL_RECORD } from "../src/transit/presetPackage/index.js";
import { makeRepo } from "./support/gitRepo.js";
import { installMurStub } from "./support/murStub.js";
import { editedArchive, packableDemo, packedPreset, storeArchive } from "./support/packedPreset.js";
import { boardFingerprint, fakeDaemon, filesHolding, runTarget, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-packed-")));
const SRC = makeRepo("target-packed");
const ORIGINAL = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, NEXUS_TRANSIT_MACHINE_FILE: process.env.NEXUS_TRANSIT_MACHINE_FILE };
// Every temporary folder a run makes lands here, so a test can see none is left.
const SCRATCH_TMP = path.join(TMP, "tmp");
fs.mkdirSync(SCRATCH_TMP);
process.env.TMPDIR = SCRATCH_TMP;
/** The mur every host here has, and one that is lower. */
const MUR = "0.18.0";
const LOWER_MUR = "0.17.0";
const stub = installMurStub({ murVersion: MUR });
after(() => {
  stub.restore();
  for (const [k, v] of Object.entries(ORIGINAL)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const d of [TMP, SRC.parent]) fs.rmSync(d, { recursive: true, force: true });
});
const leftTemp = () => fs.readdirSync(SCRATCH_TMP).filter((n) => n.startsWith("nexus-preset-"));
afterEach(() => assert.deepEqual(leftTemp(), [], "no nexus-preset- folder is left"));

const NAME = "local/preset-demo";
const REF = `${NAME}@0.1.0`;
const PACKED = await packedPreset(TMP, "preset-demo", packableDemo());

let counter = 0;
/** A host with a home folder, a machine folder and a library of its own. `boards` is there only when a provision made it. */
function host() {
  const root = path.join(TMP, `host-${++counter}`);
  const home = path.join(root, "home");
  const machine = path.join(root, "machine");
  for (const d of [home, machine]) fs.mkdirSync(d, { recursive: true });
  process.env.HOME = home;
  const machineFile = path.join(machine, "machine.sqlite");
  process.env.NEXUS_TRANSIT_MACHINE_FILE = machineFile;
  const library = path.join(root, "lib");
  // `scopes` limits what a preset's capsules need, never the scope a stored preset is named by.
  fs.writeFileSync(path.join(machine, "targets.yaml"), `targets:\n  local:\n    type: local\n    presets: ${JSON.stringify(library)}\n    scopes: [murmur]\n`);
  const daemon = fakeDaemon();
  const io = { cwd: root, machineFile, hostName: "host-a", target: { ...daemon.io, env: SRC.env } };
  const project = path.join(machine, "boards", "b1");
  return {
    home,
    library,
    daemon,
    project,
    boards: path.join(machine, "boards"),
    provision: (preset = REF, extra: string[] = []) => runTarget(["provision", "local", "--board", "b1", "--preset", preset, ...extra], io),
    set: (value: string) => runTarget(["set", "local", "--board", "b1", "--set", `greeting=${value}`], io),
    status: () => runTarget(["status", "local", "--board", "b1"], io),
    greeting: () => fs.readFileSync(path.join(project, ".nexus", "transit", "notes", "greeting.txt"), "utf8"),
    record: () => JSON.parse(fs.readFileSync(path.join(project, ".nexus", "transit", "board", "target.json"), "utf8")),
    /** The archive or folder the board was installed from, as its machine record names it. */
    source: () => JSON.parse(fs.readFileSync(path.join(project, ".nexus", "transit", MACHINE_INSTALL_RECORD), "utf8")).source as string,
  };
}
type Host = ReturnType<typeof host>;

/** The provision of `preset` refuses with `preset` and a message `problem` matches, with and without --repo, having made nothing. */
async function refusedBeforeAnything(h: Host, preset: string, problem: RegExp): Promise<string> {
  let message = "";
  for (const extra of [[], ["--repo", SRC.dir]]) {
    const r = await h.provision(preset, extra);
    assert.equal(r.code, 1, r.out + r.err);
    assert.equal(r.doc.error.code, "preset", r.out);
    message = r.doc.error.message;
    assert.ok(message.startsWith("the preset could not be installed: "), message);
    assert.match(message, problem);
    assert.equal(fs.existsSync(h.boards), false, "no boards folder, so no clone");
    assert.equal(h.daemon.starts.length, 0);
    assert.deepEqual(leftTemp(), []);
  }
  return message;
}

test("a stored preset builds the board under the name asked for, and the store is only read", async () => {
  const h = host();
  const archive = storeArchive(PACKED, h.home, REF);
  const r = await h.provision();
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "ready", JSON.stringify(r.doc.handOver));
  assert.deepEqual(r.doc.preset, { name: NAME, version: "0.1.0" });
  assert.ok(r.doc.changes.includes(`installed ${NAME} 0.1.0 into ${path.join(h.project, ".nexus", "transit")}`), r.doc.changes.join("\n"));
  assert.deepEqual([h.record().schema, h.record().preset], [1, { name: NAME, version: "0.1.0" }]);
  assert.deepEqual((await h.status()).doc.preset, { name: NAME, version: "0.1.0" });
  assert.equal(h.greeting(), "hello\n");
  assert.equal(h.source(), archive);
  assert.deepEqual(fs.readdirSync(path.dirname(archive)).sort(), ["preset-demo-0.1.0.mur.zip", "preset-demo-0.1.0.sha256"]);
  assert.deepEqual(fs.readFileSync(archive), PACKED);
  assert.deepEqual(stub.calls().filter((argv) => argv[0] === "install"), [], "nexus never runs mur install for the preset");
});

test("S3: an archive that changed after it was stored, or was edited before it, is refused before anything is made", async () => {
  const h = host();
  const archive = storeArchive(PACKED, h.home, REF);
  fs.appendFileSync(archive, "x");
  await refusedBeforeAnything(h, REF, /its sha256 is [0-9a-f]{64}, but .+ records [0-9a-f]{64}; the archive changed after it was stored$/);
  // Its own digest matches, as after a `mur install -g` of the edited file.
  storeArchive(editedArchive(PACKED, "murmur-summary.json", (t) => t.replace('"schema": 1', '"schema": 2')), h.home, REF);
  await refusedBeforeAnything(h, REF, /murmur-summary\.json does not match the package's files: line \d+ is /);
  storeArchive(PACKED, h.home, "local/preset-other@0.1.0");
  await refusedBeforeAnything(h, "local/preset-other@0.1.0", /the reference names preset-other@0\.1\.0, but the archive holds preset-demo 0\.1\.0/);
});

test("S4: a preset that is not in the store is refused naming its one path there and how to store it", async () => {
  const h = host();
  const at = (scope: string) => path.join(h.home, ".murmur", "artifacts", scope, "preset-demo", "9.9.9", "preset-demo-9.9.9.mur.zip");
  assert.equal(
    await refusedBeforeAnything(h, `${NAME}@9.9.9`, /./),
    `the preset could not be installed: ${NAME}@9.9.9 is not in the store: there is no ${at("local")}; store it with mur install -g <folder>/preset-demo-9.9.9.mur.zip`,
  );
  assert.equal(
    await refusedBeforeAnything(h, "acme/preset-demo@9.9.9", /./),
    `the preset could not be installed: acme/preset-demo@9.9.9 is not in the store: there is no ${at("acme")}; install it with mur install -g acme/preset-demo@9.9.9`,
  );
});

test("S5: a mur or nexus lower than a stored preset needs is refused before anything is made", async () => {
  const h = host();
  for (const [program, here] of [["mur", MUR], ["nexus", "1.0.0"]]) {
    const name = `preset-high-${program}`;
    storeArchive(await packedPreset(TMP, name, packableDemo("0.1.0", `requires: { ${program}: ">=99.0.0" }\n`, name)), h.home, `local/${name}@0.1.0`);
    await refusedBeforeAnything(h, `local/${name}@0.1.0`, new RegExp(`installed: ${name} 0\\.1\\.0 needs ${program} 99\\.0\\.0 or later and this one is ${here.replaceAll(".", "\\.")}\\.$`));
  }
});

test("a library package that cannot be read is refused before anything is made too", async () => {
  const h = host();
  await refusedBeforeAnything(h, "preset-demo", /holds no package preset-demo/);
  writePackage(h.library, "preset-demo", packableDemo("0.1.0", "surprise: 1\n"));
  await refusedBeforeAnything(h, "preset-demo", /package\.yaml/);
});

test("S7: the library form is recorded without a scope, and is another preset than the stored one", async () => {
  const h = host();
  storeArchive(PACKED, h.home, REF);
  writePackage(h.library, "preset-demo", packableDemo());
  const made = await h.provision("preset-demo");
  assert.equal(made.code, 0, made.out + made.err);
  assert.deepEqual(made.doc.preset, { name: "preset-demo", version: "0.1.0" });
  assert.deepEqual(h.record().preset, { name: "preset-demo", version: "0.1.0" });
  const other = await h.provision();
  assert.equal(other.code, 1);
  assert.equal(other.doc.error.code, "board-exists");
  assert.match(other.doc.error.message, /it holds the preset preset-demo, not local\/preset-demo;/);
});

test("S8: a cloned repository neither supplies a stored preset nor changes which archive is read", async () => {
  // The repository holds the reference as a folder, and as an archive in a project store.
  const decoy = packableDemo();
  decoy["package.yaml"] = (decoy["package.yaml"] as string).replace("default: hello", "default: decoy");
  const repo = makeRepo("target-packed-decoy");
  try {
    writePackage(repo.dir, REF, decoy);
    storeArchive(await packedPreset(TMP, "preset-demo", decoy), repo.dir, REF);
    repo.git(["add", "-A", "-f"]);
    repo.git(["commit", "-q", "-m", "decoys"]);

    const h = host();
    const absent = await h.provision(REF, ["--repo", repo.dir]);
    assert.equal(absent.doc.error?.code, "preset", absent.out);
    assert.match(absent.doc.error.message, /local\/preset-demo@0\.1\.0 is not in the store/);
    assert.equal(fs.existsSync(h.boards), false, "nothing was cloned");

    const archive = storeArchive(PACKED, h.home, REF);
    const made = await h.provision(REF, ["--repo", repo.dir]);
    assert.equal(made.code, 0, made.out + made.err);
    assert.ok(fs.existsSync(path.join(h.project, REF, "package.yaml")), "the clone holds the decoy folder");
    assert.ok(fs.existsSync(path.join(h.project, ".murmur", "artifacts")), "and the decoy store");
    assert.equal(h.greeting(), "hello\n");
    assert.equal(h.source(), archive);

    // Nor does it for `set`, with the archive gone.
    fs.renameSync(archive, `${archive}.away`);
    const set = await h.set("howdy");
    assert.equal(set.doc.error?.code, "preset", set.out);
    assert.match(set.doc.error.message, /is not in the store/);
    assert.equal(h.greeting(), "hello\n");
  } finally {
    fs.rmSync(repo.parent, { recursive: true, force: true });
  }
});

test("S9: a repeat provision changes nothing, also with the archive changed or gone", async () => {
  const h = host();
  const archive = storeArchive(PACKED, h.home, REF);
  assert.equal((await h.provision()).code, 0);
  const before = boardFingerprint(h.project);
  const same = async (what: string) => {
    const r = await h.provision();
    assert.equal(r.code, 0, `${what}: ${r.out}${r.err}`);
    assert.deepEqual([r.doc.changes, r.doc.retried, r.doc.preset], [[], [], { name: NAME, version: "0.1.0" }], what);
    assert.deepEqual(boardFingerprint(h.project), before, what);
    assert.deepEqual(leftTemp(), [], what);
  };
  await same("the archive is there");
  fs.appendFileSync(archive, "x");
  await same("the archive changed");
  fs.rmSync(archive);
  await same("the archive is gone");
  assert.equal(h.daemon.starts.length, 1);
});

test("a repeat provision of a stored preset still refuses a mur that is lower than it needs", async () => {
  const h = host();
  storeArchive(await packedPreset(TMP, "preset-demo", packableDemo("0.1.0", `requires: { mur: ">=${MUR}" }\n`)), h.home, REF);
  assert.equal((await h.provision()).code, 0);
  const older = installMurStub({ murVersion: LOWER_MUR });
  try {
    const r = await h.provision();
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(r.doc, { error: { code: "preset", message: `the preset could not be installed: preset-demo 0.1.0 needs mur ${MUR} or later and this one is ${LOWER_MUR}.` } });
  } finally {
    older.restore();
  }
});

test("S10: set installs the stored preset again, and refuses when the archive is gone", async () => {
  const h = host();
  const archive = storeArchive(PACKED, h.home, REF);
  assert.equal((await h.provision()).code, 0);
  const secret = "howdy-s3cret";

  fs.renameSync(archive, `${archive}.away`);
  const gone = await h.set(secret);
  assert.equal(gone.code, 1, gone.out);
  assert.equal(gone.doc.error.code, "preset");
  assert.match(gone.doc.error.message, /local\/preset-demo@0\.1\.0 is not in the store: .+; store it with mur install -g <folder>\/preset-demo-0\.1\.0\.mur\.zip$/);
  assert.equal(h.greeting(), "hello\n");

  fs.renameSync(`${archive}.away`, archive);
  const set = await h.set(secret);
  assert.equal(set.code, 0, set.out + set.err);
  assert.ok(set.doc.changes.includes("changed the setting greeting"), set.doc.changes.join("\n"));
  assert.deepEqual(set.doc.preset, { name: NAME, version: "0.1.0" });
  assert.deepEqual(h.record().preset, { name: NAME, version: "0.1.0" });
  assert.equal(h.greeting(), `${secret}\n`);
  for (const r of [gone, set]) assert.ok(!r.out.includes(secret) && !r.err.includes(secret), "no message holds the --set value");
  assert.deepEqual(filesHolding(path.join(h.project, ".nexus", "transit", "board"), secret), [], "nor the record");
});
