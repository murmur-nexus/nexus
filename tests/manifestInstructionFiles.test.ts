import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import {
  PROJECT_INSTRUCTION_FILES,
  instructionFilesLine,
  instructionFilesWarning,
  reconcileInstructionFiles,
} from "../src/manifestInstructionFiles.js";
import { buildManifestYaml } from "../src/manifestTemplate.js";
import type { ManifestValues } from "../src/manifestTemplate.js";
import type { ModelChoice } from "../src/modelTable.js";

const LINE = "instruction_files: [AGENTS.md, CLAUDE.md]";
const REPO_MANIFEST = path.resolve(import.meta.dirname, "..", "murmur.yaml");

function values(model: ModelChoice): ManifestValues {
  return {
    name: "test-capsule",
    model,
    artifactVersions: {
      "murmur/driver-anthropic": "0.10.0",
      "murmur/driver-claude-code": "0.4.0",
      "murmur/tool-read": "0.1.0",
      "murmur/tool-write": "0.1.0",
      "murmur/tool-edit": "0.1.0",
      "murmur/tool-find": "0.1.0",
      "murmur/hook-compact": "0.8.0",
      "murmur/hook-diff-summary": "0.13.0",
      "murmur/tool-corpus": "0.3.0",
      "murmur/tool-nexus-trigger": "0.1.0",
    },
  };
}

/** `text` without its (one) instruction_files line. */
function withoutKey(text: string): string {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.trimStart().startsWith("instruction_files:"));
  assert.notEqual(at, -1, "the text carries the key");
  return [...lines.slice(0, at), ...lines.slice(at + 1)].join("\n");
}

/** Asserts `after` is `before` with exactly the one line at index `at` added, and returns that line. */
function addedLine(before: string, after: string, at: number): string {
  const b = before.split("\n");
  const a = after.split("\n");
  assert.equal(a.length, b.length + 1, "exactly one line is added");
  assert.deepEqual([...a.slice(0, at), ...a.slice(at + 1)], b, "every other line is untouched");
  return a[at];
}

describe("instructionFilesLine", () => {
  test("spells the line from PROJECT_INSTRUCTION_FILES at the given indent", () => {
    assert.deepEqual([...PROJECT_INSTRUCTION_FILES], ["AGENTS.md", "CLAUDE.md"]);
    assert.equal(instructionFilesLine(2), `  ${LINE}`);
    assert.equal(instructionFilesLine(0), LINE);
  });
});

