// 89d9c5e8: a preset reinstall never silently keeps a path that does not work here. The
// record states the home `~` was expanded against; a recorded path under another install's
// home is refused (named, with the --set that replaces it) whether or not that home still
// exists, and nothing is written. The same home makes a cleared `create: true` folder
// again; a `create: true` folder that cannot be made is refused before anything is written.
// Two machines are simulated by switching process.env.HOME, which `~` expands against.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import {
  cannotMake,
  INSTALL_RECORD,
  MACHINE_INSTALL_RECORD,
  readInstallRecord,
  readMachineInstallRecord,
  recordedUnderOtherHome,
  sameFolder,
  type InstallRecord,
} from "../src/transit/presetPackage/index.js";
import { installMurStub } from "./support/murStub.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-other-home-test-")));
const SAVED = { HOME: process.env.HOME, RUSTUP_HOME: process.env.RUSTUP_HOME, CARGO_HOME: process.env.CARGO_HOME };
// default_from env:RUSTUP_HOME / env:CARGO_HOME must not reach the developer's own folders.
delete process.env.RUSTUP_HOME;
delete process.env.CARGO_HOME;
process.env.HOME = path.join(TMP, "start-home");
fs.mkdirSync(process.env.HOME);
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  for (const [k, v] of Object.entries(SAVED)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const RUST_PACKAGE = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc");
let counter = 0;

function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A home with `.rustup/toolchains` and `.cargo`, and no `.cache`. */
function makeHome(root: string, name: string): string {
  const home = path.join(root, name);
  fs.mkdirSync(path.join(home, ".rustup", "toolchains"), { recursive: true });
  fs.mkdirSync(path.join(home, ".cargo"));
  return home;
}

const DEMO_PACKAGE = `format: 1
name: paths-demo
version: "0.1.0"
preset: preset.yaml
parameters:
  - { name: rustup_home, type: path, question: "rustup?", default: ~/.rustup, exists: directory, contains: [toolchains] }
  - { name: cargo_home, type: path, question: "cargo?", default: ~/.cargo, exists: directory }
  - { name: vendor_dir, type: path, question: "vendor?", default: ~/.cache/demo/vendor, create: true }
  - { name: verify_dir, type: path, question: "verify?", default: ~/.cache/demo/verify, create: true }
`;

const DEMO_PRESET = `version: 2
name: "Paths demo"
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Done
    executor: null
    advance_on: manual
`;

/** Fixture F: the paths-demo package, homes h1 and h2, and an empty project, under a fresh root. */
function fixtureF(): { root: string; pkg: string; project: string; h1: string; h2: string } {
  const root = freshDir("f");
  const pkg = path.join(root, "pkg");
  fs.mkdirSync(pkg);
  fs.writeFileSync(path.join(pkg, "package.yaml"), DEMO_PACKAGE);
  fs.writeFileSync(path.join(pkg, "preset.yaml"), DEMO_PRESET);
  fs.writeFileSync(path.join(pkg, "paths.md"), "rustup {{ param.rustup_home }}\ncargo {{ param.cargo_home }}\nvendor {{ param.vendor_dir }}\nverify {{ param.verify_dir }}\n");
  const project = path.join(root, "proj");
  fs.mkdirSync(project);
  return { root, pkg, project, h1: makeHome(root, "h1"), h2: makeHome(root, "h2") };
}

interface Ran {
  code: number;
  out: string;
  err: string;
}

/** `nexus transit preset install <pkg> --project <project> --yes --no-install …` with `~` and the credential home both `home`. */
async function install(pkg: string, project: string, home: string, extra: string[] = []): Promise<Ran> {
  process.env.HOME = home;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["preset", "install", pkg, "--project", project, "--yes", "--no-install", ...extra], {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetInstall: { env: {}, home, run: async () => ({ exit: 0, stdout: "", stderr: "" }) },
  });
  return { code, out, err };
}

function sets(values: Record<string, string>): string[] {
  return Object.entries(values).flatMap(([k, v]) => ["--set", `${k}=${v}`]);
}

