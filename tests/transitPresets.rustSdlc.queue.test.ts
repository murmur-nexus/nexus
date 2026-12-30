// preset-runtime-rust-sdlc 0.33.0 lands each card on the trunk through a merge queue and opens no pull request: the installed
// preset's stages, its two settings for the queue, the packed archive and its summary, and nothing left of the way through a
// pull request.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import { loadPreset } from "../src/transit/preset/index.js";
import { readPackage } from "../src/transit/presetPackage/index.js";
import { readZip } from "../src/transit/presetPackage/zip.js";
import { installMurStub } from "./support/murStub.js";
import { git, INSTALLED, PACKAGE, TMP, world } from "./support/rustSdlcBoard.js";

async function cli(argv: string[]): Promise<{ code: number; out: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (out += c));
  const code = await runTransitCli(argv, { cwd: TMP, stdout, stderr, interactive: false, hostName: "test-host", presetInstall: { env: {}, home: path.join(TMP, "home") } });
  return { code, out };
}

const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const transit = (): string => path.join(INSTALLED, ".nexus", "transit");

test("the installed preset loads: Ship is a merge queue on the trunk, between Verify and Observe", async () => {
  world("queue-loads");   // the board is installed by now
  const { preset, warnings } = await loadPreset(path.join(transit(), "preset.yaml"));
  assert.deepEqual(warnings.filter((w) => w.field !== "produces"), []);
  const doc = parseYaml(fs.readFileSync(path.join(transit(), "preset.yaml"), "utf8")) as {
    workspace_provider: { config: Record<string, unknown> };
    parent_reset: unknown;
    board_files: { from: string }[];
    stages: Record<string, unknown>[];
  };
  const stage = (name: string) => doc.stages.find((s) => s.name === name)!;
  assert.deepEqual(preset.stages.map((s) => s.name), ["Intake", "Plan", "Route", "Sync", "Build", "Review", "Host", "Guard", "Verify", "Ship", "Observe", "Done"]);
  const ship = stage("Ship");
  assert.deepEqual(ship.executor, {
    type: "merge_queue",
    purpose: "Tests each card on the trunk and the cards ahead of it, then pushes it to the trunk",
    target: "main",
    precheck: 'bash "$workspace/.transit/land-precheck.sh"',
    check: 'bash "$workspace/.transit/land-check.sh"',
    timeout_secs: 3600,
    stack_dependencies: true,
  });
  assert.deepEqual([ship.concurrency, ship.requires, ship.on_outcome], [4, ["verification"], { rejected: { return_to: "Build", max_rounds: 4 } }]);
  assert.equal(doc.workspace_provider.config.push, "stage");
  assert.deepEqual(doc.parent_reset, { max_resets: 5 });
  assert.equal(stage("Build").merge_dependencies, true);
  // Only the queue waits for a dependency to land: every earlier stage builds on its pushed branch.
  assert.deepEqual(doc.stages.filter((s) => s.deps_must_reach_terminal !== undefined), []);
  assert.deepEqual(stage("Observe").requires, ["verification"]);
  const files = doc.board_files.map((f) => f.from);
  for (const f of ["scripts/land-precheck.sh", "scripts/land-check.sh"]) assert.ok(files.includes(f), f);
  assert.equal(fs.existsSync(path.join(transit(), "capsules", "github")), false);
});

