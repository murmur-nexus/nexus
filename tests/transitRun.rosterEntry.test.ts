// rosterEntryMember: the member of a roster.yaml marked `entry: true`, whose
// capsule and version locate a formation's report store.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { rosterEntryMember } from "../src/transit/run/index.js";
import { writePanelRoster } from "./support/transitRun.js";

function rosterFile(text: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-entry-"));
  const file = path.join(dir, "roster.yaml");
  fs.writeFileSync(file, text);
  return file;
}

const member = (fields: string) => `  - name: lead\n${fields}`;

test("S2: rosterEntryMember returns the panel roster's entry member, lead", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-entry-"));
  const file = path.join(writePanelRoster(dir), "roster.yaml");
  const entry = rosterEntryMember(file);
  assert.equal(entry.form, "installed");
  assert.deepEqual(entry.form === "installed" && [entry.name, entry.capsule, entry.version, entry.entry], ["lead", "local/demo-lead", "0.1.0", true]);
});

test("S2: rosterEntryMember on a missing file throws naming the file and the read error", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-entry-")), "roster.yaml");
  assert.throws(
    () => rosterEntryMember(file),
    (err: Error) => err.message.startsWith(`${file}: it cannot be read: `) && err.message.includes("ENOENT"),
  );
});

test("S2: rosterEntryMember reads an unquoted numeric version as written", () => {
  const file = rosterFile(`members:\n${member("    capsule: local/demo-lead\n    version: 1.0\n    entry: true\n")}`);
  const entry = rosterEntryMember(file);
  assert.equal(entry.form === "installed" && entry.version, "1.0");
});

const REFUSALS: [string, string, string | RegExp][] = [
  ["unparsable YAML", "members: [\n  - name: lead\n", /^it is not YAML: .*\(line 2\)$/],
  ["no members list", "roster_version: 1\n", "it declares no members list"],
  [
    "no entry member",
    `roster_version: 1\nmembers:\n${member("    capsule: local/demo-lead\n    version: 0.1.0\n")}`,
    "no member is marked entry: true; mark the lead, whose report decides the run",
  ],
  [
    "two entry members",
    `roster_version: 1\nmembers:\n${member("    capsule: local/demo-lead\n    version: 0.1.0\n    entry: true\n")}  - name: worker\n    capsule: local/demo-worker\n    version: 0.1.0\n    entry: true\n`,
    "members lead, worker are each marked entry: true; mark one",
  ],
  ["an entry with no capsule", `members:\n${member("    version: 0.1.0\n    entry: true\n")}`, "member lead: an installed member needs capsule: <scope>/<name>; got nothing"],
  ["an entry with no version", `members:\n${member("    capsule: local/demo-lead\n    entry: true\n")}`, "member lead: an installed member needs version: <exact version>; got nothing"],
];

for (const [what, text, why] of REFUSALS) {
  test(`S2: rosterEntryMember refuses ${what}`, () => {
    const file = rosterFile(text);
    const prefix = `${file}: `;
    assert.throws(
      () => rosterEntryMember(file),
      (err: Error) => {
        assert.ok(err.message.startsWith(prefix), err.message);
        const rest = err.message.slice(prefix.length);
        if (typeof why === "string") assert.equal(rest, why);
        else assert.match(rest, why);
        return true;
      },
    );
  });
}