function transit(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

/** The tracked record, with the home and the path values this machine's record holds (3ff5c639 moved them there). */
function record(project: string): InstallRecord {
  const tracked = JSON.parse(fs.readFileSync(transit(project, INSTALL_RECORD), "utf8")) as InstallRecord;
  const local = JSON.parse(fs.readFileSync(transit(project, MACHINE_INSTALL_RECORD), "utf8")) as { home: string | null; values: InstallRecord["values"] };
  assert.equal(Object.hasOwn(tracked, "home"), false, "the tracked record holds no home");
  return { ...tracked, home: local.home, values: { ...tracked.values, ...local.values } };
}

/** Every file under `<project>/.nexus` with its sha256, sorted. */
function snapshot(project: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(`${createHash("sha256").update(fs.readFileSync(p)).digest("hex")}  ${path.relative(project, p)}`);
    }
  };
  walk(path.join(project, ".nexus"));
  return out.sort();
}

function parameterLines(err: string): string[] {
  return err.split("\n").filter((l) => l.startsWith("nexus transit preset install: parameter "));
}

/** The home-rule line for `name`, recorded `value`, recorded home `h1`, this home `h2`. */
function homeLine(name: string, value: string, h1: string, h2: string, def: string | null): string {
  const tail = def === null ? "" : ` (the package's default: ${def})`;
  return (
    `nexus transit preset install: parameter ${name}: ${JSON.stringify(value)} from the recorded value is under ${h1}, ` +
    `the home folder of the install that recorded it, not this install's home folder ${h2}; give another with --set ${name}=<value>${tail}`
  );
}

function demoHomeLines(h1: string, h2: string): string[] {
  return [
    homeLine("rustup_home", path.join(h1, ".rustup"), h1, h2, "~/.rustup"),
    homeLine("cargo_home", path.join(h1, ".cargo"), h1, h2, "~/.cargo"),
    homeLine("vendor_dir", path.join(h1, ".cache/demo/vendor"), h1, h2, "~/.cache/demo/vendor"),
    homeLine("verify_dir", path.join(h1, ".cache/demo/verify"), h1, h2, "~/.cache/demo/verify"),
  ];
}

/** Asserts a refusal at step 2: exit 1, exactly `lines` as the parameter lines, `nothing was written`, the board unchanged. */
function assertRefused(r: Ran, lines: readonly string[], project: string, before: readonly string[]): void {
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  assert.deepEqual(parameterLines(r.err), lines);
  assert.match(r.err, /\nnothing was written\n?$/);
  assert.deepEqual(snapshot(project), before, "the board is byte-identical");
}

test("acceptance 1: a reinstall under another home names each recorded path in the first home and writes nothing (first home present)", async () => {
  const f = fixtureF();
  const first = await install(f.pkg, f.project, f.h1);
  assert.equal(first.code, 0, `${first.out}\n${first.err}`);
  assert.equal(record(f.project).home, f.h1);
  const before = snapshot(f.project);

  const r = await install(f.pkg, f.project, f.h2);
  assertRefused(r, demoHomeLines(f.h1, f.h2), f.project, before);
  assert.equal(fs.existsSync(path.join(f.h2, ".cache")), false, "no create: true folder is made");
});

test("acceptance 1: the same four lines when the first home is gone, never `is not an existing directory`", async () => {
  const f = fixtureF();
  assert.equal((await install(f.pkg, f.project, f.h1)).code, 0);
  const before = snapshot(f.project);
  fs.renameSync(f.h1, path.join(f.root, "h1-moved"));

  const r = await install(f.pkg, f.project, f.h2);
  assertRefused(r, demoHomeLines(f.h1, f.h2), f.project, before);
  assert.doesNotMatch(r.err, /is not an existing directory/);
  assert.equal(fs.existsSync(path.join(f.h2, ".cache")), false);
});

test("a reinstall under another home with two of four set names only the other two", async () => {
  const f = fixtureF();
  assert.equal((await install(f.pkg, f.project, f.h1)).code, 0);
  const before = snapshot(f.project);

  const r = await install(f.pkg, f.project, f.h2, sets({ rustup_home: "~/.rustup", cargo_home: "~/.cargo" }));
  assertRefused(r, demoHomeLines(f.h1, f.h2).slice(2), f.project, before);
  assert.equal(fs.existsSync(path.join(f.h2, ".cache")), false);
});

