import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { detectMissingArtifacts, buildInstallInstruction, registryUnreachable, resolveInstallCwd } from "../src/artifactSetup.js";

const REAL_STDERR =
  "spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\n" +
  "Captured stderr:\n" +
  "error[E-RUN-008]: missing artifacts: murmur/tool-editor@0.6.0, murmur/hook-memory@0.7.0, ana/driver-x@2.0.0\n" +
  "  hint: run `mur install` to install all manifest dependencies";

test("detectMissingArtifacts extracts the artifact list from mur's real E-RUN-008 line", () => {
  const artifacts = detectMissingArtifacts(REAL_STDERR);
  assert.deepEqual(artifacts, ["murmur/tool-editor@0.6.0", "murmur/hook-memory@0.7.0", "ana/driver-x@2.0.0"]);
});

test("detectMissingArtifacts names the one entry an E-RUN-003 says the lock is missing", () => {
  const reason =
    "spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\n" +
    "Captured stderr:\n" +
    "error[E-RUN-003]: murmur.lock missing artifact entry for 'murmur/tool-editor'";
  assert.deepEqual(detectMissingArtifacts(reason), ["murmur/tool-editor"]);
});

test("detectMissingArtifacts returns null for an E-RUN-003 lock mur install would not repair", () => {
  const reason =
    "Captured stderr:\n" +
    "error[E-RUN-003]: invalid murmur.lock: unsupported lock_version 2 (expected 3) — delete murmur.lock and run `mur install` to regenerate it";
  assert.equal(detectMissingArtifacts(reason), null);
});

test("detectMissingArtifacts returns null for an E-MAN-003 manifest-loading failure", () => {
  const reason =
    "spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\n" +
    "Captured stderr:\n" +
    "error[E-MAN-003]: manifest is missing required field `name`";
  assert.equal(detectMissingArtifacts(reason), null);
});

test("detectMissingArtifacts returns null for a plain transport error", () => {
  const reason = "Could not reach the capsule: connect ECONNREFUSED 127.0.0.1:4000";
  assert.equal(detectMissingArtifacts(reason), null);
});

test("detectMissingArtifacts returns null for an unrelated spawnCapsule stderr wrapper", () => {
  const reason =
    "spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\n" +
    "Captured stderr:\n" +
    "error[E-CFG-001]: could not resolve $ANTHROPIC_API_KEY";
  assert.equal(detectMissingArtifacts(reason), null);
});

test("buildInstallInstruction is a bare `mur install` when the manifest is in the working directory", () => {
  const cwd = "/home/user/project";
  const manifestPath = path.join(cwd, "murmur.yaml");
  assert.equal(buildInstallInstruction(manifestPath, cwd), "mur install");
});

test("buildInstallInstruction is a bare `mur install` for a relative manifest path resolving into cwd", () => {
  const cwd = "/home/user/project";
  assert.equal(buildInstallInstruction("murmur.yaml", cwd), "mur install");
});

test("buildInstallInstruction cds into the manifest's directory when it differs from cwd", () => {
  const cwd = "/home/user/project";
  const manifestPath = "/tmp/alt/murmur.yaml";
  assert.equal(buildInstallInstruction(manifestPath, cwd), "cd /tmp/alt && mur install");
});

test("buildInstallInstruction never includes a --manifest flag", () => {
  const cwd = "/home/user/project";
  for (const manifestPath of [path.join(cwd, "murmur.yaml"), "/tmp/alt/murmur.yaml"]) {
    assert.ok(!buildInstallInstruction(manifestPath, cwd).includes("--manifest"));
  }
});

test("buildInstallInstruction never names --registry", () => {
  const cwd = "/home/user/project";
  for (const manifestPath of [path.join(cwd, "murmur.yaml"), "/tmp/alt/murmur.yaml"]) {
    assert.ok(!buildInstallInstruction(manifestPath, cwd).includes("--registry"));
  }
});

test("resolveInstallCwd returns the manifest's directory, matching buildInstallInstruction's cd target", () => {
  const cwd = "/home/user/project";
  assert.equal(resolveInstallCwd("/tmp/alt/murmur.yaml", cwd), "/tmp/alt");
  assert.equal(resolveInstallCwd("murmur.yaml", cwd), cwd);
});

// mur's output for `mur install murmur/tool-github` with the source unreachable.
const REGISTRY_UNREACHABLE =
  "error[E-REG-006]: could not look up murmur/tool-github: github:murmur-nexus/murmur-artifacts did not answer — request failed: io: Connection refused\n" +
  "  hint: the source's answer is shown above; fix the source or its credentials and retry\n";

test("registryUnreachable is true for an E-REG-006 the source did not answer", () => {
  assert.equal(registryUnreachable(REGISTRY_UNREACHABLE), true);
});

test("registryUnreachable is false for an E-REG-006 that carries GitHub's rate limit", () => {
  const rateLimited =
    "error[E-REG-006]: could not look up murmur/tool-github: github:murmur-nexus/murmur-artifacts answered 403: API rate limit exceeded for 203.0.113.7\n";
  assert.equal(registryUnreachable(rateLimited), false);
});

test("registryUnreachable is false for a missing-artifacts refusal", () => {
  assert.equal(registryUnreachable(REAL_STDERR), false);
});
