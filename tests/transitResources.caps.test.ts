// A run's caps before any run of it is measured: the sum over its roster's members of a
// manifest's declared capabilities.resources, else mur's defaults; an installed member is not
// readable here, nor is a roster whose roster.yaml does not read, so they get mur's defaults
// with a note saying why. A roster of several members is pinned in transitRosterChecks.test.ts.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DEFAULT_CORES_PER_CAPSULE,
  MUR_DEFAULT_CGROUP_MEMORY_BYTES,
  ROSTER_CAPS_NOTE,
  capsOf,
  capsuleKeyOf,
  manifestCaps,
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

/** A roster folder `<name>/` whose roster.yaml holds `members` (YAML list items). */
function roster(name: string, members: string): { kind: "roster"; dir: string; file: string } {
  const file = write(`${name}/roster.yaml`, `roster_version: 1\nmembers:\n${members}`);
  return { kind: "roster", dir: path.dirname(file), file };
}

test("a manifest's declared cgroup_memory_bytes and cgroup_cpu_percent are its caps, and a one member roster's", () => {
  const manifest = write(
    "declared/murmur.yaml",
    "name: local/declared\nversion: 0.1.0\ncapabilities:\n  resources:\n    cgroup_memory_bytes: 3221225472\n    cgroup_cpu_percent: 200\n",
  );
  assert.deepEqual(manifestCaps(manifest), { memoryBytes: 3221225472, cores: 2 });
  const one = roster("declared-roster", "  - name: lead\n    source: ../declared\n    entry: true\n");
  assert.deepEqual(capsOf(one, 1), { memoryBytes: 3221225472, cores: 2 });
});

test("a manifest declaring nothing gets mur's defaults, without a note", () => {
  const manifest = write("plain/murmur.yaml", "name: local/plain\nversion: 0.1.0\n");
  assert.deepEqual(manifestCaps(manifest), { memoryBytes: 4 * GiB, cores: 1 });
  assert.deepEqual(capsOf(roster("plain-roster", "  - name: lead\n    source: ../plain\n    entry: true\n"), 1), { memoryBytes: 4 * GiB, cores: 1 });
});

test("an unreadable manifest gets mur's defaults, with a note", () => {
  assert.deepEqual(manifestCaps(path.join(DIR, "absent", "murmur.yaml")), {
    memoryBytes: 4 * GiB,
    cores: 1,
    note: "the manifest could not be read; mur's defaults",
  });
});

test("an installed member gets mur's defaults, with the exact note naming it", () => {
  assert.deepEqual(capsOf(roster("installed-roster", "  - name: demo\n    capsule: local/demo\n    version: 0.1.0\n    entry: true\n"), 1), {
    memoryBytes: 4 * GiB,
    cores: 1,
    note: "member demo uses mur's defaults: an installed member's manifest is not readable here (mur prints no installed capsule's manifest), nor is a source: member's that does not read",
  });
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

test("capsuleKeyOf keys a roster by its roster.yaml's bytes", () => {
  const file = write("keyed/roster.yaml", "name: keyed\nmembers: {}\n");
  assert.equal(capsuleKeyOf({ kind: "roster", dir: path.dirname(file), file }), `roster:${sha(file)}`);
  assert.equal(capsuleKeyOf({ kind: "roster", dir: DIR, file: path.join(DIR, "nope.yaml") }), "roster:unreadable");
});

test("capsuleKeyOf changes with a source: member's manifest, and not with an installed member's absence", () => {
  write("keyedm/cap/murmur.yaml", "name: cap\ncapabilities: { resources: { cgroup_memory_bytes: 1073741824 } }\n");
  const r = roster("keyedm/roster", "  - name: lead\n    source: ../cap\n    entry: true\n  - name: other\n    capsule: local/other\n    version: 1.0.0\n");
  const before = capsuleKeyOf(r);
  assert.match(before, /^roster:[0-9a-f]{64}$/);
  assert.notEqual(before, `roster:${sha(r.file)}`, "the member's manifest is part of the key");
  assert.equal(capsuleKeyOf(r), before, "the same files give the same key");
  write("keyedm/cap/murmur.yaml", "name: cap\ncapabilities: { resources: { cgroup_memory_bytes: 2147483648 } }\n");
  assert.notEqual(capsuleKeyOf(r), before, "a new declared limit starts a new profile");
});
