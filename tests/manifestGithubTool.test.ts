import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  githubToolInstallWarning,
  manifestHasGithubTool,
  reconcileGithubTool,
  resolveGithubToolVersion,
  removeGithubToolFromInstructions,
  removeGithubToolFromLock,
  removeGithubToolFromManifest,
} from "../src/manifestGithubTool.js";
import type { InstallRunResult } from "../src/installRunner.js";

const BASE_MANIFEST = `name: test-capsule
version: "1.0.0"

artifacts:
  - name: murmur/driver-claude-code
    runtime: driver
    version: "0.2.0"
  - name: murmur/tool-editor
    runtime: tool
    version: "0.5.0"

capabilities:
  env:
    allow:
      - HOME
      - PATH

inference:
  transport: process
`;

const BASE_INSTRUCTIONS = `# test-capsule

Some intro text.

## Reviewing your own changes with git

Prefer read-only git.

## Model

This capsule talks to something.
`;

const REPO = { owner: "acme", name: "widgets" };

describe("reconcileGithubTool", () => {
  test("gains the entry and instructions section when a repo is detected and the token resolves", () => {
    const result = reconcileGithubTool({
      manifestText: BASE_MANIFEST,
      instructionsText: BASE_INSTRUCTIONS,
      repo: REPO,
      tokenResolves: true,
      version: "0.2.0",
    });
    assert.equal(result.changed, true);
    assert.ok(manifestHasGithubTool(result.manifestText));
    assert.match(result.manifestText, /repo: acme\/widgets/);
    assert.match(result.manifestText, /version: "0\.2\.0"/);
    assert.ok(result.instructionsText.includes("## Pushing and opening pull requests"));
    // The entry precedes the instructions section only in the sense that both are
    // added together; within instructions.md the section itself sits before Model.
    assert.ok(result.instructionsText.indexOf("## Pushing and opening pull requests") < result.instructionsText.indexOf("## Model"));
  });

  test("writes the entry under its scoped name, murmur/tool-github", () => {
    const result = reconcileGithubTool({
      manifestText: BASE_MANIFEST,
      instructionsText: BASE_INSTRUCTIONS,
      repo: REPO,
      tokenResolves: true,
      version: "0.2.0",
    });
    assert.match(result.manifestText, /^  - name: murmur\/tool-github$/m);
    assert.doesNotMatch(result.manifestText, /^  - name: tool-github$/m);
  });

  test("recognises an existing 'murmur/tool-github' entry rather than adding a second one", () => {
    const manifest = BASE_MANIFEST.replace(
      "\ncapabilities:",
      `  - name: murmur/tool-github\n    runtime: tool\n    version: "0.2.0"\n    config:\n      config_version: 1\n      repo: acme/widgets\n\ncapabilities:`,
    );
    const result = reconcileGithubTool({
      manifestText: manifest,
      instructionsText: BASE_INSTRUCTIONS,
      repo: REPO,
      tokenResolves: true,
      version: "0.2.0",
    });
    assert.equal(result.changed, false);
    assert.equal(result.manifestText, manifest);
    assert.ok(manifestHasGithubTool(manifest));
  });

  for (const name of ["tool-github", "acme/tool-github", "local/nexus-tool-github"]) {
    test(`does not take a '${name}' entry for the GitHub tool`, () => {
      const manifest = BASE_MANIFEST.replace(
        "\ncapabilities:",
        `  - name: ${name}\n    runtime: tool\n    version: "0.2.0"\n\ncapabilities:`,
      );
      assert.equal(manifestHasGithubTool(manifest), false);
      assert.equal(removeGithubToolFromManifest(manifest).changed, false);
      const lock = `lock_version: 3\nartifacts:\n- name: ${name}\n  resolved_version: 0.2.0\n`;
      assert.equal(removeGithubToolFromLock(lock).changed, false);
    });
  }

  test("adds nothing when no version was pinned", () => {
    const result = reconcileGithubTool({
      manifestText: BASE_MANIFEST,
      instructionsText: BASE_INSTRUCTIONS,
      repo: REPO,
      tokenResolves: true,
      version: undefined,
    });
    assert.equal(result.changed, false);
    assert.equal(result.manifestText, BASE_MANIFEST);
    assert.equal(result.instructionsText, BASE_INSTRUCTIONS);
  });

  test("adds the entry but does not double an existing pushing/PR section", () => {
    const instructions = BASE_INSTRUCTIONS.replace(
      "## Model",
      "## Pushing and opening pull requests\n\nA hand-written section.\n\n## Model",
    );
    const result = reconcileGithubTool({
      manifestText: BASE_MANIFEST,
      instructionsText: instructions,
      repo: REPO,
      tokenResolves: true,
      version: "0.2.0",
    });
    assert.equal(result.changed, true);
    assert.ok(manifestHasGithubTool(result.manifestText));
    assert.equal(result.instructionsText, instructions);
  });

  test("an old local/nexus-tool-github entry is not the GitHub tool, and survives a reconcile byte for byte", () => {
    const oldEntry =
      "  - name: local/nexus-tool-github\n    runtime: tool\n    version: \"0.2.0\"\n    gateway:\n" +
      "      endpoint: https://api.github.com\n      api_key: ${NEXUS_GITHUB_TOKEN}\n    config:\n" +
      "      config_version: 1\n      repo: acme/widgets\n";
    const manifest = BASE_MANIFEST.replace("\ncapabilities:", `${oldEntry}\ncapabilities:`);
    assert.equal(manifestHasGithubTool(manifest), false);

    for (const version of [undefined, "0.2.0"]) {
      const result = reconcileGithubTool({
        manifestText: manifest,
        instructionsText: BASE_INSTRUCTIONS,
        repo: REPO,
        tokenResolves: true,
        version,
      });
      assert.ok(result.manifestText.includes(oldEntry), `version ${version}`);
      assert.equal(removeGithubToolFromManifest(manifest).text, manifest);
    }
  });

  test("keeps the entry when the token later stops resolving — never removes it", () => {
    const withEntry = reconcileGithubTool({
      manifestText: BASE_MANIFEST,
      instructionsText: BASE_INSTRUCTIONS,
      repo: REPO,
      tokenResolves: true,
      version: "0.2.0",
    });

    const result = reconcileGithubTool({
      manifestText: withEntry.manifestText,
      instructionsText: withEntry.instructionsText,
      repo: REPO,
      tokenResolves: false,
      version: "0.2.0",
    });

    assert.equal(result.changed, false);
    assert.equal(result.manifestText, withEntry.manifestText);
    assert.ok(manifestHasGithubTool(result.manifestText));
  });

  test("updates only config.repo's value in place when the remote changes", () => {
    const withEntry = reconcileGithubTool({
      manifestText: BASE_MANIFEST,
      instructionsText: BASE_INSTRUCTIONS,
      repo: REPO,
      tokenResolves: true,
      version: "0.2.0",
    });

    const newRepo = { owner: "acme", name: "gadgets" };
    const result = reconcileGithubTool({
      manifestText: withEntry.manifestText,
      instructionsText: withEntry.instructionsText,
      repo: newRepo,
      tokenResolves: true,
      version: "0.2.0",
    });

    assert.equal(result.changed, true);
    assert.match(result.manifestText, /repo: acme\/gadgets/);
    assert.ok(!result.manifestText.includes("acme/widgets"));

    // Every other line is untouched.
    const before = withEntry.manifestText.split("\n");
    const after = result.manifestText.split("\n");
    assert.equal(before.length, after.length);
    let diffCount = 0;
    for (let i = 0; i < before.length; i++) {
      if (before[i] !== after[i]) diffCount++;
    }
    assert.equal(diffCount, 1);
  });

  test("is a byte-for-byte no-op when nothing needs to move", () => {
    const withEntry = reconcileGithubTool({
      manifestText: BASE_MANIFEST,
      instructionsText: BASE_INSTRUCTIONS,
      repo: REPO,
      tokenResolves: true,
      version: "0.2.0",
    });

    const result = reconcileGithubTool({
      manifestText: withEntry.manifestText,
      instructionsText: withEntry.instructionsText,
      repo: REPO,
      tokenResolves: true,
      version: "0.2.0",
    });

    assert.equal(result.changed, false);
    assert.equal(result.manifestText, withEntry.manifestText);
    assert.equal(result.instructionsText, withEntry.instructionsText);
  });

  test("no repo and no token: a manifest without the entry stays untouched", () => {
    const result = reconcileGithubTool({
      manifestText: BASE_MANIFEST,
      instructionsText: BASE_INSTRUCTIONS,
      repo: undefined,
      tokenResolves: false,
      version: "0.2.0",
    });
    assert.equal(result.changed, false);
    assert.equal(result.manifestText, BASE_MANIFEST);
    assert.equal(result.instructionsText, BASE_INSTRUCTIONS);
  });
});

