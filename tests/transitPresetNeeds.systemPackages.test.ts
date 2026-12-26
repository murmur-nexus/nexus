// e05f7857: a project names its system packages, and `preset needs` reports them. A `list`
// parameter marked `system_packages: apt` holds apt package names, whatever gave the value;
// preset-runtime-rust-sdlc declares one, `apt_packages`, and `preset needs --json` lists what the
// project recorded under `systemPackages` (schema 4). Every repository is a local one read
// with the test's own git config, and mur is a stub.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import {
  checkValue,
  INSTALL_RECORD,
  NEEDS_SCHEMA,
  neededSystemPackages,
  PackageError,
  parsePackageText,
  systemPackageProblem,
  type PackageParameter,
  type PresetNeedsDocument,
} from "../src/transit/presetPackage/index.js";
import { makeRepo } from "./support/gitRepo.js";
import { installMurStub } from "./support/murStub.js";

const SRC = makeRepo("needs-system-packages");
const TMP = SRC.parent;
const ENV = SRC.env;
const ORIGINAL = { HOME: process.env.HOME, machine: process.env.NEXUS_TRANSIT_MACHINE_FILE };
const stub = installMurStub({ murVersion: "99.0.0" });
process.env.HOME = ENV.HOME;
process.env.NEXUS_TRANSIT_MACHINE_FILE = path.join(TMP, "machine.sqlite");
after(() => {
  stub.restore();
  for (const [name, value] of [["HOME", ORIGINAL.HOME], ["NEXUS_TRANSIT_MACHINE_FILE", ORIGINAL.machine]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

const PACKAGE = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc");
const RUSTUP = path.join(TMP, "rustup");
fs.mkdirSync(path.join(RUSTUP, "toolchains"), { recursive: true });
const VALUES = ["--set", `rustup_home=${RUSTUP}`, "--set", `cargo_home=${TMP}/cargo`, "--set", `vendor_dir=${TMP}/vendor`, "--set", `verify_dir=${TMP}/verify`, "--set", "github_repo=example/tally", "--set", "trunk=main"];
const RULE = "lower-case letters, digits, +, - and ., starting with a letter or digit, at least two characters";
const notAName = (item: string): string => `holds ${JSON.stringify(item)}, which is not an apt package name (${RULE})`;

let counter = 0;
/** A new git project with one empty commit. */
function project(): string {
  const dir = path.join(TMP, `p${++counter}`);
  SRC.git(["init", "-q", "-b", "main", dir], TMP);
  SRC.git(["commit", "-q", "--allow-empty", "-m", "init"], dir);
  return dir;
}
/** Every file under `dir` with its bytes; `.git` left out. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const abs = path.join(e.parentPath, e.name);
    if (e.isFile() && !path.relative(dir, abs).startsWith(".git")) out[path.relative(dir, abs)] = fs.readFileSync(abs, "utf8");
  }
  return out;
}

async function cli(args: string[], io: Partial<TransitCliIo> = {}): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(args, {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetInstall: { env: {}, home: ENV.HOME! },
    presetNeeds: { env: ENV },
    ...io,
  });
  return { code, out, err };
}
const install = (dir: string, ...sets: string[]) => cli(["preset", "install", PACKAGE, "--project", dir, "--yes", "--no-install", ...VALUES, ...sets]);

/** The bytes `preset needs` prints; asserts exit 0 and an empty stderr. */
async function needsText(...args: string[]): Promise<string> {
  const r = await cli(["preset", "needs", PACKAGE, ...args, "--json"]);
  assert.equal(r.err, "");
  assert.equal(r.code, 0);
  return r.out;
}
const needs = async (...args: string[]) => JSON.parse(await needsText(...args)) as PresetNeedsDocument;
const SECCOMP = [{ system: "apt", parameter: "apt_packages", packages: ["libseccomp-dev"] }];

/** A project with preset-runtime-rust-sdlc installed with `apt_packages=<packages>` and `.nexus/transit/` committed. */
async function installed(packages: string): Promise<string> {
  const dir = project();
  const r = await install(dir, "--set", `apt_packages=${packages}`);
  assert.equal(r.code, 0, r.out + r.err);
  SRC.git(["add", ".nexus"], dir);
  SRC.git(["commit", "-q", "-m", "board"], dir);
  return dir;
}

test("(a) --project and --repo print the same bytes: schema 4 and the recorded apt packages", async () => {
  const dir = await installed("libseccomp-dev");
  const record = JSON.parse(fs.readFileSync(path.join(dir, ".nexus", "transit", INSTALL_RECORD), "utf8"));
  assert.equal(record.values.apt_packages, "libseccomp-dev");
  const local = await needsText("--project", dir);
  assert.equal(await needsText("--repo", dir), local);
  const doc = JSON.parse(local) as PresetNeedsDocument;
  assert.equal(doc.schema, 4);
  assert.equal(NEEDS_SCHEMA, 4);
  assert.deepEqual(doc.systemPackages, SECCOMP);
  assert.equal(doc.requires.nexus, ">=0.11.0");
  assert.ok(local.includes('"systemPackages":[{"system":"apt","parameter":"apt_packages","packages":["libseccomp-dev"]}]'), local);
});

test("(b) no record and no --project give []; --set lists the packages and wins over the record", async () => {
  assert.deepEqual((await needs()).systemPackages, []);
  const empty = path.join(TMP, `empty${++counter}`);
  fs.mkdirSync(empty);
  assert.deepEqual((await needs("--project", empty)).systemPackages, []);
  assert.deepEqual((await needs("--repo", project())).systemPackages, []);
  assert.deepEqual((await needs("--set", "apt_packages=libseccomp-dev")).systemPackages, SECCOMP);
  assert.deepEqual((await needs("--set", "apt_packages=zlib1g-dev, g++,zlib1g-dev")).systemPackages, [{ system: "apt", parameter: "apt_packages", packages: ["zlib1g-dev", "g++"] }]);

  const dir = await installed("libseccomp-dev");
  assert.deepEqual((await needs("--project", dir, "--set", "apt_packages=libssl1.1")).systemPackages, [{ system: "apt", parameter: "apt_packages", packages: ["libssl1.1"] }]);
  assert.deepEqual((await needs("--repo", dir, "--set", "apt_packages=")).systemPackages, []);
  // A record with no apt_packages, as an older version wrote, takes the default: none.
  const older = await installed("");
  const recordFile = path.join(older, ".nexus", "transit", INSTALL_RECORD);
  const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  delete record.values.apt_packages;
  fs.writeFileSync(recordFile, JSON.stringify(record));
  assert.deepEqual((await needs("--project", older)).systemPackages, []);
});

test("(c) preset install refuses an item that is not an apt package name, and writes nothing", async () => {
  for (const bad of ["foo;rm", "-y", "http://x", "Foo", "a", "foo=1.0", "./x.deb", "libfoo:amd64"]) {
    const dir = project();
    const before = tree(dir);
    const r = await install(dir, "--set", `apt_packages=${bad}`);
    assert.equal(r.code, 1, `${bad}: ${r.out}${r.err}`);
    assert.ok(r.err.includes(`parameter apt_packages: ${JSON.stringify(bad)} from --set ${notAName(bad)}`), `${bad}: ${r.err}`);
    assert.ok(r.err.includes("nothing was written"), r.err);
    assert.deepEqual(tree(dir), before, bad);
  }
  // The first wrong item is named, after the right ones.
  const r = await install(project(), "--set", "apt_packages=libseccomp-dev,foo;rm,-y");
  assert.ok(r.err.includes(`parameter apt_packages: "libseccomp-dev,foo;rm,-y" from --set ${notAName("foo;rm")}`), r.err);

  const dir = project();
  const ok = await install(dir, "--set", "apt_packages=libseccomp-dev,g++,libssl1.1");
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, ".nexus", "transit", INSTALL_RECORD), "utf8")).values.apt_packages, "libseccomp-dev g++ libssl1.1");
  assert.match(fs.readFileSync(path.join(dir, ".nexus", "transit", "scripts", "board.conf"), "utf8"), /^RSDLC_APT_PACKAGES="libseccomp-dev g\+\+ libssl1\.1"$/m);
});

