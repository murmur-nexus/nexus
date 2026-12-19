import { test } from "node:test";
import assert from "node:assert/strict";

import { readInferenceTransport } from "../src/inferenceTransport.js";
import { buildManifestYaml } from "../src/manifestTemplate.js";
import { requiredArtifacts } from "../src/manifestTemplate.js";
import type { ManifestValues } from "../src/manifestTemplate.js";

function values(model: ManifestValues["model"]): ManifestValues {
  const artifactVersions = Object.fromEntries(requiredArtifacts(model).map((name) => [name, "1.0.0"]));
  return { name: "c", model, artifactVersions };
}

test("reads the transport out of the manifests nexus itself writes", () => {
  assert.equal(readInferenceTransport(buildManifestYaml(values("anthropic"))), "http");
  assert.equal(readInferenceTransport(buildManifestYaml(values("claude-subscription"))), "process");
});

test("a manifest that declares no transport reads as murmur's own default", () => {
  assert.equal(readInferenceTransport("name: c\ninference:\n  model: gpt-5.6-luna\n"), "http");
  assert.equal(readInferenceTransport("name: c\n"), "http");
  assert.equal(readInferenceTransport(""), "http");
});

test("a quoted value and a later top-level block are both read correctly", () => {
  assert.equal(readInferenceTransport('inference:\n  transport: "process"\n\nlifecycle:\n  conversation: threaded\n'), "process");
  // `transport:` under a different top-level key is not this manifest's transport.
  assert.equal(readInferenceTransport("inference:\n  model: x\nlifecycle:\n  transport: process\n"), "http");
});