describe("removeGithubToolFromManifest / removeGithubToolFromInstructions / removeGithubToolFromLock", () => {
  test("add then remove round-trips back to the original manifest and instructions text", () => {
    const added = reconcileGithubTool({
      manifestText: BASE_MANIFEST,
      instructionsText: BASE_INSTRUCTIONS,
      repo: REPO,
      tokenResolves: true,
      version: "0.2.0",
    });

    const manifestRemoved = removeGithubToolFromManifest(added.manifestText);
    assert.equal(manifestRemoved.changed, true);
    assert.equal(manifestRemoved.text, BASE_MANIFEST);
    assert.equal(manifestHasGithubTool(manifestRemoved.text), false);

    const instructionsRemoved = removeGithubToolFromInstructions(added.instructionsText);
    assert.equal(instructionsRemoved.changed, true);
    assert.equal(instructionsRemoved.text, BASE_INSTRUCTIONS);
  });

  test("removing from a manifest/instructions without the entry is a no-op", () => {
    const manifestResult = removeGithubToolFromManifest(BASE_MANIFEST);
    assert.equal(manifestResult.changed, false);
    assert.equal(manifestResult.text, BASE_MANIFEST);

    const instructionsResult = removeGithubToolFromInstructions(BASE_INSTRUCTIONS);
    assert.equal(instructionsResult.changed, false);
    assert.equal(instructionsResult.text, BASE_INSTRUCTIONS);
  });

  test("removes the murmur.lock entry, leaving the other entries untouched", () => {
    const lock = `lock_version: 3
artifacts:
- name: murmur/driver-claude-code
  resolved_version: 0.2.0
  sha256:
    any: aaa
- name: murmur/tool-github
  resolved_version: 0.2.0
  sha256:
    any: bbb
- name: murmur/tool-editor
  resolved_version: 0.5.0
  sha256:
    any: ccc
`;
    const result = removeGithubToolFromLock(lock);
    assert.equal(result.changed, true);
    assert.ok(!result.text.includes("tool-github"));
    assert.ok(result.text.includes("murmur/driver-claude-code"));
    assert.ok(result.text.includes("murmur/tool-editor"));
  });

  test("removing from a lock without the entry is a no-op", () => {
    const lock = `lock_version: 3\nartifacts:\n- name: murmur/tool-editor\n  resolved_version: 0.5.0\n  sha256:\n    any: ccc\n`;
    const result = removeGithubToolFromLock(lock);
    assert.equal(result.changed, false);
    assert.equal(result.text, lock);
  });
});

