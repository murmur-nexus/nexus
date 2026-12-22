// 41b7ea1b: `nexus transit preset install` and `target provision` with an integer parameter,
// against the stub mur, from the fixture tests/fixtures/preset-packages/integer-param/. A
// lone `"{{ param.cpu_percent }}"` lands in the installed murmur.yaml as a plain YAML
// integer, and the preset's max_concurrent_capsules as one; the record holds JSON numbers;
// --set, the recorded value and the default are each checked against min…max, and a wrong
// value is refused before anything is written. A provision never prints the --set value.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { INSTALL_RECORD } from "../src/transit/presetPackage/index.js";
import { installMurStub } from "./support/murStub.js";
import { fakeDaemon, runTarget } from "./support/targetLibrary.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures", "preset-packages", "integer-param");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-integer-test-")));
const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.HOME);
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  process.env.HOME = ORIGINAL_HOME;
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

let counter = 0;
function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

interface Ran {
  code: number;
  out: string;
  err: string;
}

async function install(pkg: string, project: string, extra: string[] = []): Promise<Ran> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const io: Partial<TransitCliIo> = {
    hostName: "test-host",
    presetInstall: { run: async () => ({ exit: 0, stdout: "", stderr: "" }) },
  };
  const code = await runTransitCli(["preset", "install", pkg, "--project", project, "--yes", "--no-install", ...extra], { cwd: TMP, stdout, stderr, interactive: false, ...io });
  return { code, out, err };
}

function transit(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

function recordText(project: string): string {
  return fs.readFileSync(transit(project, INSTALL_RECORD), "utf8");
}

function manifestText(project: string): string {
  return fs.readFileSync(transit(project, "capsules", "probe", "murmur.yaml"), "utf8");
}

test("the fixture installs with --set: a YAML integer in the manifest and the preset, digits in the comment and the .conf, numbers in the record", async () => {
  const project = freshDir("project");
  const r = await install(FIXTURE, project, ["--set", "cpu_percent=600"]);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);

  const manifest = manifestText(project);
  assert.equal(manifest, `# cpu 600 percent\nname: probe\nversion: "0.1.0"\ncapabilities:\n  resources:\n    cgroup_cpu_percent: 600\n`);
  const parsed = parseYaml(manifest);
  assert.equal(typeof parsed.capabilities.resources.cgroup_cpu_percent, "number");
  assert.equal(parsed.capabilities.resources.cgroup_cpu_percent, 600);

  const presetText = fs.readFileSync(transit(project, "preset.yaml"), "utf8");
  assert.match(presetText, /^max_concurrent_capsules: 2$/m);
  assert.match(presetText, /^name: "600"$/m, "a text parameter's 600 stays a string");
  const { preset, warnings } = await loadPreset(transit(project, "preset.yaml"));
  assert.deepEqual(warnings, []);
  assert.equal(preset.name, "600");
  assert.equal(preset.maxConcurrentCapsules, 2);

  assert.equal(fs.readFileSync(transit(project, "scripts", "limits.conf"), "utf8"), `CPU=600\nLABEL="600"\n`);

  const rec = JSON.parse(recordText(project));
  assert.deepEqual(rec.values, { cpu_percent: 600, capsules: 2, label: "600" });
  assert.match(recordText(project), /"cpu_percent": ?600[,}]/, "the record holds a JSON number");

  assert.match(r.out, /^ {2}cpu_percent +600 +--set$/m);
  assert.match(r.out, /^ {2}capsules +2 +default$/m);
  assert.match(r.out, /^ {2}label +600 +default$/m);
});

