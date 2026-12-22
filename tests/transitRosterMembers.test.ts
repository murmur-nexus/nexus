// rosterMembers.ts: the one reader of roster.yaml (b0563b32). Each form a member takes,
// each refusal with the file and member named, each member's settings and where each
// came from, and the files of its `source:` folders the content hash covers.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { memberSettings, readRoster, readRosterText, RosterReadError, rosterSourceFiles, type RosterMember } from "../src/transit/preset/rosterMembers.js";

const FILE = "/p/rosters/build/roster.yaml";

const TWO = `roster_version: 1
members:
  - name: lead
    source: ../../capsules/build
    entry: true
    model: m-roster
    effort: high
    thinking: disabled
  - name: reviewer
    capsule: local/reviewer
    version: "0.2.0"
    reads_lead: true
    model:
`;

test("a source lead and an installed peer: forms, folders, overrides, reads_lead and the entry", () => {
  const read = readRosterText(TWO, FILE);
  assert.equal(read.file, FILE);
  assert.equal(read.dir, "/p/rosters/build");
  assert.equal(read.members.length, 2);
  const [lead, reviewer] = read.members;
  assert.deepEqual(lead, {
    form: "source",
    source: "../../capsules/build",
    folder: "/p/capsules/build",
    manifest: "/p/capsules/build/murmur.yaml",
    name: "lead",
    entry: true,
    readsLead: false,
    overrides: { model: "m-roster", effort: "high", thinking: "disabled" },
  });
  assert.deepEqual(reviewer, {
    form: "installed",
    capsule: "local/reviewer",
    version: "0.2.0",
    name: "reviewer",
    entry: false,
    readsLead: true,
    overrides: { model: null, effort: null, thinking: null },
  });
  assert.equal(read.entry, lead);
});

test("an unquoted numeric version reads as written", () => {
  const read = readRosterText("members:\n  - name: lead\n    capsule: local/a\n    version: 1.0\n    entry: true\n", FILE);
  assert.equal(read.entry.form === "installed" && read.entry.version, "1.0");
});

const m = (body: string) => `roster_version: 1\nmembers:\n${body}`;
const lead = "  - name: lead\n    capsule: local/a\n    version: 0.1.0\n    entry: true\n";

const REFUSALS: [what: string, text: string, member: string | null, why: RegExp][] = [
  ["not YAML", "members: [\n  - name: lead\n", null, /^it is not YAML: /],
  ["no members list", "roster_version: 1\n", null, /^it declares no members list$/],
  ["an empty members list", "members: []\n", null, /^its members list is empty$/],
  ["a member without a name", m("  - capsule: local/a\n    version: 0.1.0\n    entry: true\n"), null, /^members\[0\] has no name$/],
  ["both source and capsule", m("  - name: lead\n    source: ../a\n    capsule: local/a\n    version: 0.1.0\n    entry: true\n"), "lead", /both source and capsule\/version/],
  ["neither source nor capsule", m("  - name: lead\n    entry: true\n"), "lead", /neither source nor capsule and version/],
  ["a blank version", m('  - name: lead\n    capsule: local/a\n    version: " "\n    entry: true\n'), "lead", /version is blank/],
  ["a channel version", m("  - name: lead\n    capsule: local/a\n    version: latest\n    entry: true\n"), "lead", /"latest" is a channel, not a version/],
  ["a blank source", m('  - name: lead\n    source: ""\n    entry: true\n'), "lead", /source must be a folder relative to the roster/],
  ["an absolute source", m("  - name: lead\n    source: /abs/build\n    entry: true\n"), "lead", /source "\/abs\/build" is absolute/],
  ["no entry member", m("  - name: lead\n    capsule: local/a\n    version: 0.1.0\n"), null, /no member is marked entry: true/],
  ["two entry members", m(`${lead}  - name: peer\n    capsule: local/b\n    version: 0.1.0\n    entry: true\n`), null, /members lead, peer are each marked entry: true/],
  ["a model that is not a model id", m(`${lead}    model: "not a model"\n`), "lead", /model "not a model" is not a model id/],
  ["an effort that is not one word", m(`${lead}    effort: "very high"\n`), "lead", /effort "very high" is not one word/],
  ["a thinking that is not enabled or disabled", m(`${lead}    thinking: on\n`), "lead", /thinking must be enabled or disabled; got "on"/],
  ["a reads_lead that is not a boolean", m(`${lead}    reads_lead: "yes"\n`), "lead", /reads_lead must be true or false/],
];

for (const [what, text, member, why] of REFUSALS) {
  test(`readRosterText refuses ${what}, naming the file${member === null ? "" : " and the member"}`, () => {
    assert.throws(
      () => readRosterText(text, FILE),
      (err: unknown) => {
        assert.ok(err instanceof RosterReadError, String(err));
        assert.equal(err.file, FILE);
        assert.equal(err.member, member);
        const prefix = member === null ? `${FILE}: ` : `${FILE}: member ${member}: `;
        assert.ok(err.message.startsWith(prefix), err.message);
        assert.match(err.message.slice(prefix.length), why);
        return true;
      },
    );
  });
}

test("readRoster names a file it cannot read", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-members-")), "roster.yaml");
  assert.throws(
    () => readRoster(file),
    (err: unknown) => err instanceof RosterReadError && err.file === file && err.member === null && err.message.startsWith(`${file}: it cannot be read: `) && err.message.includes("ENOENT"),
  );
});

// ── memberSettings ──────────────────────────────────────────────────────────