test("acceptance 2: a reinstall under another home with every path given succeeds and records the new home", async () => {
  const f = fixtureF();
  assert.equal((await install(f.pkg, f.project, f.h1)).code, 0);

  const r = await install(
    f.pkg,
    f.project,
    f.h2,
    sets({ rustup_home: "~/.rustup", cargo_home: "~/.cargo", vendor_dir: "~/.cache/demo/vendor", verify_dir: "~/.cache/demo/verify" }),
  );
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.deepEqual(parameterLines(r.err), []);
  for (const name of ["rustup_home", "cargo_home", "vendor_dir", "verify_dir"]) {
    assert.match(r.out, new RegExp(`\\n  ${name} +${path.join(f.h2, "")}\\S* +--set · this machine\\n`), `${name} from --set under h2`);
  }
  assert.match(r.out, new RegExp(`  created   ${path.join(f.h2, ".cache/demo/vendor")}\\n`));
  assert.match(r.out, new RegExp(`  created   ${path.join(f.h2, ".cache/demo/verify")}\\n`));
  const paths = fs.readFileSync(transit(f.project, "paths.md"), "utf8");
  assert.doesNotMatch(paths, new RegExp(f.h1));
  assert.equal(paths, `rustup ${f.h2}/.rustup\ncargo ${f.h2}/.cargo\nvendor ${f.h2}/.cache/demo/vendor\nverify ${f.h2}/.cache/demo/verify\n`);
  const rec = record(f.project);
  assert.equal(rec.home, f.h2);
  for (const v of Object.values(readMachineInstallRecord(transit(f.project))!.values)) assert.ok(String(v).startsWith(`${f.h2}/`), String(v));
});

test("acceptance 1 and 2 with the shipped preset-runtime-rust-sdlc package", async () => {
  const root = freshDir("rust");
  const H1 = makeHome(root, "H1");
  const H2 = makeHome(root, "H2");
  const project = path.join(root, "tally");
  fs.mkdirSync(project);
  const first = await install(RUST_PACKAGE, project, H1, sets({ github_repo: "example/tally" }));
  assert.equal(first.code, 0, `${first.out}\n${first.err}`);
  assert.equal(record(project).home, H1);
  const before = snapshot(project);

  const refused = await install(RUST_PACKAGE, project, H2);
  assertRefused(
    refused,
    [
      homeLine("rustup_home", path.join(H1, ".rustup"), H1, H2, "~/.rustup"),
      homeLine("cargo_home", path.join(H1, ".cargo"), H1, H2, "~/.cargo"),
      homeLine("vendor_dir", path.join(H1, ".cache/rsdlc/vendor"), H1, H2, "~/.cache/rsdlc/vendor"),
      homeLine("verify_dir", path.join(H1, ".cache/rsdlc/verify"), H1, H2, "~/.cache/rsdlc/verify"),
    ],
    project,
    before,
  );
  assert.equal(fs.existsSync(path.join(H2, ".cache")), false);

  const r = await install(
    RUST_PACKAGE,
    project,
    H2,
    sets({ rustup_home: "~/.rustup", cargo_home: "~/.cargo", vendor_dir: "~/.cache/rsdlc/vendor", verify_dir: "~/.cache/rsdlc/verify" }),
  );
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const rec = record(project);
  assert.equal(rec.home, H2);
  for (const name of ["rustup_home", "cargo_home", "vendor_dir", "verify_dir"]) assert.ok(String(rec.values[name]).startsWith(`${H2}/`), `${name}: ${rec.values[name]}`);
  assert.equal(rec.values.github_repo, "example/tally", "a recorded value that is not a path is kept");
});

