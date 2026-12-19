// adoptHarnessRuns: the transcript a bare `mur run` left under its own work folder's
// slug, linked into the slug directory a nexus launch in the project folder reads in Claude Code's own store.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { adoptHarnessRuns, harnessProjectSlug } from "../src/launchProfile.js";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-runs-"));
  const dir = path.join(root, "proj");
  const home = path.join(root, "home");
  fs.mkdirSync(dir);
  const projects = path.join(home, ".claude", "projects");
  const target = path.join(projects, harnessProjectSlug(dir));
  return { root, dir, home, projects, target };
}

// A transcript under the slug of `<dir>/workdir/<id>`, as a bare run's harness files it.
function runTranscript(projects: string, folder: string, name: string, body = `${name} turn\n`): string {
  const source = path.join(projects, harnessProjectSlug(folder));
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, name), body);
  return source;
}

test("S18 (a): the run's transcript is linked into the project folder's slug, then found already linked", () => {
  const { dir, home, projects, target } = setup();
  const folder = path.join(dir, "workdir", "ses_X");
  const source = runTranscript(projects, folder, "H.jsonl");

  assert.deepEqual(adoptHarnessRuns(dir, [folder], home), { kind: "linked", dir: source });
  const link = path.join(target, "H.jsonl");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.realpathSync(link), fs.realpathSync(path.join(source, "H.jsonl")));
  assert.ok(fs.lstatSync(target).isDirectory() && !fs.lstatSync(target).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(source), ["H.jsonl"]);
  assert.ok(fs.lstatSync(path.join(source, "H.jsonl")).isFile());

  assert.deepEqual(adoptHarnessRuns(dir, [folder], home), { kind: "already", dir: source });
});

test("S18 (b): a slug directory nexus already keeps files in keeps them, and gains the run's beside them", () => {
  const { dir, home, projects, target } = setup();
  const folder = path.join(dir, "workdir", "ses_X");
  runTranscript(projects, folder, "H.jsonl");
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "N.jsonl"), "nexus chat\n");

  assert.equal(adoptHarnessRuns(dir, [folder], home).kind, "linked");
  assert.ok(fs.lstatSync(path.join(target, "N.jsonl")).isFile());
  assert.equal(fs.readFileSync(path.join(target, "N.jsonl"), "utf8"), "nexus chat\n");
  assert.ok(fs.lstatSync(path.join(target, "H.jsonl")).isSymbolicLink());
});

test("S18 (c): with two run folders, the first wins a shared name and every other file is linked", () => {
  const { dir, home, projects, target } = setup();
  const first = path.join(dir, "workdir", "ses_2");
  const second = path.join(dir, "workdir", "ses_1");
  const firstSource = runTranscript(projects, first, "S.jsonl", "first\n");
  runTranscript(projects, first, "A.jsonl");
  runTranscript(projects, second, "S.jsonl", "second\n");
  runTranscript(projects, second, "B.jsonl");

  assert.deepEqual(adoptHarnessRuns(dir, [first, second], home), { kind: "linked", dir: firstSource });
  assert.equal(fs.readFileSync(path.join(target, "S.jsonl"), "utf8"), "first\n");
  assert.deepEqual(fs.readdirSync(target).sort(), ["A.jsonl", "B.jsonl", "S.jsonl"]);
});

test("S18 (d): with no transcript anywhere it is missing, names where it looked, and creates nothing", () => {
  const { dir, home, projects, target } = setup();
  const folder = path.join(dir, "workdir", "ses_X");

  const adoption = adoptHarnessRuns(dir, [folder], home);
  assert.equal(adoption.kind, "missing");
  assert.equal(adoption.kind === "missing" && adoption.looked[0], path.join(projects, harnessProjectSlug(folder)));
  assert.ok(!fs.existsSync(target));
});

test("S18 (e): a slug entry that is a link elsewhere is refused, and nothing is written through it", () => {
  const { root, dir, home, projects, target } = setup();
  const folder = path.join(dir, "workdir", "ses_X");
  runTranscript(projects, folder, "H.jsonl");
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(elsewhere, target);

  const adoption = adoptHarnessRuns(dir, [folder], home);
  assert.equal(adoption.kind, "failed");
  assert.match(adoption.kind === "failed" ? adoption.reason : "", /is a link to .*not a directory/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test("S18 (f): a project reached through a symlinked parent finds the transcript under the realpath's slug", () => {
  const { root, home, projects } = setup();
  const real = path.join(root, "real");
  fs.mkdirSync(path.join(real, "proj", "workdir", "ses_X"), { recursive: true });
  fs.symlinkSync(real, path.join(root, "via"));
  const dir = path.join(root, "via", "proj");
  const folder = path.join(dir, "workdir", "ses_X");
  const source = runTranscript(projects, fs.realpathSync(folder), "H.jsonl");

  assert.deepEqual(adoptHarnessRuns(dir, [folder], home), { kind: "linked", dir: source });
  for (const slug of [harnessProjectSlug(dir), harnessProjectSlug(fs.realpathSync(dir))]) {
    assert.ok(fs.lstatSync(path.join(projects, slug, "H.jsonl")).isSymbolicLink(), slug);
  }
});
