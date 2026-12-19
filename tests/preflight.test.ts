import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { checkApiKey, checkCredential, checkGithubToken, checkSubscription, findOnPath } from "../src/preflight.js";
import { MODEL_TABLE } from "../src/modelTable.js";

const API_ENTRY = MODEL_TABLE.anthropic;
const SUBSCRIPTION_ENTRY = MODEL_TABLE["claude-subscription"];

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preflight-test-"));
}

/** A directory holding an executable named `claude`, and the PATH that finds it. */
function dirWithHarness(): string {
  const dir = tmpDir();
  const binary = path.join(dir, "claude");
  fs.writeFileSync(binary, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return dir;
}

describe("findOnPath", () => {
  test("finds an executable on PATH and ignores a non-executable of the same name", () => {
    const dir = dirWithHarness();
    assert.equal(findOnPath("claude", { PATH: dir }), path.join(dir, "claude"));

    const plain = tmpDir();
    fs.writeFileSync(path.join(plain, "claude"), "not executable\n", { mode: 0o644 });
    assert.equal(findOnPath("claude", { PATH: plain }), undefined);
  });

  test("an empty or absent PATH finds nothing rather than throwing", () => {
    assert.equal(findOnPath("claude", {}), undefined);
    assert.equal(findOnPath("claude", { PATH: "" }), undefined);
  });
});

describe("checkApiKey", () => {
  test("passes on a key with a value, fails on absent and on whitespace alike", () => {
    assert.equal(checkApiKey(API_ENTRY, { ANTHROPIC_API_KEY: "sk-test" }).ok, true);

    const absent = checkApiKey(API_ENTRY, {});
    assert.equal(absent.ok, false);
    if (!absent.ok) {
      assert.match(absent.reason, /ANTHROPIC_API_KEY/);
      assert.match(absent.hint, /export ANTHROPIC_API_KEY/);
    }
    // A variable exported empty is the same as one never exported.
    assert.equal(checkApiKey(API_ENTRY, { ANTHROPIC_API_KEY: "   " }).ok, false);
  });

  test("says nothing about a capsule that declares no key at all", () => {
    assert.equal(checkApiKey(SUBSCRIPTION_ENTRY, {}).ok, true);
  });
});

describe("checkSubscription", () => {
  test("fails when the harness binary is not on PATH", () => {
    assert.deepEqual(checkSubscription(SUBSCRIPTION_ENTRY, { env: { PATH: tmpDir() } }), {
      ok: false,
      reason: "`claude` is not on PATH, so there is no harness to drive.",
      hint: "Install Claude Code, then press Enter to check again.",
    });
  });

  test("passes once the harness is on PATH, saying nothing about its login", () => {
    assert.deepEqual(checkSubscription(SUBSCRIPTION_ENTRY, { env: { PATH: dirWithHarness(), HOME: tmpDir() } }), { ok: true });
  });

  test("says nothing about a capsule that drives no harness", () => {
    assert.equal(checkSubscription(API_ENTRY, { env: {} }).ok, true);
  });
});

describe("checkGithubToken", () => {
  test("passes when GITHUB_TOKEN is set in ~/.murmur/config.yaml under credentials:", () => {
    const home = tmpDir();
    fs.mkdirSync(path.join(home, ".murmur"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".murmur", "config.yaml"),
      "credentials:\n  GITHUB_TOKEN: gh_secret_token\n  OTHER_KEY: something\n",
    );
    assert.equal(checkGithubToken({ home, env: {} }).ok, true);
  });

  test("passes when GITHUB_TOKEN is only set in the environment", () => {
    assert.equal(checkGithubToken({ home: tmpDir(), env: { GITHUB_TOKEN: "gh_secret_token" } }).ok, true);
  });

  test("a NEXUS_GITHUB_TOKEN alone, in config or env, does not resolve", () => {
    const home = tmpDir();
    fs.mkdirSync(path.join(home, ".murmur"), { recursive: true });
    fs.writeFileSync(path.join(home, ".murmur", "config.yaml"), "credentials:\n  NEXUS_GITHUB_TOKEN: gh_secret_token\n");
    assert.equal(checkGithubToken({ home, env: { NEXUS_GITHUB_TOKEN: "gh_secret_token" } }).ok, false);
  });

  test("the hint ends with the command that stores GITHUB_TOKEN", () => {
    const result = checkGithubToken({ home: tmpDir(), env: {} });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.hint.split("\n").at(-1), "  mur config set -g credentials.GITHUB_TOKEN <token>");
  });

  test("fails with the exact reason and hint when neither source has it", () => {
    const result = checkGithubToken({ home: tmpDir(), env: {} });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, "GITHUB_TOKEN is not set; this capsule's tool-github needs it to launch.");
      assert.equal(
        result.hint,
        "Create a fine-grained token for this repo (Contents and Pull requests: read and write)\n" +
          "at https://github.com/settings/personal-access-tokens/new, or use `gh auth token`\n" +
          "(after `gh auth login`); that one is rotated by gh and can stop working later.\n" +
          "Set it outside Nexus, then press Enter to check again:\n" +
          "  mur config set -g credentials.GITHUB_TOKEN <token>",
      );
    }
  });

  test("a blank or whitespace-only value counts as absent from either source", () => {
    const home = tmpDir();
    fs.mkdirSync(path.join(home, ".murmur"), { recursive: true });
    fs.writeFileSync(path.join(home, ".murmur", "config.yaml"), "credentials:\n  GITHUB_TOKEN:   \n");
    assert.equal(checkGithubToken({ home, env: { GITHUB_TOKEN: "   " } }).ok, false);
  });

  test("a blank credentials entry falls through to the environment variable", () => {
    const home = tmpDir();
    fs.mkdirSync(path.join(home, ".murmur"), { recursive: true });
    fs.writeFileSync(path.join(home, ".murmur", "config.yaml"), "credentials:\n  GITHUB_TOKEN: \"\"\n");
    assert.equal(checkGithubToken({ home, env: { GITHUB_TOKEN: "gh_secret_token" } }).ok, true);
  });

  test("never returns the token value itself anywhere in the result", () => {
    const result = checkGithubToken({ home: tmpDir(), env: {} });
    assert.equal(JSON.stringify(result).includes("gh_secret_token"), false);
  });

  test("a config.yaml with no credentials: block, or none at all, is read as absent without throwing", () => {
    const home = tmpDir();
    assert.equal(checkGithubToken({ home, env: {} }).ok, false);

    fs.mkdirSync(path.join(home, ".murmur"), { recursive: true });
    fs.writeFileSync(path.join(home, ".murmur", "config.yaml"), "some_other_key: value\n");
    assert.equal(checkGithubToken({ home, env: {} }).ok, false);
  });
});

