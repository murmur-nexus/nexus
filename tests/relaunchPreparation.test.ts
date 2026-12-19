// prepareRelaunch: an ended conversation is continued in the project folder. One a
// plain `mur run` filed under `<dir>/workdir` gets its harness transcript linked in
// first, or is refused in nexus's words.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { prepareRelaunch } from "../src/resumeResolution.js";
import { harnessProjectSlug } from "../src/launchProfile.js";
import type { ResumableSession } from "../src/sessionCatalog.js";

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "relaunch-prep-"));
  const dir = path.join(root, "proj");
  const home = path.join(root, "home");
  fs.mkdirSync(dir);
  return { dir, home, projects: path.join(home, ".claude", "projects") };
}

function row(over: Partial<ResumableSession> & { workdir: string }): ResumableSession {
  return {
    sessionId: "ses_X",
    sessionIds: ["ses_X"],
    contextId: "ctx_x",
    createdAt: new Date(4000),
    firstPrompt: "Remember the codeword PELICAN.",
    messageCount: 0,
    heldBy: "harness",
    ...over,
  };
}

function transcript(projects: string, folder: string, name = "H.jsonl"): string {
  const source = path.join(projects, harnessProjectSlug(folder));
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, name), "turn\n");
  return source;
}

const notice = (dir: string) =>
  `Continuing a conversation a plain \`mur run\` started under ${path.join(dir, "workdir")}. This run works in ${dir}.`;

test("S19 (a): a harness-held row from <dir>/workdir is ready, with the notice, once its transcript is linked", () => {
  const { dir, home, projects } = setup();
  transcript(projects, path.join(dir, "workdir", "ses_X"));

  const prep = prepareRelaunch(dir, row({ workdir: path.join(dir, "workdir") }), home);
  assert.deepEqual(prep, { kind: "ready", notice: notice(dir) });
  assert.ok(fs.lstatSync(path.join(projects, harnessProjectSlug(dir), "H.jsonl")).isSymbolicLink());
});

test("S19 (b): with no transcript it is refused, naming where it looked and the trace that still reads it", () => {
  const { dir, home, projects } = setup();
  const nested = path.join(dir, "workdir");

  const prep = prepareRelaunch(dir, row({ workdir: nested }), home);
  assert.deepEqual(prep, {
    kind: "refused",
    message: [
      `nexus cannot continue session ses_X: a plain \`mur run\` started this conversation under ${nested}, and its harness transcript is not in ${path.join(projects, harnessProjectSlug(path.join(nested, "ses_X")))}, so relaunching it would fail E-RUN-036.`,
      `Its trace is still readable: mur trace show ses_X --workdir=${nested}`,
    ].join("\n"),
  });
});

test("S19 (c): a record-held row from <dir>/workdir is ready with the notice, and nothing is linked", () => {
  const { dir, home, projects } = setup();

  const prep = prepareRelaunch(dir, row({ workdir: path.join(dir, "workdir"), heldBy: "record" }), home);
  assert.deepEqual(prep, { kind: "ready", notice: notice(dir) });
  assert.ok(!fs.existsSync(path.join(projects, harnessProjectSlug(dir))));
});

test("S19 (d): a row filed under the project folder itself is ready with no notice, and nothing is created", () => {
  const { dir, home, projects } = setup();

  const prep = prepareRelaunch(dir, row({ workdir: dir }), home);
  assert.deepEqual(prep, { kind: "ready" });
  assert.ok(!fs.existsSync(path.join(projects, harnessProjectSlug(dir))));
  assert.ok(!fs.existsSync(home));
});

test("S19 (e): the transcript of an older run of the conversation is found and linked", () => {
  const { dir, home, projects } = setup();
  const nested = path.join(dir, "workdir");
  transcript(projects, path.join(nested, "ses_2"));

  const prep = prepareRelaunch(dir, row({ workdir: nested, sessionId: "ses_2", sessionIds: ["ses_4", "ses_3", "ses_2"] }), home);
  assert.equal(prep.kind, "ready");
  assert.ok(fs.lstatSync(path.join(projects, harnessProjectSlug(dir), "H.jsonl")).isSymbolicLink());
});
