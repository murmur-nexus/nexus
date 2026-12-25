// The `suggested limits` section of `nexus transit capacity`, in process, on packages
// installed into temporary folders with the stub `mur`: what was measured, what is
// suggested from it, the `--set` that applies it or why none does, and the `apply` line,
// which is run. `capacity` itself writes nothing.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { boardPaths, openBoard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { INSTALL_RECORD, MACHINE_INSTALL_RECORD, readPackage } from "../src/transit/presetPackage/index.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { capsuleKeyOf, type HostProbe, type RunRoster } from "../src/transit/resources/index.js";
import { CAPACITY_WAITING_HEADER } from "../src/transit/statusView.js";
import { installMurStub } from "./support/murStub.js";
import { doltLog, fileFingerprint } from "./support/transitBoard.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-capacity-suggestions-")));
const ORIGINAL_HOME = process.env.HOME;
const HOME = path.join(TMP, "home");
process.env.HOME = HOME;
fs.mkdirSync(HOME);
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  process.env.HOME = ORIGINAL_HOME;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const GiB = 2 ** 30;
const T0 = 1_790_000_000_000;
const EMPTY_LIBRARY = path.join(TMP, "library");
fs.mkdirSync(EMPTY_LIBRARY);
const SHIPPED = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc");

const FIRST_LINE = "  a limit is the largest measured peak × 1.5, rounded up to the next 512 MiB or half a core; nothing is changed here";

let counter = 0;
function freshDir(name: string): string {
  const dir = path.join(TMP, `${++counter}`, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}

function manifest(name: string, resources: Record<string, string | number> | null): string {
  const head = `name: local/${name}\nversion: "0.1.0"\ninference:\n  model: stub\n`;
  if (resources === null) return head;
  return `${head}capabilities:\n  resources:\n${Object.entries(resources).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}\n`).join("")}`;
}

function roster(ref: string, indent = "    "): string {
  return `${indent}executor:\n${indent}  type: roster\n${indent}  roster: ${ref}\n${indent}  template: templates/briefing.md\n`;
}

/** A roster.yaml with one `source:` member, the entry. */
function oneMember(name: string, source: string): string {
  return `roster_version: 1\nmembers:\n  - name: ${name}\n    source: ${source}\n    entry: true\n`;
}

const PRESET = `version: 2
name: "Demo"
stages:
  - name: Plan
${roster("{ path: rosters/planner }")}    advance_on: executor_success
  - name: Build
${roster("{ path: rosters/builder }")}    advance_on: executor_success
  - name: Check
    executor: { type: script, apply: "true", reverse: "true" }
    advance_on: executor_success
  - name: Review
    mode: branch
    default_track: standard
    tracks:
      - name: standard
