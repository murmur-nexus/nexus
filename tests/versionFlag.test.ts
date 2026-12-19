// `nexus --version [--json]`: read before the subcommands and meow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { BuildInfo } from "../src/buildInfo.js";
import { versionFlag } from "../src/versionFlag.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INFO: BuildInfo = {
  name: "@murmur-nexus/nexus-cli",
  version: "1.2.3",
  commit: "c".repeat(40),
  dirty: true,
  sdk: { name: "@murmur-nexus/murmur-sdk-ts", version: "0.4.0", commit: null, dirty: false },
};
const info = () => INFO;

test("--version prints the version on one line, and wins over other top-level flags", () => {
  assert.deepEqual(versionFlag(["--version"], info), { exit: 0, out: "1.2.3\n" });
  assert.deepEqual(versionFlag(["--manifest", "x", "--version"], info), { exit: 0, out: "1.2.3\n" });
});

test("--version with --json, in either order, prints one JSON object", () => {
  for (const argv of [["--version", "--json"], ["--json", "--version"]]) {
    const result = versionFlag(argv, info);
    assert.equal(result?.exit, 0);
    assert.ok(result!.out.endsWith("}\n") && result!.out.split("\n").length === 2, result!.out);
    assert.deepEqual(JSON.parse(result!.out), INFO);
  }
});

test("not its business: no --version, one after --, and a subcommand's own flags", () => {
  assert.equal(versionFlag([], info), null);
  assert.equal(versionFlag(["--json"], info), null);
  assert.equal(versionFlag(["--", "--version"], info), null);
  assert.equal(versionFlag(["transit", "--help"], info), null);
  assert.equal(versionFlag(["transit", "--version"], info), null);
  assert.equal(versionFlag(["slash", "ls", "--version"], info), null);
});

test("from source under tsx, nexus --version prints package.json's version and nothing else", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-version-flag-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tsx = path.join(ROOT, "node_modules", ".bin", "tsx");
  const run = spawnSync(tsx, [path.join(ROOT, "src", "index.ts"), "--version"], { cwd: dir, encoding: "utf8" });
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string };
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  assert.equal(run.stdout, `${pkg.version}\n`);
});

test("from source under tsx, nexus --version --json names the checkout's commit", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-version-flag-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tsx = path.join(ROOT, "node_modules", ".bin", "tsx");
  const out = execFileSync(tsx, [path.join(ROOT, "src", "index.ts"), "--version", "--json"], { cwd: dir, encoding: "utf8" });
  const report = JSON.parse(out) as BuildInfo;
  assert.equal(report.name, "@murmur-nexus/nexus-cli");
  assert.equal(report.commit, execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string };
  assert.equal(report.version, pkg.version);
  assert.equal(report.sdk.name, "@murmur-nexus/murmur-sdk-ts");
});

test("nexus --help starts at Usage, with no package description above it", () => {
  const tsx = path.join(ROOT, "node_modules", ".bin", "tsx");
  const out = execFileSync(tsx, [path.join(ROOT, "src", "index.ts"), "--help"], { cwd: ROOT, encoding: "utf8" });
  assert.match(out, /^\s*Usage\n {4}\$ nexus \[options\]\n/);
});
