import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import { runInstall, runInstallArtifact } from "../src/installRunner.js";

// A fake `mur` on $PATH — a real local subprocess, no network — stands in for `mur
// install` itself so this test can pin runInstall()'s spawn wiring (args, cwd,
// streamed output, exit code/signal) without depending on a real capsule store.
function makeFakeMurDir(script: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-fake-mur-"));
  fs.writeFileSync(path.join(dir, "mur"), script, { mode: 0o755 });
  return dir;
}

function withFakeMurOnPath<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${prevPath ?? ""}`;
  return fn().finally(() => {
    process.env.PATH = prevPath;
  });
}

test("runInstall streams stdout/stderr and resolves exit code 0 on success", async () => {
  const dir = makeFakeMurDir("#!/bin/sh\necho \"installing $@\"\necho \"done\" 1>&2\nexit 0\n");
  await withFakeMurOnPath(dir, async () => {
    const lines: string[] = [];
    const result = await runInstall({ cwd: os.tmpdir(), onOutput: (chunk) => lines.push(chunk) });
    assert.equal(result.code, 0);
    assert.equal(result.signal, null);
    const output = lines.join("");
    assert.ok(output.includes("installing install"));
    assert.ok(output.includes("done"));
  });
});

test("runInstall resolves the exit code on failure without throwing", async () => {
  const dir = makeFakeMurDir("#!/bin/sh\necho \"boom\"\nexit 3\n");
  await withFakeMurOnPath(dir, async () => {
    const result = await runInstall({ cwd: os.tmpdir(), onOutput: () => {} });
    assert.equal(result.code, 3);
    assert.equal(result.signal, null);
  });
});

test("runInstall runs exactly `mur install`, never with --registry", async () => {
  const dir = makeFakeMurDir("#!/bin/sh\necho \"args: [$*]\"\nexit 0\n");
  await withFakeMurOnPath(dir, async () => {
    const lines: string[] = [];
    await runInstall({ cwd: os.tmpdir(), onOutput: (chunk) => lines.push(chunk) });
    assert.equal(lines.join(""), "args: [install]\n");
  });
});

test("runInstallArtifact runs exactly `mur install <name>` in the given cwd", async () => {
  const dir = makeFakeMurDir('#!/bin/sh\necho "args: [$*] argc: $#"\npwd\nexit 0\n');
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-install-artifact-")));
  await withFakeMurOnPath(dir, async () => {
    const lines: string[] = [];
    const result = await runInstallArtifact("murmur/tool-editor", workDir, (chunk) => lines.push(chunk));
    assert.equal(result.code, 0);
    assert.equal(lines.join(""), `args: [install murmur/tool-editor] argc: 2\n${workDir}\n`);
  });
});

test("runInstallArtifact rejects when mur cannot be spawned", async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-no-mur-"));
  const prevPath = process.env.PATH;
  process.env.PATH = empty;
  try {
    await assert.rejects(runInstallArtifact("murmur/tool-editor", os.tmpdir(), () => {}));
  } finally {
    process.env.PATH = prevPath;
  }
});

test("runInstall runs mur in the given cwd", async () => {
  const dir = makeFakeMurDir("#!/bin/sh\npwd\nexit 0\n");
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-install-cwd-")));
  await withFakeMurOnPath(dir, async () => {
    const lines: string[] = [];
    await runInstall({ cwd: workDir, onOutput: (chunk) => lines.push(chunk) });
    assert.ok(lines.join("").includes(workDir));
  });
});

test("runInstall spawns exactly one `mur install`, with no arguments", async () => {
  const dir = makeFakeMurDir('#!/bin/sh\necho "args: $@"\nexit 0\n');
  await withFakeMurOnPath(dir, async () => {
    const lines: string[] = [];
    const result = await runInstall({ cwd: os.tmpdir(), onOutput: (chunk) => lines.push(chunk) });
    assert.equal(lines.join(""), "args: install\n");
    assert.equal(result.code, 0);
  });
});
