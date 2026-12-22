// S8: transit's login findings read every `source:` member of a roster, each finding
// naming the member and its manifest; mur's doctor still runs once in the roster folder.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loginFindings, NEXUS_LOGIN_MISSING, NEXUS_LOGIN_UNCHECKED, type BoundCapsule, type DoctorFinding } from "../src/transit/readiness/index.js";

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-logins-")));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

function write(rel: string, text: string): string {
  const file = path.join(DIR, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const processManifest = (name: string, driver: string) =>
  `name: local/${name}\nversion: 0.1.0\nartifacts:\n  - name: ${driver}\n    runtime: driver\n    version: "0.3.0"\ninference:\n  transport: process\n  driver:\n    artifact: ${driver}\n`;

write("capsules/build/murmur.yaml", processManifest("build", "murmur/driver-claude-code"));
write("capsules/judge/murmur.yaml", processManifest("judge", "acme/driver-mystery"));
write(
  "rosters/team/roster.yaml",
  "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/build\n    entry: true\n  - name: peer\n    capsule: local/peer\n    version: 0.1.0\n",
);
write("rosters/mystery/roster.yaml", "roster_version: 1\nmembers:\n  - name: judge\n    source: ../../capsules/judge\n    entry: true\n");
write(
  "rosters/installed/roster.yaml",
  "roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/lead\n    version: 0.1.0\n    entry: true\n",
);

const roster = (rel: string): BoundCapsule => {
  const dir = path.join(DIR, rel);
  return { key: `roster:${dir}`, kind: "roster", label: `roster ${rel}`, path: dir, dir, addresses: [] };
};

const MUR_CLAUDE_OUT: DoctorFinding = {
  severity: "error",
  code: "E-RUN-064",
  block: "harness",
  subject: "claude-code",
  message: "claude-code is not logged in for this user: claude is not signed in: run `claude auth login` as the user mur runs as",
  fix: "log the harness in as this user on this host",
};

test("S8: a source: member on Claude Code that mur reports logged out is NEXUS_LOGIN_MISSING, naming the member and its manifest", () => {
  const found = loginFindings(roster("rosters/team"), [MUR_CLAUDE_OUT], DIR);
  assert.equal(found.length, 1, JSON.stringify(found));
  const [f] = found;
  assert.equal(f.code, NEXUS_LOGIN_MISSING);
  assert.equal(f.severity, "error");
  assert.ok(f.message.startsWith("member lead (capsules/build/murmur.yaml): "), f.message);
  assert.match(f.message, /not logged in as the user transit runs as/);
  // Without a project folder the manifest is named in full.
  assert.ok(loginFindings(roster("rosters/team"), [MUR_CLAUDE_OUT])[0].message.startsWith(`member lead (${path.join(DIR, "capsules/build/murmur.yaml")}): `));
});

test("a member whose harness mur does not mention gives no finding, and one whose login transit does not know is unchecked", () => {
  assert.deepEqual(loginFindings(roster("rosters/team"), [], DIR), []);
  const unknown = loginFindings(roster("rosters/mystery"), [], DIR);
  assert.deepEqual(
    unknown.map((f) => [f.code, f.message]),
    [[NEXUS_LOGIN_UNCHECKED, "member judge (capsules/judge/murmur.yaml): transit knows no login for acme/driver-mystery, so it is not checked"]],
  );
});

test("S8: a roster of installed members only, or one that cannot be read, gives no finding", () => {
  assert.deepEqual(loginFindings(roster("rosters/installed"), [MUR_CLAUDE_OUT], DIR), []);
  assert.deepEqual(loginFindings(roster("rosters/nowhere"), [MUR_CLAUDE_OUT], DIR), []);
});
