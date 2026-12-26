// ec4ba9a4, continued from transitPresetsRustSdlc.sets.test.ts: a `transport` naming a set left
// out is refused before anything is written, naming the setting; set2-http active doctors ready
// with no Claude login; an upgrade from 0.10.2 keeps transport. d565e242 (S6): each capsule folder
// holds its instructions.md, the same in both sets. 12604fd8: `extra_programs` allows programs by
// name in Build, Review and Verify of both sets. `mur` is the stub; artifact pins go through a
// recording `run` seam; git repos are real (tests/support/rustSdlcSets.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { INSTALL_RECORD, MACHINE_INSTALL_RECORD } from "../src/transit/presetPackage/index.js";
import {
  BASE,
  PACKAGE,
  ROLES,
  ROSTERS,
  SET1,
  TMP,
  committedDefault,
  install,
  newRepo,
  nexus,
  parameterLine,
  records,
  shellAllows,
  snapshot,
  stub,
  transit,
  walk,
} from "./support/rustSdlcSets.js";

test("S5: transport naming a set left out is refused, the setting named, and nothing is written", async () => {
  // (a) An empty project.
  const empty = newRepo("rsdlc-s5a");
  const a = await install(empty.dir, { ...BASE, transport: "set2-http", install_set2_http: "false" });
  assert.equal(a.code, 1, `${a.out}\n${a.err}`);
  assert.equal(
    a.err,
    "nexus transit preset install: the preset names capsules/set2-http/planner/murmur.yaml (stage \"Plan\", roster) and 4 more files under capsules/set2-http/, which package.yaml places only when install_set2_http is true; to place them give --set install_set2_http=true, or change the value that makes the preset name them\nnothing was written\n",
  );
  assert.deepEqual(a.out.trimEnd().split("\n"), [`nexus transit preset install: preset-runtime-rust-sdlc 0.32.0 into ${transit(empty.dir)} (first install)`]);
  assert.equal(fs.existsSync(path.join(empty.dir, ".nexus")), false);
  assert.deepEqual(a.calls, []);

  // (b) S1's committed project, transport=set1-process: every file under .nexus/transit/ and the exclude unchanged.
  const repo = await committedDefault("rsdlc-s5b");
  const before = snapshot(repo.dir);
  const b = await install(repo.dir, { ...BASE, install_set1_process: "false" }, { pin: true });
  assert.equal(b.code, 1, `${b.out}\n${b.err}`);
  assert.equal(
    b.err,
    "nexus transit preset install: the preset names capsules/set1-process/planner/murmur.yaml (stage \"Plan\", roster) and 4 more files under capsules/set1-process/, which package.yaml places only when install_set1_process is true; to place them give --set install_set1_process=true, or change the value that makes the preset name them\nnothing was written\n",
  );
  assert.deepEqual(snapshot(repo.dir), before);
  assert.deepEqual(b.calls, []);
  assert.equal(repo.git(["status", "--porcelain"]), "");
});

test("S5: a refused install does not create the create: true folders", async () => {
  const fresh = path.join(TMP, "s5-folders");
  const sets = { ...BASE, vendor_dir: path.join(fresh, "vendor"), verify_dir: path.join(fresh, "verify"), transport: "set2-http", install_set2_http: "false" };
  const repo = newRepo("rsdlc-s5c");
  const r = await install(repo.dir, sets);
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  assert.equal(fs.existsSync(fresh), false);
  assert.equal(fs.existsSync(path.join(repo.dir, ".nexus")), false);
});

