import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { worktreeSiblingPath, detectKernelEnforcement, buildLaunchProfile } from "../src/launchProfile.js";

describe("worktreeSiblingPath", () => {
  test("is the repo directory name suffixed with -worktrees, as a sibling", () => {
    assert.equal(
      worktreeSiblingPath("/work/nexus"),
      "/work/nexus-worktrees",
    );
  });

  test("works for a nested workdir too", () => {
    assert.equal(
      worktreeSiblingPath("/home/user/projects/my-repo"),
      "/home/user/projects/my-repo-worktrees",
    );
  });
});

describe("detectKernelEnforcement", () => {
  test("linux 5.13+ is kernel-enforced, naming Landlock", () => {
    const result = detectKernelEnforcement("linux", "5.13.0-generic");
    assert.equal(result.kernelEnforced, true);
    assert.match(result.enforcementNote, /Landlock/);
  });

  test("linux above 5.13 (e.g. 6.x) is kernel-enforced", () => {
    const result = detectKernelEnforcement("linux", "6.2.0-39-generic");
    assert.equal(result.kernelEnforced, true);
    assert.match(result.enforcementNote, /Landlock/);
  });

  test("linux below 5.13 is not kernel-enforced, and does not claim protection", () => {
    const result = detectKernelEnforcement("linux", "5.10.0-generic");
    assert.equal(result.kernelEnforced, false);
    assert.match(result.enforcementNote, /convention only/);
    assert.doesNotMatch(result.enforcementNote, /^enforced/i);
  });

  test("a non-linux platform (e.g. darwin) is never claimed as kernel-enforced", () => {
    const result = detectKernelEnforcement("darwin", "23.1.0");
    assert.equal(result.kernelEnforced, false);
    assert.match(result.enforcementNote, /no kernel filesystem-enforcement equivalent/);
  });
});

describe("buildLaunchProfile", () => {
  test("filesystemAllow is exactly [workdir, worktreeSibling] — never wider", () => {
    const profile = buildLaunchProfile("/work/nexus", {
      sealed: false,
      platform: "linux",
      release: "6.2.0",
    });
    assert.deepEqual(profile.filesystemAllow, [
      "/work/nexus",
      "/work/nexus-worktrees",
    ]);
    assert.equal(profile.sealed, false);
    assert.equal(profile.kernelEnforced, true);
  });

  test("carries the sealed flag through untouched", () => {
    const profile = buildLaunchProfile("/tmp/x", { sealed: true, platform: "darwin", release: "23.1.0" });
    assert.equal(profile.sealed, true);
    assert.equal(profile.kernelEnforced, false);
  });
});