test("(d) preset needs refuses the same from --set and from a hand-edited record, with an empty stdout", async () => {
  const refused = async (...args: string[]): Promise<string> => {
    const r = await cli(["preset", "needs", PACKAGE, ...args, "--json"]);
    assert.equal(r.out, "");
    assert.equal(r.code, 1, r.err);
    return r.err;
  };
  assert.equal(await refused("--set", "apt_packages=foo;rm"), `nexus transit preset needs: parameter apt_packages: "foo;rm" from --set ${notAName("foo;rm")}\n`);

  const dir = await installed("libseccomp-dev");
  const recordFile = path.join(dir, ".nexus", "transit", INSTALL_RECORD);
  const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  record.values.apt_packages = "libseccomp-dev -y";
  fs.writeFileSync(recordFile, JSON.stringify(record));
  const err = await refused("--project", dir);
  assert.ok(err.startsWith(`nexus transit preset needs: parameter apt_packages: "libseccomp-dev -y" from `), err);
  assert.ok(err.includes(`${notAName("-y")}; give another with --set apt_packages=<value>`), err);
  // --set wins over the wrong record.
  assert.deepEqual((await needs("--project", dir, "--set", "apt_packages=libseccomp-dev")).systemPackages, SECCOMP);
});

// ── package.yaml ───────────────────────────────────────────────────────────

const FILE = "/pkg/package.yaml";
const HEAD = 'format: 1\nname: demo\nversion: "1.0.0"\nparameters:\n';
/** The problems `package.yaml` with `parameters` gives; [] when it is right. */
function problems(parameters: string): string[] {
  try {
    parsePackageText(HEAD + parameters, FILE, "/pkg");
    return [];
  } catch (err) {
    if (err instanceof PackageError) return [...err.problems];
    throw err;
  }
}
const APT = (more: string) => `  - name: apt_packages\n    type: list\n    question: "Which?"\n${more}`;