test("with no --set the default 400 is written; again, the recorded value is kept; a recorded string \"600\" is taken as 600", async () => {
  const project = freshDir("project");
  const first = await install(FIXTURE, project);
  assert.equal(first.code, 0, `${first.out}\n${first.err}`);
  assert.match(manifestText(project), /^ {4}cgroup_cpu_percent: 400$/m);
  assert.equal(JSON.parse(recordText(project)).values.cpu_percent, 400);

  const changed = await install(FIXTURE, project, ["--set", "cpu_percent=700"]);
  assert.equal(changed.code, 0, `${changed.out}\n${changed.err}`);
  const again = await install(FIXTURE, project);
  assert.equal(again.code, 0, `${again.out}\n${again.err}`);
  assert.match(again.out, /^ {2}cpu_percent +700 +recorded$/m);
  assert.match(manifestText(project), /^ {4}cgroup_cpu_percent: 700$/m);

  // A record written when the parameter was text holds the string "600".
  const rec = JSON.parse(recordText(project));
  rec.values.cpu_percent = "600";
  fs.writeFileSync(transit(project, INSTALL_RECORD), JSON.stringify(rec, null, 2));
  const fromText = await install(FIXTURE, project);
  assert.equal(fromText.code, 0, `${fromText.out}\n${fromText.err}`);
  assert.match(fromText.out, /^ {2}cpu_percent +600 +recorded$/m);
  assert.match(manifestText(project), /^ {4}cgroup_cpu_percent: 600$/m);
  assert.equal(JSON.parse(recordText(project)).values.cpu_percent, 600, "rewritten as a number");
});

test("a --set value that is not a whole number or lies outside min…max is refused, naming it, and nothing is written", async () => {
  const cases: [string, string][] = [
    ["900", "is above the largest value 800"],
    ["50", "is below the smallest value 100"],
    ["6.5", "is not a whole number"],
    ["abc", "is not a whole number"],
  ];
  for (const [v, why] of cases) {
    const project = freshDir("project");
    const r = await install(FIXTURE, project, ["--set", `cpu_percent=${v}`]);
    assert.equal(r.code, 1, `${r.out}\n${r.err}`);
    const line = `parameter cpu_percent: "${v}" from --set ${why}`;
    assert.equal(r.err, `nexus transit preset install: ${line}\nnothing was written\n`);
    assert.equal(fs.existsSync(transit(project)), false, "no .nexus/transit/ is made");
  }
});

test("a package whose integer default lies outside min…max is refused when it loads", async () => {
  const copy = freshDir("pkg");
  fs.cpSync(FIXTURE, copy, { recursive: true });
  const yaml = path.join(copy, "package.yaml");
  fs.writeFileSync(yaml, fs.readFileSync(yaml, "utf8").replace("default: 400", "default: 900"));
  const project = freshDir("project");
  const r = await install(copy, project, ["--set", "cpu_percent=600"]);
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  assert.match(r.err, /package\.yaml line 10: parameters\[0\]\.default: cpu_percent's default 900 is above max 800/);
  assert.equal(fs.existsSync(transit(project)), false);
});

test("target provision writes the integer into the board's manifest, and refuses an out-of-range --set without printing it", async () => {
  const library = path.join(TMP, "lib");
  fs.cpSync(FIXTURE, path.join(library, "integer-param"), { recursive: true });
  const daemon = fakeDaemon(6100);
  const io = {
    cwd: TMP,
    machineFile: MACHINE_FILE,
    presetLibrary: library,
    hostName: "host-i",
    presetInstall: { run: async () => ({ exit: 0, stdout: "", stderr: "" }) },
    target: { ...daemon.io },
  };
  const ok = await runTarget(["provision", "local", "--board", "int-1", "--preset", "integer-param", "--set", "cpu_percent=600"], io);
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.deepEqual(ok.doc.parameters, [
    { name: "cpu_percent", source: "set" },
    { name: "capsules", source: "default" },
    { name: "label", source: "default" },
  ]);
  const project = path.join(MACHINE_DIR, "boards", "int-1");
  assert.equal(ok.doc.project, project);
  assert.match(manifestText(project), /^ {4}cgroup_cpu_percent: 600$/m);
  assert.equal(parseYaml(manifestText(project)).capabilities.resources.cgroup_cpu_percent, 600);

  const bad = await runTarget(["provision", "local", "--board", "int-2", "--preset", "integer-param", "--set", "cpu_percent=900"], io);
  assert.equal(bad.code, 1, bad.out + bad.err);
  assert.equal(bad.doc.error.code, "preset");
  assert.match(bad.doc.error.message, /parameter cpu_percent: the value given with --set is not one it takes \(the value is not shown\)/);
  assert.ok(!bad.out.includes("900") && !bad.err.includes("900"), bad.out + bad.err);
  assert.equal(fs.existsSync(path.join(MACHINE_DIR, "boards", "int-2")), false, "no board folder");
  assert.equal(daemon.starts.length, 1, "no daemon for the refused board");
});
