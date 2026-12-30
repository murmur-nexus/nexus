// 7fe1c8be: a board sizes its capsules from the host when nobody sets a limit. The real
// preset-runtime-rust-sdlc package installed through the CLI, against the stub mur, on hosts
// faked with a NEXUS_TRANSIT_HOST_FACTS file: with no limit given, no capsule manifest
// declares cgroup_cpu_percent, each declares the host's memory share, RSDLC_CAPSULE_JOBS
// is the host's CPU share, the tracked record keeps `auto` and the machine record the
// numbers, and every file using them is a machine file. A number given with --set, or
// recorded by an older install, is kept. A package with no `auto:` never reads the host,
// and neither does `preset needs`.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { INSTALL_RECORD, MACHINE_INSTALL_RECORD } from "../src/transit/presetPackage/index.js";
import { capsOf } from "../src/transit/resources/caps.js";
import { defaultHostProbe, HOST_FACTS_ENV } from "../src/transit/resources/host.js";
import { installMurStub } from "./support/murStub.js";

const PACKAGE = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc");
const INTEGER_FIXTURE = path.resolve(import.meta.dirname, "fixtures", "preset-packages", "integer-param");
const AUTO_FIXTURE = path.resolve(import.meta.dirname, "fixtures", "preset-packages", "auto-param");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-auto-test-")));
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const HOME = path.join(TMP, "home");
const rustup = path.join(HOME, "rustup");
fs.mkdirSync(path.join(rustup, "toolchains"), { recursive: true });
const MACHINE = {
  rustup_home: rustup,
  cargo_home: path.join(HOME, "cargo"),
  vendor_dir: path.join(HOME, "cache", "vendor"),
  verify_dir: path.join(HOME, "cache", "verify"),
};

function factsFile(name: string, facts: Record<string, unknown>): string {
  const file = path.join(TMP, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(facts));
  return file;
}
const BIG = factsFile("big", { memAvailableBytes: 68719476736, memTotalBytes: 137438953472, vcpus: 32 });
const NO_MEMORY = factsFile("no-memory", { memAvailableBytes: null, memTotalBytes: 137438953472, vcpus: 32 });
const MISSING = path.join(TMP, "no-such-facts.json");

const STAGES = ["plan", "build", "review", "verify"];
const ROLES = ["builder", "planner", "reviewer", "verifier"];
const MANIFESTS = ["set1-process", "set2-http"].flatMap((set) => ROLES.map((r) => `capsules/${set}/${r}/murmur.yaml`)).sort();
const SHARE_MEMORY = 45097156608;
const SHARE_CPU = 1066;

interface Ran {
  code: number;
  out: string;
  err: string;
}

async function nexus(argv: string[], facts: string | null, cwd = TMP): Promise<Ran> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const io: Partial<TransitCliIo> = {
    hostName: "test-host",
    presetInstall: { env: {}, home: HOME, run: async () => ({ exit: 0, stdout: "", stderr: "" }) },
    host: facts === null ? null : defaultHostProbe({ [HOST_FACTS_ENV]: facts }),
  };
  const code = await runTransitCli(argv, { cwd, stdout, stderr, interactive: false, ...io });
  return { code, out, err };
}

function install(pkg: string, project: string, facts: string | null, sets: Record<string, string> = {}): Promise<Ran> {
  const args = Object.entries({ ...MACHINE, ...sets }).flatMap(([k, v]) => ["--set", `${k}=${v}`]);
  return nexus(["preset", "install", pkg, "--project", project, "--yes", "--no-install", ...args], facts);
}

let counter = 0;
function freshProject(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  return dir;
}

