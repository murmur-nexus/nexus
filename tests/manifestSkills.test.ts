// Declaring and removing a skill artifact changes exactly the lines of its item.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { parse as parseYaml } from "yaml";

import { addSkillArtifactDeclaration, findDeclaredArtifacts, removeSkillArtifactDeclaration } from "../src/manifestSkills.js";
import { buildManifestYaml } from "../src/manifestTemplate.js";
import type { DefaultArtifactName } from "../src/artifactNames.js";

const VERSIONS: Readonly<Partial<Record<DefaultArtifactName, string>>> = {
  "murmur/driver-anthropic": "0.10.0",
  "murmur/tool-read": "0.1.0",
  "murmur/tool-write": "0.1.0",
  "murmur/tool-edit": "0.1.0",
  "murmur/tool-find": "0.1.0",
  "murmur/hook-compact": "0.8.0",
  "murmur/hook-diff-summary": "0.13.0",
  "murmur/tool-corpus": "0.3.0",
  "murmur/tool-nexus-trigger": "0.1.0",
};

const generated = (): string => buildManifestYaml({ name: "probe", model: "anthropic", artifactVersions: VERSIONS });

const ITEM = ["  - name: local/review-notes", "    runtime: skill", '    version: "0.1.0"'];

describe("adding a skill artifact declaration", () => {
  test("into a manifest nexus generated: after the last item, before the blank line that precedes capabilities:", () => {
    const before = generated();
    const edit = addSkillArtifactDeclaration(before, "local/review-notes", "0.1.0");
    assert.ok(edit.ok);
    const at = before.indexOf("\ncapabilities:\n");
    assert.ok(at > 0);
    assert.equal(edit.text, `${before.slice(0, at)}${ITEM.join("\n")}\n${before.slice(at)}`);
    const parsed = parseYaml(edit.text) as { artifacts: { name: string; runtime: string; version: string }[] };
    assert.deepEqual(parsed.artifacts.at(-1), { name: "local/review-notes", runtime: "skill", version: "0.1.0" });
  });

  test("artifacts: [] becomes artifacts: followed by the item, indented 2", () => {
    const before = 'name: probe\nversion: "0.1.0"\nartifacts: []\n';
    const edit = addSkillArtifactDeclaration(before, "local/review-notes", "0.1.0");
    assert.ok(edit.ok);
    assert.equal(edit.text, `name: probe\nversion: "0.1.0"\nartifacts:\n${ITEM.join("\n")}\n`);
  });

  test("items keep the indent of the list's first item", () => {
    const before = "name: p\nartifacts:\n- name: murmur/tool-read\n  runtime: tool\n  version: \"0.1.0\"\n\nlifecycle: {}\n";
    const edit = addSkillArtifactDeclaration(before, "local/x", "1.0.0");
    assert.ok(edit.ok);
    assert.equal(
      edit.text,
      "name: p\nartifacts:\n- name: murmur/tool-read\n  runtime: tool\n  version: \"0.1.0\"\n- name: local/x\n  runtime: skill\n  version: \"1.0.0\"\n\nlifecycle: {}\n",
    );
  });

  test("a non-empty [ … ] list is refused", () => {
    const edit = addSkillArtifactDeclaration("artifacts: [{ name: a/b, runtime: tool }]\n", "local/x", "1.0.0");
    assert.equal(edit.ok, false);
    assert.ok(!edit.ok && edit.kind === "unreadable" && /\[ … \] list/.test(edit.reason));
  });

  test("a manifest without an artifacts: key is refused", () => {
    const edit = addSkillArtifactDeclaration("name: p\n", "local/x", "1.0.0");
    assert.ok(!edit.ok && edit.kind === "unreadable" && edit.reason === "it has no artifacts: key");
  });

  test("a name already declared, at any runtime, is refused", () => {
    const edit = addSkillArtifactDeclaration(generated(), "murmur/tool-read", "0.2.0");
    assert.ok(!edit.ok && edit.kind === "declared" && edit.item.runtime === "tool" && edit.item.version === "0.1.0");
  });

  test("an item holding the same tool name, at any runtime, is refused (E-CAP-020)", () => {
    const tool = addSkillArtifactDeclaration(generated(), "local/tool-read", "0.1.0");
    assert.ok(!tool.ok && tool.kind === "declared" && tool.item.name === "murmur/tool-read");
    const bare = addSkillArtifactDeclaration("artifacts:\n  - name: notes\n    runtime: skill\n    source: ./skills/notes/\n", "local/notes", "0.1.0");
    assert.ok(!bare.ok && bare.kind === "declared" && bare.item.name === "notes" && bare.item.source === "./skills/notes/");
  });
});