${roster("{ path: rosters/reviewer }", "        ")}      - name: careful
${roster("{ path: rosters/reviewer }", "        ")}    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`;

/** Parameters for `<role>_memory_bytes` and `<role>_cpu_percent`; `limits` overrides a bound. */
function packageYaml(version = "0.1.0", limits: { memoryMax?: number; cpuMax?: number; cpuMin?: number } = {}): string {
  const role = (r: string) =>
    `  - { name: ${r}_memory_bytes, type: integer, min: 536870912, max: ${limits.memoryMax ?? 68719476736}, question: "Memory?", default: 2147483648 }\n` +
    `  - { name: ${r}_cpu_percent, type: integer, min: ${limits.cpuMin ?? 50}, max: ${limits.cpuMax ?? 6400}, question: "CPU?", default: 400 }\n`;
  return `format: 1\nname: demo\nversion: "${version}"\nrequires: { mur: ">=0.18.0" }\nparameters:\n  - { name: label, type: text, question: "Label?", default: "64" }\n${["plan", "build", "review"].map(role).join("")}`;
}

const limitsOf = (role: string) => ({ cgroup_memory_bytes: `{{ param.${role}_memory_bytes }}`, cgroup_cpu_percent: `{{ param.${role}_cpu_percent }}` });

function demoFiles(over: Record<string, string> = {}): Record<string, string> {
  return {
    "package.yaml": packageYaml(),
    "preset.yaml": PRESET,
    "templates/briefing.md": "# Briefing\n\n{{ card }}\n",
    "capsules/planner/murmur.yaml": manifest("planner", limitsOf("plan")),
    "capsules/builder/murmur.yaml": manifest("builder", limitsOf("build")),
    "capsules/reviewer/murmur.yaml": manifest("reviewer", limitsOf("review")),
    ...Object.fromEntries(["planner", "builder", "reviewer"].map((r) => [`rosters/${r}/roster.yaml`, oneMember(r, `../../capsules/${r}`)])),
    ...over,
  };
}

function makePackage(over: Record<string, string> = {}): string {
  const dir = freshDir("demo-package");
  writeFiles(dir, demoFiles(over));
  return dir;
}

function probe(vcpus: number): HostProbe {
  return { read: () => ({ memAvailableBytes: 32 * GiB, memoryUnknown: null, memTotalBytes: 64 * GiB, vcpus, source: "measured" }) };
}

async function cli(argv: string[], io: Partial<TransitCliIo> = {}): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetLibrary: EMPTY_LIBRARY,
    host: probe(16),
    machineFile: path.join(TMP, "machine.sqlite"),
    presetInstall: { env: {}, home: HOME, run: async () => ({ exit: 0, stdout: "", stderr: "" }) },
    ...io,
  });
  return { code, out, err };
}

async function makeBoard(project: string): Promise<void> {
  await (await openBoard({ projectDir: project })).close();
}

/** A project with `pkg` installed and an empty board. */
async function installed(pkg: string, sets: string[] = [], project = freshDir("app")): Promise<string> {
  const r = await cli(["preset", "install", pkg, "--project", project, "--yes", "--no-install", ...sets.flatMap((s) => ["--set", s])]);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  await makeBoard(project);
  return project;
}

function transit(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

interface Row {
  memory?: number;
  /** Thousandths of a core; null for a row from before the peak was recorded. */
  cores?: number | null;
  /** CPU seconds over the run's 10 seconds. */
  cpuSeconds?: number;
  unmeasured?: string;
}

/** Records `rows` at `address`, oldest first, for the roster `ref` names there now. */
async function measure(project: string, address: string, ref: RunRoster, rows: Row[]): Promise<void> {
  const board = await openBoard({ projectDir: project });
  try {
    for (const [i, row] of rows.entries()) {
      const measured = row.unmeasured === undefined;
      await board.recordRunProfile({
        cardId: "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b",
        stage: address.split(".")[0]!,
        address,
        capsuleKey: capsuleKeyOf(ref),
        runId: `ses_${i}`,
        fence: i + 1,
        startedAt: T0 + i * 60_000,
        endedAt: T0 + i * 60_000 + 10_000,
        memoryPeakBytes: measured ? (row.memory ?? 2e9) : null,
        cpuUsec: measured ? (row.cpuSeconds ?? 5) * 1e6 : null,
        rampMs: null,
        unmeasured: row.unmeasured ?? null,
        peakCoresMilli: measured && row.cores !== null ? (row.cores ?? 1500) : null,
      });
    }
  } finally {
    await board.close();
  }
}

/** The one member roster that binds `capsules/<role>`, as a run of it is keyed. */
function capsule(project: string, role: string): RunRoster {
  const dir = transit(project, "rosters", role);
  return { kind: "roster", dir, file: path.join(dir, "roster.yaml") };
}

/** The section's lines without its header, from a `capacity` that exits 0. */
async function suggestions(project: string, io: Partial<TransitCliIo> = {}, args: string[] = []): Promise<string[]> {
  const r = await cli(["capacity", "--project", project, ...args], io);
  assert.equal(r.code, 0, r.err);
  const sections = r.out.split("\n\n").map((s) => s.trimEnd().split("\n"));
  assert.deepEqual(sections.map((s) => s[0]), ["host", "running", "profiles", "limits reached", "suggested limits", "learned limits", CAPACITY_WAITING_HEADER]);
  return sections[4]!.slice(1);
}

/** The lines of one address: its own, then the indented ones under it. */
function under(lines: string[], address: string): string[] {
  const at = lines.findIndex((l) => l.startsWith(`  ${address}  `));
  assert.ok(at >= 0, `${address} in\n${lines.join("\n")}`);
  let end = at + 1;
  while (end < lines.length && lines[end]!.startsWith("    ")) end++;
  return lines.slice(at, end);
}

/** The `apply` command as a shell splits it. */
function applyArgv(lines: string[]): string[] {
  const line = lines.at(-1)!;
  assert.ok(line.startsWith("  apply  "), lines.join("\n"));
  const command = line.slice("  apply  ".length).replace(/ {2}\(this also upgrades .*\)$/, "");
  return execFileSync("sh", ["-c", `printf '%s\\n' ${command}`], { encoding: "utf8" }).trimEnd().split("\n");
}

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isFile()) out[path.relative(dir, file)] = fileFingerprint(file).sha256;
  }
  return out;
}

test("one measured run: its peaks, both limits based on 1 run, and an apply line that raises the memory and keeps every other value", async () => {
  const pkg = makePackage();
  const project = await installed(pkg, ["plan_cpu_percent=150", "label=mine"]);
  await measure(project, "Build", capsule(project, "builder"), [{ memory: 2_000_000_000, cores: 1500 }]);
  const lines = await suggestions(project);
  assert.deepEqual(lines, [
    FIRST_LINE,
    "  Plan  no measured run yet, so nothing to suggest",
    "  Build  measured in 1 run: peak 2.0 GB, 1.5 cores",
    "    memory  3 GiB, based on 1 run (now 2 GiB): --set build_memory_bytes=3221225472",
    "    cpu  2.5 cores, based on 1 run (now 4.0 cores), lower than now: --set build_cpu_percent=250",
    "  Review.standard  no measured run yet, so nothing to suggest",
    "  Review.careful  no measured run yet, so nothing to suggest",
    `  apply  nexus transit preset install ${pkg} --project ${project} --set build_memory_bytes=3221225472`,
  ]);

  const argv = applyArgv(lines);
  assert.deepEqual(argv.slice(0, 2), ["nexus", "transit"]);
  const before = JSON.parse(fs.readFileSync(transit(project, INSTALL_RECORD), "utf8")) as { values: Record<string, unknown> };
  const applied = await cli(argv.slice(2));
  assert.equal(applied.code, 0, `${applied.out}\n${applied.err}`);
  const resources = (parseYaml(fs.readFileSync(transit(project, "capsules/builder/murmur.yaml"), "utf8")) as { capabilities: { resources: unknown } }).capabilities.resources;
  assert.deepEqual(resources, { cgroup_memory_bytes: 3221225472, cgroup_cpu_percent: 400 });
  const recorded = JSON.parse(fs.readFileSync(transit(project, INSTALL_RECORD), "utf8")) as { values: Record<string, unknown> };
  assert.deepEqual(recorded.values, { ...before.values, build_memory_bytes: 3221225472 });
  assert.deepEqual(under(await suggestions(project), "Build"), ["  Build  no measured run yet, so nothing to suggest"], "a new manifest starts a new profile");
});

test("the scheduler's figures stay the caps until 3 runs, beside a suggestion from 1", async () => {
  const project = await installed(makePackage());
  await measure(project, "Build", capsule(project, "builder"), [{}]);
  const r = await cli(["capacity", "--project", project]);
  assert.ok(r.out.includes("\n  Build  caps (1 of 3 runs measured): 2 GiB, 4.0 cores\n"), r.out);
});

test("capacity writes nothing: no file, no board commit, no mur call", async () => {
  const project = await installed(makePackage());
  await measure(project, "Build", capsule(project, "builder"), [{}]);
  const board = boardPaths(project).contentFile;
  const files = () => Object.fromEntries(Object.entries(tree(transit(project))).filter(([rel]) => !rel.startsWith("board/")));
  const before = { files: files(), commits: doltLog(board).length, calls: stub.calls().length };
  await suggestions(project);
  assert.deepEqual({ files: files(), commits: doltLog(board).length, calls: stub.calls().length }, before);
});

test("no measured run: nothing is suggested, with the newest unmeasured reason, and no apply line", async () => {
  const project = await installed(makePackage());
  await measure(project, "Build", capsule(project, "builder"), [{ unmeasured: "older" }, { unmeasured: "not sampled" }]);
  assert.deepEqual(await suggestions(project), [
    FIRST_LINE,
    "  Plan  no measured run yet, so nothing to suggest",
    "  Build  no measured run yet, so nothing to suggest; last unmeasured: not sampled",
    "  Review.standard  no measured run yet, so nothing to suggest",
    "  Review.careful  no measured run yet, so nothing to suggest",
  ]);
});

test("cores: an average alone suggests no CPU limit; one peak among two runs says so; a peak of 0 suggests one step", async () => {
  const project = await installed(makePackage());
  await measure(project, "Plan", capsule(project, "planner"), [{ cores: null, cpuSeconds: 15 }]);
  await measure(project, "Build", capsule(project, "builder"), [{ cores: null, cpuSeconds: 90 }, { cores: 1200 }, { unmeasured: "not sampled" }]);
  await measure(project, "Review.standard", capsule(project, "reviewer"), [{ cores: 0 }]);
  const lines = await suggestions(project);
  assert.deepEqual(under(lines, "Plan"), [
    "  Plan  measured in 1 run: peak 2.0 GB, 1.5 cores on average (no peak recorded)",
    "    memory  3 GiB, based on 1 run (now 2 GiB): --set plan_memory_bytes=3221225472",
    "    cpu  no suggestion: these runs recorded only an average, and a limit from an average would slow the busiest moments",
  ]);
  assert.deepEqual(under(lines, "Build"), [
    "  Build  measured in 2 runs: peak 2.0 GB, 1.2 cores (cores from 1 of 2 runs)",
    "    memory  3 GiB, based on 2 runs (now 2 GiB): --set build_memory_bytes=3221225472",
    "    cpu  2.0 cores, based on 1 run (now 4.0 cores), lower than now: --set build_cpu_percent=200",
  ]);
  assert.equal(under(lines, "Review.standard")[2], "    cpu  0.5 cores, based on 1 run (now 4.0 cores), lower than now: --set review_cpu_percent=50");
});

test("raise, same and lower: only a value above the present limit is in the apply command; with none it says so", async () => {
  const pkg = makePackage();
  const project = await installed(pkg, ["build_memory_bytes=3221225472", "build_cpu_percent=125", "plan_memory_bytes=8589934592"]);
  await measure(project, "Plan", capsule(project, "planner"), [{ cores: 2600 }]);
  await measure(project, "Build", capsule(project, "builder"), [{ cores: 1240 }]);
  const lines = await suggestions(project);
  assert.deepEqual(under(lines, "Plan").slice(1), [
    "    memory  3 GiB, based on 1 run (now 8 GiB), lower than now: --set plan_memory_bytes=3221225472",
    "    cpu  4.0 cores, based on 1 run (now the same): --set plan_cpu_percent=400",
  ]);
  assert.deepEqual(under(lines, "Build").slice(1), [
    "    memory  3 GiB, based on 1 run (now the same): --set build_memory_bytes=3221225472",
    "    cpu  2.0 cores, based on 1 run (now 1.25 cores, reached by a run): --set build_cpu_percent=200",
  ]);
  assert.equal(lines.at(-1), `  apply  nexus transit preset install ${pkg} --project ${project} --set build_cpu_percent=200`);

  const settled = await installed(pkg);
  await measure(settled, "Build", capsule(settled, "builder"), [{ memory: 1e9, cores: 100 }]);
  assert.equal((await suggestions(settled)).at(-1), `  apply  nexus transit preset install ${pkg} --project ${settled}, with the --set values you want`);
});

test("a value stays within the parameter's min and max and the host's vCPUs, and says which held it", async () => {
  const project = await installed(makePackage({ "package.yaml": packageYaml("0.1.0", { memoryMax: 2684354560, cpuMax: 450, cpuMin: 75 }) }));
  await measure(project, "Plan", capsule(project, "planner"), [{ memory: 1.5e8, cores: 10 }]);
  await measure(project, "Build", capsule(project, "builder"), [{ cores: 3900 }]);
  const lines = await suggestions(project);
  assert.deepEqual(under(lines, "Plan").slice(1), [
    "    memory  512 MiB, based on 1 run (now 2 GiB), lower than now: --set plan_memory_bytes=536870912",
    "    cpu  0.75 cores, based on 1 run (now 4.0 cores), lower than now, the least plan_cpu_percent allows: --set plan_cpu_percent=75",
  ]);
  assert.deepEqual(under(lines, "Build").slice(1), [
    "    memory  2560 MiB, based on 1 run (now 2 GiB), the most build_memory_bytes allows: --set build_memory_bytes=2684354560",
    "    cpu  4.5 cores, based on 1 run (now 4.0 cores, reached by a run), the most build_cpu_percent allows: --set build_cpu_percent=450",
  ]);
  const applied = await cli(applyArgv(lines).slice(2));
  assert.equal(applied.code, 0, applied.err);

  const small = await installed(makePackage());
  await measure(small, "Build", capsule(small, "builder"), [{ cores: 1900 }]);
  assert.equal(under(await suggestions(small, { host: probe(2) }), "Build")[2], "    cpu  2.0 cores, based on 1 run (now 4.0 cores), lower than now, all this host has: --set build_cpu_percent=200");
  assert.equal(under(await suggestions(small, { host: null }), "Build")[2], "    cpu  3.0 cores, based on 1 run (now 4.0 cores), lower than now: --set build_cpu_percent=300", "host rules off: no vCPU count");
});

test("two tracks on one manifest share one setting: both show the largest suggestion; one with no run shows none", async () => {
  const pkg = makePackage();
  const project = await installed(pkg);
  await measure(project, "Review.standard", capsule(project, "reviewer"), [{ memory: 2e9, cores: 3000 }]);
  let lines = await suggestions(project);
  assert.deepEqual(under(lines, "Review.careful"), ["  Review.careful  no measured run yet, so nothing to suggest"]);
  await measure(project, "Review.careful", capsule(project, "reviewer"), [{ memory: 4e9, cores: 1000 }, { memory: 3e9, cores: 900 }]);
  lines = await suggestions(project);
  assert.deepEqual(under(lines, "Review.standard"), [
    "  Review.standard  measured in 1 run: peak 2.0 GB, 3.0 cores",
    "    memory  6 GiB, based on 2 runs (now 2 GiB), set by Review.careful: --set review_memory_bytes=6442450944",
    "    cpu  4.5 cores, based on 1 run (now 4.0 cores): --set review_cpu_percent=450",
  ]);
  assert.deepEqual(under(lines, "Review.careful"), [
    "  Review.careful  measured in 2 runs: peak 4.0 GB, 1.0 cores",
    "    memory  6 GiB, based on 2 runs (now 2 GiB, reached by a run): --set review_memory_bytes=6442450944",
    "    cpu  4.5 cores, based on 1 run (now 4.0 cores), set by Review.standard: --set review_cpu_percent=450",
  ]);
  assert.equal(lines.at(-1), `  apply  nexus transit preset install ${pkg} --project ${project} --set review_memory_bytes=6442450944 --set review_cpu_percent=450`);
});

/** Build's two lines after one run, and whether there is an apply line. */
async function buildLines(project: string, io: Partial<TransitCliIo> = {}, args: string[] = []): Promise<{ memory: string; cpu: string; apply: boolean }> {
  const lines = await suggestions(project, io, args);
  const [, memory, cpu] = under(lines, "Build");
  return { memory: memory!, cpu: cpu!, apply: lines.at(-1)!.startsWith("  apply") };
}

function byHand(why: string, file = ".nexus/transit/capsules/builder/murmur.yaml"): { memory: string; cpu: string; apply: boolean } {
  return {
    memory: `    memory  3 GiB, based on 1 run (now 2 GiB): set capabilities.resources.cgroup_memory_bytes: 3221225472 in ${file}; no --set applies it: ${why}`,
    cpu: `    cpu  2.5 cores, based on 1 run (now 4.0 cores), lower than now: set capabilities.resources.cgroup_cpu_percent: 250 in ${file}; no --set applies it: ${why}`,
    apply: false,
  };
}

test("no --set: without an install record, and without the package it names", async () => {
  const pkg = makePackage();
  const project = await installed(pkg);
  await measure(project, "Build", capsule(project, "builder"), [{}]);
  fs.renameSync(pkg, `${pkg}-gone`);
  const gone = byHand("the package demo it was installed from cannot be read here");
  assert.deepEqual(await buildLines(project), gone);
  writeFiles(pkg, { "package.yaml": packageYaml().replace("name: demo", "name: other") });
  assert.deepEqual(await buildLines(project), gone, "a package of another name");
  fs.writeFileSync(path.join(pkg, "package.yaml"), "format: [");
  assert.deepEqual(await buildLines(project), gone, "a package that does not read");
  fs.rmSync(path.join(pkg, "package.yaml"));
  assert.deepEqual(await buildLines(project), gone, "a folder without package.yaml");
  fs.rmSync(transit(project, INSTALL_RECORD));
  assert.deepEqual(await buildLines(project), byHand("this preset was not installed from a package"));
});

test("no --set: the package found is older than the installed one; a newer one applies it and says it also upgrades", async () => {
  const pkg = makePackage({ "package.yaml": packageYaml("0.2.0") });
  const project = await installed(pkg);
  await measure(project, "Build", capsule(project, "builder"), [{}]);
  fs.writeFileSync(path.join(pkg, "package.yaml"), packageYaml("0.1.0"));
  assert.deepEqual(await buildLines(project), byHand(`the package at ${pkg} is 0.1.0, older than the installed 0.2.0`));
  fs.writeFileSync(path.join(pkg, "package.yaml"), packageYaml("0.3.0"));
  const lines = await suggestions(project);
  assert.equal(
    lines.at(-1),
    `  apply  nexus transit preset install ${pkg} --project ${project} --set build_memory_bytes=3221225472  (this also upgrades the preset from 0.2.0 to 0.3.0)`,
  );
  assert.equal((await cli(applyArgv(lines).slice(2))).code, 0);
});

test("the library's package of the recorded name is used when this machine has no record of the folder, as on a fresh clone", async () => {
  const library = freshDir("presets");
  writeFiles(path.join(library, "demo"), demoFiles());
  const project = await installed(makePackage());
  await measure(project, "Build", capsule(project, "builder"), [{}]);
  fs.rmSync(transit(project, MACHINE_INSTALL_RECORD));
  assert.deepEqual(await buildLines(project), byHand("the package demo it was installed from cannot be read here"));
  assert.equal(
    (await suggestions(project, { presetLibrary: library })).at(-1),
    `  apply  nexus transit preset install ${path.join(library, "demo")} --project ${project} --set build_memory_bytes=3221225472`,
  );
});

test("no --set: a manifest the package does not hold, one outside .nexus/transit/, and one changed by hand", async () => {
  const pkg = makePackage();
  const project = await installed(pkg);
  const builder = transit(project, "capsules/builder/murmur.yaml");

  // A roster of the project's own whose member is outside .nexus/transit/.
  const outside = path.join(project, "capsules", "own", "murmur.yaml");
  fs.mkdirSync(path.dirname(outside), { recursive: true });
  fs.copyFileSync(builder, outside);
  writeFiles(project, { "rosters/own/roster.yaml": oneMember("builder", "../../capsules/own") });
  const other = transit(project, "other.yaml");
  fs.writeFileSync(other, PRESET.replace("{ path: rosters/builder }", "{ path: ../../rosters/own }"));
  const own = path.join(project, "rosters", "own");
  await measure(project, "Build", { kind: "roster", dir: own, file: path.join(own, "roster.yaml") }, [{}]);
  assert.deepEqual(await buildLines(project, {}, ["--preset", other]), byHand("the package does not hold this manifest", "capsules/own/murmur.yaml"));

  await measure(project, "Build", capsule(project, "builder"), [{}]);

  fs.renameSync(path.join(pkg, "capsules/builder/murmur.yaml"), path.join(pkg, "moved.yaml"));
  assert.deepEqual(await buildLines(project), byHand("the package does not hold this manifest"));
  fs.renameSync(path.join(pkg, "moved.yaml"), path.join(pkg, "capsules/builder/murmur.yaml"));
  assert.equal((await buildLines(project)).apply, true);

  fs.appendFileSync(builder, "# mine\n");
  await measure(project, "Build", capsule(project, "builder"), [{}]);
  assert.deepEqual(await buildLines(project), byHand("this manifest was changed by hand, and an install keeps it"));
});

test("no --set: a literal, part of a value and a parameter that is no integer; an undeclared limit is mur's default, or none", async () => {
  const why = "no --set applies it: the package has no setting for it";
  const project = await installed(
    makePackage({
      "capsules/planner/murmur.yaml": manifest("planner", null),
      "capsules/builder/murmur.yaml": manifest("builder", { cgroup_memory_bytes: 2 * GiB, cgroup_cpu_percent: "{{ param.build_cpu_percent }}" }),
      "capsules/reviewer/murmur.yaml": manifest("reviewer", { cgroup_memory_bytes: "{{ param.label }}", cgroup_cpu_percent: "1{{ param.review_cpu_percent }}" }),
    }),
  );
  await measure(project, "Plan", capsule(project, "planner"), [{ memory: 4.2e9 }]);
  await measure(project, "Build", capsule(project, "builder"), [{ cores: 3000 }]);
  await measure(project, "Review.standard", capsule(project, "reviewer"), [{}]);
  const lines = await suggestions(project);
  const planner = ".nexus/transit/capsules/planner/murmur.yaml";
  assert.deepEqual(under(lines, "Plan").slice(1), [
    `    memory  6 GiB, based on 1 run (now 4 GiB, mur's default, reached by a run): set capabilities.resources.cgroup_memory_bytes: 6442450944 in ${planner}; ${why}`,
    `    cpu  2.5 cores, based on 1 run (now no limit): set capabilities.resources.cgroup_cpu_percent: 250 in ${planner}; ${why}`,
  ]);
  assert.ok(under(lines, "Build")[1]!.endsWith(why), "a literal");
  assert.ok(under(lines, "Build")[2]!.endsWith(": --set build_cpu_percent=450"), "the other field still has its setting");
  for (const l of under(lines, "Review.standard").slice(1)) assert.ok(l.endsWith(why), l);
  assert.ok(lines.at(-1)!.endsWith(" --set build_cpu_percent=450"));
});

