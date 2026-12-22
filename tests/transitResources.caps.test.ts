// A run's caps before any run of it is measured: a manifest's declared
// capabilities.resources, else mur's defaults; an installed capsule is not
// readable here, nor is a roster whose roster.yaml does not read, so they get
// mur's defaults (per member for a roster) with a note saying why. A readable
// roster's caps per member are pinned in transitRosterChecks.test.ts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_CORES_PER_CAPSULE,
  INSTALLED_CAPS_NOTE,
  MUR_DEFAULT_CGROUP_MEMORY_BYTES,
  ROSTER_CAPS_NOTE,
  capsOf,
  capsuleKeyOf,
} from "../src/transit/resources/index.js";

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-caps-")));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));
const GiB = 2 ** 30;

function write(name: string, text: string): string {
  const file = path.join(DIR, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const sha = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");

test("mur's defaults are 4 GiB and one core", () => {
  assert.deepEqual([MUR_DEFAULT_CGROUP_MEMORY_BYTES, DEFAULT_CORES_PER_CAPSULE], [4 * GiB, 1]);
});

test("a manifest's declared cgroup_memory_bytes and cgroup_cpu_percent are its caps", () => {
  const manifest = write(
    "declared/murmur.yaml",
    "name: local/declared\nversion: 0.1.0\ncapabilities:\n  resources:\n    cgroup_memory_bytes: 3221225472\n    cgroup_cpu_percent: 200\n",
  );
  assert.deepEqual(capsOf({ kind: "manifest", manifest }, 1), { memoryBytes: 3221225472, cores: 2 });
});

test("a manifest declaring nothing gets mur's defaults, without a note", () => {
  const manifest = write("plain/murmur.yaml", "name: local/plain\nversion: 0.1.0\n");
  assert.deepEqual(capsOf({ kind: "manifest", manifest }, 1), { memoryBytes: 4 * GiB, cores: 1 });
});

test("an unreadable manifest gets mur's defaults, with a note", () => {
  assert.deepEqual(capsOf({ kind: "manifest", manifest: path.join(DIR, "absent", "murmur.yaml") }, 1), {
    memoryBytes: 4 * GiB,
    cores: 1,
    note: "the manifest could not be read; mur's defaults",
  });
});

test("an installed capsule gets mur's defaults, with the exact note", () => {
  assert.deepEqual(capsOf({ kind: "installed", capsule: "local/demo", version: "0.1.0" }, 1), {
    memoryBytes: 4 * GiB,
    cores: 1,
    note: INSTALLED_CAPS_NOTE,
  });
  assert.equal(
    INSTALLED_CAPS_NOTE,
    "an installed capsule's manifest is not readable here (mur prints no installed capsule's manifest); mur's defaults",
  );
});

test("a roster whose roster.yaml cannot be read gets mur's defaults per capsule the stage reserves, with the exact note", () => {
  const file = write(
    "panel/roster.yaml",
    "name: panel\nentry: lead\nmembers:\n  lead:\n    capsule: local/demo-lead\n    version: 0.1.0\n  worker:\n    capsule: local/demo-worker\n    version: 0.1.0\n",
  );
  assert.deepEqual(capsOf({ kind: "roster", dir: path.dirname(file), file }, 2), { memoryBytes: 8 * GiB, cores: 2, note: ROSTER_CAPS_NOTE });
  assert.equal(
    ROSTER_CAPS_NOTE,
    "the roster.yaml could not be read, so its members are not known; mur's defaults per member",
  );
});

test("capsuleKeyOf keys a manifest and a roster by their bytes, an installed capsule by its coordinate", () => {
  const manifest = write("keyed/murmur.yaml", "name: local/keyed\nversion: 0.1.0\n");
  const roster = write("keyed/roster.yaml", "name: keyed\nmembers: {}\n");
  assert.equal(capsuleKeyOf({ kind: "manifest", manifest }), `manifest:${sha(manifest)}`);
  assert.equal(capsuleKeyOf({ kind: "installed", capsule: "local/demo", version: "0.1.0" }), "installed:local/demo@0.1.0");
  assert.equal(capsuleKeyOf({ kind: "roster", dir: path.dirname(roster), file: roster }), `roster:${sha(roster)}`);
  assert.equal(capsuleKeyOf({ kind: "manifest", manifest: path.join(DIR, "nope.yaml") }), "manifest:unreadable");
  assert.equal(capsuleKeyOf({ kind: "roster", dir: DIR, file: path.join(DIR, "nope.yaml") }), "roster:unreadable");
});