describe("removing a skill artifact declaration", () => {
  test("adding then removing gives back the original bytes, by scoped and by bare name", () => {
    for (const before of [generated(), 'name: probe\nartifacts:\n  - name: a/b\n    runtime: tool\n\n# tail\nlifecycle: {}\n']) {
      const added = addSkillArtifactDeclaration(before, "local/review-notes", "0.1.0");
      assert.ok(added.ok);
      for (const name of ["local/review-notes", "review-notes"]) {
        const removed = removeSkillArtifactDeclaration(added.text, name);
        assert.ok(removed.ok, name);
        assert.equal(removed.text, before, name);
        assert.equal(removed.item.name, "local/review-notes");
      }
    }
  });

  test("removing the last item leaves artifacts: [], which is where it started", () => {
    const before = 'name: probe\nversion: "0.1.0"\nartifacts: []\n';
    const added = addSkillArtifactDeclaration(before, "local/review-notes", "0.1.0");
    assert.ok(added.ok);
    const removed = removeSkillArtifactDeclaration(added.text, "review-notes");
    assert.ok(removed.ok);
    assert.equal(removed.text, before);
  });

  test("an item whose runtime is not skill is refused", () => {
    const removed = removeSkillArtifactDeclaration(generated(), "tool-read");
    assert.ok(!removed.ok && removed.kind === "not-a-skill" && removed.item.name === "murmur/tool-read");
  });

  test("a name nothing declares is refused", () => {
    const removed = removeSkillArtifactDeclaration(generated(), "nothing-here");
    assert.ok(!removed.ok && removed.kind === "not-declared");
  });

  test("a bare name two scopes declare is ambiguous, and each scoped name still removes one", () => {
    const text = "artifacts:\n  - name: a/dup\n    runtime: skill\n    version: \"1\"\n  - name: b/dup\n    runtime: skill\n    version: \"2\"\n";
    const removed = removeSkillArtifactDeclaration(text, "dup");
    assert.ok(!removed.ok && removed.kind === "ambiguous");
    assert.deepEqual(!removed.ok && removed.kind === "ambiguous" ? removed.matches.map((m) => m.name) : [], ["a/dup", "b/dup"]);
    const scoped = removeSkillArtifactDeclaration(text, "b/dup");
    assert.ok(scoped.ok);
    assert.equal(scoped.text, "artifacts:\n  - name: a/dup\n    runtime: skill\n    version: \"1\"\n");
  });
});

describe("findDeclaredArtifacts", () => {
  test("reads each item's fields as written, with its line span", () => {
    const text = "artifacts:\n  - name: local/a # note\n    runtime: skill\n    version: 0.10\n\n  - name: local/b\n    runtime: skill\n    source: ./skills/b/\n";
    const list = findDeclaredArtifacts(text);
    assert.ok(list.ok);
    assert.deepEqual(list.items, [
      { name: "local/a", runtime: "skill", version: "0.10", start: 1, end: 4 },
      { name: "local/b", runtime: "skill", source: "./skills/b/", start: 5, end: 8 },
    ]);
  });

  test("YAML that does not parse is refused", () => {
    const list = findDeclaredArtifacts("artifacts: [\n");
    assert.ok(!list.ok && list.reason.startsWith("it does not parse as YAML"));
  });
});
