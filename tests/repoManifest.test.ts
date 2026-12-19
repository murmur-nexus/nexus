// Nexus's own capsule, murmur.yaml at the repo root, runs on the artifacts of
// murmur-artifacts v0.48.0, its driver-claude-code from murmur-artifacts v0.54.0 (the first
// that declares the effort and thinking values).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import { RETIRED_FILE_TOOL } from "../src/artifactNames.js";
import { diffSummaryPairs } from "../src/manifestTemplate.js";
import { declaresRetiredFileTool } from "../src/retiredFileTool.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const MANIFEST = path.join(ROOT, "murmur.yaml");

interface Artifact {
  name: string;
  runtime: string;
  version: string;
  capabilities?: { filesystem?: { scope?: string }; state?: unknown };
  config?: Record<string, unknown>;
}

function read(): { text: string; artifacts: Artifact[] } {
  const text = fs.readFileSync(MANIFEST, "utf8");
  return { text, artifacts: (parseYaml(text) as { artifacts: Artifact[] }).artifacts };
}

test("the repo murmur.yaml declares murmur-artifacts v0.48.0's versions, and murmur-artifacts v0.54.0's driver-claude-code", () => {
  const { artifacts } = read();
  assert.deepEqual(
    artifacts.map((a) => [a.name, a.runtime, a.version]),
    [
      ["murmur/driver-claude-code", "driver", "0.15.0"],
      ["murmur/tool-read", "tool", "0.6.0"],
      ["murmur/tool-write", "tool", "0.6.0"],
      ["murmur/tool-edit", "tool", "0.6.0"],
      ["murmur/tool-find", "tool", "0.6.0"],
      ["murmur/hook-diff-summary", "hook", "0.13.0"],
      ["murmur/tool-corpus", "tool", "0.11.0"],
      ["murmur/tool-nexus-trigger", "tool", "0.1.0"],
      ["murmur/tool-github", "tool", "0.12.0"],
      ["murmur/hook-command-guard", "hook", "0.1.0"],
    ],
  );
  // The trigger tool is granted the inbox and nothing else, as a default capsule declares it.
  assert.equal(
    artifacts.find((a) => a.name === "murmur/tool-nexus-trigger")?.capabilities?.filesystem?.scope,
    ".nexus/triggers/inbox",
  );
  const hook = artifacts.find((a) => a.name === "murmur/hook-diff-summary");
  assert.equal(hook?.capabilities?.filesystem?.scope, ".");
  assert.ok(diffSummaryPairs(hook!.version));
  assert.equal(artifacts.find((a) => a.name === "murmur/tool-corpus")?.config?.config_version, 1);
});

test("the repo murmur.yaml does not declare the retired file tool", () => {
  const { text, artifacts } = read();
  assert.ok(!artifacts.some((a) => a.name === RETIRED_FILE_TOOL));
  assert.equal(declaresRetiredFileTool(text), false);
});

test("the repo murmur.yaml names no folder of one developer's machine", () => {
  assert.doesNotMatch(read().text, /\/(?:home|Users|space)\//);
});

test("S14: the repo murmur.yaml gives the agent the project's AGENTS.md and CLAUDE.md", () => {
  const { text } = read();
  const inference = (parseYaml(text) as { inference: { instruction_files?: unknown } }).inference;
  assert.deepEqual(inference.instruction_files, ["AGENTS.md", "CLAUDE.md"]);
  assert.ok(fs.existsSync(path.join(ROOT, "AGENTS.md")), "the capsule's instructions are in the repository");
});
