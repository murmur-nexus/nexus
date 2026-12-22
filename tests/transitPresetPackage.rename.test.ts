// d565e242 (S10): runtime-rust-sdlc is renamed preset-runtime-rust-sdlc. A project whose
// .nexus/transit/ holds an install of the old name is refused by the new one, naming the record
// to remove and writing nothing; then the steps of the CHANGELOG's 0.27.0 Upgrading entry, run as
// written there, move it: the old files and both install records go, the install of the new name
// writes every file with no `.new` copy beside one, keeps the values the board had, and leaves the
// board's own state alone. The old install is planted from the new one: its records name the old
// package, its preset.yaml binds the removed single capsule form, and capsules/instructions/
// holds the shared instructions 0.26.0 had. Only the mur stub runs; nothing under presets/ is
// written.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { installMurStub } from "./support/murStub.js";

const PACKAGE = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc");
/** The version the package is at now: the move ends on it. */
const CURRENT = fs.readFileSync(path.join(PACKAGE, "VERSION"), "utf8").trim();
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rename-")));
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// A scratch home with no ~/.murmur/config.yaml, so the user's real config is never read.
const HOME = path.join(TMP, "home");
const rustup = path.join(TMP, "rustup");
const cargo = path.join(TMP, "cargo");
fs.mkdirSync(HOME);
fs.mkdirSync(path.join(rustup, "toolchains"), { recursive: true });
fs.mkdirSync(cargo);

const SETS: Readonly<Record<string, string>> = {
  transport: "set2-http",
  rustup_home: rustup,
  cargo_home: cargo,
  vendor_dir: path.join(TMP, "cache", "vendor"),
  verify_dir: path.join(TMP, "cache", "verify"),
  github_repo: "example/tally",
  trunk: "trunk",
  route_timeout_secs: "1800",
};

async function install(project: string, sets: Readonly<Record<string, string>>): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const args = Object.entries(sets).flatMap(([k, v]) => ["--set", `${k}=${v}`]);
  const code = await runTransitCli(["preset", "install", PACKAGE, "--project", project, "--yes", "--no-install", ...args], {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetInstall: { env: {}, home: HOME },
  });
  return { code, out, err };
}

function git(project: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: project, encoding: "utf8" });
}

/** Every file under `dir`, relative, sorted; `.git/` left out. */
function filesUnder(dir: string): string[] {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .filter((f) => !f.startsWith(".git/"))
    .sort();
}

interface Record_ {
  package: { name: string; version: string };
  values: Record<string, unknown>;
  files: Record<string, string>;
}

function readRecord(file: string): Record_ {
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record_;
}

/**
 * Turns the fresh install in `transit` into what runtime-rust-sdlc 0.26.0 left: both records
 * name the old package, the rosters and the per-folder instructions are not there,
 * capsules/instructions/ is, and preset.yaml binds Plan by roster: { manifest }.
 */
function plantOldInstall(transit: string): void {
  for (const name of [".preset-install.json", ".preset-install.local.json"]) {
    const file = path.join(transit, name);
    const record = readRecord(file);
    record.package = { name: "runtime-rust-sdlc", version: "0.26.0" };
    for (const rel of Object.keys(record.files)) {
      if (rel.startsWith("rosters/") || rel.endsWith("/instructions.md")) {
        fs.rmSync(path.join(transit, rel));
        delete record.files[rel];
      }
    }
    if (name === ".preset-install.json") {
      fs.mkdirSync(path.join(transit, "capsules", "instructions"));
      for (const role of ["planner", "builder"]) {
        const rel = `capsules/instructions/${role}.md`;
        fs.writeFileSync(path.join(transit, rel), `The ${role}'s instructions of 0.26.0.\n`);
        record.files[rel] = "sha256:planted";
      }
    }
    fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  }
  fs.rmSync(path.join(transit, "rosters"), { recursive: true });
  const presetFile = path.join(transit, "preset.yaml");
  const preset = fs.readFileSync(presetFile, "utf8");
  assert.ok(preset.includes("roster: { path: rosters/plan }"));
  fs.writeFileSync(presetFile, preset.replace("roster: { path: rosters/plan }", "roster: { manifest: capsules/set2-http/planner/murmur.yaml }"));
}

