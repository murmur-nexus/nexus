// The release's version: its form and the files that hold it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { BuildInfo } from "../src/buildInfo.js";
import { compareVersions as compareNexusVersions } from "../src/nexusVersion.js";
import { compareVersions as comparePackageVersions } from "../src/transit/presetPackage/version.js";
import tsupConfig from "../tsup.config.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");
const VERSION = (JSON.parse(read("package.json")) as { version: string }).version;

// Between releases the version is the next one with `-dev`, so a package that needs it installs from
// this checkout (requires.ts ignores the suffix); the release drops `-dev`.
test("package.json's version is MAJOR.MINOR.0, or that with -dev between releases, and package-lock.json holds the same one twice", () => {
  assert.match(VERSION, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.0(?:-dev)?$/);
  const lock = JSON.parse(read("package-lock.json")) as { version: string; packages: Record<string, { version?: string }> };
  assert.equal(lock.version, VERSION);
  assert.equal(lock.packages[""].version, VERSION);
});

test("the version a build embeds is package.json's", () => {
  const { define } = tsupConfig as { define: Record<string, string> };
  assert.equal((JSON.parse(define.__NEXUS_BUILD_INFO__) as BuildInfo).version, VERSION);
});

test("both compareVersions order minor releases by number", () => {
  const ordered = ["0.2.0", "0.3.0", "0.10.0", "1.0.0"];
  for (const compare of [comparePackageVersions, compareNexusVersions]) {
    ordered.forEach((a, i) => {
      ordered.forEach((b, j) => {
        assert.equal(Math.sign(compare(a, b)), Math.sign(i - j), `${a} against ${b}`);
      });
    });
  }
});
