import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CANONICAL_SDK_PATH,
  defaultSdkPath,
  OVERRIDE_ENV_VAR,
  resolveSdkPath,
  classifyExistingEntry,
  missingSdkMessage,
} from "../scripts/sync-sdk-lib.mjs";

describe("defaultSdkPath", () => {
  test("is beside the checkout, and beside the main checkout for a linked worktree", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-sdk-path-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const main = path.join(dir, "src", "nexus");
    const linked = path.join(dir, "worktrees", "card");
    fs.mkdirSync(path.join(main, ".git"), { recursive: true });
    fs.mkdirSync(linked, { recursive: true });
    fs.writeFileSync(path.join(linked, ".git"), `gitdir: ${main}/.git/worktrees/card\n`);

    const beside = path.join(dir, "src", "murmur-sdk-ts");
    assert.equal(defaultSdkPath(main), beside);
    assert.equal(defaultSdkPath(linked), beside);
    assert.equal(defaultSdkPath(path.join(dir, "src", "unpacked")), beside);
  });
});

describe("resolveSdkPath", () => {
  test("falls back to the canonical path when no override is set", () => {
    assert.deepEqual(resolveSdkPath({}, CANONICAL_SDK_PATH), {
      sdkPath: CANONICAL_SDK_PATH,
      isOverride: false,
    });
  });

  test("uses the override env var when set", () => {
    assert.deepEqual(
      resolveSdkPath({ [OVERRIDE_ENV_VAR]: "/tmp/other-sdk-checkout" }, CANONICAL_SDK_PATH),
      { sdkPath: "/tmp/other-sdk-checkout", isOverride: true },
    );
  });

  test("ignores an empty-string override", () => {
    assert.deepEqual(resolveSdkPath({ [OVERRIDE_ENV_VAR]: "" }, CANONICAL_SDK_PATH), {
      sdkPath: CANONICAL_SDK_PATH,
      isOverride: false,
    });
  });
});

describe("classifyExistingEntry", () => {
  test("null stat is absent", () => {
    assert.equal(classifyExistingEntry(null), "absent");
  });

  test("symlink stat is symlink", () => {
    assert.equal(
      classifyExistingEntry({ isSymbolicLink: () => true, isDirectory: () => false }),
      "symlink",
    );
  });

  test("real directory stat is directory", () => {
    assert.equal(
      classifyExistingEntry({ isSymbolicLink: () => false, isDirectory: () => true }),
      "directory",
    );
  });

  test("regular file stat is other", () => {
    assert.equal(
      classifyExistingEntry({ isSymbolicLink: () => false, isDirectory: () => false }),
      "other",
    );
  });
});

describe("missingSdkMessage", () => {
  test("mentions the given path and the override env var", () => {
    const message = missingSdkMessage("/tmp/nonexistent-sdk-checkout");
    assert.match(message, /\/tmp\/nonexistent-sdk-checkout/);
    assert.match(message, new RegExp(OVERRIDE_ENV_VAR));
  });
});
