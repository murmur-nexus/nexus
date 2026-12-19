// bb852b35: `nexus transit target provision` reads the versions a package needs before it
// clones, makes a folder or starts a daemon, and checks a repeat provision only when the
// library still holds the package at the board's version.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { makeRepo } from "./support/gitRepo.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { demoPackage, fakeDaemon, runTarget, treeFingerprint, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-requires-")));
const SRC = makeRepo("target-requires");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
let stub: InstalledMurStub | null = null;
afterEach(() => {
  stub?.restore();
  stub = null;
});
after(() => {
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  for (const d of [TMP, SRC.parent]) fs.rmSync(d, { recursive: true, force: true });
});

const NEED = "0.16.0";
const NEXUS_NEED = "0.2.0";

/** Puts a stub `mur` at `version` first on $PATH, in place of the last one. */
function useMur(version: string): InstalledMurStub {
  stub?.restore();
  stub = installMurStub({ murVersion: version });
  return stub;
}

/** `demo` at `version`, needing NEED and NEXUS_NEED unless `requires` says otherwise. */
function putDemo(library: string, version = "0.1.0", requires = `requires: { mur: ">=${NEED}", nexus: ">=${NEXUS_NEED}" }\n`): void {
  const files = demoPackage(version);
  writePackage(library, "demo", { ...files, "package.yaml": `${files["package.yaml"] as string}${requires}` });
}

let counter = 0;
/** A machine folder of its own, so `boards` is there only when a provision made it. */
function host() {
  const root = path.join(TMP, `host-${++counter}`);
  const machine = path.join(root, "machine");
  fs.mkdirSync(machine, { recursive: true });
  const machineFile = path.join(machine, "machine.sqlite");
  process.env.NEXUS_TRANSIT_MACHINE_FILE = machineFile;
  const library = path.join(root, "lib");
  putDemo(library);
  const daemon = fakeDaemon(4242);
  const io = { cwd: root, machineFile, presetLibrary: library, hostName: "host-a", nexusVersion: NEXUS_NEED, target: { ...daemon.io, env: SRC.env } };
  const provision = (extra: string[] = [], over: { nexusVersion?: string } = {}) => runTarget(["provision", "local", "--board", "b1", "--preset", "demo", ...extra], { ...io, ...over });
  return { library, daemon, provision, boards: path.join(machine, "boards"), project: path.join(machine, "boards", "b1") };
}

const refusal = (message: string) => ({ error: { code: "preset", message: `the preset could not be installed: ${message}` } });
const murLow = (found: string, version = "0.1.0") => `demo ${version} needs mur ${NEED} or later and this one is ${found}.`;

test("provision builds the board at the versions needed, and at later ones with a suffix", async () => {
  for (const [mur, nexusVersion] of [[NEED, NEXUS_NEED], ["0.17.0-dev", "0.3.0-dev"]]) {
    useMur(mur);
    const h = host();
    const r = await h.provision([], { nexusVersion });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(r.doc.state, "ready", JSON.stringify(r.doc.handOver));
    assert.equal(h.daemon.starts.length, 1);
  }
});

test("a lower mur or nexus refuses before any folder, clone or daemon, with --repo too", async () => {
  const nexusLow = `demo 0.1.0 needs nexus ${NEXUS_NEED} or later and this one is 0.1.0.`;
  const rows: [mur: string, nexus: string, message: string][] = [
    ["0.15.0", NEXUS_NEED, murLow("0.15.0")],
    [NEED, "0.1.0", nexusLow],
    ["0.15.0", "0.1.0", `${murLow("0.15.0")} ${nexusLow}`],
  ];
  for (const [mur, nexusVersion, message] of rows) {
    for (const extra of [[], ["--repo", SRC.dir]]) {
      useMur(mur);
      const h = host();
      const r = await h.provision(extra, { nexusVersion });
      assert.equal(r.code, 1, r.out + r.err);
      assert.deepEqual(r.doc, refusal(message));
      assert.equal(fs.existsSync(h.boards), false, "no boards folder");
      assert.equal(h.daemon.starts.length, 0);
    }
  }
});

test("an empty board folder that was there stays, and stays empty", async () => {
  useMur("0.15.0");
  const h = host();
  fs.mkdirSync(h.project, { recursive: true });
  const r = await h.provision(["--repo", SRC.dir]);
  assert.deepEqual(r.doc, refusal(murLow("0.15.0")));
  assert.deepEqual(fs.readdirSync(h.project), []);
});

test("a repeat provision with a lower mur refuses, changes nothing and starts no daemon", async () => {
  useMur(NEED);
  const h = host();
  const made = await h.provision();
  assert.equal(made.code, 0, made.out + made.err);
  // The same board on a host where its daemon has died, so a provision that went on would
  // start one. It is a copy because a closed doltlite connection finishes writing its files
  // whenever it is collected, which would show in a fingerprint of the board it opened.
  const copy = host();
  fs.cpSync(h.boards, copy.boards, { recursive: true });
  const before = treeFingerprint(copy.project);

  useMur("0.15.0");
  const r = await copy.provision();
  assert.equal(r.code, 1, r.out + r.err);
  assert.deepEqual(r.doc, refusal(murLow("0.15.0")));
  assert.deepEqual(treeFingerprint(copy.project), before);
  assert.equal(copy.daemon.starts.length, 0);

  // Another version in the library says nothing about this board.
  h.daemon.stop(h.project);
  putDemo(h.library, "0.2.0", 'requires: { mur: ">=99.0.0" }\n');
  const newer = await h.provision();
  assert.equal(newer.code, 0, newer.out + newer.err);
  assert.deepEqual(newer.doc.preset, { name: "demo", version: "0.1.0" });
  assert.equal(h.daemon.starts.length, 2);
});

test("a package that is absent, malformed or at another version keeps the install's own refusal", async () => {
  useMur("0.15.0");
  const h = host();
  const version = await h.provision(["--preset", "demo@0.3.0"]);
  assert.deepEqual(version.doc, refusal("the library holds demo 0.1.0, not 0.3.0"));
  putDemo(h.library, "0.1.0", 'requires: { mur: "0.16.0" }\n');
  const malformed = await h.provision();
  assert.equal(malformed.doc.error.code, "preset");
  assert.match(malformed.doc.error.message, /package\.yaml line \d+: requires\.mur: must be ">=" followed by MAJOR\.MINOR\.PATCH/);
  fs.rmSync(path.join(h.library, "demo"), { recursive: true });
  const absent = await h.provision();
  assert.match(absent.doc.error.message, /holds no package demo/);
  assert.deepEqual(stub!.calls(), [], "no version is compared for any of them");
});

test("a package without requires provisions with any mur, and asks for no version", async () => {
  const mur = useMur("nexus-stub");
  const h = host();
  putDemo(h.library, "0.1.0", "");
  const r = await h.provision([], { nexusVersion: "unknown" });
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "ready");
  assert.deepEqual(mur.calls().filter((argv) => argv.includes("--version")), []);
});
