// S10: a `source:` roster member's folder is part of the board's content digest: every
// regular file of it, except mur's own state (.murmur/), a work folder and git's.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import { loadPresetText } from "../src/transit/preset/index.js";
import { presetContentDigest } from "../src/transit/readiness/contentHash.js";

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-digest-")));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));
const FILE = path.join(DIR, "preset.yaml");

function write(rel: string, text: string): void {
  const file = path.join(DIR, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

write("templates/brief.md", "{{card}}\n");
write("capsules/build/murmur.yaml", "name: local/build\nversion: 0.1.0\ninference:\n  model: sonnet\n");
write("capsules/build/murmur.lock", "lock_version: 3\nartifacts: []\n");
write("capsules/build/instructions.md", "Build it.\n");
write("capsules/build/.murmur/state.json", "{}\n");
write("capsules/build/workdir/out.txt", "out\n");
write("capsules/build/.git/HEAD", "ref: refs/heads/main\n");
write("rosters/build/roster.yaml", "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/build\n    entry: true\n  - name: peer\n    capsule: local/peer\n    version: 0.1.0\n");
const TEXT = stringify({
  version: 2,
  name: "Digest",
  workspace_provider: { type: "none" },
  stages: [
    { name: "Backlog", executor: null, advance_on: "manual" },
    { name: "Build", executor: { type: "roster", roster: { path: "rosters/build" }, template: "templates/brief.md" }, advance_on: "executor_success" },
    { name: "Done", executor: null, advance_on: "manual" },
  ],
});
fs.writeFileSync(FILE, TEXT);

async function digest() {
  const { preset } = await loadPresetText(TEXT, { file: FILE, baseDir: DIR });
  return presetContentDigest(preset, DIR);
}

test("S10: the digest lists roster.yaml and every file of the member's folder but .murmur/, workdir/ and .git/", async () => {
  const { files } = await digest();
  assert.deepEqual(
    files.map((f) => f.path),
    [
      "capsules/build/instructions.md",
      "capsules/build/murmur.lock",
      "capsules/build/murmur.yaml",
      "preset.yaml",
      "rosters/build/roster.yaml",
      "templates/brief.md",
    ],
  );
  assert.ok(files.every((f) => typeof f.sha256 === "string"));
});

test("S10: editing the member's instructions.md changes the digest; a file under .murmur/ does not", async () => {
  const before = (await digest()).digest;
  write("capsules/build/.murmur/sessions/new.json", "{}\n");
  write("capsules/build/workdir/more.txt", "more\n");
  assert.equal((await digest()).digest, before);
  write("capsules/build/instructions.md", "Build it well.\n");
  assert.notEqual((await digest()).digest, before);
});
