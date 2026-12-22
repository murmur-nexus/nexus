// ec4ba9a4: preset-runtime-rust-sdlc (runtime-rust-sdlc before 0.27.0) installs both manifest
// sets by default; `transport` picks the one that runs: since 0.27.0 (d565e242) it is the source:
// of each of the six one member rosters, and doctor runs in the roster folders. Switching it on a
// committed board adds and removes no file, and readiness (install and `nexus transit doctor`) pins and doctors only the active
// set. `install_set1_process` / `install_set2_http` leave a set out; leaving one
// out on a reinstall removes its unchanged files and keeps an edited one. A `transport`
// naming a set left out is refused before anything is written, naming the setting.
// 12604fd8: `extra_programs` allows programs by name in Build, Review and Verify of both sets.
// `mur` is the stub; artifact pins go through a recording `run` seam; git repos are real.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { INSTALL_RECORD, MACHINE_INSTALL_RECORD } from "../src/transit/presetPackage/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { installMurStub } from "./support/murStub.js";

const PACKAGE = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rsdlc-sets-test-")));
const stub = installMurStub({ murVersion: "99.0.0" });
const repos: TestRepo[] = [];
after(() => {
  stub.restore();
  fs.rmSync(TMP, { recursive: true, force: true });
  for (const r of repos) fs.rmSync(r.parent, { recursive: true, force: true });
});

// A scratch home with no ~/.murmur/config.yaml, and the toolchain folders the path parameters need.
const HOME = path.join(TMP, "home");
const rustup = path.join(HOME, "rustup");
const cargo = path.join(HOME, "cargo");
fs.mkdirSync(path.join(rustup, "toolchains"), { recursive: true });
fs.mkdirSync(cargo, { recursive: true });
const MACHINE = {
  rustup_home: rustup,
  cargo_home: cargo,
  vendor_dir: path.join(HOME, "cache", "vendor"),
  verify_dir: path.join(HOME, "cache", "verify"),
};
const BASE = { ...MACHINE, github_repo: "example/tally" };

const ROLES = ["builder", "planner", "reviewer", "shipper", "verifier"];
// d565e242: each role folder holds its instructions.md beside the manifest and lock.
const setFiles = (set: string): string[] =>
  ROLES.flatMap((r) => [`capsules/${set}/${r}/instructions.md`, `capsules/${set}/${r}/murmur.lock`, `capsules/${set}/${r}/murmur.yaml`]).sort();
const SET1 = setFiles("set1-process");
const ROSTERS = ["plan", "build", "review-standard", "review-careful", "verify", "ship-rescue"];
const SET2 = setFiles("set2-http");

interface Call {
  argv: string[];
  cwd: string | undefined;
}
interface Ran {
  code: number;
  out: string;
  err: string;
  calls: Call[];
}

async function nexus(argv: string[], extra: Partial<TransitCliIo> = {}): Promise<Ran> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const calls: Call[] = [];
  const code = await runTransitCli(argv, {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetInstall: {
      env: {},
      home: HOME,
      run: async (a, cwd) => {
        calls.push({ argv: a, cwd });
        return { exit: 0, stdout: "", stderr: "" };
      },
    },
    ...extra,
  });
  return { code, out, err, calls };
}

function install(project: string, sets: Record<string, string>, opts: { pin?: boolean } = {}): Promise<Ran> {
  const args = Object.entries(sets).flatMap(([k, v]) => ["--set", `${k}=${v}`]);
  return nexus(["preset", "install", PACKAGE, "--project", project, "--yes", ...(opts.pin ? [] : ["--no-install"]), ...args]);
}

function transit(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

function walk(dir: string, root = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name), root) : [path.relative(root, path.join(dir, e.name)).split(path.sep).join("/")]))
    .sort();
}

function records(project: string): { tracked: { values: Record<string, unknown>; files: Record<string, string>; machineFiles: string[]; package: { version: string } }; machine: { files: Record<string, string> } } {
  return {
    tracked: JSON.parse(fs.readFileSync(transit(project, INSTALL_RECORD), "utf8")),
    machine: JSON.parse(fs.readFileSync(transit(project, MACHINE_INSTALL_RECORD), "utf8")),
  };
}

function recordedPaths(project: string): string[] {
  const r = records(project);
  return [...Object.keys(r.tracked.files), ...Object.keys(r.machine.files)].sort();
}

function newRepo(name: string): TestRepo {
  const repo = makeRepo(name);
  repos.push(repo);
  return repo;
}

/** S1's committed project: a default install, committed. */
async function committedDefault(name: string): Promise<TestRepo> {
  const repo = newRepo(name);
  const r = await install(repo.dir, BASE);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  repo.git(["add", "-A"]);
  repo.git(["commit", "-q", "-m", "board"]);
  assert.equal(repo.git(["status", "--porcelain"]), "");
  return repo;
}

/** `git status --porcelain` lines, untrimmed (the helper's trim would eat the first line's leading space). */
function porcelain(repo: TestRepo): string[] {
  return execFileSync("git", ["status", "--porcelain"], { cwd: repo.dir, env: repo.env, encoding: "utf8" })
    .split("\n")
    .filter((l) => l !== "");
}

function sha256Map(dir: string, rels: string[]): Record<string, string> {
  return Object.fromEntries(rels.map((rel) => [rel, createHash("sha256").update(fs.readFileSync(path.join(dir, rel))).digest("hex")]));
}

function snapshot(project: string): Record<string, string> {
  const t = sha256Map(transit(project), walk(transit(project)));
  const exclude = path.join(project, ".git", "info", "exclude");
  return { ...t, ".git/info/exclude": fs.existsSync(exclude) ? createHash("sha256").update(fs.readFileSync(exclude)).digest("hex") : "absent" };
}

const parameterLine = (out: string, name: string): string | undefined => out.split("\n").find((l) => new RegExp(`^ {2}${name} +`).test(l));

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

test("S5: transport naming a set left out is refused, the setting named, and nothing is written", async () => {
  // (a) An empty project.
  const empty = newRepo("rsdlc-s5a");
  const a = await install(empty.dir, { ...BASE, transport: "set2-http", install_set2_http: "false" });
  assert.equal(a.code, 1, `${a.out}\n${a.err}`);
  assert.equal(
    a.err,
    "nexus transit preset install: the preset names capsules/set2-http/planner/murmur.yaml (stage \"Plan\", roster) and 4 more files under capsules/set2-http/, which package.yaml places only when install_set2_http is true; to place them give --set install_set2_http=true, or change the value that makes the preset name them\nnothing was written\n",
  );
  assert.deepEqual(a.out.trimEnd().split("\n"), [`nexus transit preset install: preset-runtime-rust-sdlc 0.27.0 into ${transit(empty.dir)} (first install)`]);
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

/** What each of the ten manifests of a board allows, `<set>/<role>` → shell.allow. */
function shellAllows(project: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const set of ["set1-process", "set2-http"]) {
    for (const role of ROLES) {
      const m = parseYaml(fs.readFileSync(transit(project, "capsules", set, role, "murmur.yaml"), "utf8")) as { capabilities: { shell?: { allow?: unknown[] } } };
      out[`${set}/${role}`] = (m.capabilities.shell?.allow ?? []).map(String);
    }
  }
  return out;
}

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