test("acceptance 3: a first install makes the create: true folders and records its home; the same home makes a cleared cache again", async () => {
  const f = fixtureF();
  const h3 = makeHome(f.root, "h3");
  const project = path.join(f.root, "proj3");
  fs.mkdirSync(project);
  const r = await install(f.pkg, project, h3);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.match(r.out, new RegExp(`  created   ${path.join(h3, ".cache/demo/vendor")}\\n`));
  assert.match(r.out, new RegExp(`  created   ${path.join(h3, ".cache/demo/verify")}\\n`));
  assert.equal(record(project).home, h3);

  // A cleared cache on the same home.
  fs.rmSync(path.join(h3, ".cache"), { recursive: true });
  const again = await install(f.pkg, project, h3);
  assert.equal(again.code, 0, `${again.out}\n${again.err}`);
  assert.deepEqual(parameterLines(again.err), []);
  for (const name of ["rustup_home", "cargo_home", "vendor_dir", "verify_dir"]) assert.match(again.out, new RegExp(`\\n  ${name} +\\S+ +recorded · this machine\\n`));
  assert.match(again.out, new RegExp(`  created   ${path.join(h3, ".cache/demo/vendor")}\\n`));
  assert.match(again.out, new RegExp(`  created   ${path.join(h3, ".cache/demo/verify")}\\n`));
  assert.equal(fs.statSync(path.join(h3, ".cache/demo/verify")).isDirectory(), true);
});

test("the same home reached through a symlink is this home", async () => {
  const f = fixtureF();
  assert.equal((await install(f.pkg, f.project, f.h1)).code, 0);
  const link = path.join(f.root, "h1-link");
  fs.symlinkSync(f.h1, link);
  const r = await install(f.pkg, f.project, link);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.deepEqual(parameterLines(r.err), []);
});

test("a record from before the home was kept: a reinstall on the same home succeeds and records it", async () => {
  const f = fixtureF();
  assert.equal((await install(f.pkg, f.project, f.h1)).code, 0);
  const file = transit(f.project, MACHINE_INSTALL_RECORD);
  const legacy = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  delete legacy.home;
  fs.writeFileSync(file, `${JSON.stringify(legacy)}\n`);
  assert.equal(readMachineInstallRecord(transit(f.project))!.home, null);

  const r = await install(f.pkg, f.project, f.h1);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.equal(record(f.project).home, f.h1);
});

test("make check: a create: true folder under a file is refused before anything is written", async () => {
  const f = fixtureF();
  const afile = path.join(f.root, "afile");
  fs.writeFileSync(afile, "x");
  const project = path.join(f.root, "proj4");
  fs.mkdirSync(project);
  const r = await install(f.pkg, project, f.h1, sets({ vendor_dir: `${afile}/sub` }));
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  assert.deepEqual(parameterLines(r.err), [`nexus transit preset install: parameter vendor_dir: "${afile}/sub" from --set cannot be made: ${afile} is not a directory`]);
  assert.match(r.err, /\nnothing was written\n?$/);
  assert.equal(fs.existsSync(path.join(project, ".nexus")), false);
  assert.equal(fs.existsSync(path.join(f.h1, ".cache")), false, "no other create: true folder is made");
});

test("make check: a create: true folder under a folder that is not writable is refused before anything is written", { skip: process.getuid?.() === 0 ? "root can write a 0555 folder" : false }, async () => {
  const f = fixtureF();
  const locked = path.join(f.root, "locked");
  fs.mkdirSync(locked);
  fs.chmodSync(locked, 0o555);
  try {
    const project = path.join(f.root, "proj5");
    fs.mkdirSync(project);
    const r = await install(f.pkg, project, f.h1, sets({ verify_dir: `${locked}/a/b` }));
    assert.equal(r.code, 1, `${r.out}\n${r.err}`);
    assert.deepEqual(parameterLines(r.err), [`nexus transit preset install: parameter verify_dir: "${locked}/a/b" from --set cannot be made: ${locked} is not writable`]);
    assert.match(r.err, /\nnothing was written\n?$/);
    assert.equal(fs.existsSync(path.join(project, ".nexus")), false);
  } finally {
    fs.chmodSync(locked, 0o755);
  }
});

