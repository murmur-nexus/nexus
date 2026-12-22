// A manifest's own inference settings (manifestInferenceSettings), which a roster member runs
// with where roster.yaml sets nothing. nexus writes no copy of a manifest with another model,
// effort or thinking (ADR 0022): a roster member overrides them in roster.yaml, and the
// overlay that wrote such a copy is gone.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as overlay from "../src/manifestOverlay.js";
import { manifestInferenceSettings } from "../src/transit/preset/index.js";

const FULL = `# The writer capsule.
name: local/writer
version: 0.1.0
inference:
  driver: murmur/driver-claude-code # the harness
  model: sonnet
  effort: medium
  thinking: enabled
  compaction:
    model: haiku
  alternates:
    - { driver: murmur/driver-anthropic, model: claude-sonnet, effort: low }
artifacts:
  - name: murmur/tool-report
    version: 0.9.0
`;

test("manifestInferenceSettings: each value trimmed and non-blank, all null for text that does not parse or has no inference mapping", () => {
  assert.deepEqual(manifestInferenceSettings(FULL), { model: "sonnet", effort: "medium", thinking: "enabled" });
  assert.deepEqual(manifestInferenceSettings("inference:\n  model: ' haiku '\n  effort: ''\n  thinking: 3\n"), { model: "haiku", effort: null, thinking: null });
  const none = { model: null, effort: null, thinking: null };
  for (const text of ["inference: { model: [\n", "name: a\n", "inference: sonnet\n", "- a\n"]) assert.deepEqual(manifestInferenceSettings(text), none, text);
});

test("the inference overlay and the model manifest copy are gone (ADR 0022)", () => {
  const names = Object.keys(overlay);
  // Split so that a plain grep for the removed names over src/ and tests/ finds nothing.
  for (const removed of ["applyInference" + "Override", "modelManifest" + "Path"]) assert.ok(!names.includes(removed), `${removed} is still exported`);
  assert.ok(names.includes("applyMemoryLimitOverride"), "the memory limit overlay stays: the launch copy of a roster uses it");
  const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "transit", "run");
  assert.equal(fs.existsSync(path.join(src, "modelManifest.ts")), false);
});