describe("checkCredential", () => {
  test("reads credentials.<name> in ~/.murmur/config.yaml first, then the environment; blank is absent", () => {
    const home = tmpDir();
    fs.mkdirSync(path.join(home, ".murmur"), { recursive: true });
    fs.writeFileSync(path.join(home, ".murmur", "config.yaml"), "credentials:\n  ANTHROPIC_API_KEY: sk-from-config\n  OPENAI_API_KEY: \"\"\n");
    assert.equal(checkCredential("ANTHROPIC_API_KEY", { home, env: {} }).ok, true);
    assert.equal(checkCredential("OPENAI_API_KEY", { home, env: {} }).ok, false);
    assert.equal(checkCredential("OPENAI_API_KEY", { home, env: { OPENAI_API_KEY: "sk-env" } }).ok, true);
    assert.equal(checkCredential("OPENAI_API_KEY", { home: tmpDir(), env: { OPENAI_API_KEY: "  " } }).ok, false);
  });

  test("its default reason and hint name the credential; a caller can give its own", () => {
    const result = checkCredential("ANTHROPIC_API_KEY", { home: tmpDir(), env: {} });
    assert.deepEqual(result, {
      ok: false,
      reason: "ANTHROPIC_API_KEY is set neither as credentials.ANTHROPIC_API_KEY in ~/.murmur/config.yaml nor in the environment",
      hint: "Set it outside Nexus:  mur config set -g credentials.ANTHROPIC_API_KEY <value>",
    });
    assert.deepEqual(checkCredential("X_KEY", { home: tmpDir(), env: {}, reason: "r", hint: "h" }), { ok: false, reason: "r", hint: "h" });
  });

  test("a name with regex characters is matched literally", () => {
    const home = tmpDir();
    fs.mkdirSync(path.join(home, ".murmur"), { recursive: true });
    fs.writeFileSync(path.join(home, ".murmur", "config.yaml"), "credentials:\n  AXB: yes\n");
    assert.equal(checkCredential("A.B", { home, env: {} }).ok, false);
  });
});