const MANIFEST = "name: build\nversion: 0.1.0\ninference:\n  model: m-manifest\n  effort: low\n  thinking: enabled\n";

function member(over: Partial<RosterMember> & Pick<RosterMember, "name">): RosterMember {
  return {
    form: "source",
    source: "../build",
    folder: "/p/build",
    manifest: "/p/build/murmur.yaml",
    entry: false,
    readsLead: false,
    overrides: { model: null, effort: null, thinking: null },
    ...over,
  } as RosterMember;
}

test("S7: a roster model keeps the manifest's effort and thinking; a roster effort is the roster's", () => {
  const read = () => MANIFEST;
  assert.deepEqual(memberSettings(member({ name: "lead", entry: true, overrides: { model: "m-roster", effort: "high", thinking: null } }), read), {
    name: "lead",
    entry: true,
    model: "m-roster",
    modelFrom: "roster",
    effort: "high",
    effortFrom: "roster",
    thinking: "enabled",
    thinkingFrom: "manifest",
  });
});

test("a roster model alone keeps the manifest's effort and thinking", () => {
  const settings = memberSettings(member({ name: "lead", overrides: { model: "m-roster", effort: null, thinking: null } }), () => MANIFEST);
  assert.deepEqual(settings, {
    name: "lead",
    entry: false,
    model: "m-roster",
    modelFrom: "roster",
    effort: "low",
    effortFrom: "manifest",
    thinking: "enabled",
    thinkingFrom: "manifest",
  });
});

test("a source member that sets nothing runs its manifest's inference settings", () => {
  const files: string[] = [];
  const settings = memberSettings(member({ name: "lead" }), (f) => (files.push(f), MANIFEST));
  assert.deepEqual(files, ["/p/build/murmur.yaml"]);
  assert.deepEqual(settings, {
    name: "lead",
    entry: false,
    model: "m-manifest",
    modelFrom: "manifest",
    effort: "low",
    effortFrom: "manifest",
    thinking: "enabled",
    thinkingFrom: "manifest",
  });
});

test("a roster effort alone keeps the manifest's model and thinking", () => {
  const settings = memberSettings(member({ name: "lead", overrides: { model: null, effort: "high", thinking: null } }), () => MANIFEST);
  assert.deepEqual(
    [settings.model, settings.modelFrom, settings.effort, settings.effortFrom, settings.thinking, settings.thinkingFrom],
    ["m-manifest", "manifest", "high", "roster", "enabled", "manifest"],
  );
});

test("an installed member's unset keys stay null, and its manifest is never read", () => {
  const installed = { form: "installed", capsule: "local/r", version: "0.1.0", name: "reviewer", entry: false, readsLead: false, overrides: { model: null, effort: null, thinking: null } } as RosterMember;
  assert.deepEqual(memberSettings(installed, () => assert.fail("read")), {
    name: "reviewer",
    entry: false,
    model: null,
    modelFrom: null,
    effort: null,
    effortFrom: null,
    thinking: null,
    thinkingFrom: null,
  });
  const set = { ...installed, overrides: { model: "m1", effort: null, thinking: "enabled" as const } } as RosterMember;
  const s = memberSettings(set, () => assert.fail("read"));
  assert.deepEqual([s.model, s.modelFrom, s.thinking, s.thinkingFrom], ["m1", "roster", "enabled", "roster"]);
});

test("an unreadable manifest gives nulls and never throws", () => {
  const s = memberSettings(member({ name: "lead" }), () => {
    throw new Error("ENOENT");
  });
  assert.deepEqual([s.model, s.modelFrom, s.effort, s.thinking], [null, null, null, null]);
  const garbled = memberSettings(member({ name: "lead" }), () => "a: [");
  assert.equal(garbled.model, null);
});

// ── rosterSourceFiles ───────────────────────────────────────────────────────

test("rosterSourceFiles: every regular file of each source folder, once, sorted, skipping .murmur/, workdir/, .git/ and symlinks", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-files-")));
  const write = (rel: string, text = "x") => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const kept = [
    write("capsules/build/murmur.yaml"),
    write("capsules/build/murmur.lock"),
    write("capsules/build/instructions.md"),
    write("capsules/build/prompts/deep/one.md"),
    write("capsules/review/murmur.yaml"),
  ];
  write("capsules/build/.murmur/state.json");
  write("capsules/build/workdir/out.txt");
  write("capsules/build/.git/HEAD");
  write("capsules/build/prompts/.murmur/cache");
  write("capsules/build/prompts/workdir/x");
  write("capsules/build/prompts/.git/config");
  fs.symlinkSync(path.join(root, "capsules/review/murmur.yaml"), path.join(root, "capsules/build/link.yaml"));
  write("rosters/team/roster.yaml");
  const read = readRosterText(
    m(
      "  - name: lead\n    source: ../../capsules/build\n    entry: true\n" +
        "  - name: again\n    source: ../../capsules/build/\n" +
        "  - name: review\n    source: ../../capsules/review\n" +
        "  - name: peer\n    capsule: local/p\n    version: 0.1.0\n",
    ),
    path.join(root, "rosters/team/roster.yaml"),
  );
  assert.deepEqual(rosterSourceFiles(read), [...kept].sort());
});

test("rosterSourceFiles of a roster of installed members, or a missing folder, is empty", () => {
  assert.deepEqual(rosterSourceFiles(readRosterText(m(lead), FILE)), []);
  assert.deepEqual(rosterSourceFiles(readRosterText(m("  - name: lead\n    source: ../nowhere-at-all\n    entry: true\n"), "/nonexistent-root/r/roster.yaml")), []);
});