test("an installed member and a team: the member's limits go into its own manifest, and a team's are each member's", async () => {
  const project = freshDir("app");
  writeFiles(transit(project), {
    "templates/briefing.md": "{{ card }}\n",
    "rosters/agent/roster.yaml": "roster_version: 1\nmembers:\n  - { name: agent, capsule: local/agent, version: 1.2.0, entry: true }\n",
    "rosters/panel/roster.yaml":
      "roster_version: 1\nmembers:\n  - { name: lead, capsule: local/demo-lead, version: 0.1.0, entry: true }\n  - { name: worker, capsule: local/demo-worker, version: 0.1.0 }\n",
    "preset.yaml": `version: 2\nname: "Demo"\nstages:\n  - name: Work\n${roster("{ path: rosters/agent }")}    advance_on: executor_success\n  - name: Again\n${roster("{ path: rosters/agent }")}    advance_on: executor_success\n  - name: Panel\n${roster("{ path: rosters/panel }")}    advance_on: executor_success\n`,
  });
  await makeBoard(project);
  const agent = capsule(project, "agent");
  const dir = transit(project, "rosters/panel");
  await measure(project, "Work", agent, [{}]);
  await measure(project, "Again", agent, [{ memory: 1e9, cores: 2000 }]);
  await measure(project, "Panel", { kind: "roster", dir, file: path.join(dir, "roster.yaml") }, [{ memory: 6e9, cores: 4000 }, { cores: null }]);
  const memory = "set capabilities.resources.cgroup_memory_bytes: 3221225472 in the manifest of local/agent 1.2.0";
  const cpu = "set capabilities.resources.cgroup_cpu_percent: 300 in the manifest of local/agent 1.2.0";
  assert.deepEqual(await suggestions(project), [
    FIRST_LINE,
    "  Work  measured in 1 run: peak 2.0 GB, 1.5 cores",
    `    memory  3 GiB, based on 1 run: ${memory}`,
    `    cpu  3.0 cores, based on 1 run, set by Again: ${cpu}`,
    "  Again  measured in 1 run: peak 1.0 GB, 2.0 cores",
    `    memory  3 GiB, based on 1 run, set by Work: ${memory}`,
    `    cpu  3.0 cores, based on 1 run: ${cpu}`,
    "  Panel  measured in 2 runs: peak 6.0 GB, 4.0 cores (cores from 1 of 2 runs), for the whole team",
    "    Panel: the measured peak is the whole formation's (2 members) and is not split among members; set each member's limits in its own murmur.yaml",
  ]);
});