test("S6: both sets installed with set2-http active installs and doctors ready, asking for no Claude login", async () => {
  const repo = newRepo("rsdlc-s6");
  const before = stub.doctorRuns().length;
  const r = await install(repo.dir, { ...BASE, transport: "set2-http" }, { pin: true });
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.deepEqual(walk(transit(repo.dir, "capsules", "set1-process")).length, 15);
  assert.doesNotMatch(r.out, /nexus-login|claude auth login/);
  assert.match(r.out, /^ {2}6 ready, 0 refused, 0 unchecked of 6 capsule stages and tracks on test-host$/m);
  assert.ok(r.calls.length > 0);
  assert.ok(r.calls.every((c) => !(c.cwd ?? "").includes("/capsules/set1-process")), JSON.stringify(r.calls));
  const doctor = await nexus(["doctor", "--project", repo.dir]);
  assert.equal(doctor.code, 0, `${doctor.out}\n${doctor.err}`);
  assert.doesNotMatch(doctor.out + doctor.err, /nexus-login|claude auth login/);
  assert.ok(stub.doctorRuns().slice(before).every((d) => !d.cwd.includes("/capsules/set1-process")));
});

test("S7: an upgrade from a 0.10.2 set2-http install keeps transport and places set1-process beside it", async () => {
  const repo = newRepo("rsdlc-s7");
  const first = await install(repo.dir, { ...BASE, transport: "set2-http" });
  assert.equal(first.code, 0, `${first.out}\n${first.err}`);
  // What a 0.10.2 set2-http install leaves: no set1-process files, no install_* values, version 0.10.2.
  const tracked = JSON.parse(fs.readFileSync(transit(repo.dir, INSTALL_RECORD), "utf8"));
  const machine = JSON.parse(fs.readFileSync(transit(repo.dir, MACHINE_INSTALL_RECORD), "utf8"));
  tracked.package.version = "0.10.2";
  delete tracked.values.install_set1_process;
  delete tracked.values.install_set2_http;
  for (const rec of [tracked, machine]) for (const k of Object.keys(rec.files)) if (k.startsWith("capsules/set1-process/")) delete rec.files[k];
  tracked.machineFiles = tracked.machineFiles.filter((f: string) => !f.startsWith("capsules/set1-process/"));
  fs.writeFileSync(transit(repo.dir, INSTALL_RECORD), `${JSON.stringify(tracked, null, 2)}\n`);
  fs.writeFileSync(transit(repo.dir, MACHINE_INSTALL_RECORD), `${JSON.stringify(machine, null, 2)}\n`);
  fs.rmSync(transit(repo.dir, "capsules", "set1-process"), { recursive: true });

  const r = await nexus(["preset", "install", PACKAGE, "--project", repo.dir, "--yes", "--no-install"]);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.match(r.out, /\(upgrade from 0\.10\.2\)$/m);
  assert.match(parameterLine(r.out, "transport") ?? "", /^ {2}transport +set2-http +recorded$/);
  assert.match(parameterLine(r.out, "install_set1_process") ?? "", /^ {2}install_set1_process +true +default$/);
  assert.match(parameterLine(r.out, "install_set2_http") ?? "", /^ {2}install_set2_http +true +default$/);
  const wrote = [...r.out.matchAll(/^ {2}wrote +(capsules\/set1-process\/\S+)/gm)].map((m) => m[1]).sort();
  assert.deepEqual(wrote, SET1);
  assert.doesNotMatch(r.out, /^ {2}(removed|left) +capsules\/set2-http\//m);
  assert.equal(walk(transit(repo.dir, "capsules", "set2-http")).length, 15);
  // The rosters keep naming the recorded set.
  for (const r of ROSTERS) {
    const text = fs.readFileSync(transit(repo.dir, "rosters", r, "roster.yaml"), "utf8");
    assert.match(text, /^ +source: \.\.\/\.\.\/capsules\/set2-http\/[a-z]+$/m, r);
    assert.doesNotMatch(text, /set1-process/, r);
  }
});

test("d565e242 S6: each capsule folder of both sets holds instructions.md, the same in both; no manifest names a system_prompt_file; check-manifests.sh passes", () => {
  assert.equal(fs.existsSync(path.join(PACKAGE, "capsules", "instructions")), false, "capsules/instructions/ is gone");
  for (const role of ROLES) {
    const one = fs.readFileSync(path.join(PACKAGE, "capsules", "set1-process", role, "instructions.md"), "utf8");
    const two = fs.readFileSync(path.join(PACKAGE, "capsules", "set2-http", role, "instructions.md"), "utf8");
    assert.ok(one.trim().length > 0, role);
    assert.equal(two, one, `${role}: the two sets' instructions.md differ`);
    for (const set of ["set1-process", "set2-http"]) {
      const manifest = fs.readFileSync(path.join(PACKAGE, "capsules", set, role, "murmur.yaml"), "utf8");
      assert.doesNotMatch(manifest, /system_prompt/, `${set}/${role}`);
    }
  }
  const out = execFileSync("bash", [path.join(PACKAGE, "proving", "check-manifests.sh")], { cwd: PACKAGE, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.doesNotMatch(out, /FAIL/, out);
});

test("12604fd8: cargo-nextest is allowed wherever cargo is; extra_programs adds each name once to Build, Review and Verify", async () => {
  const repo = newRepo("rsdlc-programs");
  const r = await install(repo.dir, BASE);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.match(parameterLine(r.out, "extra_programs") ?? "", /^ {2}extra_programs +none +default$/);
  const plain = shellAllows(repo.dir);
  for (const [at, allow] of Object.entries(plain)) {
    assert.equal(new Set(allow).size, allow.length, at);
    assert.equal(allow.includes("cargo-nextest"), !at.endsWith("/shipper"), at);
    assert.equal(allow.includes("cargo"), !at.endsWith("/shipper"), at);
    assert.equal(allow.includes("python3"), at.endsWith("/verifier"), at);
  }
  const conf = () => fs.readFileSync(transit(repo.dir, "scripts", "board.conf"), "utf8");
  for (const line of ['RSDLC_TRANSPORT="set1-process"', 'RSDLC_EXTRA_PROGRAMS=""', 'RSDLC_ROUTE_TIMEOUT_SECS="3600"']) assert.ok(conf().includes(`\n${line}\n`), line);

  const more = await install(repo.dir, { extra_programs: "python3,cmake" });
  assert.equal(more.code, 0, `${more.out}\n${more.err}`);
  assert.match(parameterLine(more.out, "extra_programs") ?? "", /^ {2}extra_programs +python3 cmake +--set$/);
  const added: Record<string, string[]> = { builder: ["python3", "cmake"], reviewer: ["python3", "cmake"], verifier: ["cmake"], planner: [], shipper: [] };
  for (const [at, allow] of Object.entries(shellAllows(repo.dir))) assert.deepEqual(allow, [...plain[at], ...added[at.split("/")[1]]], at);
  assert.ok(conf().includes('\nRSDLC_EXTRA_PROGRAMS="python3 cmake"\n'));
  assert.equal(records(repo.dir).tracked.values.extra_programs, "python3 cmake");

  const cleared = await install(repo.dir, { extra_programs: "" });
  assert.equal(cleared.code, 0, `${cleared.out}\n${cleared.err}`);
  assert.deepEqual(shellAllows(repo.dir), plain);
  assert.equal(records(repo.dir).tracked.values.extra_programs, "");
});

test("12604fd8: a program whose name no manifest may hold is refused, and nothing is written", async () => {
  const repo = newRepo("rsdlc-programs-refused");
  for (const [given, item] of [
    ["g++", "g++"],
    ["python3.12", "python3.12"],
    ["cmake,-x", "-x"],
  ]) {
    const r = await install(repo.dir, { ...BASE, extra_programs: given });
    assert.equal(r.code, 1, `${r.out}\n${r.err}`);
    assert.equal(r.err, `nexus transit preset install: parameter extra_programs: "${given}" from --set holds "${item}", which does not match the pattern [A-Za-z0-9_][A-Za-z0-9_-]*\nnothing was written\n`);
    assert.equal(fs.existsSync(path.join(repo.dir, ".nexus")), false);
  }
});
