// The installs of tests/transitPresetsRustSdlc.sets*.test.ts: the preset-runtime-rust-sdlc
// package installed into real git repos under a scratch home, with the stub mur first on $PATH
// and artifact pins through a recording `run` seam. Importing this module installs the stub and
// registers the cleanup.
import { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../../src/transit/cli.js";
import type { TransitCliIo } from "../../src/transit/command.js";
import { INSTALL_RECORD, MACHINE_INSTALL_RECORD } from "../../src/transit/presetPackage/index.js";
import { makeRepo, type TestRepo } from "./gitRepo.js";
import { installMurStub } from "./murStub.js";

export const PACKAGE = path.resolve(import.meta.dirname, "..", "..", "presets", "transit", "preset-runtime-rust-sdlc");
export const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rsdlc-sets-test-")));
export const stub = installMurStub({ murVersion: "99.0.0" });
export const repos: TestRepo[] = [];
after(() => {
  stub.restore();
  fs.rmSync(TMP, { recursive: true, force: true });
  for (const r of repos) fs.rmSync(r.parent, { recursive: true, force: true });
});

// A scratch home with no ~/.murmur/config.yaml, and the toolchain folders the path parameters need.
export const HOME = path.join(TMP, "home");
export const rustup = path.join(HOME, "rustup");
export const cargo = path.join(HOME, "cargo");
fs.mkdirSync(path.join(rustup, "toolchains"), { recursive: true });
fs.mkdirSync(cargo, { recursive: true });
export const MACHINE = {
  rustup_home: rustup,
  cargo_home: cargo,
  vendor_dir: path.join(HOME, "cache", "vendor"),
  verify_dir: path.join(HOME, "cache", "verify"),
};
export const BASE = { ...MACHINE, github_repo: "example/tally" };

export const ROLES = ["builder", "planner", "reviewer", "shipper", "verifier"];
// d565e242: each role folder holds its instructions.md beside the manifest and lock.
export const setFiles = (set: string): string[] =>
  ROLES.flatMap((r) => [`capsules/${set}/${r}/instructions.md`, `capsules/${set}/${r}/murmur.lock`, `capsules/${set}/${r}/murmur.yaml`]).sort();
export const SET1 = setFiles("set1-process");
export const ROSTERS = ["plan", "build", "review-standard", "review-careful", "verify", "ship-rescue"];
export const SET2 = setFiles("set2-http");

export interface Call {
  argv: string[];
  cwd: string | undefined;
}
export interface Ran {
  code: number;
  out: string;
  err: string;
  calls: Call[];
}

export async function nexus(argv: string[], extra: Partial<TransitCliIo> = {}): Promise<Ran> {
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

export function install(project: string, sets: Record<string, string>, opts: { pin?: boolean } = {}): Promise<Ran> {
  const args = Object.entries(sets).flatMap(([k, v]) => ["--set", `${k}=${v}`]);
  return nexus(["preset", "install", PACKAGE, "--project", project, "--yes", ...(opts.pin ? [] : ["--no-install"]), ...args]);
}

export function transit(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

export function walk(dir: string, root = dir): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name), root) : [path.relative(root, path.join(dir, e.name)).split(path.sep).join("/")]))
    .sort();
}

export function records(project: string): { tracked: { values: Record<string, unknown>; files: Record<string, string>; machineFiles: string[]; package: { version: string } }; machine: { files: Record<string, string> } } {
  return {
    tracked: JSON.parse(fs.readFileSync(transit(project, INSTALL_RECORD), "utf8")),
    machine: JSON.parse(fs.readFileSync(transit(project, MACHINE_INSTALL_RECORD), "utf8")),
  };
}

export function recordedPaths(project: string): string[] {
  const r = records(project);
  return [...Object.keys(r.tracked.files), ...Object.keys(r.machine.files)].sort();
}

export function newRepo(name: string): TestRepo {
  const repo = makeRepo(name);
  repos.push(repo);
  return repo;
}

/** S1's committed project: a default install, committed. */
export async function committedDefault(name: string): Promise<TestRepo> {
  const repo = newRepo(name);
  const r = await install(repo.dir, BASE);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  repo.git(["add", "-A"]);
  repo.git(["commit", "-q", "-m", "board"]);
  assert.equal(repo.git(["status", "--porcelain"]), "");
  return repo;
}

/** `git status --porcelain` lines, untrimmed (the helper's trim would eat the first line's leading space). */
export function porcelain(repo: TestRepo): string[] {
  return execFileSync("git", ["status", "--porcelain"], { cwd: repo.dir, env: repo.env, encoding: "utf8" })
    .split("\n")
    .filter((l) => l !== "");
}

export function sha256Map(dir: string, rels: string[]): Record<string, string> {
  return Object.fromEntries(rels.map((rel) => [rel, createHash("sha256").update(fs.readFileSync(path.join(dir, rel))).digest("hex")]));
}

export function snapshot(project: string): Record<string, string> {
  const t = sha256Map(transit(project), walk(transit(project)));
  const exclude = path.join(project, ".git", "info", "exclude");
  return { ...t, ".git/info/exclude": fs.existsSync(exclude) ? createHash("sha256").update(fs.readFileSync(exclude)).digest("hex") : "absent" };
}

export const parameterLine = (out: string, name: string): string | undefined => out.split("\n").find((l) => new RegExp(`^ {2}${name} +`).test(l));

/** What each of the ten manifests of a board allows, `<set>/<role>` → shell.allow. */
export function shellAllows(project: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const set of ["set1-process", "set2-http"]) {
    for (const role of ROLES) {
      const m = parseYaml(fs.readFileSync(transit(project, "capsules", set, role, "murmur.yaml"), "utf8")) as { capabilities: { shell?: { allow?: unknown[] } } };
      out[`${set}/${role}`] = (m.capabilities.shell?.allow ?? []).map(String);
    }
  }
  return out;
}