function transit(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

function jobs(project: string): string {
  return execFileSync("bash", ["-c", `. "${transit(project, "scripts", "machine.conf")}"; printf %s "$RSDLC_CAPSULE_JOBS"`], { encoding: "utf8" });
}

function resources(project: string, rel: string): Record<string, unknown> {
  const m = parseYaml(fs.readFileSync(transit(project, ...rel.split("/")), "utf8")) as { capabilities: { resources: Record<string, unknown> } };
  return m.capabilities.resources;
}

function records(project: string): { tracked: Record<string, any>; machine: Record<string, any> } {
  return {
    tracked: JSON.parse(fs.readFileSync(transit(project, INSTALL_RECORD), "utf8")),
    machine: JSON.parse(fs.readFileSync(transit(project, MACHINE_INSTALL_RECORD), "utf8")),
  };
}

function roleOf(rel: string): string {
  return { builder: "build", planner: "plan", reviewer: "review", verifier: "verify" }[rel.split("/")[2]]!;
}

test("with no limit given on a 32 vCPU, 128 GiB host, no manifest caps CPU and each takes the host's memory share", async () => {
  const project = freshProject("big");
  const r = await install(PACKAGE, project, BIG);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  for (const stage of STAGES) {
    assert.match(r.out, new RegExp(`^ {2}${stage}_cpu_percent +auto, no limit +default · this machine$`, "m"), stage);
    assert.match(r.out, new RegExp(`^ {2}${stage}_memory_bytes +auto, ${SHARE_MEMORY} from the host +default · this machine$`, "m"), stage);
  }
  assert.match(r.out, /^ {2}route_timeout_secs +3600 +default$/m);

  // Eight manifests: no own cgroup_cpu_percent key, not even in the text, and the memory share.
  for (const rel of MANIFESTS) {
    const res = resources(project, rel);
    assert.equal(Object.hasOwn(res, "cgroup_cpu_percent"), false, rel);
    assert.doesNotMatch(fs.readFileSync(transit(project, ...rel.split("/")), "utf8"), /cgroup_cpu_percent/, rel);
    assert.equal(res.cgroup_memory_bytes, SHARE_MEMORY, rel);
  }
  assert.equal(jobs(project), "10");
  // board.conf stays a tracked file; machine.conf holds the jobs.
  assert.doesNotMatch(fs.readFileSync(transit(project, "scripts", "board.conf"), "utf8"), /RSDLC_CAPSULE_JOBS=/);

  // The tracked record keeps auto and names only the path parameters; the machine record keeps the numbers.
  const { tracked, machine } = records(project);
  for (const stage of STAGES) {
    assert.equal(tracked.values[`${stage}_cpu_percent`], "auto", stage);
    assert.equal(tracked.values[`${stage}_memory_bytes`], "auto", stage);
    assert.equal(machine.auto[`${stage}_cpu_percent`], SHARE_CPU, stage);
    assert.equal(machine.auto[`${stage}_memory_bytes`], SHARE_MEMORY, stage);
    assert.equal(Object.hasOwn(machine.values, `${stage}_cpu_percent`), false, stage);
  }
  assert.deepEqual(tracked.machineParameters, ["cargo_home", "rustup_home", "vendor_dir", "verify_dir"]);
  assert.deepEqual(tracked.machineFiles, [...MANIFESTS, "scripts/machine.conf"].sort());
  // No tracked file holds a number worked out on this host.
  for (const rel of [...Object.keys(tracked.files), INSTALL_RECORD]) {
    const text = fs.readFileSync(transit(project, ...rel.split("/")), "utf8");
    assert.ok(!text.includes(String(SHARE_MEMORY)) && !text.includes(String(SHARE_CPU)), rel);
  }
  // Git leaves every capsule manifest and machine.conf out.
  const exclude = fs.readFileSync(path.join(project, ".git", "info", "exclude"), "utf8").split("\n");
  for (const rel of [...MANIFESTS, "scripts/machine.conf"]) assert.ok(exclude.includes(`/.nexus/transit/${rel}`), rel);

  // Admission reads one core and the memory share for Build's roster, whose one member is the builder.
  const build = transit(project, "rosters", "build");
  assert.deepEqual(
    (({ cores, memoryBytes }) => ({ cores, memoryBytes }))(capsOf({ kind: "roster", dir: build, file: path.join(build, "roster.yaml") }, 1)),
    { cores: 1, memoryBytes: SHARE_MEMORY },
  );

  // preset verify, with and without --package, finds every file as installed.
  for (const extra of [[], ["--package", PACKAGE]]) {
    const v = await nexus(["preset", "verify", "--project", project, "--json", ...extra], BIG);
    assert.equal(v.code, 0, `${v.out}\n${v.err}`);
    const doc = JSON.parse(v.out);
    assert.deepEqual([doc.files.changed, doc.files.missing], [[], []], extra.join(" "));
    if (extra.length > 0) assert.deepEqual([doc.package.differs, doc.package.missing, doc.package.notInPackage], [[], [], []]);
  }
  // verify reads the numbers this machine recorded, not the host it runs on now.
  const elsewhere = await nexus(["preset", "verify", "--project", project, "--package", PACKAGE, "--json"], NO_MEMORY);
  assert.equal(elsewhere.code, 0, `${elsewhere.out}\n${elsewhere.err}`);
});

test("a --set for Build gives Build its numbers, the rest stay auto, and a reinstall keeps both numbers", async () => {
  const project = freshProject("build-set");
  const r = await install(PACKAGE, project, BIG, { build_cpu_percent: "600", build_memory_bytes: "10737418240" });
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const check = () => {
    for (const rel of MANIFESTS) {
      const res = resources(project, rel);
      if (roleOf(rel) === "build") assert.deepEqual([res.cgroup_cpu_percent, res.cgroup_memory_bytes], [600, 10737418240], rel);
      else assert.deepEqual([Object.hasOwn(res, "cgroup_cpu_percent"), res.cgroup_memory_bytes], [false, SHARE_MEMORY], rel);
    }
    assert.equal(jobs(project), "6");
  };
  check();
  assert.deepEqual([records(project).tracked.values.build_cpu_percent, records(project).tracked.values.build_memory_bytes], [600, 10737418240]);
  const again = await install(PACKAGE, project, BIG);
  assert.equal(again.code, 0, `${again.out}\n${again.err}`);
  assert.match(again.out, /^ {2}build_cpu_percent +600 +recorded$/m);
  assert.match(again.out, /^ {2}build_memory_bytes +10737418240 +recorded$/m);
  assert.match(again.out, /^ {2}review_cpu_percent +auto, no limit +recorded · this machine$/m);
  check();
  // --set <name>=auto goes back.
  const back = await install(PACKAGE, project, BIG, { build_cpu_percent: "auto" });
  assert.equal(back.code, 0, `${back.out}\n${back.err}`);
  assert.equal(Object.hasOwn(resources(project, "capsules/set1-process/builder/murmur.yaml"), "cgroup_cpu_percent"), false);
  assert.equal(records(project).tracked.values.build_cpu_percent, "auto");
  assert.equal(jobs(project), "10");
});

/** A copy of the package as 0.22.0 declared it: no auto and Route's default 900. */
function oldPackage(): string {
  const dir = path.join(TMP, "preset-runtime-rust-sdlc-0.22.0");
  if (fs.existsSync(dir)) return dir;
  fs.cpSync(PACKAGE, dir, { recursive: true });
  const file = path.join(dir, "package.yaml");
  const text = fs
    .readFileSync(file, "utf8")
    .replace(/^ {4}auto: (cpu|memory)\n/gm, "")
    .replace('version: "0.34.4"', 'version: "0.22.0"')
    .replace(/(name: route_timeout_secs\n(?: {4}.*\n)*? {4}default: )3600/, "$1900");
  fs.writeFileSync(file, text);
  return dir;
}

test("an older record's numbers are kept, with source recorded, and Route's 900 stays", async () => {
  const project = freshProject("upgrade");
  const old = await install(oldPackage(), project, BIG);
  assert.equal(old.code, 0, `${old.out}\n${old.err}`);
  assert.equal(records(project).tracked.values.build_cpu_percent, 400);
  execFileSync("git", ["-C", project, "add", "-A"]);
  execFileSync("git", ["-C", project, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "board"]);

  const r = await install(PACKAGE, project, BIG);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.match(r.out, /preset-runtime-rust-sdlc 0\.34\.4 into .* \(upgrade from 0\.22\.0\)/);
  assert.match(r.out, /^ {2}route_timeout_secs +900 +recorded$/m);
  const want: Record<string, number> = { plan: 200, build: 400, review: 400, verify: 400 };
  for (const stage of STAGES) {
    assert.match(r.out, new RegExp(`^ {2}${stage}_cpu_percent +${want[stage]} +recorded$`, "m"), stage);
    assert.match(r.out, new RegExp(`^ {2}${stage}_memory_bytes +2147483648 +recorded$`, "m"), stage);
  }
  for (const rel of MANIFESTS) assert.deepEqual(Object.values((({ cgroup_cpu_percent, cgroup_memory_bytes }) => ({ cgroup_cpu_percent, cgroup_memory_bytes }))(resources(project, rel))), [want[roleOf(rel)], 2147483648], rel);
  assert.equal(jobs(project), "4");
});

test("a host with no memory figure gives each memory limit its default, and the CPU share still sets the jobs", async () => {
  const project = freshProject("no-memory");
  const r = await install(PACKAGE, project, NO_MEMORY);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.match(r.out, /^ {2}build_memory_bytes +auto, 2147483648, the default: this host gives no memory figure +default · this machine$/m);
  for (const rel of MANIFESTS) {
    const res = resources(project, rel);
    assert.deepEqual([Object.hasOwn(res, "cgroup_cpu_percent"), res.cgroup_memory_bytes], [false, 2147483648], rel);
  }
  assert.equal(jobs(project), "10");
  assert.equal(records(project).machine.auto.build_memory_bytes, 2147483648);
});

test("a package with no auto never reads the host: a facts file that does not exist still installs", async () => {
  const project = freshProject("no-auto");
  const r = await nexus(["preset", "install", INTEGER_FIXTURE, "--project", project, "--yes", "--no-install"], MISSING);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const local = JSON.parse(fs.readFileSync(transit(project, MACHINE_INSTALL_RECORD), "utf8"));
  assert.equal(Object.hasOwn(local, "auto"), false, "a package with no auto writes no auto map");
});

test("a package with auto refuses the install when the host cannot be read, and writes nothing", async () => {
  const project = freshProject("unreadable-host");
  const r = await nexus(["preset", "install", AUTO_FIXTURE, "--project", project, "--yes", "--no-install"], MISSING);
  assert.equal(r.code, 1);
  assert.match(r.err, /^nexus transit preset install: NEXUS_TRANSIT_HOST_FACTS file .*no-such-facts\.json could not be read/m);
  assert.match(r.err, /nothing was written/);
  assert.equal(fs.existsSync(transit(project)), false);
  // With no host at all, each auto takes its default; the fixture's .conf gets the CPU default as text.
  const none = await nexus(["preset", "install", AUTO_FIXTURE, "--project", project, "--yes", "--no-install"], null);
  assert.equal(none.code, 0, `${none.out}\n${none.err}`);
  assert.equal(fs.readFileSync(transit(project, "scripts", "limits.conf"), "utf8"), "JOBS=$(( 400 / 100 ))\n");
  assert.deepEqual(resources(project, "capsules/probe/murmur.yaml"), { cgroup_memory_bytes: 2147483648 });
  assert.match(fs.readFileSync(transit(project, "capsules", "probe", "murmur.yaml"), "utf8"), /^# cpu 400 percent$/m);
});

test("preset needs reads no host fact, and its document keeps its shape", async () => {
  const before = process.env[HOST_FACTS_ENV];
  process.env[HOST_FACTS_ENV] = MISSING;
  try {
    const r = await nexus(["preset", "needs", PACKAGE, "--json"], MISSING);
    assert.equal(r.code, 0, `${r.out}\n${r.err}`);
    const doc = JSON.parse(r.out);
    assert.equal(doc.schema, 4);
    assert.deepEqual(Object.keys(doc).sort(), ["capsules", "credentials", "firstInstall", "harnessLogins", "package", "reach", "requires", "schema", "systemPackages", "unresolved"]);
    assert.deepEqual(doc.requires, { mur: ">=0.18.0", nexus: ">=0.14.0" });
  } finally {
    if (before === undefined) delete process.env[HOST_FACTS_ENV];
    else process.env[HOST_FACTS_ENV] = before;
  }
});

test("a rules_files given with --set is the one the planner and the reviewer are told to read", async () => {
  const project = freshProject("rules");
  const r = await install(PACKAGE, project, BIG, { rules_files: "docs/RULES.md" });
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  for (const rel of MANIFESTS.filter((m) => /\/(planner|reviewer)\//.test(m))) {
    const text = fs.readFileSync(transit(project, ...rel.replace("murmur.yaml", "instructions.md").split("/")), "utf8");
    assert.ok(text.includes("`docs/RULES.md`"), rel);
    assert.ok(!text.includes("AGENTS.md CONTRIBUTING.md"), rel);
  }
});
