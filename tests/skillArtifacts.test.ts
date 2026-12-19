// Skill artifacts a manifest declares, as `/` entries: reading the declarations,
// the four states an entry can be in, and the message `/name` sends.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  SKILL_ARTIFACT_KIND,
  SKILL_ARTIFACT_RANK,
  SKILL_ARTIFACT_SOURCE,
  declaredSkillArtifacts,
  skillArtifactEntries,
  skillArtifactInvocationMessage,
  skillArtifactsProvider,
} from "../src/skillArtifacts.js";
import type { MurListRow } from "../src/murList.js";
import { DEFAULT_CONFIG } from "../src/config.js";

const roots: string[] = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

describe("declaredSkillArtifacts", () => {
  test("skill items and source: items, with non-skill items left out and a numeric version made a string", () => {
    const text = `name: p
artifacts:
  - name: murmur/tool-read
    runtime: tool
    version: "0.6.0"
  - name: local/greet
    runtime: skill
    version: "0.1.0"
  - name: local/numeric
    runtime: skill
    version: 2
  - name: notes
    runtime: skill
    source: ./skills/notes/
`;
    assert.deepEqual(declaredSkillArtifacts(text), {
      ok: true,
      artifacts: [
        { name: "local/greet", version: "0.1.0" },
        { name: "local/numeric", version: "2" },
        { name: "notes", source: "./skills/notes/" },
      ],
    });
  });

  test("no artifacts: key declares nothing", () => {
    assert.deepEqual(declaredSkillArtifacts("name: p\n"), { ok: true, artifacts: [] });
  });

  test("YAML that does not parse is refused", () => {
    const result = declaredSkillArtifacts("artifacts: [\n");
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.error.startsWith("does not parse as YAML"), JSON.stringify(result));
  });
});

const row = (store: MurListRow["store"], name: string, version: string, runtime = "skill"): MurListRow => ({ store, name, version, runtime });

describe("skillArtifactEntries", () => {
  const manifestPath = "/proj/murmur.yaml";

  test("declared and installed: reachable, scope project, rank 150, the manifest as its path", () => {
    const [entry] = skillArtifactEntries({
      manifestPath,
      declared: [{ name: "local/greet", version: "0.1.0" }],
      locked: new Map(),
      listed: [row("project", "local/greet", "0.1.0")],
      cwd: "/proj",
    });
    assert.equal(entry.name, "greet");
    assert.equal(entry.kind, SKILL_ARTIFACT_KIND);
    assert.equal(entry.source, SKILL_ARTIFACT_SOURCE);
    assert.equal(entry.scope, "project");
    assert.equal(entry.rank, SKILL_ARTIFACT_RANK);
    assert.equal(entry.path, manifestPath);
    assert.equal(entry.unreachable, undefined);
    assert.equal(entry.description, "Skill artifact local/greet 0.1.0");
  });

  test("a declaration without a version matches mur list through murmur.lock's pin, in either store", () => {
    const declared = [{ name: "local/greet" }];
    const locked = new Map([["local/greet", "0.2.0"]]);
    const reach = (listed: MurListRow[]) => skillArtifactEntries({ manifestPath, declared, locked, listed, cwd: "/proj" })[0];
    assert.equal(reach([row("global", "local/greet", "0.2.0")]).unreachable, undefined);
    assert.ok(reach([row("project", "local/greet", "0.1.0")]).unreachable, "another version is not the pinned one");
    assert.ok(reach([row("project", "local/greet", "0.2.0", "tool")]).unreachable, "a tool of that name is not the skill");
  });

  test("declared, not installed: unreachable, hint mur install, or cd <dir> && mur install from elsewhere", () => {
    const input = { manifestPath, declared: [{ name: "local/greet", version: "0.1.0" }], locked: new Map(), listed: [] };
    const here = skillArtifactEntries({ ...input, cwd: "/proj" })[0];
    assert.deepEqual(here.unreachable, { reason: "declared in murmur.yaml but not installed", hint: "mur install" });
    assert.equal(here.scope, "project");
    const elsewhere = skillArtifactEntries({ ...input, cwd: "/else" })[0];
    assert.deepEqual(elsewhere.unreachable, {
      reason: "declared in /proj/murmur.yaml but not installed",
      hint: "cd /proj && mur install",
    });
  });

  test("installed, not declared: unreachable with the add line, once per name and version, project before global", () => {
    const entries = skillArtifactEntries({
      manifestPath,
      declared: [{ name: "local/greet", version: "0.1.0" }],
      locked: new Map(),
      listed: [
        row("project", "local/greet", "0.1.0"),
        row("global", "local/greet", "0.0.9"),
        row("project", "local/dropped", "0.1.0"),
        row("global", "local/dropped", "0.1.0"),
        row("global", "local/other-skill", "0.2.0"),
        row("global", "murmur/tool-read", "0.6.0", "tool"),
      ],
      cwd: "/proj",
    });
    assert.deepEqual(
      entries.map((e) => [e.name, e.scope, e.unreachable ?? null]),
      [
        ["greet", "project", null],
        ["dropped", "project", { reason: "installed in the project store, not declared in murmur.yaml", hint: "nexus skills add local/dropped@0.1.0" }],
        ["other-skill", "user", { reason: "installed in the global store, not declared in murmur.yaml", hint: "nexus skills add local/other-skill@0.2.0" }],
      ],
    );
    for (const e of entries) assert.equal(e.rank, SKILL_ARTIFACT_RANK);
  });

  test("installed, undeclared, its tool name held by a declared skill: the hint removes that one first", () => {
    const entries = skillArtifactEntries({
      manifestPath,
      declared: [{ name: "notes", source: "./skills/notes/" }],
      locked: new Map(),
      listed: [{ store: "global", name: "local/notes", version: "0.1.0", runtime: "skill" }],
      cwd: "/proj",
    });
    assert.equal(entries.length, 2);
    assert.equal(entries[1].name, "notes");
    assert.deepEqual(entries[1].unreachable, {
      reason: "installed in the global store, not declared in murmur.yaml, where notes already holds the tool name notes",
      hint: "nexus skills rm notes && nexus skills add local/notes@0.1.0",
    });
  });

  test("source: items are reachable without mur, even when mur list could not be read; nothing else is listed then", () => {
    const entries = skillArtifactEntries({
      manifestPath,
      declared: [{ name: "local/greet", version: "0.1.0" }, { name: "notes", source: "./skills/notes/" }],
      locked: new Map(),
      listed: undefined,
      cwd: "/proj",
    });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, "notes");
    assert.equal(entries[0].path, "/proj/skills/notes");
    assert.equal(entries[0].description, "Skill artifact notes (local source)");
    assert.equal(entries[0].unreachable, undefined);
  });
});

