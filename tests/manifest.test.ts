import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveManifest } from "../src/manifest.js";

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexus-manifest-test-"));
}

describe("resolveManifest", () => {
  test("reports missing when the working root has no murmur.yaml, without writing anything", () => {
    const dir = makeTmpDir();
    const result = resolveManifest(undefined, dir);

    assert.equal(result.kind, "missing");
    assert.equal(result.path, path.join(dir, "murmur.yaml"));
    assert.equal(fs.existsSync(result.path), false);
  });

  test("reports existing and leaves a hand-written manifest untouched", () => {
    const dir = makeTmpDir();
    const manifestPath = path.join(dir, "murmur.yaml");
    const original = "name: hand-written\nversion: \"1.0.0\"\n";
    fs.writeFileSync(manifestPath, original);

    const result = resolveManifest(undefined, dir);

    assert.equal(result.kind, "existing");
    assert.equal(result.path, manifestPath);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), original);
  });

  test("reports existing and leaves an existing broken/garbage manifest untouched", () => {
    const dir = makeTmpDir();
    const manifestPath = path.join(dir, "murmur.yaml");
    const garbage = "{{{ not yaml at all";
    fs.writeFileSync(manifestPath, garbage);

    const result = resolveManifest(undefined, dir);

    assert.equal(result.kind, "existing");
    assert.equal(fs.readFileSync(manifestPath, "utf8"), garbage);
  });

  test("an explicit path bypasses the working root entirely, no existence check, no write", () => {
    const dir = makeTmpDir();
    const explicitPath = "/tmp/some/other/murmur.yaml";

    const result = resolveManifest(explicitPath, dir);

    assert.equal(result.kind, "explicit");
    assert.equal(result.path, explicitPath);
    assert.equal(fs.existsSync(path.join(dir, "murmur.yaml")), false);
  });
});
