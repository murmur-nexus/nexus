// nexus's own version: parsing, semver precedence and the install command named in a refusal.
import { test } from "node:test";
import assert from "node:assert/strict";

import { compareVersions, installCommand, NEXUS_PACKAGE, parseVersion } from "../src/nexusVersion.js";
import { nexusVersionRefusal, nexusVersionReloadRefusal } from "../src/transit/run/nexusVersionCheck.js";

test("parseVersion accepts MAJOR.MINOR.PATCH with an optional pre-release", () => {
  assert.deepEqual(parseVersion("1.2.3"), { major: 1, minor: 2, patch: 3, prerelease: null });
  assert.deepEqual(parseVersion("0.10.0-rc.1"), { major: 0, minor: 10, patch: 0, prerelease: "rc.1" });
  for (const bad of ["1.2", "1.2.3.4", "01.2.3", "1.02.3", "1.2.03", "v1.2.3", "latest", "", "1.2.3-", "1.2.3-a..b", " 1.2.3"]) {
    assert.equal(parseVersion(bad), null, bad);
  }
});

test("compareVersions follows semver precedence", () => {
  const ordered = ["0.9.9", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.1.0", "1.10.0", "2.0.0"];
  for (let i = 0; i < ordered.length; i++) {
    assert.equal(compareVersions(ordered[i], ordered[i]), 0, ordered[i]);
    for (let j = i + 1; j < ordered.length; j++) {
      assert.ok(compareVersions(ordered[i], ordered[j]) < 0, `${ordered[i]} < ${ordered[j]}`);
      assert.ok(compareVersions(ordered[j], ordered[i]) > 0, `${ordered[j]} > ${ordered[i]}`);
    }
  }
  assert.throws(() => compareVersions("latest", "1.0.0"), /not a version/);
});

test("the package and its install command", () => {
  assert.equal(NEXUS_PACKAGE, "@murmur-nexus/nexus-cli");
  assert.equal(installCommand("1.2.3"), "npm install -g @murmur-nexus/nexus-cli@1.2.3");
});

test("the refusals: null at or above the minimum, without one, and for an unparseable running version", () => {
  const preset = { file: "/p/preset.yaml", minNexusVersion: "1.2.0" };
  assert.equal(nexusVersionRefusal(preset, "1.2.0", "tick"), null);
  assert.equal(nexusVersionRefusal(preset, "1.3.0", "tick"), null);
  assert.equal(nexusVersionRefusal({ ...preset, minNexusVersion: null }, "0.0.1", "tick"), null);
  assert.equal(nexusVersionRefusal(preset, "unknown", "tick"), null);
  assert.equal(nexusVersionReloadRefusal(preset, "unknown", "/p/preset.yaml"), null);
  assert.equal(
    nexusVersionRefusal(preset, "1.1.9", "run"),
    "nexus transit run: this board needs nexus 1.2.0 or later (min_nexus_version in /p/preset.yaml); this is nexus 1.1.9. Install it with: npm install -g @murmur-nexus/nexus-cli@1.2.0. Nothing was dispatched.",
  );
  assert.equal(
    nexusVersionReloadRefusal(preset, "1.2.0-rc.1", "/p/preset.yaml"),
    "nexus transit daemon: the edited preset /p/preset.yaml needs nexus 1.2.0 or later (min_nexus_version); this is nexus 1.2.0-rc.1. Install it with: npm install -g @murmur-nexus/nexus-cli@1.2.0, then start the daemon again. The daemon stops once its runs in flight end; nothing new is dispatched.",
  );
});