describe("skillArtifactInvocationMessage", () => {
  test("with arguments: each named, counted from 0", () => {
    assert.equal(
      skillArtifactInvocationMessage({
        line: '/review-notes banana "big apple" · murmur',
        artifact: "local/review-notes",
        callName: "review-notes",
        version: "0.1.0",
        argumentText: 'banana "big apple"',
      }),
      [
        '/review-notes banana "big apple" · murmur',
        "",
        'The person invoked the skill artifact "local/review-notes" (version 0.1.0) in nexus. Load its instructions now: call the skill "review-notes" by name, or read its SKILL.md at the path MURMUR.md lists under Installed Skills. Then carry them out.',
        'Arguments: banana "big apple"',
        'In its instructions, $ARGUMENTS stands for all of the arguments, and $0, $1, … (or $ARGUMENTS[0], $ARGUMENTS[1], …) for each one counted from 0: $0 = "banana", $1 = "big apple".',
        'If this capsule has no skill named "review-notes", say so and stop: it was declared after the capsule started, and the capsule must be restarted to offer it.',
      ].join("\n"),
    );
  });

  test("with none, and from a local source: Arguments: none, no $ARGUMENTS line", () => {
    const text = skillArtifactInvocationMessage({
      line: "/notes · murmur",
      artifact: "notes",
      callName: "notes",
      argumentText: "",
    });
    assert.ok(text.includes('"notes" (local source) in nexus.'), text);
    assert.ok(text.includes("\nArguments: none\n"), text);
    assert.ok(!text.includes("$ARGUMENTS"), text);
  });
});

describe("skillArtifactsProvider.fingerprint", () => {
  test("stats the manifest and murmur.lock: changes when the lock is rewritten, none without a manifest", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-skillart-fp-"));
    roots.push(dir);
    const manifestPath = path.join(dir, "murmur.yaml");
    fs.writeFileSync(manifestPath, "name: p\nartifacts: []\n");
    const ctx = { cwd: dir, home: dir, env: {}, config: DEFAULT_CONFIG, manifestPath };
    const fp = skillArtifactsProvider.fingerprint!;
    const first = fp(ctx);
    assert.ok(first.includes(`${path.join(dir, "murmur.lock")}|-`), first);
    assert.equal(fp(ctx), first);
    fs.writeFileSync(path.join(dir, "murmur.lock"), "lock_version: 3\nartifacts: []\n");
    const second = fp(ctx);
    assert.notEqual(second, first);
    fs.writeFileSync(path.join(dir, "murmur.lock"), "lock_version: 3\nartifacts:\n- name: local/x\n  resolved_version: 0.1.0\n");
    assert.notEqual(fp(ctx), second);
    assert.equal(fp({ ...ctx, manifestPath: undefined }), "none");
  });
});