// mur's output for `mur install murmur/tool-github` with the source unreachable.
const REGISTRY_UNREACHABLE =
  "error[E-REG-006]: could not look up murmur/tool-github: github:murmur-nexus/murmur-artifacts did not answer — request failed: io: Connection refused\n" +
  "  hint: the source's answer is shown above; fix the source or its credentials and retry\n";

const PINNED_LOCK = `lock_version: 3
artifacts:
- name: murmur/tool-github
  resolved_version: 0.2.0
  sha256:
    any: abc
  origin: operator
`;

function tmpProject(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexus-gh-resolve-"));
}

describe("resolveGithubToolVersion", () => {
  test("installs murmur/tool-github once and reads back the version mur pinned", async () => {
    const dir = tmpProject();
    const calls: [string, string][] = [];
    const result = await resolveGithubToolVersion(dir, async (name, cwd, onOutput) => {
      calls.push([name, cwd]);
      fs.writeFileSync(path.join(cwd, "murmur.lock"), PINNED_LOCK);
      onOutput("Installed murmur/tool-github@0.2.0 from github:murmur-nexus/murmur-artifacts\n");
      return { code: 0, signal: null };
    });
    assert.deepEqual(result, { ok: true, version: "0.2.0" });
    assert.deepEqual(calls, [["murmur/tool-github", dir]]);
  });

  test("a non-zero exit fails with everything mur printed", async () => {
    const result = await resolveGithubToolVersion(tmpProject(), async (_name, _cwd, onOutput) => {
      onOutput(REGISTRY_UNREACHABLE);
      return { code: 1, signal: null };
    });
    assert.deepEqual(result, { ok: false, output: REGISTRY_UNREACHABLE });
  });

  test("a signal fails too", async () => {
    const result = await resolveGithubToolVersion(tmpProject(), async () => ({ code: null, signal: "SIGTERM" }) as InstallRunResult);
    assert.deepEqual(result, { ok: false, output: "" });
  });

  test("a spawn that rejects fails with its message", async () => {
    const result = await resolveGithubToolVersion(tmpProject(), async () => {
      throw new Error("spawn mur ENOENT");
    });
    assert.deepEqual(result, { ok: false, output: "", spawnError: "spawn mur ENOENT" });
  });

  test("exit 0 with no lock entry fails, saying so", async () => {
    const dir = tmpProject();
    const result = await resolveGithubToolVersion(dir, async (_name, _cwd, onOutput) => {
      onOutput("done\n");
      return { code: 0, signal: null };
    });
    assert.deepEqual(result, {
      ok: false,
      output: "done\n\nmur install exited 0 but murmur.lock has no entry for murmur/tool-github",
    });
  });
});

