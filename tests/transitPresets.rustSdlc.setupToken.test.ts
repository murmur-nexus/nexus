// 9aaec0df: preset-runtime-rust-sdlc on a machine with a Claude Code setup token and no ~/.cargo.
// The set1-process manifests let CLAUDE_CODE_OAUTH_TOKEN through and nothing else in the
// package does, and the install makes cargo_home when it is absent. Each test has its own
// scratch home, put in process.env.HOME for every run because `~` expands against it; the
// only token value here is a fake one.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import { READY } from "./fixtures/murDoctorJson.js";
import { installMurStub } from "./support/murStub.js";

const TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
const FAKE_TOKEN = "fake-token-for-a-test";
const SAVED = { [TOKEN]: process.env[TOKEN], HOME: process.env.HOME, RUSTUP_HOME: process.env.RUSTUP_HOME, CARGO_HOME: process.env.CARGO_HOME };
delete process.env[TOKEN];
// A CARGO_HOME of the developer's would win over the scratch home's ~/.cargo.
delete process.env.CARGO_HOME;

const PACKAGE = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rsdlc-token-test-")));
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  for (const [name, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

const RUSTUP = path.join(TMP, "rustup");
fs.mkdirSync(path.join(RUSTUP, "toolchains"), { recursive: true });
process.env.RUSTUP_HOME = RUSTUP;
process.env.HOME = path.join(TMP, "no-home");

const CARGO_ROLES = ["planner", "builder", "reviewer", "verifier"];
const ROLES = [...CARGO_ROLES, "shipper"];

interface Machine {
  home: string;
  cargo: string;
  project: string;
}

/** An empty home and an empty git repository. */
function machine(name: string): Machine {
  const home = path.join(TMP, name, "home");
  const project = path.join(TMP, name, "project");
  fs.mkdirSync(home, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", project]);
  return { home, cargo: path.join(home, ".cargo"), project };
}

async function nexus(m: Machine, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  process.env.HOME = m.home;
  const code = await runTransitCli([...args, "--project", m.project], {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetInstall: { env: { RUSTUP_HOME: RUSTUP }, home: m.home },
  });
  return { code, out, err };
}

function install(m: Machine, sets: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  const args = Object.entries({ github_repo: "example/tally", ...sets }).flatMap(([k, v]) => ["--set", `${k}=${v}`]);
  return nexus(m, ["preset", "install", PACKAGE, "--yes", "--no-install", ...args]);
}

/** The folders the install says it made. */
function created(out: string): string[] {
  return [...out.matchAll(/^ {2}created +(.+)$/gm)].map((match) => match[1]);
}

interface Manifest {
  capabilities: {
    env: { allow: string[] };
    shell: { baseline_env?: string[]; interpreter_runtime?: { binary: string; dirs: { path: string }[] }[] };
  };
}

function manifestText(m: Machine, capsule: string): string {
  return fs.readFileSync(path.join(m.project, ".nexus", "transit", "capsules", capsule, "murmur.yaml"), "utf8");
}

test("S1: on an empty home the install makes ~/.cargo, and the board verifies as installed", async () => {
  const m = machine("s1");
  const r = await install(m);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.ok(created(r.out).includes(m.cargo), r.out);
  assert.deepEqual(fs.readdirSync(m.cargo), []);

  const v = await nexus(m, ["preset", "verify"]);
  assert.equal(v.code, 0, `${v.out}\n${v.err}`);
  assert.match(v.out.trimEnd().split("\n").at(-1)!, /^matches: /);

  // A recorded cargo_home deleted since is made again by the next install.
  fs.rmdirSync(m.cargo);
  const again = await install(m);
  assert.equal(again.code, 0, `${again.out}\n${again.err}`);
  assert.ok(created(again.out).includes(m.cargo), again.out);
  assert.deepEqual(fs.readdirSync(m.cargo), []);
});

test("S2: only the five set1-process manifests name the variable, in capabilities.env.allow alone", async () => {
  const m = machine("s2");
  const r = await install(m);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);

  for (const role of ROLES) {
    const text = manifestText(m, `set1-process/${role}`);
    const { env, shell } = (parseYaml(text) as Manifest).capabilities;
    const rust = role === "shipper" ? [] : ["RUSTUP_TOOLCHAIN", "RUSTUP_HOME"];
    assert.deepEqual(env.allow, ["HOME", "PATH", TOKEN, ...rust], role);
    assert.ok(text.split("\n").includes(`    allow: [${env.allow.join(", ")}]`), `${role}: the line has no comment`);
    assert.equal(text.split(TOKEN).length, 2, `${role} names the variable once`);
    assert.ok(!(shell.baseline_env ?? []).includes(TOKEN), role);
  }
  for (const capsule of [...ROLES.map((role) => `set2-http/${role}`), "github"]) {
    assert.ok(!manifestText(m, capsule).includes(TOKEN), capsule);
  }
  for (const role of CARGO_ROLES) {
    const runtime = (parseYaml(manifestText(m, `set1-process/${role}`)) as Manifest).capabilities.shell.interpreter_runtime!;
    for (const binary of ["cargo", "rustc"]) {
      const dirs = runtime.find((x) => x.binary === binary)!.dirs.map((d) => d.path);
      assert.ok(dirs.includes(m.cargo), `${role} ${binary}: ${dirs.join(", ")}`);
    }
  }
});

test("S3: a file where cargo_home should be refuses the install, and nothing is written", async () => {
  const m = machine("s3");
  fs.writeFileSync(m.cargo, "a file\n");
  const r = await install(m);
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  assert.ok(r.err.includes(`is not a directory (${m.cargo})`), r.err);
  assert.ok(r.err.includes("nothing was written"), r.err);
  assert.equal(fs.readFileSync(m.cargo, "utf8"), "a file\n");
  assert.equal(fs.existsSync(path.join(m.project, ".nexus")), false);
});

test("S4: a cargo_home that is there is left alone, and an install refused for another reason makes none", async () => {
  const kept = machine("s4-kept");
  fs.mkdirSync(kept.cargo);
  fs.writeFileSync(path.join(kept.cargo, "config.toml"), "[net]\n");
  const r = await install(kept);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.ok(!created(r.out).includes(kept.cargo), r.out);
  assert.deepEqual(fs.readdirSync(kept.cargo), ["config.toml"]);
  assert.equal(fs.readFileSync(path.join(kept.cargo, "config.toml"), "utf8"), "[net]\n");

  const refused = machine("s4-refused");
  const no = await install(refused, { transport: "set2-http", install_set2_http: "false" });
  assert.equal(no.code, 1, `${no.out}\n${no.err}`);
  assert.ok(no.err.includes("nothing was written"), no.err);
  assert.deepEqual(created(no.out), []);
  assert.equal(fs.existsSync(refused.cargo), false);
});

test("Gate: nexus transit doctor finds every set1-process stage ready with the token and refused without it", async () => {
  const m = machine("gate");
  const r = await install(m);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const loggedOut = {
    severity: "error",
    code: "E-RUN-064",
    block: "harness",
    subject: "claude-code",
    message: "claude-code is not logged in for this user",
    fix: "log the harness in as this user on this host",
  };
  // Every stage binds a roster folder (ADR 0022), so mur doctor runs in the roster's folder, and
  // the stub's whenEnv reads only a murmur.yaml there: it answers as mur would with the token
  // that every member's manifest lets through, and as mur would without it.
  for (const role of ROLES) {
    const manifest = parseYaml(fs.readFileSync(path.join(m.project, ".nexus", "transit", "capsules", "set1-process", role, "murmur.yaml"), "utf8")) as {
      capabilities: { env: { allow: string[] } };
    };
    assert.ok(manifest.capabilities.env.allow.includes(TOKEN), role);
  }
  stub.setDoctor("*", { exit: 0, stdout: READY });
  process.env[TOKEN] = FAKE_TOKEN;
  let withToken;
  try {
    withToken = await nexus(m, ["doctor"]);
  } finally {
    delete process.env[TOKEN];
  }
  stub.setDoctor("*", {
    exit: 1,
    stdout: JSON.stringify({ verdict: "refused", exit_code: 1, checks_passed: 1, errors: 1, warnings: 0, findings: [loggedOut] }),
  });
  assert.equal(withToken.code, 0, `${withToken.out}\n${withToken.err}`);
  assert.match(withToken.out, /^ *6 ready, 0 refused, 0 unchecked of 6 capsule stages and tracks on test-host$/m);

  const without = await nexus(m, ["doctor"]);
  assert.equal(without.code, 1, `${without.out}\n${without.err}`);
  assert.match(without.out, /^ *0 ready, 6 refused, 0 unchecked of 6 capsule stages and tracks on test-host$/m);
  assert.ok(without.out.includes("E-RUN-064"), without.out);

  for (const run of [r, withToken, without]) assert.ok(!(run.out + run.err).includes(FAKE_TOKEN), "the token's value is printed nowhere");
  const doctored = new Set(stub.doctorRuns().map((d) => path.relative(fs.realpathSync(m.project), d.cwd)));
  for (const roster of ["plan", "build", "review-standard", "review-careful", "verify", "ship-rescue"]) assert.ok(doctored.has(path.join(".nexus", "transit", "rosters", roster)), roster);
});
