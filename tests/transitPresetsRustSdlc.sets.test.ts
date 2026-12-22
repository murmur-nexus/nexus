// ec4ba9a4: preset-runtime-rust-sdlc (runtime-rust-sdlc before 0.27.0) installs both manifest
// sets by default; `transport` picks the one that runs: since 0.27.0 (d565e242) it is the source:
// of each of the six one member rosters, and doctor runs in the roster folders. Switching it on a
// committed board adds and removes no file, and readiness (install and `nexus transit doctor`) pins and doctors only the active
// set. `install_set1_process` / `install_set2_http` leave a set out; leaving one
// out on a reinstall removes its unchanged files and keeps an edited one. S5–S7, the d565e242
// instructions and the 12604fd8 extra_programs are in transitPresetsRustSdlc.setsPrograms.test.ts.
// `mur` is the stub; artifact pins go through a recording `run` seam; git repos are real
// (tests/support/rustSdlcSets.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  BASE,
  PACKAGE,
  ROLES,
  ROSTERS,
  SET1,
  SET2,
  committedDefault,
  install,
  newRepo,
  nexus,
  parameterLine,
  porcelain,
  recordedPaths,
  records,
  stub,
  transit,
  walk,
} from "./support/rustSdlcSets.js";

test("S1: a default install places both sets; a clone plus install matches and leaves git clean", async () => {
  const repo = newRepo("rsdlc-s1");
  const r = await install(repo.dir, BASE);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.match(parameterLine(r.out, "install_set1_process") ?? "", /^ {2}install_set1_process +true +default$/);
  assert.match(parameterLine(r.out, "install_set2_http") ?? "", /^ {2}install_set2_http +true +default$/);
  assert.match(parameterLine(r.out, "transport") ?? "", /^ {2}transport +set1-process +default$/);
  assert.deepEqual(walk(transit(repo.dir, "capsules", "set1-process")).map((f) => `capsules/set1-process/${f}`), SET1);
  assert.deepEqual(walk(transit(repo.dir, "capsules", "set2-http")).map((f) => `capsules/set2-http/${f}`), SET2);
  assert.doesNotMatch(r.out, /not placed capsules\//);
  assert.match(r.out, /^ {2}not placed proving\/ \(156 files\): placed only when proving is true$/m);
  // The record holds both sets; each set's four granting manifests are machine files, and with the limits on auto the shipper's too.
  const rec = records(repo.dir);
  assert.equal(rec.tracked.values.install_set1_process, true);
  assert.equal(rec.tracked.values.install_set2_http, true);
  for (const set of ["set1-process", "set2-http"]) {
    for (const role of ["builder", "planner", "reviewer", "verifier"]) assert.ok(rec.tracked.machineFiles.includes(`capsules/${set}/${role}/murmur.yaml`), `${set}/${role}`);
    assert.ok(rec.tracked.machineFiles.includes(`capsules/${set}/shipper/murmur.yaml`), `${set}/shipper`);
  }

  repo.git(["add", "-A"]);
  repo.git(["commit", "-q", "-m", "board"]);
  const clone = path.join(repo.parent, "clone");
  repo.git(["clone", "-q", repo.dir, clone], repo.parent);
  const c = await install(clone, BASE);
  assert.equal(c.code, 0, `${c.out}\n${c.err}`);
  const v = await nexus(["preset", "verify", "--project", clone]);
  assert.equal(v.code, 0, `${v.out}\n${v.err}`);
  assert.match(v.out.trimEnd().split("\n").at(-1)!, /^matches: \d+ files as installed$/);
  assert.equal(repo.git(["status", "--porcelain"], clone), "");

  // S10: verify sees a changed or missing file of either set.
  fs.rmSync(transit(clone, "capsules", "set2-http", "builder", "murmur.lock"));
  fs.appendFileSync(transit(clone, "capsules", "set2-http", "shipper", "murmur.yaml"), "# edited\n");
  const d = await nexus(["preset", "verify", "--project", clone]);
  assert.equal(d.code, 1, `${d.out}\n${d.err}`);
  assert.match(d.out, /^ {2}changed +capsules\/set2-http\/shipper\/murmur\.yaml$/m);
  assert.match(d.out, /^ {2}missing +capsules\/set2-http\/builder\/murmur\.lock$/m);
  assert.equal(d.out.trimEnd().split("\n").at(-1), "differs: 1 changed, 1 missing");
});

test("S2: switching transport on a committed board adds and removes no file; only the active set is pinned and doctored", async () => {
  const repo = await committedDefault("rsdlc-s2");
  for (const [to, other] of [
    ["set2-http", "set1-process"],
    ["set1-process", "set2-http"],
  ]) {
    const before = stub.doctorRuns().length;
    const r = await install(repo.dir, { ...BASE, transport: to }, { pin: true });
    assert.equal(r.code, 0, `${r.out}\n${r.err}`);
    assert.doesNotMatch(r.out, /^ {2}(removed|left|wrote) +capsules\//m);
    // Every pin ran in one of the active set's five capsule folders, each once.
    const cwds = r.calls.map((c) => path.relative(transit(repo.dir), c.cwd ?? "")).sort();
    assert.deepEqual([...new Set(cwds)], ROLES.map((role) => `capsules/${to}/${role}`));
    assert.ok(r.calls.every((c) => !(c.cwd ?? "").includes(`/capsules/${other}/`)), JSON.stringify(r.calls));
    assert.match(r.out, /^readiness$/m);
    assert.match(r.out, /^ {2}6 ready, 0 refused, 0 unchecked of 6 capsule stages and tracks on test-host$/m);
    // d565e242: doctor runs in each of the six roster folders, whose one member's source: names the active set.
    const doctored = stub.doctorRuns().slice(before).map((d) => path.relative(transit(repo.dir), d.cwd).split(path.sep).join("/"));
    assert.deepEqual([...new Set(doctored)].sort(), ROSTERS.map((r) => `rosters/${r}`).sort());
    for (const r of ROSTERS) {
      const text = fs.readFileSync(transit(repo.dir, "rosters", r, "roster.yaml"), "utf8");
      assert.match(text, new RegExp(`^ +source: \\.\\./\\.\\./capsules/${to}/[a-z]+$`, "m"), r);
      assert.doesNotMatch(text, new RegExp(other), r);
    }

    // d565e242: the switch changes the six roster.yaml sources, board.conf's RSDLC_TRANSPORT and the record; preset.yaml names no set.
    assert.deepEqual(
      porcelain(repo).sort(),
      [
        " M .nexus/transit/.preset-install.json",
        ...ROSTERS.map((r) => ` M .nexus/transit/rosters/${r}/roster.yaml`),
        " M .nexus/transit/scripts/board.conf",
      ].sort(),
    );
    assert.equal(walk(transit(repo.dir, "capsules", other)).length, 15);

    const doctor = await nexus(["doctor", "--project", repo.dir]);
    assert.equal(doctor.code, 0, `${doctor.out}\n${doctor.err}`);
    repo.git(["commit", "-q", "-am", `switch to ${to}`]);
  }
});

test("S3: one set only: the other is not placed, verify matches with and without --package, the record says so", async () => {
  const repo = newRepo("rsdlc-s3");
  const r = await install(repo.dir, { ...BASE, transport: "set2-http", install_set1_process: "false" });
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.equal(fs.existsSync(transit(repo.dir, "capsules", "set1-process")), false);
  assert.match(r.out, /^ {2}not placed capsules\/set1-process\/ \(15 files\): placed only when install_set1_process is true$/m);
  for (const extra of [[], ["--package", PACKAGE]]) {
    const v = await nexus(["preset", "verify", "--project", repo.dir, ...extra]);
    assert.equal(v.code, 0, `${v.out}\n${v.err}`);
    assert.match(v.out.trimEnd().split("\n").at(-1)!, /^matches: /);
  }
  assert.equal(records(repo.dir).tracked.values.install_set1_process, false);
});

test("S4: leaving a set out on a reinstall removes its unchanged files and keeps the two edited ones", async () => {
  const repo = newRepo("rsdlc-s4");
  const first = await install(repo.dir, { ...BASE, transport: "set2-http" });
  assert.equal(first.code, 0, `${first.out}\n${first.err}`);
  const planner = "capsules/set1-process/planner/murmur.yaml";
  const shipper = "capsules/set1-process/shipper/murmur.yaml";
  fs.appendFileSync(transit(repo.dir, planner), "# mine\n");
  fs.appendFileSync(transit(repo.dir, shipper), "# mine\n");

  const r = await install(repo.dir, { ...BASE, install_set1_process: "false" });
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const removed = [...r.out.matchAll(/^ {2}removed +(\S+) \(placed only when install_set1_process is true; deleted: it was as the last install wrote it\)$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(removed, SET1.filter((f) => f !== planner && f !== shipper));
  const left = [
    ...r.out.matchAll(/^ {2}left +(\S+) \(placed only when install_set1_process is true; changed since the last install, so it stays on disk, no longer recorded\)$/gm),
  ]
    .map((m) => m[1])
    .sort();
  assert.deepEqual(left, [planner, shipper]);
  for (const f of [planner, shipper]) assert.match(fs.readFileSync(transit(repo.dir, f), "utf8"), /# mine\n$/);
  assert.ok(!recordedPaths(repo.dir).some((p) => p.startsWith("capsules/set1-process/")));
  // The two left files are on disk and no longer recorded, so verify names them as extra;
  // once the person deletes them, the board matches.
  const v = await nexus(["preset", "verify", "--project", repo.dir]);
  assert.equal(v.code, 1, `${v.out}\n${v.err}`);
  assert.match(v.out, /^ {2}extra +capsules\/set1-process\/planner\/murmur\.yaml$/m);
  assert.match(v.out, /^ {2}extra +capsules\/set1-process\/shipper\/murmur\.yaml$/m);
  assert.equal(v.out.trimEnd().split("\n").at(-1), "differs: 2 extra");
  for (const f of [planner, shipper]) fs.rmSync(transit(repo.dir, f));
  const clean = await nexus(["preset", "verify", "--project", repo.dir]);
  assert.equal(clean.code, 0, `${clean.out}\n${clean.err}`);
  assert.match(clean.out.trimEnd().split("\n").at(-1)!, /^matches: /);
});