describe("reconcileInstructionFiles", () => {
  for (const model of ["anthropic", "claude-subscription"] as const) {
    test(`S5: ${model}: a fresh manifest with its key line removed comes back byte-identical to buildManifestYaml`, () => {
      const fresh = buildManifestYaml(values(model));
      const result = reconcileInstructionFiles(withoutKey(fresh));
      assert.equal(result.changed, true);
      assert.equal(result.refused, undefined);
      assert.equal(result.text, fresh);
    });
  }

  describe("S6: an existing value is the developer's and is left alone", () => {
    const base = "name: x\nversion: \"1.0.0\"\n\ninference:\n  transport: process\n  system_prompt_file: ./instructions.md\n";
    const cases: Record<string, string> = {
      "the default": `${base}  instruction_files: [AGENTS.md, CLAUDE.md]\n`,
      "an empty list (the opt-out)": `${base}  instruction_files: []\n`,
      "other paths": `${base}  instruction_files: [docs/RULES.md]\n`,
      "a block list": `${base}  instruction_files:\n    - AGENTS.md\n    - docs/RULES.md\n`,
      "a value before system_prompt_file": "inference:\n  instruction_files: []\n  transport: process\n",
    };
    for (const [name, text] of Object.entries(cases)) {
      test(name, () => {
        const result = reconcileInstructionFiles(text);
        assert.equal(result.changed, false);
        assert.equal(result.text, text);
        assert.equal(result.refused, undefined);
      });
    }
  });

  describe("S7: a manifest with no inference: is unchanged and not refused", () => {
    const cases: Record<string, string> = {
      "a seed manifest": 'name: x\nversion: "1.0.0"\n',
      "a script capsule": 'name: s\nversion: "1.0.0"\nartifacts:\n  - name: local/script\n    runtime: script\n    version: "0.1.0"\n',
      "an indented inference key": "driver:\n  inference:\n    transport: process\n",
    };
    for (const [name, text] of Object.entries(cases)) {
      test(name, () => {
        assert.deepEqual(reconcileInstructionFiles(text), { text, changed: false });
      });
    }
  });

  describe("S8: an inference: the splice cannot edit is unchanged and refused", () => {
    const cases: Record<string, string> = {
      "flow style": "name: x\ninference: {transport: process}\n",
      "an inline scalar": "name: x\ninference: process\n",
      "no child lines before the next key": "name: x\ninference:\nlifecycle:\n  conversation: threaded\n",
      "only comments and blanks": "inference:\n  # transport: process\n\nlifecycle: {}\n",
      "no child lines at end of file": "name: x\ninference:\n",
    };
    for (const [name, text] of Object.entries(cases)) {
      test(name, () => {
        const result = reconcileInstructionFiles(text);
        assert.equal(result.changed, false);
        assert.equal(result.text, text);
        assert.ok(result.refused && result.refused.length > 0, "a reason is given");
      });
    }

    test("a comment after the colon is not an inline value", () => {
      const text = "inference: # the agent\n  transport: process\n";
      const result = reconcileInstructionFiles(text);
      assert.equal(result.refused, undefined);
      assert.equal(addedLine(text, result.text, 2), `  ${LINE}`);
    });
  });

  describe("S9: splice fidelity", () => {
    test("the repo murmur.yaml, comments and all, comes back as committed", () => {
      const committed = fs.readFileSync(REPO_MANIFEST, "utf8");
      const result = reconcileInstructionFiles(withoutKey(committed));
      assert.equal(result.changed, true);
      assert.equal(result.text, committed);
    });

    test("comments inside and around inference: survive", () => {
      const text =
        "# top\ninference:\n  # how it reaches a model\n  transport: process\n  system_prompt_file: ./instructions.md # the prompt\n  # trailing\n\n# before lifecycle\nlifecycle:\n  conversation: threaded\n";
      const result = reconcileInstructionFiles(text);
      assert.equal(addedLine(text, result.text, 5), `  ${LINE}`);
    });

    test("lands after the top-level system_prompt_file, not compaction's nested one", () => {
      const text =
        "inference:\n  transport: http\n  compaction:\n    model: m\n    system_prompt_file: ./compaction.md\n  system_prompt_file: ./instructions.md\n  driver:\n    artifact: d\n";
      const result = reconcileInstructionFiles(text);
      assert.equal(addedLine(text, result.text, 6), `  ${LINE}`);
      const parsed = parseYaml(result.text) as { inference: { instruction_files: unknown; compaction: Record<string, unknown> } };
      assert.deepEqual(parsed.inference.instruction_files, ["AGENTS.md", "CLAUDE.md"]);
      assert.equal(parsed.inference.compaction.instruction_files, undefined);
    });

    test("lands after system_prompt_file's continuation lines", () => {
      const text = "inference:\n  system_prompt_file:\n    ./instructions.md\n  transport: process\n";
      const result = reconcileInstructionFiles(text);
      assert.equal(addedLine(text, result.text, 3), `  ${LINE}`);
      assert.equal((parseYaml(result.text) as { inference: { system_prompt_file: string } }).inference.system_prompt_file, "./instructions.md");
    });

    test("with no system_prompt_file, lands after the block's last content line, before trailing blanks", () => {
      const text = "inference:\n  transport: process\n  driver:\n    artifact: d\n\n\nlifecycle:\n  conversation: threaded\n";
      const result = reconcileInstructionFiles(text);
      assert.equal(addedLine(text, result.text, 4), `  ${LINE}`);
    });

    test("with no system_prompt_file at the end of the file, lands after the last line", () => {
      const text = "inference:\n  transport: process\n";
      const result = reconcileInstructionFiles(text);
      assert.equal(result.text, `inference:\n  transport: process\n  ${LINE}\n`);
    });

    test("a 4-space child indent gives a 4-space line", () => {
      const text = "inference:\n    transport: process\n    system_prompt_file: ./instructions.md\n    driver:\n        artifact: d\n";
      const result = reconcileInstructionFiles(text);
      assert.equal(addedLine(text, result.text, 3), `    ${LINE}`);
    });

    test("CRLF input gives a CRLF line", () => {
      const text = "inference:\r\n  transport: process\r\n  system_prompt_file: ./instructions.md\r\n  driver:\r\n    artifact: d\r\n";
      const result = reconcileInstructionFiles(text);
      assert.equal(addedLine(text, result.text, 3), `  ${LINE}\r`);
    });

    test("an instruction_files nested under driver: does not count as present", () => {
      const text = "inference:\n  system_prompt_file: ./instructions.md\n  driver:\n    artifact: d\n    instruction_files: [x.md]\n";
      const result = reconcileInstructionFiles(text);
      assert.equal(result.changed, true);
      assert.equal(addedLine(text, result.text, 2), `  ${LINE}`);
    });

    test("a reconciled manifest is a fixed point", () => {
      const once = reconcileInstructionFiles("inference:\n  transport: process\n").text;
      assert.deepEqual(reconcileInstructionFiles(once), { text: once, changed: false });
    });
  });
});

describe("instructionFilesWarning", () => {
  test("names the manifest, the reason and the line to add", () => {
    const warning = instructionFilesWarning("/p/murmur.yaml", "inference: is written inline");
    assert.equal(warning.title, "Project instruction files not added");
    assert.ok(warning.detail.includes("/p/murmur.yaml"));
    assert.ok(warning.detail.includes("inference: is written inline"));
    assert.ok(warning.detail.includes(LINE));
  });
});
