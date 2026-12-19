// applyInferenceOverride and modelManifestPath (d3497c63, 6a489f68): the copy of a manifest a
// preset's executor.model, effort and thinking launch, which differs from the original only in
// its inference settings, and the name it is written under beside the original.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse } from "yaml";

import { applyInferenceOverride, modelManifestPath, type InferenceOverride } from "../src/manifestOverlay.js";
import { manifestInferenceSettings } from "../src/transit/preset/index.js";
import { manifestInferenceAt, prepareInferenceManifest } from "../src/transit/run/modelManifest.js";

/** The override a preset that sets only `model` makes. */
const only = (model: string): InferenceOverride => ({ model, effort: null, thinking: null });
const overrideModel = (text: string, model: string) => applyInferenceOverride(text, only(model));
const prepareModel = (manifest: string, model: string) => prepareInferenceManifest(manifest, only(model));

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-model-manifest-")));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

const BLOCK = `# The writer capsule.
name: local/writer
version: 0.1.0
inference:
  driver: murmur/driver-claude-code # the harness
  model: sonnet
  system_prompt_file: prompt.md
  compaction:
    model: haiku
  alternates:
    - { driver: murmur/driver-anthropic, model: claude-sonnet }
artifacts:
  - name: murmur/tool-report
    version: 0.9.0
`;

test("block style: only inference.model changes; comments, other keys, compaction.model and alternates are kept", () => {
  const r = overrideModel(BLOCK, "opus");
  assert.equal(r.changed, true);
  assert.equal(r.refused, undefined);
  assert.equal(r.text, BLOCK.replace("  model: sonnet\n", "  model: opus\n"));
  const before = parse(BLOCK) as Record<string, Record<string, unknown>>;
  const after = parse(r.text) as Record<string, Record<string, unknown>>;
  assert.deepEqual(after, { ...before, inference: { ...before.inference, model: "opus" } });
});

test("flow style: inference: { model: a, … } stays flow-style with the new model", () => {
  const text = "name: local/a\nversion: 0.1.0\ninference: { model: a, transport: process }\n";
  const r = overrideModel(text, "claude-haiku-4-5");
  assert.equal(r.changed, true);
  assert.equal(r.text, "name: local/a\nversion: 0.1.0\ninference: { model: claude-haiku-4-5, transport: process }\n");
});

test("an inference block with no model gets one; a quoted model keeps its quotes", () => {
  const added = overrideModel("name: local/a\ninference:\n  driver: murmur/driver-anthropic\n", "haiku");
  assert.deepEqual(parse(added.text), { name: "local/a", inference: { driver: "murmur/driver-anthropic", model: "haiku" } });
  const quoted = overrideModel('inference:\n  model: "sonnet"\n', "opus");
  assert.equal(quoted.text, 'inference:\n  model: "opus"\n');
});

test("a model id YAML would read as another type is written so it parses back as a string", () => {
  for (const id of ["4", "1.5", "true", "null"]) {
    const r = overrideModel("inference:\n  model: sonnet\n", id);
    assert.equal((parse(r.text) as { inference: { model: unknown } }).inference.model, id, r.text);
  }
});

test("the same model is no change: the original text comes back", () => {
  const r = overrideModel(BLOCK, "sonnet");
  assert.deepEqual(r, { text: BLOCK, changed: false });
});