test("a board of scripts and people has no capsule to suggest for", async () => {
  const project = freshDir("app");
  writeFiles(transit(project), {
    "preset.yaml": 'version: 2\nname: "Demo"\nstages:\n  - name: Build\n    executor: { type: script, apply: "true", reverse: "true" }\n    advance_on: executor_success\n  - name: Done\n    executor: null\n    advance_on: manual\n',
  });
  await makeBoard(project);
  assert.deepEqual(await suggestions(project), ["  (no stage runs a capsule)"]);
});

test("a manifest that does not parse: capacity still exits 0, and takes its limits as undeclared", async () => {
  const project = await installed(makePackage());
  fs.writeFileSync(transit(project, "capsules/builder/murmur.yaml"), "name: [");
  await measure(project, "Build", capsule(project, "builder"), [{}]);
  const { memory, cpu } = await buildLines(project);
  assert.match(memory, /\(now 4 GiB, mur's default\), lower than now: set .*; no --set applies it: this manifest was changed by hand, and an install keeps it$/);
  assert.match(cpu, /\(now no limit\): set /);
});

test("a folder with a space is quoted, and the apply line still runs", async () => {
  const pkg = path.join(freshDir("my presets"), "demo");
  writeFiles(pkg, demoFiles());
  const project = await installed(pkg, [], freshDir("my app"));
  await measure(project, "Build", capsule(project, "builder"), [{}]);
  const lines = await suggestions(project);
  assert.equal(lines.at(-1), `  apply  nexus transit preset install '${pkg}' --project '${project}' --set build_memory_bytes=3221225472`);
  const applied = await cli(applyArgv(lines).slice(2));
  assert.equal(applied.code, 0, applied.err);
});

test("preset-runtime-rust-sdlc: every capsule address has both settings, under either transport", async () => {
  const rustup = path.join(HOME, "rustup");
  fs.mkdirSync(path.join(rustup, "toolchains"), { recursive: true });
  const parameters = new Map(readPackage(SHIPPED).parameters.map((p) => [p.name, p]));
  const roles: Record<string, string> = { Plan: "plan", Build: "build", "Review.standard": "review", "Review.careful": "review", Verify: "verify", "Ship.rescue": "ship" };
  for (const transport of ["set1-process", "set2-http"]) {
    const project = await installed(SHIPPED, [
      `transport=${transport}`,
      "github_repo=example/tally",
      `rustup_home=${rustup}`,
      ...["cargo_home", "vendor_dir", "verify_dir"].map((name) => `${name}=${path.join(HOME, name)}`),
      // The limits as numbers: on auto they are information only (the auto test below).
      ...Object.entries({ plan: 200, build: 400, review: 400, ship: 100, verify: 400 }).flatMap(([r, cpu]) => [`${r}_cpu_percent=${cpu}`, `${r}_memory_bytes=2147483648`]),
    ]);
    const preset = (await loadPreset(transit(project, "preset.yaml"))).preset;
    const found: string[] = [];
    for (const stage of preset.stages) {
      const at =
        stage.work.kind === "single"
          ? [{ address: stage.name, executor: stage.work.executor }]
          : stage.work.kind === "tracks"
            ? stage.work.tracks.map((t) => ({ address: `${stage.name}.${t.name}`, executor: t.executor }))
            : [];
      for (const { address, executor } of at) {
        if (executor.type !== "roster") continue;
        found.push(address);
        await measure(project, address, executor.roster, [{ memory: 9e9, cores: 5000 }]);
      }
    }
    assert.deepEqual(found.sort(), Object.keys(roles).sort());
    const lines = await suggestions(project);
    for (const [address, role] of Object.entries(roles)) {
      const [, memory, cpu] = under(lines, address);
      assert.ok(memory!.endsWith(`: --set ${role}_memory_bytes=${13 * GiB}`), memory);
      assert.ok(cpu!.endsWith(`: --set ${role}_cpu_percent=750`), cpu);
      for (const name of [`${role}_memory_bytes`, `${role}_cpu_percent`]) assert.equal(parameters.get(name)?.type, "integer", name);
    }
    const sets = applyArgv(lines).filter((w) => w.includes("="));
    assert.equal(sets.length, 10, "each parameter once");
    assert.equal(new Set(sets.map((s) => s.split("=")[0])).size, 10);
    assert.equal((await cli(applyArgv(lines).slice(2))).code, 0);
  }
});

test("7fe1c8be: a limit on auto shows as auto, from the host, its suggestion for information only, and no apply line", async () => {
  const autoYaml = packageYaml()
    .replaceAll("question: \"Memory?\"", "auto: memory, question: \"Memory?\"")
    .replaceAll("question: \"CPU?\"", "auto: cpu, question: \"CPU?\"");
  const pkg = makePackage({ "package.yaml": autoYaml });
  const project = await installed(pkg);
  const record = JSON.parse(fs.readFileSync(transit(project, INSTALL_RECORD), "utf8")) as { values: Record<string, unknown> };
  assert.deepEqual([record.values.build_memory_bytes, record.values.build_cpu_percent], ["auto", "auto"]);
  // The probe's 64 GiB less the 1 GiB reserve, one capsule; no CPU cap.
  const resources = (parseYaml(fs.readFileSync(transit(project, "capsules/builder/murmur.yaml"), "utf8")) as { capabilities: { resources: unknown } }).capabilities.resources;
  assert.deepEqual(resources, { cgroup_memory_bytes: 63 * GiB });
  await measure(project, "Build", capsule(project, "builder"), [{ memory: 2_000_000_000, cores: 1500 }]);
  const lines = await suggestions(project);
  assert.deepEqual(lines, [
    FIRST_LINE,
    "  Plan  no measured run yet, so nothing to suggest",
    "  Build  measured in 1 run: peak 2.0 GB, 1.5 cores",
    "    memory  3 GiB, based on 1 run (now auto, from the host): for information only; build_memory_bytes is auto, so nothing needs setting",
    "    cpu  2.5 cores, based on 1 run (now auto, from the host): for information only; build_cpu_percent is auto, so nothing needs setting",
    "  Review.standard  no measured run yet, so nothing to suggest",
    "  Review.careful  no measured run yet, so nothing to suggest",
  ]);

  // A number given for one of them brings back its --set and the apply line, for that one alone.
  const mixed = await installed(pkg, ["build_memory_bytes=2147483648"]);
  await measure(mixed, "Build", capsule(mixed, "builder"), [{ memory: 2_000_000_000, cores: 1500 }]);
  assert.deepEqual((await suggestions(mixed)).filter((l) => l.startsWith("    ") || l.startsWith("  apply")), [
    "    memory  3 GiB, based on 1 run (now 2 GiB): --set build_memory_bytes=3221225472",
    "    cpu  2.5 cores, based on 1 run (now auto, from the host): for information only; build_cpu_percent is auto, so nothing needs setting",
    `  apply  nexus transit preset install ${pkg} --project ${mixed} --set build_memory_bytes=3221225472`,
  ]);
});
