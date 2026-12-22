// S14: provisioning installs what each roster member pins: an installed member from the
// registry, a `source:` member's own pins in its folder, in roster order, each folder once.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { installPlan, rosterMembers, rosterTextMembers } from "../src/transit/host/install.js";
import type { BoundCapsule } from "../src/transit/readiness/capsules.js";

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-host-install-roster-")));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

function write(rel: string, text: string): string {
  const file = path.join(DIR, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function rosterCapsule(dir: string): BoundCapsule {
  return { key: `roster:${dir}`, kind: "roster", label: `roster ${dir}`, path: dir, dir, addresses: [] };
}

const ROSTER = `roster_version: 1
members:
  - name: lead
    source: ../../capsules/build
    entry: true
  - name: reviewer
    capsule: local/reviewer
    version: "0.2.0"
  - name: second
    source: ../../capsules/build/
`;

test("S14: a source member with a lock installs frozen in its folder, an installed one from the registry, in roster order, each folder once", () => {
  write("capsules/build/murmur.yaml", "name: local/build\nversion: 0.1.0\n");
  write("capsules/build/murmur.lock", "lock_version: 3\nartifacts: []\n");
  write("rosters/team/roster.yaml", ROSTER);
  const plan = installPlan(rosterCapsule(path.join(DIR, "rosters", "team")));
  assert.ok(typeof plan !== "string", String(plan));
  assert.deepEqual(plan.commands, [
    { argv: ["mur", "install", "--frozen"], as: "user", cwd: path.join(DIR, "capsules", "build") },
    { argv: ["mur", "install", "-g", "local/reviewer@0.2.0"], as: "user" },
  ]);
  assert.equal(plan.what, "mur install --frozen in ../../capsules/build; mur install -g local/reviewer@0.2.0");
});

test("S14: a source folder with no murmur.lock gets mur install there, with the note to commit the lock", () => {
  write("capsules/fresh/murmur.yaml", "name: local/fresh\nversion: 0.1.0\n");
  write("rosters/fresh/roster.yaml", "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/fresh\n    entry: true\n");
  const plan = installPlan(rosterCapsule(path.join(DIR, "rosters", "fresh")));
  assert.ok(typeof plan !== "string", String(plan));
  assert.deepEqual(plan.commands, [{ argv: ["mur", "install"], as: "user", cwd: path.join(DIR, "capsules", "fresh") }]);
  assert.equal(plan.what, "mur install in ../../capsules/fresh (no murmur.lock: one was written; commit it so every host installs the same)");
});

test("a roster.yaml that cannot be read is the reason no install runs", () => {
  write("rosters/broken/roster.yaml", "roster_version: 1\n");
  const plan = installPlan(rosterCapsule(path.join(DIR, "rosters", "broken")));
  assert.equal(plan, `${path.join(DIR, "rosters", "broken", "roster.yaml")}: it declares no members list`);
});

test("rosterMembers and rosterTextMembers give every member with its form, in roster order", () => {
  const file = write("rosters/forms/roster.yaml", ROSTER);
  const members = rosterMembers(path.dirname(file));
  assert.ok(Array.isArray(members), String(members));
  assert.deepEqual(
    members.map((m) => [m.name, m.form, m.form === "source" ? m.folder : `${m.capsule}@${m.version}`]),
    [
      ["lead", "source", path.join(DIR, "capsules", "build")],
      ["reviewer", "installed", "local/reviewer@0.2.0"],
      ["second", "source", path.join(DIR, "capsules", "build")],
    ],
  );
  assert.deepEqual(rosterTextMembers(ROSTER, file), members);
  assert.match(String(rosterTextMembers("members: []\n", file)), /its members list is empty$/);
  assert.match(String(rosterMembers(path.join(DIR, "nowhere"))), /it cannot be read: ENOENT/);
});