test("(e) package.yaml: system_packages only on a list, only apt, without pattern or default_from, with a default of package names, once per system", () => {
  assert.deepEqual(problems(APT("    system_packages: apt\n    default: [libseccomp-dev]\n")), []);
  assert.equal(parsePackageText(HEAD + APT("    system_packages: apt\n    default: []\n"), FILE, "/pkg").parameters[0].systemPackages, "apt");
  assert.equal(parsePackageText(HEAD + APT("    default: []\n"), FILE, "/pkg").parameters[0].systemPackages, null);

  assert.deepEqual(problems('  - { name: t, type: text, question: "T?", system_packages: apt }\n'), [
    `${FILE} line 5: parameters[0].system_packages: is only for a list parameter, and this one is text`,
  ]);
  assert.deepEqual(problems(APT("    system_packages: dnf\n    default: []\n")), [`${FILE} line 8: parameters[0].system_packages: must be one of apt, got "dnf"`]);
  assert.deepEqual(problems(APT("    system_packages: [apt]\n    default: []\n")), [`${FILE} line 8: parameters[0].system_packages: must be one of apt, got ["apt"]`]);
  assert.deepEqual(problems(APT("    system_packages: apt\n    pattern: '[a-z]+'\n    default: []\n")), [
    `${FILE} line 9: parameters[0].pattern: a system_packages parameter takes no pattern: each item must be an apt package name`,
  ]);
  assert.deepEqual(problems(APT("    system_packages: apt\n    default_from: env:PKGS\n    default: []\n")), [
    `${FILE} line 9: parameters[0].default_from: a system_packages parameter takes no default_from: the packages belong to the project`,
  ]);
  assert.deepEqual(problems(APT("    system_packages: apt\n")), [`${FILE} line 5: parameters[0]: default is required for a system_packages parameter; [] is none`]);
  assert.deepEqual(problems(APT("    system_packages: apt\n    default: null\n")), [`${FILE} line 5: parameters[0]: default is required for a system_packages parameter; [] is none`]);
  assert.deepEqual(problems(APT("    system_packages: apt\n    default: [libseccomp-dev, Foo]\n")), [`${FILE} line 9: parameters[0].default: ${notAName("Foo")}`]);
  assert.deepEqual(problems(`${APT("    system_packages: apt\n    default: []\n")}  - { name: more_packages, type: list, question: "More?", system_packages: apt, default: [] }\n`), [
    `${FILE} line 10: parameters[1].system_packages: apt is already given to apt_packages; a package has one parameter per system`,
  ]);
  assert.ok(problems('  - { name: t, type: list, question: "T?", sistem_packages: apt }\n')[0].includes("a parameter takes name, type, question, default, default_from, exists, contains, create, pattern, options, min, max, system_packages"));
});

test("the name rule, the value check and neededSystemPackages", () => {
  for (const good of ["libseccomp-dev", "g++", "libssl1.1", "zlib1g-dev", "0ad", "ab"]) assert.equal(systemPackageProblem("apt", good), null, good);
  for (const bad of ["", "a", "-y", "Foo", "foo;rm", "http://x", "./x.deb", "/x", "libfoo=1.0", "foo<1", "foo>1", "libfoo:amd64", "a b", ".x", "+x"]) {
    assert.equal(systemPackageProblem("apt", bad), notAName(bad), bad);
  }
  const apt: PackageParameter = { name: "apt_packages", type: "list", question: "Which?", default: "", defaultFrom: null, exists: null, contains: [], create: false, pattern: null, options: null, min: null, max: null, systemPackages: "apt", auto: null };
  assert.deepEqual(checkValue(apt, "", { home: "/home/x" }), { ok: true, value: "", create: null });
  assert.deepEqual(checkValue(apt, "g++, libssl1.1 g++", { home: "/home/x" }), { ok: true, value: "g++ libssl1.1", create: null });
  assert.deepEqual(checkValue(apt, "ok-one bad;one", { home: "/home/x" }), { ok: false, why: notAName("bad;one") });
  // An answer at a terminal is held to the same rule.
  assert.deepEqual(checkValue(apt, "-y", { home: "/home/x", answering: true }), { ok: false, why: notAName("-y") });

  const plain: PackageParameter = { ...apt, name: "tools", systemPackages: null };
  const values = new Map([["tools", "python3"], ["apt_packages", "g++ zlib1g-dev"]]);
  assert.deepEqual(neededSystemPackages([plain, apt], values), [{ system: "apt", parameter: "apt_packages", packages: ["g++", "zlib1g-dev"] }]);
  assert.deepEqual(neededSystemPackages([plain, apt], new Map([["apt_packages", ""]])), []);
  assert.deepEqual(neededSystemPackages([plain, apt], new Map()), []);
});

test("(f) the document's keys, in order", async () => {
  const doc = await needs("--set", "apt_packages=libseccomp-dev");
  assert.deepEqual(Object.keys(doc), ["schema", "package", "capsules", "reach", "credentials", "harnessLogins", "systemPackages", "requires", "unresolved", "firstInstall"]);
  assert.deepEqual(Object.keys(doc.systemPackages[0]), ["system", "parameter", "packages"]);
});