test("queue_depth and land_timeout_secs are settings with limits, and the settings of the pull request are gone", async () => {
  const byName = new Map(readPackage(PACKAGE).parameters.map((p) => [p.name, p]));
  const limits = (name: string) => {
    const p = byName.get(name)!;
    return [p.type, p.min, p.max, p.default];
  };
  assert.deepEqual(limits("queue_depth"), ["integer", 1, 32, 4]);
  assert.deepEqual(limits("land_timeout_secs"), ["integer", 300, 14400, 3600]);
  for (const gone of ["github_repo", "allow_merge", "release_note", "full_suite", "ship_cpu_percent", "ship_memory_bytes", "ship_model", "ship_effort"]) assert.equal(byName.has(gone), false, gone);
  assert.equal(readPackage(PACKAGE).requires.nexus, ">=0.17.0");

  const stub = installMurStub({ murVersion: "99.0.0" });
  after(() => stub.restore());
  const rustup = path.join(TMP, "rustup");
  const sets = [`rustup_home=${rustup}`, `cargo_home=${path.join(TMP, "cargo")}`, `vendor_dir=${path.join(TMP, "cache", "vendor")}`, `verify_dir=${path.join(TMP, "cache", "verify")}`];
  const install = async (name: string, ...more: string[]) => {
    const project = path.join(TMP, name);
    fs.mkdirSync(project);
    git(project, ["init", "-q", "-b", "main"]);
    const r = await cli(["preset", "install", PACKAGE, "--project", project, "--yes", "--no-install", ...[...sets, ...more].flatMap((s) => ["--set", s])]);
    return { ...r, project };
  };
  for (const set of ["queue_depth=0", "queue_depth=33", "land_timeout_secs=299", "land_timeout_secs=14401", "github_repo=example/tally"]) {
    const r = await install(`refused-${set.replace(/\W/g, "-")}`, set);
    assert.notEqual(r.code, 0, set);
    assert.ok(r.out.includes(set.split("=")[0]), r.out);
    assert.equal(fs.existsSync(path.join(r.project, ".nexus")), false, set);
  }
  const r = await install("depth", "queue_depth=2", "land_timeout_secs=600");
  assert.equal(r.code, 0, r.out);
  const doc = parseYaml(fs.readFileSync(path.join(r.project, ".nexus", "transit", "preset.yaml"), "utf8")) as { stages: { name: string; concurrency?: number; executor?: { timeout_secs?: number } }[] };
  const ship = doc.stages.find((s) => s.name === "Ship")!;
  assert.deepEqual([ship.concurrency, ship.executor!.timeout_secs], [2, 600]);
});

test("the package packs, and its summary lists one merge queue, at Ship", async () => {
  const out = path.join(TMP, "packed");
  fs.mkdirSync(out);
  const r = await cli(["preset", "pack", PACKAGE, "--out", out]);
  assert.equal(r.code, 0, r.out);
  const zip = readZip(fs.readFileSync(path.join(out, fs.readdirSync(out)[0])));
  assert.ok(zip.ok);
  const summary = JSON.parse(zip.entries.find((e) => e.name === "murmur-summary.json")!.bytes.toString("utf8")) as {
    merge_queues: { stage: string; target: string }[];
    credentials: { name: string; description: string }[];
    scripts: { stage: string }[];
  };
  assert.deepEqual(summary.merge_queues.map((q) => [q.stage, q.target]), [["Ship", "{{ param.trunk }}"]]);
  assert.equal(summary.scripts.some((s) => s.stage === "Ship"), false);
  assert.equal(
    summary.credentials.find((c) => c.name === "github")!.description,
    "a token with Contents write on the origin repository, which the board reads and pushes to the trunk with (board.sh start checks a dry-run push)",
  );
});

test("the two manifest sets hold the same instructions", () => {
  const roles = fs.readdirSync(path.join(PACKAGE, "capsules", "set1-process")).sort();
  assert.deepEqual(roles, ["builder", "planner", "reviewer", "verifier"]);
  assert.deepEqual(fs.readdirSync(path.join(PACKAGE, "capsules", "set2-http")).sort(), roles);
  for (const role of roles) {
    const read = (set: string) => fs.readFileSync(path.join(PACKAGE, "capsules", set, role, "instructions.md"), "utf8");
    assert.equal(read("set2-http"), read("set1-process"), role);
  }
});

test("nothing of the way through a pull request is left outside CHANGELOG.md, and no script writes the global git config", () => {
  const gone = /ship\.sh|github\.sh|tool-github|shipper|ship-rescue|Ship\.rescue|Ship\.script|allow_merge|github_repo|full_suite|release_note|rs_gh_|rs_pr_|rs_ci_|ci-failure/;
  for (const file of walk(PACKAGE)) {
    const rel = path.relative(PACKAGE, file);
    if (rel === "CHANGELOG.md") continue;
    assert.equal(gone.exec(rel)?.[0], undefined, rel);
    const text = fs.readFileSync(file, "utf8");
    assert.equal(gone.exec(text)?.[0], undefined, rel);
    assert.doesNotMatch(text, /git config --global|api\.github\.com/, rel);
  }
});