describe("githubToolInstallWarning", () => {
  const RETRY = "Nexus tries again the next time it launches here.";

  test("names mur that could not start", () => {
    assert.deepEqual(githubToolInstallWarning({ output: "", spawnError: "spawn mur ENOENT" }), {
      title: "GitHub tool not added",
      detail: `\`mur\` could not be started (spawn mur ENOENT), so this session cannot push or open pull requests. ${RETRY}`,
    });
  });

  test("names GitHub's rate limit, even inside an E-REG-006", () => {
    const output =
      "error[E-REG-006]: could not look up murmur/tool-github: github:murmur-nexus/murmur-artifacts answered 403: API rate limit exceeded for 203.0.113.7\n";
    assert.deepEqual(githubToolInstallWarning({ output }), {
      title: "GitHub tool not added",
      detail: `\`mur install murmur/tool-github\` hit GitHub's rate limit, so this session cannot push or open pull requests. ${RETRY}`,
    });
  });

  test("names a registry that could not be reached", () => {
    assert.deepEqual(githubToolInstallWarning({ output: REGISTRY_UNREACHABLE }), {
      title: "GitHub tool not added",
      detail: `The artifact registry could not be reached, so murmur/tool-github was not installed and this session cannot push or open pull requests. ${RETRY}`,
    });
  });

  test("otherwise quotes mur's explained failure, or its last line, or says it printed nothing", () => {
    const fail = (output: string): string => githubToolInstallWarning({ output }).detail;
    const prefix = "`mur install murmur/tool-github` failed, so this session cannot push or open pull requests:";
    assert.equal(
      fail("error[E-REG-001]: no version of murmur/tool-github fits WIT level 3\n"),
      `${prefix} No published version of this artifact fits the installed mur. ${RETRY}`,
    );
    assert.equal(fail("resolving\nsomething broke\n\n"), `${prefix} something broke. ${RETRY}`);
    assert.equal(fail(""), `${prefix} mur printed nothing. ${RETRY}`);
  });
});
