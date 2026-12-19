// The git-clone config key `ignore_untracked`: untracked files matching its
// gitignore-style patterns never keep a clone at teardown, and go with it;
// changes to tracked files always keep it. Real temporary repositories.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { GitCloneProvider, WorkspaceError, type WorkspaceContext } from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function repo(): TestRepo {
  const r = makeRepo("workspace-clone-ignore");
  made.push(r.parent);
  return r;
}

function ctx(r: TestRepo): WorkspaceContext {
  return { projectDir: r.dir, env: r.env, clock: () => 1_700_000_000_000 };
}

let seq = 0;
function card(): string {
  seq += 1;
  return `crd_0193e0b0c0d07a1b8c2d3e4f5a7e${seq.toString(16).padStart(4, "0")}`;
}

function write(dir: string, name: string, body = "x\n"): void {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), body);
}

test("untracked files matching a pattern or under a directory pattern go with the clone, listed as ignored", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({ ignore_untracked: ["*.profraw", "target/"] }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  write(handle.path, "default_1.profraw");
  write(handle.path, "sub/deep/x.profraw");
  write(handle.path, "target/debug/app.o");
  write(handle.path, "ok.profraw");
  const result = await p.teardown(handle);
  assert.deepEqual(result, {
    outcome: "removed",
    path: handle.path,
    kept: [],
    ignored: ["default_1.profraw", "ok.profraw", "sub/deep/x.profraw", "target/debug/app.o"],
  });
  assert.equal(fs.existsSync(handle.path), false);
});

test("without the key, the same untracked file keeps the clone, as before", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({}, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  write(handle.path, "default_1.profraw");
  const result = await p.teardown(handle);
  assert.equal(result.outcome, "refused");
  assert.ok(result.outcome === "refused" && result.reason === "dirty");
  assert.deepEqual(result.paths, ["default_1.profraw"]);
});

test("a tracked file matching a pattern, modified, keeps the clone", async () => {
  const r = repo();
  write(r.dir, "kept.profraw", "tracked\n");
  r.git(["add", "kept.profraw"]);
  r.git(["commit", "-q", "-m", "tracked profraw"]);
  const p = await GitCloneProvider.create({ ignore_untracked: ["*.profraw"] }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  write(handle.path, "kept.profraw", "changed\n");
  write(handle.path, "new.profraw");
  const result = await p.teardown(handle);
  assert.equal(result.outcome, "refused");
  assert.ok(result.outcome === "refused");
  assert.equal(result.reason, "dirty");
  assert.deepEqual(result.paths, ["kept.profraw"]);
  assert.match(result.message, /has uncommitted changes in 1 path\(s\): kept\.profraw;/);
  assert.ok(fs.existsSync(handle.path));
});

test("a staged deletion of a tracked file keeps the clone whatever the patterns say", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({ ignore_untracked: ["*.txt"] }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  r.git(["rm", "-q", "a.txt"], handle.path);
  const result = await p.teardown(handle);
  assert.ok(result.outcome === "refused" && result.reason === "dirty");
  assert.deepEqual(result.paths, ["a.txt"]);
});

test("a non-matching untracked file beside matching ones is the only path named", async () => {
  const r = repo();
  const p = await GitCloneProvider.create({ ignore_untracked: ["*.profraw"] }, ctx(r));
  const { handle } = await p.provision({ cardId: card(), stage: "Build" });
  write(handle.path, "a.profraw");
  write(handle.path, "b.profraw");
  write(handle.path, "notes.md");
  const result = await p.teardown(handle);
  assert.equal(result.outcome, "refused");
  assert.ok(result.outcome === "refused");
  assert.deepEqual(result.paths, ["notes.md"]);
  assert.match(result.message, /in 1 path\(s\): notes\.md;/);
});

test("invalid ignore_untracked values are refused invalid-config, naming the key", async () => {
  const r = repo();
  for (const value of ["*.profraw", [""], ["  "], [3], ["!keep.profraw"], ["a\nb"], ["a\0b"], { a: 1 }]) {
    await assert.rejects(
      GitCloneProvider.create({ ignore_untracked: value }, ctx(r)),
      (err: unknown) => err instanceof WorkspaceError && err.reason === "invalid-config" && err.message.includes('"ignore_untracked"'),
      JSON.stringify(value),
    );
  }
  const ok = await GitCloneProvider.create({ ignore_untracked: [] }, ctx(r));
  assert.deepEqual(ok.ignoreUntracked, []);
});
