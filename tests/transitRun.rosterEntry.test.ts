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
  assert.deepEqual(rosterEntryMember(file), { name: "lead", capsule: "local/demo-lead", version: "0.1.0" });
});

test("S2: rosterEntryMember on a missing file throws naming the file and the read error", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-entry-")), "roster.yaml");
  assert.throws(
    () => rosterEntryMember(file),
    (err: Error) => err.message.startsWith(`cannot read the entry member of ${file}: `) && err.message.includes("ENOENT"),
  );
});

const REFUSALS: [string, string, string | RegExp][] = [
  ["unparsable YAML", "members: [\n  - name: lead\n", /at line 2, column 3/],
  ["no members list", "roster_version: 1\n", "it declares no members list"],
  [
    "no entry member",
    `roster_version: 1\nmembers:\n${member("    capsule: local/demo-lead\n    version: 0.1.0\n")}`,
    "no member is marked entry: true",
  ],
  [
    "two entry members",
    `roster_version: 1\nmembers:\n${member("    capsule: local/demo-lead\n    version: 0.1.0\n    entry: true\n")}  - name: worker\n    capsule: local/demo-worker\n    version: 0.1.0\n    entry: true\n`,
    "members lead, worker are each marked entry: true",
  ],
  ["an entry with no capsule", `members:\n${member("    version: 0.1.0\n    entry: true\n")}`, "the entry member lead has no capsule"],
  ["an entry with no version", `members:\n${member("    capsule: local/demo-lead\n    entry: true\n")}`, "the entry member lead has no version"],
  [
    "an unquoted numeric version",
    `members:\n${member("    capsule: local/demo-lead\n    version: 1.0\n    entry: true\n")}`,
    "the entry member lead's version is not a string; quote it",
  ],
];

for (const [what, text, why] of REFUSALS) {
  test(`S2: rosterEntryMember refuses ${what}`, () => {
    const file = rosterFile(text);
    const prefix = `cannot read the entry member of ${file}: `;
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
