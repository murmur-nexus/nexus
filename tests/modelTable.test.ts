import { test } from "node:test";
import assert from "node:assert/strict";

import { MODEL_TABLE, API_MODEL_CHOICES, SUBSCRIPTION_MODEL_CHOICE, DEFAULT_MODEL_CHOICE, apiKeyReference } from "../src/modelTable.js";
import type { HttpModelEntry, ProcessModelEntry } from "../src/modelTable.js";

test("anthropic entry drives all six linked fields together", () => {
  const entry = MODEL_TABLE.anthropic as HttpModelEntry;
  assert.equal(entry.transport, "http");
  assert.equal(entry.model, "claude-sonnet-5");
  assert.equal(entry.endpoint, "https://api.anthropic.com");
  assert.equal(apiKeyReference(entry), "${ANTHROPIC_API_KEY}");
  assert.equal(entry.driverArtifact, "murmur/driver-anthropic");
  assert.equal(entry.compactionModel, "claude-sonnet-5");
});

test("openai entry drives all six linked fields together", () => {
  const entry = MODEL_TABLE.openai as HttpModelEntry;
  assert.equal(entry.transport, "http");
  assert.equal(entry.model, "gpt-5.6-luna");
  assert.equal(entry.endpoint, "https://api.openai.com/v1");
  assert.equal(apiKeyReference(entry), "${OPENAI_API_KEY}");
  assert.equal(entry.driverArtifact, "murmur/driver-openai");
  assert.equal(entry.compactionModel, "gpt-5.6-luna");
});

test("the subscription entry names a harness and no provider fields at all", () => {
  const entry = MODEL_TABLE["claude-subscription"] as ProcessModelEntry;
  assert.equal(entry.transport, "process");
  assert.equal(entry.driverArtifact, "murmur/driver-claude-code");
  assert.equal(entry.harnessBinary, "claude");
  assert.equal(entry.loginCommand, "claude auth login");
  assert.equal(entry.notLoggedInText, "Not logged in");
  // Every field that only makes sense when murmur itself calls the provider.
  for (const field of ["model", "endpoint", "apiKeyVar", "compactionModel"]) {
    assert.ok(!(field in entry), `${field} has no meaning under transport: process`);
  }
});

test("S3: the two API entries set thinking enabled; Claude Code sets neither thinking nor effort; none keeps a driver config", () => {
  assert.equal(MODEL_TABLE.anthropic.thinking, "enabled");
  assert.equal(MODEL_TABLE.openai.thinking, "enabled");
  const subscription = MODEL_TABLE["claude-subscription"];
  assert.equal("thinking" in subscription, false, "the harness keeps its own default");
  for (const entry of Object.values(MODEL_TABLE)) {
    assert.equal("effort" in entry, false, `${entry.label}: no entry sets an effort`);
    assert.equal("driverConfig" in entry, false, `${entry.label}: the driver config key is gone`);
  }
});

test("exactly three choices exist, and the two API ones are the table's http entries", () => {
  assert.deepEqual(Object.keys(MODEL_TABLE).sort(), ["anthropic", "claude-subscription", "openai"]);
  assert.deepEqual([...API_MODEL_CHOICES].sort(), ["anthropic", "openai"]);
  for (const choice of API_MODEL_CHOICES) {
    assert.equal(MODEL_TABLE[choice].transport, "http");
  }
  assert.equal(MODEL_TABLE[SUBSCRIPTION_MODEL_CHOICE].transport, "process");
});

test("every process entry says how its harness reports a missing login", () => {
  for (const entry of Object.values(MODEL_TABLE)) {
    if (entry.transport !== "process") continue;
    assert.ok(entry.notLoggedInText.trim().length > 0, `${entry.label} has no notLoggedInText`);
  }
});

test("the fixed non-interactive default is an API entry of the table", () => {
  assert.ok(DEFAULT_MODEL_CHOICE in MODEL_TABLE);
  assert.equal(MODEL_TABLE[DEFAULT_MODEL_CHOICE].transport, "http");
});
