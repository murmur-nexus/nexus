// 607c272b S7: runtime-rust-sdlc ships in presets/transit/ as a package (0.26.0: the 0.9.6 the rounds proved, with the manifest sets and two stages renamed, effort and thinking per stage, both sets installed unless one is left out, the kit only on request, its folders in machine files, origin reached with a credential helper, a setup token accepted beside a Claude Code login, the mur and nexus it needs declared, the extra programs its tests run and the apt packages it compiles with named, contracts kept off the remote, changelogs left out of the touch lock, its capsules sized from the host when nobody sets a limit, medium effort with a better model where a stage needs more, a README that says a memory limit on auto is raised and learned, and a criterion that only CI can run held to its named check) with no
// installer of its own. Installed with every parameter given, it renders every value where
// the old installer's sed put it, leaves no placeholder, and loads. c1a4b55f: it names its
// GitHub credential `github`, and a board picks the variable with --credential.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { buildInfo } from "../src/buildInfo.js";
import { runTransitCli } from "../src/transit/cli.js";
import { loadPreset, readManifestConversation } from "../src/transit/preset/index.js";
import { compareVersions, INSTALL_RECORD, MACHINE_INSTALL_RECORD, presetNeeds, readPackage } from "../src/transit/presetPackage/index.js";
import { installMurStub } from "./support/murStub.js";

const PACKAGE = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rust-sdlc-test-")));
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => stub.restore());

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

interface Manifest {
  artifacts: { name: string; config?: Record<string, unknown> }[];
  capabilities: { shell?: { interpreter_runtime?: { binary: string; dirs: { path: string }[] }[] } };
}

const rustup = path.join(TMP, "rustup");
const cargo = path.join(TMP, "cargo");
const vendor = path.join(TMP, "cache", "vendor");
// A scratch home with no ~/.murmur/config.yaml, so the user's real config is never read.
const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME);
fs.mkdirSync(path.join(rustup, "toolchains"), { recursive: true });
fs.mkdirSync(cargo);

async function installRust(project: string, sets: Record<string, string>, extra: string[] = []): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const args = Object.entries(sets).flatMap(([k, v]) => ["--set", `${k}=${v}`]);
  const code = await runTransitCli(["preset", "install", PACKAGE, "--project", project, "--yes", "--no-install", ...args, ...extra], {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetInstall: { env: {}, home: HOME },
  });
  return { code, out, err };
}

const verify = path.join(TMP, "cache", "verify");
const SETS = {
  transport: "set2-http",
  rustup_home: rustup,
  cargo_home: cargo,
  vendor_dir: vendor,
  verify_dir: verify,
  trunk: "trunk",
  coverage: "false",
};

