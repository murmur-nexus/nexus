// The prompt history store: one JSON file for every folder, newest 100 per folder,
// consecutive repeats saved once, and a file it cannot own left alone. Every store
// here is a temp file; nothing reads or writes the real ~/.murmur.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { PROMPT_HISTORY_LIMIT, PromptHistory, promptHistoryPath } from "../src/promptHistory.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `nexus-prompthist-${prefix}-`));
}

function fixture(): { file: string; project: string } {
  const dir = tmp("store");
  return { file: path.join(dir, ".murmur", "nexus-prompt-history.json"), project: tmp("project") };
}

function readJson(file: string): { version: number; projects: Record<string, string[]> } {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

describe("the store's place and shape", () => {
  test("promptHistoryPath is beside nexus-config.json under ~/.murmur", () => {
    assert.equal(promptHistoryPath("/home/someone"), path.join("/home/someone", ".murmur", "nexus-prompt-history.json"));
    assert.equal(PROMPT_HISTORY_LIMIT, 100);
  });

  test("a record writes { version: 1, projects: { <real path>: [oldest … newest] } }, mode 0600, no *.tmp left", () => {
    const { file, project } = fixture();
    const history = new PromptHistory(project, file);
    assert.equal(history.project, fs.realpathSync(project));
    assert.equal(history.record("one"), true);
    assert.equal(history.record("two"), true);
    assert.deepEqual(readJson(file), { version: 1, projects: { [fs.realpathSync(project)]: ["one", "two"] } });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith(".tmp")), []);
    assert.deepEqual(history.entries(), ["two", "one"]);
  });

  test("reading never creates the file", () => {
    const { file, project } = fixture();
    const history = new PromptHistory(project, file);
    assert.deepEqual(history.entries(), []);
    history.entries();
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(path.dirname(file)), false);
  });

  test("whitespace-only text is not a prompt: record returns true and writes nothing", () => {
    const { file, project } = fixture();
    const history = new PromptHistory(project, file);
    assert.equal(history.record("   \n\t"), true);
    assert.deepEqual(history.entries(), []);
    assert.equal(fs.existsSync(file), false);
  });
});

describe("what is kept", () => {
  test("101 records (p0…p100) keep the newest 100: p100 first, p1 last, the file p1…p100", () => {
    const { file, project } = fixture();
    const history = new PromptHistory(project, file);
    for (let i = 0; i <= 100; i++) history.record(`p${i}`);
    const entries = history.entries();
    assert.equal(entries.length, 100);
    assert.equal(entries[0], "p100");
    assert.equal(entries[99], "p1");
    assert.deepEqual(readJson(file).projects[history.project], Array.from({ length: 100 }, (_, i) => `p${i + 1}`));
    assert.equal(new PromptHistory(project, file).entries().length, 100);
  });

  test("only consecutive repeats collapse: a, a, b, a saves [a, b, a]", () => {
    const { file, project } = fixture();
    const history = new PromptHistory(project, file);
    for (const p of ["a", "a", "b", "a"]) history.record(p);
    assert.deepEqual(readJson(file).projects[history.project], ["a", "b", "a"]);
    assert.deepEqual(history.entries(), ["a", "b", "a"]);
  });

  test("a restart: a second instance on the same file and folder has the prompts, newest first", () => {
    const { file, project } = fixture();
    const first = new PromptHistory(project, file);
    first.record("first prompt");
    first.record("second prompt");
    first.record("third prompt");
    const second = new PromptHistory(project, file);
    assert.deepEqual(second.entries(), ["third prompt", "second prompt", "first prompt"]);
  });

  test("two folders are kept separate in one file", () => {
    const { file } = fixture();
    const a = new PromptHistory(tmp("a"), file);
    const b = new PromptHistory(tmp("b"), file);
    a.record("for a");
    b.record("for b");
    assert.deepEqual(new PromptHistory(a.project, file).entries(), ["for a"]);
    assert.deepEqual(new PromptHistory(b.project, file).entries(), ["for b"]);
    assert.deepEqual(Object.keys(readJson(file).projects).sort(), [a.project, b.project].sort());
  });

  test("a symlinked folder shares its target's history", () => {
    const { file, project } = fixture();
    const link = path.join(tmp("links"), "link");
    fs.symlinkSync(project, link, "dir");
    const viaTarget = new PromptHistory(project, file);
    viaTarget.record("typed in the target");
    const viaLink = new PromptHistory(link, file);
    assert.equal(viaLink.project, viaTarget.project);
    assert.deepEqual(viaLink.entries(), ["typed in the target"]);
  });

  test("a folder that does not exist is keyed by its resolved path", () => {
    const { file } = fixture();
    const gone = path.join(tmp("gone"), "not-here");
    assert.equal(new PromptHistory(gone, file).project, path.resolve(gone));
  });

  test("a send from another window in the same folder is merged, not overwritten", () => {
    const { file, project } = fixture();
    const one = new PromptHistory(project, file);
    const two = new PromptHistory(project, file);
    one.record("from one");
    two.record("from two");
    assert.deepEqual(readJson(file).projects[one.project], ["from one", "from two"]);
    assert.deepEqual(two.entries(), ["from two", "from one"]);
  });

  test("entries that are not strings are dropped on read", () => {
    const { file, project } = fixture();
    const key = fs.realpathSync(project);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, projects: { [key]: ["a", 7, null, "b"] } }));
    assert.deepEqual(new PromptHistory(project, file).entries(), ["b", "a"]);
  });
});

describe("a file nexus cannot use", () => {
  test("a corrupt file reads as empty and is replaced on the next record (true)", () => {
    const { file, project } = fixture();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");
    const history = new PromptHistory(project, file);
    assert.deepEqual(history.entries(), []);
    assert.equal(history.record("x"), true);
    assert.deepEqual(history.entries(), ["x"]);
    assert.deepEqual(readJson(file), { version: 1, projects: { [history.project]: ["x"] } });
  });

  test("a version 2 file is never overwritten: record returns false and Up still has the prompt", () => {
    const { file, project } = fixture();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const key = fs.realpathSync(project);
    const v2 = JSON.stringify({ version: 2, projects: { [key]: { list: ["newer"] } } });
    fs.writeFileSync(file, v2);
    const history = new PromptHistory(project, file);
    assert.deepEqual(history.entries(), []);
    assert.equal(history.record("x"), false);
    assert.deepEqual(history.entries(), ["x"]);
    assert.equal(fs.readFileSync(file, "utf8"), v2);
  });

  test("an unwritable path: record returns false without throwing, and the in-memory list still works", () => {
    const blocker = path.join(tmp("blocked"), "a-file");
    fs.writeFileSync(blocker, "");
    const file = path.join(blocker, ".murmur", "nexus-prompt-history.json");
    const history = new PromptHistory(tmp("project"), file);
    assert.equal(history.record("x"), false);
    assert.deepEqual(history.entries(), ["x"]);
    assert.equal(history.record("y"), false);
    assert.deepEqual(history.entries(), ["y", "x"]);
  });
});
