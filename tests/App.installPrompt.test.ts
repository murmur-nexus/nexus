// Coverage for App.doLaunch()'s new branch: an E-RUN-008 ("missing artifacts")
// failure mounts the interactive InstallPromptScreen when stdin is a TTY, and falls
// back to the unmodified, instruct-only ArtifactsMissingScreen otherwise — same as
// every other failure keeps going through ErrorScreen unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";

import { launchApp, resetFakeCapsuleScripts, scriptLaunchError } from "./support/streamHarness.js";

const E_RUN_008_REASON =
  "spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\n" +
  "Captured stderr:\n" +
  "error[E-RUN-008]: missing artifacts: murmur/tool-editor@0.2.0, murmur/hook-memory@0.7.0\n" +
  "  hint: run `mur install` to install all manifest dependencies";

const E_MAN_003_REASON =
  "spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\n" +
  "Captured stderr:\n" +
  "error[E-MAN-003]: manifest is missing required field `name`";

function withStdinTTY<T>(value: boolean | undefined, fn: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
  return fn().finally(() => {
    if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  });
}

test("non-TTY stdin: E-RUN-008 falls back to the unmodified ArtifactsMissingScreen", async () => {
  resetFakeCapsuleScripts();
  scriptLaunchError(new Error(E_RUN_008_REASON));

  await withStdinTTY(false, async () => {
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.ok(appAny.artifactsMissingScreen, "artifactsMissingScreen should be mounted");
    assert.equal(appAny.installPromptScreen, null);
  });
});

test("TTY stdin: E-RUN-008 mounts the interactive InstallPromptScreen instead", async () => {
  resetFakeCapsuleScripts();
  scriptLaunchError(new Error(E_RUN_008_REASON));

  await withStdinTTY(true, async () => {
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.ok(appAny.installPromptScreen, "installPromptScreen should be mounted");
    assert.equal(appAny.artifactsMissingScreen, null);
  });
});

for (const isTTY of [true, false]) {
  test(`stdin.isTTY=${isTTY}: a non-E-RUN-008 failure still only shows ErrorScreen`, async () => {
    resetFakeCapsuleScripts();
    scriptLaunchError(new Error(E_MAN_003_REASON));

    await withStdinTTY(isTTY, async () => {
      const { app } = await launchApp();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const appAny = app as any;
      assert.ok(appAny.errorScreen, "errorScreen should be mounted");
      assert.equal(appAny.artifactsMissingScreen, null);
      assert.equal(appAny.installPromptScreen, null);
    });
  });
}

const E_RUN_003_MISSING_ENTRY_REASON =
  "spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\n" +
  "Captured stderr:\n" +
  "error[E-RUN-003]: murmur.lock missing artifact entry for 'murmur/tool-editor'";

const E_RUN_003_LOCK_VERSION_REASON =
  "spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\n" +
  "Captured stderr:\n" +
  "error[E-RUN-003]: invalid murmur.lock: unsupported lock_version 2 (expected 3) — delete murmur.lock and run `mur install` to regenerate it";

const E_MAN_003_BARE_NAME_REASON =
  "spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\n" +
  "Captured stderr:\n" +
  "error[E-MAN-003]: murmur.yaml: invalid artifact name in 'artifacts[0].name': 'murmur-tool-editor' is not a full artifact name: an artifact is named <scope>/<name>\n" +
  "  hint: name it with its scope: 'murmur/tool-editor' for one Murmur publishes";

test("TTY stdin: an E-RUN-003 lock missing an entry mounts the InstallPromptScreen too", async () => {
  resetFakeCapsuleScripts();
  scriptLaunchError(new Error(E_RUN_003_MISSING_ENTRY_REASON));

  await withStdinTTY(true, async () => {
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.ok(appAny.installPromptScreen, "installPromptScreen should be mounted");
    assert.ok(appAny.installPromptScreen.render(120).join("\n").includes("murmur/tool-editor"));
    assert.equal(appAny.errorScreen, null);
  });
});

test("non-TTY stdin: an E-RUN-003 lock missing an entry falls back to the ArtifactsMissingScreen", async () => {
  resetFakeCapsuleScripts();
  scriptLaunchError(new Error(E_RUN_003_MISSING_ENTRY_REASON));

  await withStdinTTY(false, async () => {
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.ok(appAny.artifactsMissingScreen, "artifactsMissingScreen should be mounted");
    assert.equal(appAny.installPromptScreen, null);
  });
});

test("an E-RUN-003 lock mur install will not repair goes to the ErrorScreen", async () => {
  resetFakeCapsuleScripts();
  scriptLaunchError(new Error(E_RUN_003_LOCK_VERSION_REASON));

  await withStdinTTY(true, async () => {
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.ok(appAny.errorScreen, "errorScreen should be mounted");
    assert.equal(appAny.installPromptScreen, null);
  });
});

test("a local launch mur refuses is explained by a headline above mur's own message", async () => {
  resetFakeCapsuleScripts();
  scriptLaunchError(new Error(E_MAN_003_BARE_NAME_REASON));

  await withStdinTTY(true, async () => {
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows: string[] = (app as any).errorScreen.render(200);
    const headline = rows.indexOf("\x1b[1mThis manifest names an artifact without its scope.\x1b[0m");
    assert.ok(headline > 0, "headline is rendered");
    assert.ok(rows[headline + 1].startsWith("\x1b[31m✗ "), "the reason follows it");
    assert.ok(rows.join("\n").includes("hint: name it with its scope: 'murmur/tool-editor'"));
  });
});
