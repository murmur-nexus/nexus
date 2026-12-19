import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { applyLaunchProfileOverlay, detectUnsupportedManifestSyntax } from "../src/manifestOverlay.js";
import type { LaunchProfile } from "../src/launchProfile.js";
import { buildManifestYaml, requiredArtifacts } from "../src/manifestTemplate.js";
import { parse as parseYaml } from "yaml";

function profile(overrides: Partial<LaunchProfile> = {}): LaunchProfile {
  return {
    workdir: "/space/proj",
    filesystemAllow: ["/space/proj", "/space/proj-worktrees"],
    kernelEnforced: true,
    enforcementNote: "kernel-enforced via Landlock (Linux 5.13+)",
    sealed: false,
    ...overrides,
  };
}

const PLAIN_MANIFEST = `name: nexus-default
version: "0.1.0"

capabilities:
  shell:
    allow:
      - bash
  network:
    allow:
      - https://api.anthropic.com
`;

describe("applyLaunchProfileOverlay", () => {
  test("no-change passthrough: agreeing manifest and sealed=false returns changed:false, text untouched", () => {
    const result = applyLaunchProfileOverlay(PLAIN_MANIFEST, profile());
    assert.equal(result.changed, false);
    assert.equal(result.text, PLAIN_MANIFEST);
    assert.equal(result.conflict, undefined);
  });

  test("conflict narrowing: a declared filesystem path outside the profile is dropped, never widening", () => {
    const manifest = `name: x
version: "1.0.0"

capabilities:
  filesystem:
    allow:
      - "/space/proj"
      - "/etc"
`;
    const result = applyLaunchProfileOverlay(manifest, profile());
    assert.equal(result.changed, true);
    assert.ok(result.conflict, "conflict must be set");
    assert.match(result.conflict!, /\/etc/);
    // The effective allow-list in the output must be exactly the profile's — never broader.
    assert.doesNotMatch(result.text, /\/etc/);
    assert.match(result.text, /- \/space\/proj\n\s*- \/space\/proj-worktrees/);
  });

  test("a relative filesystem declaration (resolves under workdir) is never a conflict", () => {
    const manifest = `name: x
version: "1.0.0"

capabilities:
  filesystem:
    allow:
      - "."
`;
    const result = applyLaunchProfileOverlay(manifest, profile());
    assert.equal(result.changed, false);
    assert.equal(result.conflict, undefined);
  });

  test("sealed overlay forces containment: sealed, empties network allow and removes the shell block", () => {
    const result = applyLaunchProfileOverlay(PLAIN_MANIFEST, profile({ sealed: true }));
    assert.equal(result.changed, true);
    assert.match(result.text, /containment: sealed/);
    assert.match(result.text, /network:\n\s*allow: \[\]/);
    // murmur refuses a shell block whose allow list is empty (E-MAN-003).
    assert.doesNotMatch(result.text, /shell:/);
    assert.doesNotMatch(result.text, /- bash/);
    assert.doesNotMatch(result.text, /- https:\/\/api\.anthropic\.com/);
  });

  test("sealed overlay on a manifest with no capabilities block creates one", () => {
    const manifest = "name: bare\nversion: \"1.0.0\"\n";
    const result = applyLaunchProfileOverlay(manifest, profile({ sealed: true }));
    assert.equal(result.changed, true);
    assert.match(result.text, /containment: sealed/);
    assert.match(result.text, /network:\s*\n\s*allow: \[\]/);
    assert.doesNotMatch(result.text, /shell:/);
  });

  test("sealing the manifest nexus writes leaves no shell, no interpreter grant and no executable workdir", () => {
    const values = {
      name: "probe",
      model: "anthropic" as const,
      artifactVersions: Object.fromEntries(requiredArtifacts("anthropic").map((n) => [n, "0.13.0"])),
    };
    const result = applyLaunchProfileOverlay(buildManifestYaml(values), profile({ sealed: true }));
    assert.equal(result.refused, undefined);
    const caps = (parseYaml(result.text) as { capabilities: Record<string, unknown> }).capabilities;
    assert.equal(caps.containment, "sealed");
    assert.deepEqual(caps.network, { allow: [] });
    assert.equal(caps.shell, undefined);
    assert.equal(caps.filesystem, undefined);
    // The call deadline is not a reach grant; sealing keeps it.
    assert.deepEqual(caps.limits, { deadline_seconds: 1200 });
    const again = applyLaunchProfileOverlay(result.text, profile({ sealed: true }));
    assert.equal(again.changed, false);
  });

  test("sealing keeps the rest of a filesystem block and drops only workdir_exec", () => {
    const manifest = `name: x
version: "1.0.0"

capabilities:
  filesystem:
    workdir_exec: true
    read_only:
      - docs
`;
    const result = applyLaunchProfileOverlay(manifest, profile({ sealed: true }));
    assert.doesNotMatch(result.text, /workdir_exec/);
    assert.match(result.text, /filesystem:\n\s*read_only:\n\s*- docs/);
  });

  test("sealed overlay is idempotent: applying twice produces no further change", () => {
    const once = applyLaunchProfileOverlay(PLAIN_MANIFEST, profile({ sealed: true }));
    const twice = applyLaunchProfileOverlay(once.text, profile({ sealed: true }));
    assert.equal(twice.changed, false);
    assert.equal(twice.text, once.text);
  });

  test("flow-style capabilities.filesystem.allow is refused, not silently scanned past", () => {
    const manifest = `name: x
version: "1.0.0"

capabilities:
  filesystem:
    allow: [/space/proj, /etc]
`;
    const result = applyLaunchProfileOverlay(manifest, profile());
    assert.ok(result.refused, "refused must be set");
    assert.equal(result.changed, false);
    assert.equal(result.text, manifest);
    assert.equal(result.conflict, undefined);
  });

  test("non-2-space indentation under capabilities is refused", () => {
    const manifest = `name: x
version: "1.0.0"

capabilities:
   filesystem:
     allow:
       - "/space/proj"
`;
    const result = applyLaunchProfileOverlay(manifest, profile());
    assert.ok(result.refused, "refused must be set");
    assert.equal(result.changed, false);
    assert.equal(result.text, manifest);
  });

  test("a fresh sealed overlay result is never itself refused", () => {
    const result = applyLaunchProfileOverlay(PLAIN_MANIFEST, profile({ sealed: true }));
    assert.equal(result.refused, undefined);
  });

  test("consistent 4-space (even, non-2-space) indentation under capabilities is refused, not silently scanned past", () => {
    const manifest = `name: x
version: "1.0.0"

capabilities:
    filesystem:
        allow:
            - "/space/proj"
`;
    const result = applyLaunchProfileOverlay(
      manifest,
      profile({ filesystemAllow: ["/space/other", "/space/other-worktrees"] }),
    );
    assert.ok(result.refused, "refused must be set");
    assert.equal(result.changed, false);
    assert.equal(result.text, manifest);
    assert.equal(result.conflict, undefined);
  });
});

describe("detectUnsupportedManifestSyntax", () => {
  test("returns undefined for a manifest with no capabilities block", () => {
    assert.equal(detectUnsupportedManifestSyntax("name: x\nversion: \"1.0.0\"\n"), undefined);
  });

  test("returns undefined for the plain manifest fixture", () => {
    assert.equal(detectUnsupportedManifestSyntax(PLAIN_MANIFEST), undefined);
  });

  test("does not flag an empty flow-style list (allow: []), which forceNestedAllow itself writes", () => {
    const manifest = `capabilities:
  containment: sealed
  network:
    allow: []
  shell:
    allow: []
`;
    assert.equal(detectUnsupportedManifestSyntax(manifest), undefined);
  });
});