test("refused, text unchanged: not YAML, a top level that is not a mapping, no inference, a scalar inference", () => {
  const cases: [string, RegExp][] = [
    ["name: local/a\ninference: { model: [\n", /^manifest is not valid YAML \(/],
    ["- name: local/a\n", /^manifest's top level is not a mapping/],
    ["plain text\n", /^manifest's top level is not a mapping/],
    ["name: local/a\nversion: 0.1.0\n", /^manifest has no inference: block, so it runs no model$/],
    ["name: local/a\ninference:\n", /^manifest has no inference: block, so it runs no model$/],
    ["name: local/a\ninference: sonnet\n", /^manifest's inference is not a mapping, so its model cannot be set$/],
    ["name: local/a\ninference: [sonnet]\n", /^manifest's inference is not a mapping, so its model cannot be set$/],
  ];
  for (const [text, refused] of cases) {
    const r = overrideModel(text, "opus");
    assert.equal(r.changed, false, text);
    assert.equal(r.text, text);
    assert.match(r.refused ?? "", refused, text);
    assert.ok(!(r.refused ?? "").includes("\n"), "one line");
  }
});

test("modelManifestPath: <dir>/<stem>.nexus-model-<12 hex>.yaml beside the manifest, from the copy's text", () => {
  const copy = overrideModel(BLOCK, "opus").text;
  const yaml = modelManifestPath("/p/capsules/writer/murmur.yaml", copy);
  assert.match(yaml, /^\/p\/capsules\/writer\/murmur\.nexus-model-[0-9a-f]{12}\.yaml$/);
  const hash = yaml.slice(-17, -5);
  assert.equal(modelManifestPath("/p/capsules/judge.yml", copy), `/p/capsules/judge.nexus-model-${hash}.yaml`);
  assert.equal(modelManifestPath("/p/capsules/judge", copy), `/p/capsules/judge.nexus-model-${hash}.yaml`);
  // Only one trailing .yaml or .yml comes off.
  assert.equal(modelManifestPath("/p/a.yaml.yaml", copy), `/p/a.yaml.nexus-model-${hash}.yaml`);
  // Deterministic, and a different text gets a different name.
  assert.equal(modelManifestPath("/p/capsules/writer/murmur.yaml", copy), yaml);
  assert.notEqual(modelManifestPath("/p/capsules/writer/murmur.yaml", overrideModel(BLOCK, "haiku").text), yaml);
});

// ── prepareModel: the file the engine and resume launch ─────────────

test("prepareModel writes the copy once, reuses it, rewrites a copy whose text differs, and never writes the original", () => {
  const manifest = path.join(DIR, "writer.yaml");
  fs.writeFileSync(manifest, BLOCK);
  const first = prepareModel(manifest, "opus");
  assert.equal(first.ok, true);
  const copy = first.ok ? first.manifestPath : "";
  const settings = { model: "sonnet", effort: null, thinking: null };
  assert.deepEqual(first, { ok: true, manifestPath: modelManifestPath(manifest, overrideModel(BLOCK, "opus").text), copy: true, manifest: settings });
  assert.equal(fs.readFileSync(copy, "utf8"), overrideModel(BLOCK, "opus").text);
  const mtime = fs.statSync(copy).mtimeMs;
  assert.deepEqual(prepareModel(manifest, "opus"), first);
  assert.equal(fs.statSync(copy).mtimeMs, mtime, "reused, not rewritten");
  fs.writeFileSync(copy, "clobbered\n");
  assert.deepEqual(prepareModel(manifest, "opus"), first);
  assert.equal(fs.readFileSync(copy, "utf8"), overrideModel(BLOCK, "opus").text);
  // The manifest's own model: the original, no copy.
  assert.deepEqual(prepareModel(manifest, "sonnet"), { ok: true, manifestPath: manifest, copy: false, manifest: settings });
  assert.equal(fs.readFileSync(manifest, "utf8"), BLOCK);
  assert.deepEqual(fs.readdirSync(DIR).filter((n) => n.endsWith(".tmp")), []);
});

test("prepareModel: every run preparing the same copy gets the same file (in-process; across processes the rename over the target is atomic)", async () => {
  const manifest = path.join(DIR, "pair.yaml");
  fs.writeFileSync(manifest, BLOCK);
  const results = await Promise.all([0, 1, 2, 3].map(async () => prepareModel(manifest, "haiku")));
  const paths = new Set(results.map((r) => (r.ok ? r.manifestPath : r.reason)));
  assert.equal(paths.size, 1);
  assert.equal(fs.readFileSync([...paths][0], "utf8"), overrideModel(BLOCK, "haiku").text);
});

test("prepareModel refuses with a reason naming no path: an unreadable manifest, one with no inference block", () => {
  const missing = prepareModel(path.join(DIR, "missing.yaml"), "opus");
  assert.equal(missing.ok, false);
  assert.match(missing.ok ? "" : missing.reason, /ENOENT/);
  const plain = path.join(DIR, "plain.yaml");
  fs.writeFileSync(plain, "name: local/p\n");
  assert.deepEqual(prepareModel(plain, "opus"), { ok: false, reason: "manifest has no inference: block, so it runs no model" });
});

// ── effort and thinking (6a489f68) ──────────────────────────────────────────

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

const o = (model: string | null, effort: string | null, thinking: string | null): InferenceOverride => ({ model, effort, thinking });

test("S3: each override against a manifest with model, effort and thinking; compaction, alternates, comments and other keys are kept", () => {
  const before = parse(FULL) as { inference: Record<string, unknown> } & Record<string, unknown>;
  const rest = { compaction: before.inference.compaction, alternates: before.inference.alternates };
  // [override, the three values after (undefined = removed), changed]
  const rows: [InferenceOverride, [string, string | undefined, string | undefined], boolean][] = [
    [o("haiku", null, null), ["haiku", undefined, undefined], true],
    [o("haiku", "high", null), ["haiku", "high", undefined], true],
    [o("haiku", null, "disabled"), ["haiku", undefined, "disabled"], true],
    [o(null, "high", null), ["sonnet", "high", "enabled"], true],
    [o(null, null, "disabled"), ["sonnet", "medium", "disabled"], true],
    [o(null, "medium", "enabled"), ["sonnet", "medium", "enabled"], false],
    [o("sonnet", "medium", "enabled"), ["sonnet", "medium", "enabled"], false],
    [o("sonnet", null, null), ["sonnet", undefined, undefined], true],
  ];
  for (const [override, [model, effort, thinking], changed] of rows) {
    const label = JSON.stringify(override);
    const r = applyInferenceOverride(FULL, override);
    assert.equal(r.refused, undefined, label);
    assert.equal(r.changed, changed, label);
    if (!changed) assert.equal(r.text, FULL, label);
    const after = parse(r.text) as { inference: Record<string, unknown> } & Record<string, unknown>;
    assert.equal(after.inference.model, model, label);
    assert.equal(after.inference.effort, effort, label);
    assert.equal(after.inference.thinking, thinking, label);
    assert.equal("effort" in after.inference, effort !== undefined, label);
    assert.equal("thinking" in after.inference, thinking !== undefined, label);
    assert.deepEqual({ compaction: after.inference.compaction, alternates: after.inference.alternates }, rest, label);
    assert.equal(after.inference.driver, "murmur/driver-claude-code", label);
    assert.deepEqual(after.artifacts, before.artifacts, label);
    assert.ok(r.text.startsWith("# The writer capsule.\n"), label);
    assert.ok(r.text.includes("driver: murmur/driver-claude-code # the harness"), label);
  }
});

test("S3: only the changed lines differ in block style", () => {
  assert.equal(applyInferenceOverride(FULL, o(null, "high", null)).text, FULL.replace("  effort: medium\n", "  effort: high\n"));
  assert.equal(
    applyInferenceOverride(FULL, o("haiku", null, null)).text,
    FULL.replace("  model: sonnet\n  effort: medium\n  thinking: enabled\n", "  model: haiku\n"),
  );
  // A manifest with no effort or thinking gains them after its other keys.
  const added = applyInferenceOverride(BLOCK, o(null, "low", "enabled"));
  assert.equal(added.changed, true);
  assert.deepEqual(manifestInferenceSettings(added.text), { model: "sonnet", effort: "low", thinking: "enabled" });
  // A model alone on a manifest with neither has nothing to remove.
  assert.equal(applyInferenceOverride(BLOCK, o("sonnet", null, null)).changed, false);
});

test("flow style stays flow style when effort and thinking are set or removed", () => {
  const text = "name: local/a\ninference: { model: a, effort: medium, thinking: enabled, transport: process }\n";
  assert.equal(
    applyInferenceOverride(text, o(null, "low", "disabled")).text,
    "name: local/a\ninference: { model: a, effort: low, thinking: disabled, transport: process }\n",
  );
  assert.equal(applyInferenceOverride(text, o("b", null, null)).text, "name: local/a\ninference: { model: b, transport: process }\n");
});

test("an effort word YAML would read as another type is written so it parses back as a string", () => {
  for (const word of ["1", "true", "null", "0x10"]) {
    const r = applyInferenceOverride(FULL, o(null, word, null));
    assert.equal((parse(r.text) as { inference: { effort: unknown } }).inference.effort, word, r.text);
  }
});

test("effort and thinking are refused as model is: not YAML, no inference block, a scalar inference", () => {
  for (const text of ["name: local/a\ninference: { model: [\n", "name: local/a\n", "name: local/a\ninference: sonnet\n"]) {
    const r = applyInferenceOverride(text, o(null, "low", "enabled"));
    assert.equal(r.changed, false, text);
    assert.equal(r.text, text);
    assert.ok(r.refused !== undefined, text);
  }
});

test("two different overrides give two different copies", () => {
  const draft = modelManifestPath("/p/w/murmur.yaml", applyInferenceOverride(FULL, o(null, "low", null)).text);
  const check = modelManifestPath("/p/w/murmur.yaml", applyInferenceOverride(FULL, o(null, "high", "enabled")).text);
  assert.notEqual(draft, check);
  for (const p of [draft, check]) assert.match(p, /^\/p\/w\/murmur\.nexus-model-[0-9a-f]{12}\.yaml$/);
});

test("manifestInferenceSettings: each value trimmed and non-blank, all null for text that does not parse or has no inference mapping", () => {
  assert.deepEqual(manifestInferenceSettings(FULL), { model: "sonnet", effort: "medium", thinking: "enabled" });
  assert.deepEqual(manifestInferenceSettings("inference:\n  model: ' haiku '\n  effort: ''\n  thinking: 3\n"), { model: "haiku", effort: null, thinking: null });
  const none = { model: null, effort: null, thinking: null };
  for (const text of ["inference: { model: [\n", "name: a\n", "inference: sonnet\n", "- a\n"]) assert.deepEqual(manifestInferenceSettings(text), none, text);
});

test("prepareInferenceManifest returns what the original set; an effort-only copy keeps the model; manifestInferenceAt reads the original", () => {
  const manifest = path.join(DIR, "full.yaml");
  fs.writeFileSync(manifest, FULL);
  const settings = { model: "sonnet", effort: "medium", thinking: "enabled" };
  const low = prepareInferenceManifest(manifest, o(null, "low", null));
  assert.ok(low.ok);
  assert.equal(low.copy, true);
  assert.deepEqual(low.manifest, settings);
  assert.deepEqual(manifestInferenceSettings(fs.readFileSync(low.manifestPath, "utf8")), { model: "sonnet", effort: "low", thinking: "enabled" });
  // Unchanged: the original, with what it set.
  assert.deepEqual(prepareInferenceManifest(manifest, o(null, "medium", null)), { ok: true, manifestPath: manifest, copy: false, manifest: settings });
  assert.equal(fs.readFileSync(manifest, "utf8"), FULL);
  assert.deepEqual(manifestInferenceAt(manifest), settings);
  assert.deepEqual(manifestInferenceAt(path.join(DIR, "absent.yaml")), { model: null, effort: null, thinking: null });
});