/** The 0.27.0 entry of the package's CHANGELOG. */
function upgradeSteps(): { print: string; remove: string } {
  const changelog = fs.readFileSync(path.join(PACKAGE, "CHANGELOG.md"), "utf8");
  const start = changelog.indexOf("## 0.27.0\n");
  assert.ok(start >= 0, "the CHANGELOG has a 0.27.0 entry");
  const entry = changelog.slice(start, changelog.indexOf("\n## ", start + 1));
  const upgrading = entry.slice(entry.indexOf("- **Upgrading:**"));
  assert.ok(upgrading.length > 0, "the 0.27.0 entry has an Upgrading step");
  const print = /^ {2}1\. .*?`(jq [^`]+)`/m.exec(upgrading)?.[1];
  assert.ok(print !== undefined, "step 1 prints the values with jq");
  const block = /```sh\n([\s\S]*?)\n\s*```/.exec(upgrading)?.[1];
  assert.ok(block !== undefined, "step 2 is a sh block");
  return { print, remove: block.split("\n").map((l) => l.trim()).join("\n") };
}

test("S10: a project that installed runtime-rust-sdlc is refused by the new name, then moves by the CHANGELOG's steps", async (t) => {
  if (spawnSync("sh", ["-c", "command -v jq"]).status !== 0) {
    t.skip("no jq on PATH: the CHANGELOG's steps use it");
    return;
  }
  const project = path.join(TMP, "tally");
  fs.mkdirSync(project);
  git(TMP, "init", "-q", "-b", "trunk", project);
  const transit = path.join(project, ".nexus", "transit");
  const first = await install(project, SETS);
  assert.equal(first.code, 0, `${first.out}\n${first.err}`);
  plantOldInstall(transit);
  // The board's own state, which the move must keep.
  fs.writeFileSync(path.join(transit, "learned-limits.json"), '{\n  "schema": 1,\n  "memory": {}\n}\n');
  git(project, "add", "-A");
  git(project, "commit", "-qm", "runtime-rust-sdlc 0.26.0");
  const oldValues = { ...readRecord(path.join(transit, ".preset-install.json")).values, ...readRecord(path.join(transit, ".preset-install.local.json")).values };
  const before = filesUnder(project);

  // The new name is refused over the old one, naming the record to remove, and nothing is written.
  const refused = await install(project, SETS);
  assert.equal(refused.code, 1, refused.out + refused.err);
  assert.ok(
    refused.err.includes(
      `runtime-rust-sdlc 0.26.0 is installed in ${transit}, and preset-runtime-rust-sdlc is another package; to install preset-runtime-rust-sdlc anyway, remove ${path.join(transit, ".preset-install.json")} first`,
    ),
    refused.err,
  );
  assert.match(refused.err, /nothing was written/);
  assert.deepEqual(filesUnder(project), before);
  assert.equal(git(project, "status", "--porcelain"), "");

  // Step 1 prints the values; step 2 removes the old files and both records.
  const steps = upgradeSteps();
  const printed = execFileSync("sh", ["-c", steps.print], { cwd: project, encoding: "utf8" });
  const values: Record<string, unknown> = {};
  for (const doc of printed.trim().split(/\n(?=\{)/)) Object.assign(values, JSON.parse(doc));
  assert.deepEqual(values, oldValues, "step 1 prints both records' values");
  execFileSync("bash", ["-euo", "pipefail", "-c", steps.remove], { cwd: project, encoding: "utf8" });
  assert.deepEqual(
    filesUnder(transit),
    ["learned-limits.json"],
    "every file of the old package and both records are gone; the board's state stays",
  );

  // Step 3 installs the new name with the values that were not the default.
  const sets: Record<string, string> = {};
  for (const name of Object.keys(SETS)) sets[name] = String(values[name]);
  const moved = await install(project, sets);
  assert.equal(moved.code, 0, `${moved.out}\n${moved.err}`);
  assert.match(moved.out, new RegExp(`preset-runtime-rust-sdlc ${CURRENT.replaceAll(".", "\\.")} into .* \\(first install\\)`));
  assert.deepEqual(filesUnder(project).filter((f) => f.endsWith(".new")), [], "no file is kept beside a fresh copy");
  const record = readRecord(path.join(transit, ".preset-install.json"));
  assert.deepEqual(record.package, { name: "preset-runtime-rust-sdlc", version: CURRENT });
  for (const [name, value] of Object.entries(oldValues)) {
    const now = { ...record.values, ...readRecord(path.join(transit, ".preset-install.local.json")).values }[name];
    assert.deepEqual(now, value, `${name} is kept`);
  }
  assert.equal(fs.existsSync(path.join(transit, "capsules", "instructions", "planner.md")), false);
  assert.equal(fs.readFileSync(path.join(transit, "learned-limits.json"), "utf8"), '{\n  "schema": 1,\n  "memory": {}\n}\n');
  const { preset } = await loadPreset(path.join(transit, "preset.yaml"));
  const plan = preset.stages.find((s) => s.name === "Plan")!;
  assert.ok(plan.work.kind === "single" && plan.work.executor.type === "roster");
  assert.equal(plan.work.executor.roster.dir, path.join(transit, "rosters", "plan"));
  assert.match(fs.readFileSync(path.join(transit, "rosters", "plan", "roster.yaml"), "utf8"), /source: \.\.\/\.\.\/capsules\/set2-http\/planner\n/);

  // Step 4: what there is to commit is the move, and a second install writes nothing.
  const status = git(project, "status", "--porcelain", "--untracked-files=all", ".nexus/transit")
    .split("\n")
    .filter((l) => l !== "");
  assert.ok(status.includes(" D .nexus/transit/capsules/instructions/planner.md"), status.join("\n"));
  assert.ok(status.includes(" M .nexus/transit/preset.yaml"), status.join("\n"));
  assert.ok(status.includes("?? .nexus/transit/rosters/plan/roster.yaml"), status.join("\n"));
  assert.ok(status.includes("?? .nexus/transit/capsules/set1-process/planner/instructions.md"), status.join("\n"));
  git(project, "add", "-A");
  git(project, "commit", "-qm", `preset-runtime-rust-sdlc ${CURRENT}`);
  const again = await install(project, {});
  assert.equal(again.code, 0, `${again.out}\n${again.err}`);
  assert.equal(git(project, "status", "--porcelain"), "", again.out);
});
