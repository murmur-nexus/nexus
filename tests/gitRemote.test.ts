import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { detectGithubRemote } from "../src/gitRemote.js";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexus-gitremote-test-"));
}

function withOriginUrl(url: string | undefined): string {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, ".git"));
  const config = url
    ? `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n`
    : `[core]\n\trepositoryformatversion = 0\n`;
  fs.writeFileSync(path.join(dir, ".git", "config"), config);
  return dir;
}

describe("detectGithubRemote", () => {
  const forms: readonly [string, string][] = [
    ["https form", "https://github.com/owner/repo"],
    ["https form with .git", "https://github.com/owner/repo.git"],
    ["scp-like ssh form", "git@github.com:owner/repo"],
    ["scp-like ssh form with .git", "git@github.com:owner/repo.git"],
    ["ssh:// form", "ssh://git@github.com/owner/repo"],
  ];

  for (const [label, url] of forms) {
    test(`recognizes ${label}`, () => {
      const dir = withOriginUrl(url);
      assert.deepEqual(detectGithubRemote(dir), { owner: "owner", name: "repo" });
    });
  }

  test("returns undefined when there is no .git directory", () => {
    const dir = tmpDir();
    assert.equal(detectGithubRemote(dir), undefined);
  });

  test("returns undefined when there is no origin remote", () => {
    const dir = withOriginUrl(undefined);
    assert.equal(detectGithubRemote(dir), undefined);
  });

  test("returns undefined for a non-GitHub host", () => {
    const dir = withOriginUrl("https://gitlab.com/owner/repo");
    assert.equal(detectGithubRemote(dir), undefined);
  });

  test("returns undefined for a malformed URL", () => {
    const dir = withOriginUrl("not a url at all");
    assert.equal(detectGithubRemote(dir), undefined);
  });

  test("follows a worktree's .git file, and its commondir, to the real gitdir config", () => {
    const main = withOriginUrl("https://github.com/owner/repo");
    const worktree = tmpDir();
    const gitdir = path.join(main, ".git", "worktrees", "wt");
    fs.mkdirSync(gitdir, { recursive: true });
    fs.writeFileSync(path.join(worktree, ".git"), `gitdir: ${gitdir}\n`);
    // A real worktree's private gitdir has no config of its own — only a `commondir`
    // file pointing back at the shared gitdir where remotes actually live.
    fs.writeFileSync(path.join(gitdir, "commondir"), "../..\n");
    assert.deepEqual(detectGithubRemote(worktree), { owner: "owner", name: "repo" });
  });
});
