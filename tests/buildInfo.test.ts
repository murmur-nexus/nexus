// What `nexus --version --json` names, read from a checkout and embedded at build time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { readBuildInfo, versionJson, type BuildInfo } from "../src/buildInfo.js";
import { makeRepo } from "./support/gitRepo.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const A = "a".repeat(40);
const B = "b".repeat(40);

function sample(over: Partial<BuildInfo> = {}, sdk: Partial<BuildInfo["sdk"]> = {}): BuildInfo {
  return {
    name: "@murmur-nexus/nexus-cli",
    version: "1.2.3",
    commit: A,
    dirty: false,
    ...over,
    sdk: { name: "@murmur-nexus/murmur-sdk-ts", version: "0.4.0", commit: B, dirty: false, ...sdk },
  };
}

test("readBuildInfo gives a checkout's commit, clean and then dirty, and resolves the SDK through its symlink", (t) => {
  const repo = makeRepo("buildinfo");
  const sdk = makeRepo("buildinfo-sdk");
  t.after(() => {
    fs.rmSync(repo.parent, { recursive: true, force: true });
    fs.rmSync(sdk.parent, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(repo.dir, "package.json"), JSON.stringify({ name: "@murmur-nexus/nexus-cli", version: "1.2.3" }));
  fs.writeFileSync(path.join(repo.dir, ".gitignore"), "node_modules/\n");
  repo.git(["add", "."]);
  repo.git(["commit", "-q", "-m", "pkg"]);
  fs.writeFileSync(path.join(sdk.dir, "package.json"), JSON.stringify({ name: "@murmur-nexus/murmur-sdk-ts", version: "0.4.0" }));
  sdk.git(["add", "."]);
  sdk.git(["commit", "-q", "-m", "pkg"]);
  fs.mkdirSync(path.join(repo.dir, "node_modules"));
  fs.symlinkSync(sdk.dir, path.join(repo.dir, "node_modules", "murmur-sdk-ts"));

  const clean = readBuildInfo({ nexusDir: repo.dir, sdkDir: "node_modules/murmur-sdk-ts" });
  assert.deepEqual(clean, {
    name: "@murmur-nexus/nexus-cli",
    version: "1.2.3",
    commit: repo.git(["rev-parse", "HEAD"]),
    dirty: false,
    sdk: { name: "@murmur-nexus/murmur-sdk-ts", version: "0.4.0", commit: sdk.git(["rev-parse", "HEAD"]), dirty: false },
  });

  fs.appendFileSync(path.join(repo.dir, "a.txt"), "edit\n");
  const dirty = readBuildInfo({ nexusDir: repo.dir, sdkDir: path.join(repo.dir, "node_modules", "murmur-sdk-ts") });
  assert.equal(dirty.dirty, true);
  assert.equal(dirty.commit, clean.commit);
  assert.equal(dirty.sdk.dirty, false);
});

test("outside a git checkout the commit is null, nothing throws, and a missing package.json reads unknown", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-buildinfo-plain-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: "0.3.0" }));
  const info = readBuildInfo({ nexusDir: dir, sdkDir: "node_modules/murmur-sdk-ts" });
  assert.deepEqual(info, {
    name: "@murmur-nexus/nexus-cli",
    version: "0.3.0",
    commit: null,
    dirty: false,
    sdk: { name: "@murmur-nexus/murmur-sdk-ts", version: "unknown", commit: null, dirty: false },
  });
});

test("versionJson is one line that parses back to the object, keys in the interface's order", () => {
  const info = sample({ dirty: true });
  const text = versionJson(info);
  assert.ok(!text.includes("\n"));
  assert.deepEqual(JSON.parse(text), info);
  assert.deepEqual(Object.keys(JSON.parse(text)), ["name", "version", "commit", "dirty", "sdk"]);
  assert.deepEqual(Object.keys(JSON.parse(text).sdk), ["name", "version", "commit", "dirty"]);
});

test("a bundle built with __NEXUS_BUILD_INFO__ defined prints it, run outside any git checkout", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-buildinfo-bundle-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const embedded = sample({}, { commit: null });
  const outfile = path.join(dir, "entry.mjs");
  await build({
    stdin: {
      contents: `import { buildInfo, versionJson } from ${JSON.stringify(path.join(ROOT, "src", "buildInfo.ts"))};\nprocess.stdout.write(versionJson(buildInfo()));\n`,
      resolveDir: dir,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "silent",
    define: { __NEXUS_BUILD_INFO__: JSON.stringify(embedded) },
  });
  const out = execFileSync(process.execPath, [outfile], { cwd: dir, encoding: "utf8" });
  assert.deepEqual(JSON.parse(out), embedded);
});