test("make check: a recorded value that cannot be made ends in the --set that replaces it", async () => {
  const f = fixtureF();
  assert.equal((await install(f.pkg, f.project, f.h1)).code, 0);
  const before = snapshot(f.project);
  fs.rmSync(path.join(f.h1, ".cache"), { recursive: true });
  fs.writeFileSync(path.join(f.h1, ".cache"), "a file where the cache was");
  const r = await install(f.pkg, f.project, f.h1);
  assertRefused(
    r,
    ["vendor_dir", "verify_dir"].map(
      (n) =>
        `nexus transit preset install: parameter ${n}: ${JSON.stringify(path.join(f.h1, ".cache/demo", n.replace("_dir", "")))} from the recorded value cannot be made: ${path.join(f.h1, ".cache")} is not a directory; give another with --set ${n}=<value>`,
    ),
    f.project,
    before,
  );
});

test("recordedUnderOtherHome: null, `/`, the same folder, the home itself, under it, and a sibling sharing a prefix", () => {
  const root = freshDir("unit");
  const h1 = path.join(root, "h1");
  const h10 = path.join(root, "h10");
  const h2 = path.join(root, "h2");
  for (const d of [h1, h10, h2]) fs.mkdirSync(d);
  const link = path.join(root, "h1-link");
  fs.symlinkSync(h1, link);

  assert.equal(recordedUnderOtherHome(`${h1}/.cargo`, null, h2), false, "no recorded home");
  assert.equal(recordedUnderOtherHome("/usr/local/cargo", "/", h2), false, "a recorded home of / never fires");
  assert.equal(recordedUnderOtherHome(`${h1}/.cargo`, h1, h1), false, "the same home");
  assert.equal(recordedUnderOtherHome(`${h1}/.cargo`, `${h1}/`, h1), false, "the same home, trailing /");
  assert.equal(recordedUnderOtherHome(`${h1}/.cargo`, h1, link), false, "the same home through a symlink");
  assert.equal(recordedUnderOtherHome(h1, h1, h2), true, "the home itself");
  assert.equal(recordedUnderOtherHome(`${h1}/.cargo`, h1, h2), true, "under it");
  assert.equal(recordedUnderOtherHome(`${h1}/.cargo`, `${h1}/`, h2), true, "under it, recorded home with a trailing /");
  assert.equal(recordedUnderOtherHome(`${h10}/.cargo`, h1, h2), false, "a sibling that shares a prefix");
  assert.equal(recordedUnderOtherHome("/opt/rust", h1, h2), false, "outside the recorded home");

  assert.equal(sameFolder(h1, `${h1}/`), true);
  assert.equal(sameFolder(h1, link), true);
  assert.equal(sameFolder(h1, h10), false);
  assert.equal(sameFolder(path.join(root, "absent-a"), path.join(root, "absent-b")), false);
});

test("cannotMake: an absent folder under a directory, under a file, and under an absent chain", () => {
  const root = freshDir("make");
  const file = path.join(root, "file");
  fs.writeFileSync(file, "x");
  assert.equal(cannotMake(path.join(root, "a")), null);
  assert.equal(cannotMake(path.join(root, "a", "b", "c")), null, "the nearest existing ancestor is root");
  assert.equal(cannotMake(path.join(file, "sub")), `${file} is not a directory`);
  assert.equal(cannotMake(path.join(file, "sub", "deeper")), `${file} is not a directory`);
  if (process.getuid?.() !== 0) {
    const locked = path.join(root, "locked");
    fs.mkdirSync(locked);
    fs.chmodSync(locked, 0o555);
    try {
      assert.equal(cannotMake(path.join(locked, "x", "y")), `${locked} is not writable`);
    } finally {
      fs.chmodSync(locked, 0o755);
    }
  }
});

test("readInstallRecord: home is the recorded absolute path, else null", () => {
  const base = { presetInstall: 1, package: { name: "p", version: "0.1.0" }, source: "/x", preset: "preset.yaml", values: {}, credentials: {}, files: {} };
  const read = (extra: Record<string, unknown>) => {
    const dir = freshDir("record");
    fs.writeFileSync(path.join(dir, INSTALL_RECORD), JSON.stringify({ ...base, ...extra }));
    return readInstallRecord(dir)!.home;
  };
  assert.equal(read({}), null, "missing");
  assert.equal(read({ home: "home/alice" }), null, "relative");
  assert.equal(read({ home: 7 }), null, "not a string");
  assert.equal(read({ home: "/home/alice" }), "/home/alice", "absolute");
});