test("S7: preset-runtime-rust-sdlc installs with every parameter given, renders every value and loads", async () => {
  const project = path.join(TMP, "tally");
  fs.mkdirSync(project);
  execFileSync("git", ["init", "-q", "-b", "trunk", project]);
  const r = await installRust(project, { ...SETS, install_set1_process: "false" });
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.match(r.out, /preset-runtime-rust-sdlc 0\.34\.5 into .* \(first install\)/);
  assert.match(r.out, new RegExp(`created +${vendor.replaceAll("/", "\\/")}`));
  const transit = path.join(project, ".nexus", "transit");
  // ec4ba9a4: with install_set1_process=false only set2-http is placed; 1d394d04: no proving kit.
  assert.equal(fs.existsSync(path.join(transit, "capsules", "set1-process")), false);
  assert.equal(fs.existsSync(path.join(transit, "proving")), false);
  assert.match(r.out, /^ {2}not placed capsules\/set1-process\/ \(12 files\): placed only when install_set1_process is true$/m);
  assert.doesNotMatch(r.out, /not placed capsules\/set2-http/);

  // 3ff5c639: the machine files are the chosen set's four manifests that grant a folder and scripts/machine.conf; they and the
  // machine record hold this machine's folders. Every other file holds no path of this test's machine, and only preset.yaml keeps a
  // placeholder: {{ param.verify_dir }}, filled in on read.
  const MACHINE_FILES = [
    ...["builder", "planner", "reviewer", "verifier"].map((c) => `capsules/set2-http/${c}/murmur.yaml`),
    "scripts/machine.conf",
  ].sort();
  const record = JSON.parse(fs.readFileSync(path.join(transit, INSTALL_RECORD), "utf8"));
  assert.deepEqual(record.machineFiles, MACHINE_FILES);
  assert.deepEqual(record.machineParameters, ["cargo_home", "rustup_home", "vendor_dir", "verify_dir"]);
  assert.equal(Object.hasOwn(record, "source"), false);
  const local = JSON.parse(fs.readFileSync(path.join(transit, MACHINE_INSTALL_RECORD), "utf8"));
  assert.deepEqual(Object.keys(local.files).sort(), MACHINE_FILES);
  assert.deepEqual(local.values, { rustup_home: rustup, cargo_home: cargo, vendor_dir: vendor, verify_dir: verify });
  for (const file of walk(transit)) {
    const rel = path.relative(transit, file);
    const text = fs.readFileSync(file, "utf8");
    if (MACHINE_FILES.includes(rel) || rel === MACHINE_INSTALL_RECORD) {
      assert.doesNotMatch(text, /\{\{\s*(param|credential)\./, rel);
      continue;
    }
    assert.ok(!text.includes(TMP), `${rel} holds a path of this machine`);
    if (rel === "preset.yaml") assert.deepEqual([...text.matchAll(/\{\{\s*(?:param|credential)\.([^{}]*?)\s*\}\}/g)].map((m) => m[1]), ["verify_dir", "verify_dir"]);
    else assert.doesNotMatch(text, /\{\{\s*(param|credential)\./, rel);
  }

  // It loads: no issue; the only warnings are the deliverable travel warnings its own scripts and capsules make moot.
  const { preset, warnings } = await loadPreset(path.join(transit, "preset.yaml"));
  assert.deepEqual(
    warnings.filter((w) => w.field !== "produces"),
    [],
  );
  assert.equal(preset.workspaceProvider?.config.start_point, "trunk");
  // Observe works in its own tmpdir and gives the card's clone back.
  assert.deepEqual(preset.stages.filter((s) => s.releaseWorkspace).map((s) => s.name), ["Observe", "Done"]);
  // 12b822cd: only Verify's runs have their build output removed.
  assert.deepEqual(preset.stages.filter((s) => s.removeBuildOutput).map((s) => s.name), ["Verify"]);

  for (const c of ["planner", "builder", "reviewer"]) {
    const m = parseYaml(fs.readFileSync(path.join(transit, "capsules", "set2-http", c, "murmur.yaml"), "utf8")) as Manifest;
    const runtime = m.capabilities.shell!.interpreter_runtime!;
    for (const binary of ["cargo", "rustc"]) {
      const dirs = runtime.find((x) => x.binary === binary)!.dirs.map((d) => d.path);
      for (const want of [rustup, cargo, vendor]) assert.ok(dirs.includes(want), `${c} ${binary}: ${dirs.join(", ")}`);
    }
  }
  // board.conf, as the scripts source it: the folders come from machine.conf beside it.
  const conf = execFileSync(
    "bash",
    ["-c", `. "${path.join(transit, "scripts", "board.conf")}"; printf '%s|' "$RSDLC_GITHUB_CREDENTIAL" "$RSDLC_COVERAGE" "$RSDLC_RUSTUP_HOME" "$RSDLC_VERIFY_DIR" "$RSDLC_CHANGELOG_FILES"`],
    { encoding: "utf8" },
  );
  assert.equal(conf, `GITHUB_TOKEN|off|${rustup}|${verify}|CHANGELOG.md|`);
  assert.match(fs.readFileSync(path.join(transit, "scripts", "board.conf"), "utf8"), /^RSDLC_CHANGELOG_FILES="CHANGELOG\.md"$/m);
  assert.deepEqual(
    preset.boardFiles.map((b) => b.to).filter((to) => to.endsWith(".conf")),
    [".transit/board.conf", ".transit/machine.conf"],
  );
  // The Verify stage's workspace root is this machine's verify_dir, filled in on read.
  assert.equal(preset.stages.find((s) => s.name === "Verify")!.workspaceProvider?.config.root, `${verify}/work`);

  // Without machine.conf, board.conf names the install and fails.
  const lone = path.join(TMP, "lone-conf");
  fs.mkdirSync(lone);
  fs.copyFileSync(path.join(transit, "scripts", "board.conf"), path.join(lone, "board.conf"));
  let failed: { status: number | null; stderr: string } | null = null;
  try {
    execFileSync("bash", ["-c", `. "${path.join(lone, "board.conf")}" || exit 3; echo sourced`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    failed = err as { status: number | null; stderr: string };
  }
  assert.ok(failed !== null, "sourcing board.conf without machine.conf fails");
  assert.equal(failed.status, 3);
  assert.match(failed.stderr, /no .*machine\.conf on this machine: run nexus transit preset install preset-runtime-rust-sdlc/);
  assert.notEqual(fs.statSync(path.join(transit, "scripts", "board.sh")).mode & 0o111, 0, "the scripts stay executable");
});

test("every agent capsule of both manifest sets keeps its conversation, so a retry can continue it", () => {
  for (const set of ["set1-process", "set2-http"]) {
    for (const role of ["planner", "builder", "reviewer", "verifier"]) {
      const manifest = path.join(PACKAGE, "capsules", set, role, "murmur.yaml");
      assert.ok(fs.existsSync(manifest), manifest);
      assert.equal(readManifestConversation(manifest), "threaded", manifest);
    }
  }
});

test("14b746ae: README.md says what a first install needs, naming what preset needs lists", () => {
  const section = fs.readFileSync(path.join(PACKAGE, "README.md"), "utf8").match(/^## Before the first install\n([^]*?)^## Install and start$/m)![1];
  const doc = presetNeeds(readPackage(PACKAGE), new Map());
  assert.ok(doc.ok);
  assert.deepEqual(doc.document.firstInstall.map((f) => f.parameter), ["rustup_home"]);
  for (const { parameter } of doc.document.firstInstall) assert.ok(section.includes(`\`--set ${parameter}=<`), parameter);
});

test("S7: the package declares every parameter with a question, and carries no installer of its own", () => {
  const pkg = readPackage(PACKAGE);
  assert.equal(pkg.name, "preset-runtime-rust-sdlc");
  assert.equal(pkg.version, "0.34.5");
  assert.equal(fs.readFileSync(path.join(PACKAGE, "VERSION"), "utf8").trim(), "0.34.5");
  assert.match(fs.readFileSync(path.join(PACKAGE, "preset.yaml"), "utf8").split("\n")[0], /^# preset-runtime-rust-sdlc 0\.34\.5\./);
  assert.equal(fs.readFileSync(path.join(PACKAGE, "README.md"), "utf8").split("\n")[0], "# preset-runtime-rust-sdlc 0.34.5");
  assert.equal(fs.readFileSync(path.join(PACKAGE, "CHANGELOG.md"), "utf8").match(/^## (.*)$/m)![1], "0.34.5");
  const buildOutput = fs.readFileSync(path.join(PACKAGE, "README.md"), "utf8").match(/^## Build output\n([^]*?)^## /m)![1];
  for (const list of ["Removed:", "Kept, because a later run uses it:"]) assert.ok(buildOutput.includes(`\n${list}\n\n- `), list);
  for (const named of ["regress-<key>", "vendor_dir", "build cache", "target-<key>", "clone-observe-<hash>", "target-observe-<hash>", "bundles/<card>"]) assert.ok(buildOutput.includes(named), named);
  assert.equal(pkg.requires.mur, ">=0.18.0");
  assert.equal(pkg.requires.nexus, ">=0.17.0");
  assert.ok(pkg.requires.nexus !== null && compareVersions(buildInfo().version.replace(/-dev$/, ""), pkg.requires.nexus.slice(">=".length)) >= 0, `this nexus (${buildInfo().version}) installs the package it ships (${pkg.requires.nexus})`);
  assert.deepEqual(pkg.conditionalFiles, [
    { path: "capsules/set1-process/", when: { install_set1_process: true } },
    { path: "capsules/set2-http/", when: { install_set2_http: true } },
  ]);
  assert.deepEqual(pkg.credentials, [
    { name: "github", default: "GITHUB_TOKEN", description: "a token with Contents write on the origin repository, which the board reads and pushes to the trunk with (board.sh start checks a dry-run push)", when: null },
    { name: "anthropic", default: "ANTHROPIC_API_KEY", description: "an Anthropic API key, read by the set2-http capsules (murmur/driver-anthropic)", when: { transport: "set2-http" } },
  ]);
  const byName = new Map(pkg.parameters.map((p) => [p.name, p]));
  for (const p of pkg.parameters) assert.ok(p.question, p.name);
  // 7fe1c8be: every stage's CPU and memory limit is auto, its default the number used where the host gives none.
  for (const stage of ["plan", "build", "review", "verify"]) {
    assert.equal(byName.get(`${stage}_cpu_percent`)!.auto, "cpu", stage);
    assert.equal(byName.get(`${stage}_memory_bytes`)!.auto, "memory", stage);
    assert.equal(byName.get(`${stage}_memory_bytes`)!.default, 2147483648, stage);
  }
  assert.deepEqual(pkg.parameters.filter((p) => p.auto !== null).map((p) => p.name).length, 8);
  assert.equal(byName.get("route_timeout_secs")!.default, 3600);
  for (const name of ["transport", "rustup_home", "cargo_home", "vendor_dir", "verify_dir", "trunk", "coverage"]) {
    assert.ok(byName.get(name), name);
  }
  assert.equal(byName.get("rustup_home")!.exists, "directory");
  assert.deepEqual(byName.get("rustup_home")!.contains, ["toolchains"]);
  assert.deepEqual(byName.get("rustup_home")!.defaultFrom, { kind: "env", name: "RUSTUP_HOME" });
  assert.equal(byName.get("cargo_home")!.exists, "directory");
  assert.equal(byName.get("cargo_home")!.create, true);
  assert.equal(byName.get("vendor_dir")!.create, true);
  assert.deepEqual([byName.get("queue_depth")!.type, byName.get("queue_depth")!.default], ["integer", 4]);
  assert.deepEqual([byName.get("land_timeout_secs")!.type, byName.get("land_timeout_secs")!.default], ["integer", 3600]);
  for (const gone of ["github_repo", "allow_merge", "release_note", "full_suite", "ship_cpu_percent", "ship_memory_bytes", "ship_model", "ship_effort", "proving"]) {
    assert.equal(byName.get(gone), undefined, gone);
  }
  // ec4ba9a4: installed sets and the active set are separate choices.
  for (const name of ["install_set1_process", "install_set2_http"]) {
    assert.equal(byName.get(name)!.type, "boolean", name);
    assert.equal(byName.get(name)!.default, true, name);
  }
  assert.deepEqual(
    pkg.parameters.slice(0, 3).map((p) => p.name),
    ["transport", "install_set1_process", "install_set2_http"],
  );
  assert.match(byName.get("transport")!.question, /installed manifest set/);
  // d565e242: the transport is a select of the two sets; each roster's source: names it.
  assert.deepEqual([byName.get("transport")!.type, byName.get("transport")!.options, byName.get("transport")!.default], ["select", ["set1-process", "set2-http"], "set1-process"]);
  assert.deepEqual([byName.get("extra_programs")!.type, byName.get("extra_programs")!.default], ["list", ""]);
  const apt = byName.get("apt_packages")!;
  assert.deepEqual([apt.type, apt.systemPackages, apt.default, apt.pattern, apt.defaultFrom], ["list", "apt", "", null, null]);
  assert.equal(byName.get("extra_programs")!.systemPackages, null);
  assert.match(pkg.afterInstall[0], /^the project needs AGENTS\.md and a committed Cargo\.lock \(README\.md, "What you need"\); /);
  assert.equal(byName.get("trunk")!.default, "main");
  assert.deepEqual(byName.get("trunk")!.defaultFrom, { kind: "git", what: "origin-head-branch" });
  const logs = byName.get("changelog_files")!;
  assert.deepEqual([logs.type, logs.default, logs.pattern], ["text", "CHANGELOG.md", "^[A-Za-z0-9._/-]+( [A-Za-z0-9._/-]+)*$"]);
  assert.ok(!pkg.afterInstall.some((l) => /\bgh\b/.test(l)));
  assert.ok(!pkg.afterInstall.some((l) => l.includes("mur config set")), "the install prints the credential's command only when it is not set");

  const files = walk(PACKAGE).map((f) => path.relative(PACKAGE, f));
  for (const gone of ["install.sh", "configure-host.sh", "scripts/install.sh", "scripts/configure-host.sh"]) assert.ok(!files.includes(gone), gone);
  assert.ok(!files.some((f) => f.startsWith("test/") || f.startsWith("cards/")), "round evidence and seed cards stay out");
  const board = fs.readFileSync(path.join(PACKAGE, "scripts", "board.sh"), "utf8");
  assert.doesNotMatch(board, /cmd_install|cmd_configure/);
});

test("1d394d04: the proving kit is not in the package: --set proving=true is refused and nothing is written; a default install places both sets", async () => {
  const project = path.join(TMP, "with-kit");
  fs.mkdirSync(project);
  execFileSync("git", ["init", "-q", "-b", "trunk", project]);
  const refused = await installRust(project, { ...SETS, proving: "true" });
  assert.equal(refused.code, 1, `${refused.out}\n${refused.err}`);
  assert.match(refused.err, /^nexus transit preset install: parameter proving: the package declares no parameter proving; it declares transport, /m);
  assert.match(refused.err, /nothing was written/);
  assert.equal(fs.existsSync(path.join(project, ".nexus")), false);
  const r = await installRust(project, SETS);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const transit = path.join(project, ".nexus", "transit");
  // ec4ba9a4: both manifest sets are placed by default.
  assert.doesNotMatch(r.out, /not placed capsules\//);
  // Each role folder holds murmur.yaml, murmur.lock and instructions.md.
  for (const set of ["set1-process", "set2-http"]) assert.equal(walk(path.join(transit, "capsules", set)).length, 12, set);
});

test("a board that recorded proving=true and holds the kit upgrades: the value is forgotten and the files are left", async () => {
  const project = path.join(TMP, "had-kit");
  fs.mkdirSync(project);
  execFileSync("git", ["init", "-q", "-b", "trunk", project]);
  const first = await installRust(project, SETS);
  assert.equal(first.code, 0, `${first.out}\n${first.err}`);
  const transit = path.join(project, ".nexus", "transit");
  const card = path.join(transit, "proving", "cards", "x.toml");
  const text = 'title = "x"\n';
  fs.mkdirSync(path.dirname(card), { recursive: true });
  fs.writeFileSync(card, text);
  const recordFile = path.join(transit, INSTALL_RECORD);
  const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  record.values.proving = true;
  record.files["proving/cards/x.toml"] = `sha256:${createHash("sha256").update(text).digest("hex")}`;
  fs.writeFileSync(recordFile, JSON.stringify(record, null, 2) + "\n");

  const r = await installRust(project, SETS);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.match(r.out, /^ {2}forgotten proving \(this version no longer declares it\)$/m);
  assert.match(r.out, /^ {2}left +proving\/cards\/x\.toml \(no longer in the package; still on disk, no longer recorded\)$/m);
  assert.equal(fs.readFileSync(card, "utf8"), text);
  const after = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  assert.equal(Object.hasOwn(after.values, "proving"), false);
  assert.equal(Object.hasOwn(after.files, "proving/cards/x.toml"), false);
});

const lib = path.join(PACKAGE, "scripts", "lib.sh");

test("a guard test command that runs no test is reported, and nothing else in a contract reaches a shell", () => {
  const dir = path.join(TMP, "guards");
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  // Stands in for cargo: binary_id(x::module) exits 94, a filter naming nothing lists nothing.
  fs.writeFileSync(
    path.join(bin, "cargo"),
    `#!/bin/sh
case "$*" in *x::module*) exit 94 ;; *nothing*) s=mismatch ;; *) s=matches ;; esac
echo '{"rust-suites":{"a":{"testcases":{"t":{"filter-match":{"status":"'$s'"}}}}}}'
`,
    { mode: 0o755 },
  );
  const row = (id: string, how: string) => `| ${id} | keep | c | test (guard): ${how} | exit 0 |`;
  const contract = path.join(dir, "contract.md");
  fs.writeFileSync(
    contract,
    [
      row("C1", "`cargo nextest run -p x -E 'binary_id(x::module)'` and `cargo nextest run -p x -E 'binary_id(x::real)'`"),
      row("C2", "`cargo nextest run -p x -E 'test(nothing)'`"),
      row("C3", "`cargo nextest run --config evil=1 $(touch pwned)`"),
    ].join("\n"),
  );
  const out = execFileSync("bash", ["-c", `. "${lib}"; rs_guard_tests "${contract}"`], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.deepEqual(out.trim().split("\n"), [
    "none cargo nextest run -p x -E 'binary_id(x::module)'",
    "none cargo nextest run -p x -E 'test(nothing)'",
    "unknown cargo nextest run --config evil=1 $(touch pwned)",
  ]);
  assert.equal(fs.existsSync(path.join(dir, "pwned")), false);
});

test("S7: a missing toolchain folder is refused before writing, naming the parameter", async () => {
  const project = path.join(TMP, "no-toolchain");
  fs.mkdirSync(project);
  const r = await installRust(project, { ...SETS, rustup_home: cargo });
  assert.equal(r.code, 1);
  assert.match(r.err, /parameter rustup_home: .* from --set does not contain toolchains/);
  assert.match(r.err, /nothing was written/);
  assert.equal(fs.existsSync(path.join(project, ".nexus")), false);
});

test("d565e242 S7: --set transport=set3 is refused with the select's options, and nothing is written", async () => {
  const project = path.join(TMP, "set3");
  fs.mkdirSync(project);
  execFileSync("git", ["init", "-q", "-b", "trunk", project]);
  const r = await installRust(project, { ...SETS, transport: "set3" });
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  assert.match(r.err, /parameter transport: .*is not one of the options: set1-process, set2-http/);
  assert.match(r.err, /nothing was written/);
  assert.equal(fs.existsSync(path.join(project, ".nexus")), false);
});

test("c1a4b55f: the board reads GITHUB_TOKEN by default, and a second board reads the variable --credential names", async () => {
  const credential = (project: string) =>
    execFileSync("bash", ["-c", `. "${path.join(project, ".nexus", "transit", "scripts", "board.conf")}"; printf '%s' "$RSDLC_GITHUB_CREDENTIAL"`], { encoding: "utf8" });
  const first = path.join(TMP, "first");
  const second = path.join(TMP, "second");
  for (const p of [first, second]) {
    fs.mkdirSync(p);
    execFileSync("git", ["init", "-q", "-b", "trunk", p]);
  }
  const a = await installRust(first, SETS);
  assert.equal(a.code, 0, `${a.out}\n${a.err}`);
  assert.equal(credential(first), "GITHUB_TOKEN");
  assert.match(a.out, /^ {2}github +GITHUB_TOKEN +default +not set$/m);
  assert.ok(
    a.out.includes("  - mur config set -g credentials.GITHUB_TOKEN <a token with Contents write on the origin repository, which the board reads and pushes to the trunk with (board.sh start checks a dry-run push)>   # credential github is not set"),
    a.out,
  );
  const b = await installRust(second, SETS, ["--credential", "github=GITHUB_TOKEN_FORGE"]);
  assert.equal(b.code, 0, `${b.out}\n${b.err}`);
  assert.equal(credential(second), "GITHUB_TOKEN_FORGE");
  assert.match(b.out, /^ {2}github +GITHUB_TOKEN_FORGE +--credential +not set$/m);
  for (const [project, out] of [
    [first, a.out],
    [second, b.out],
  ] as const) {
    const { warnings } = await loadPreset(path.join(project, ".nexus", "transit", "preset.yaml"));
    assert.deepEqual(
      warnings.filter((w) => w.field !== "produces"),
      [],
    );
    assert.doesNotMatch(out, /cannot file deliverable kind/);
  }
});

test("7eeef3bb S9: signoff on renders into board.conf", async () => {
  const project = path.join(TMP, "signoff");
  fs.mkdirSync(project);
  execFileSync("git", ["init", "-q", "-b", "trunk", project]);
  const r = await installRust(project, { ...SETS, signoff: "true" });
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const conf = path.join(project, ".nexus", "transit", "scripts", "board.conf");
  assert.equal(execFileSync("bash", ["-c", `. "${conf}"; printf '%s' "$RSDLC_SIGNOFF"`], { encoding: "utf8" }), "on");
});

test("e05f7857: no file of the package, and no file of src/transit/presetPackage/, installs a package or runs as root", () => {
  const forbidden = /apt-get|apt install|dpkg (-i|--install)|\bsudo\b/;
  const src = path.resolve(import.meta.dirname, "..", "src", "transit", "presetPackage");
  for (const file of [...walk(PACKAGE), ...walk(src)]) {
    const text = fs.readFileSync(file, "utf8");
    assert.equal(forbidden.exec(text)?.[0], undefined, file);
  }
});
