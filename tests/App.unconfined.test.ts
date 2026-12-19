// `nexus --unconfined` through a real App on a fake capsule: what the launch is given
// with and without the flag, the banner built from what mur reports for the session,
// the header's scope line, a reattach to a capsule mur lists as unconfined, and mur's
// refusal of a manifest that declares a containment floor.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AchievedContainment } from "murmur-sdk-ts";
import { SessionScreen, buildScopeLines } from "../src/screens/SessionScreen.js";
import { WARNING_BG } from "../src/components/WarningMessage.js";
import { containmentBanner } from "../src/unconfined.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { parseKey } from "../src/tui/keys.js";
import { stripAnsi } from "../src/tui/index.js";
import {
  launchApp,
  runScenario,
  resetFakeCapsuleScripts,
  scriptContainment,
  scriptEvents,
  scriptLaunchError,
  getLastLaunchOptions,
  getLastLaunchManifestPath,
  getLastLaunchHome,
  getLastLaunchFilesystemAllow,
} from "./support/streamHarness.js";

const SCOPE_WARNINGS = [
  "Filesystem scope narrowed",
  "Manifest overlay could not be applied",
];
const REQUESTED_SCOPE = "scope: none — launched with --unconfined: no filesystem scope";
const REPORTED_SCOPE = "scope: none — mur reports this session unconfined";
// An unconfined launch adds murmur/hook-command-guard to a manifest that declares no
// command guard, and refuses one whose artifacts: it cannot edit (App.commandGuard.test.ts).
// These manifests declare one already, so the launches here install nothing.
const GUARD_DECLARED = `artifacts:
  - name: local/hook-command-guard
    runtime: hook
    version: "0.1.0"
    config: {}
`;
const ETC_MANIFEST = `name: local/unconfined-test
version: 0.1.0
${GUARD_DECLARED}capabilities:
  filesystem:
    allow:
      - /etc
`;

function project(manifest = ETC_MANIFEST): { dir: string; manifestPath: string } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-unconfined-app-")));
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, manifest);
  return { dir, manifestPath };
}

// showWarning() runs inside doLaunch(), before a test can reach the instance.
async function launchCapturing(
  appOptions: Parameters<typeof launchApp>[0],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ app: any; tui: any; warnings: string[] }> {
  const warnings: string[] = [];
  const original = SessionScreen.prototype.showWarning;
  SessionScreen.prototype.showWarning = function (title: string, detail: string) {
    warnings.push(title);
    return original.call(this, title, detail);
  };
  try {
    const { app, tui } = await launchApp(appOptions);
    return { app, tui, warnings };
  } finally {
    SessionScreen.prototype.showWarning = original;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stop(app: any): void {
  if (app.aliveTimer) clearInterval(app.aliveTimer);
  app.aliveTimer = null;
  for (const unregister of app.unregisterBindings?.splice(0) ?? []) unregister();
}

/** The banner rows of a frame, as one line of text, or null when there are none. */
function bannerIn(frame: string[]): string | null {
  const rows = frame.filter((line) => line.startsWith(WARNING_BG));
  if (rows.length === 0) return null;
  return rows.map((row) => stripAnsi(row).replace(/^\s*(⚠\s)?/, "").trimEnd()).join(" ");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function headerText(app: any): string {
  return app.sessionScreen.renderCapsuleHeaderLines().map(stripAnsi).join("\n");
}

describe("S1: --unconfined launches as the operator", () => {
  test("no overlay, no MURMUR_FILESYSTEM_ALLOW change, no host folders asked, unconfined: true to the SDK", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { dir, manifestPath } = project();
    const homeBefore = process.env.HOME;
    const allowBefore = process.env.MURMUR_FILESYSTEM_ALLOW;

    let hostPathAsks = 0;
    const { app, warnings } = await launchCapturing({
      manifestPath,
      workdir: dir,
      unconfined: true,
      readHostPaths: async () => {
        hostPathAsks++;
        return { kind: "reported" as const, paths: [] };
      },
    });
    stop(app);

    assert.deepEqual(getLastLaunchOptions(), { workdir: dir, detached: true, unconfined: true });
    assert.equal(hostPathAsks, 0, "no host folders are asked for an unconfined launch");
    assert.equal(getLastLaunchManifestPath(), manifestPath);
    assert.equal(fs.existsSync(path.join(dir, "murmur.nexus-launch.yaml")), false);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), ETC_MANIFEST);
    assert.equal(getLastLaunchHome(), homeBefore);
    assert.equal(getLastLaunchFilesystemAllow(), allowBefore);
    assert.equal(process.env.HOME, homeBefore);
    assert.equal(process.env.MURMUR_FILESYSTEM_ALLOW, allowBefore);
    for (const title of SCOPE_WARNINGS) assert.ok(!warnings.includes(title), `${title} in ${JSON.stringify(warnings)}`);
    assert.deepEqual(app.scope, { kind: "unconfined", requested: true });
  });
});

describe("S2: without the flag a launch is what it was", () => {
  test("the same options, the same HOME, the two-path scope, the overlay, and no banner", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { dir, manifestPath } = project();

    const { app, warnings } = await launchCapturing({ manifestPath, workdir: dir });
    stop(app);

    const options = getLastLaunchOptions()!;
    assert.deepEqual(options, { workdir: dir, detached: true });
    assert.equal("unconfined" in options, false);
    assert.equal(getLastLaunchHome(), process.env.HOME);
    assert.equal(getLastLaunchFilesystemAllow(), `${dir}:${dir}-worktrees`);
    assert.equal(getLastLaunchManifestPath(), path.join(dir, "murmur.nexus-launch.yaml"));
    assert.ok(fs.existsSync(path.join(dir, "murmur.nexus-launch.yaml")));
    assert.ok(warnings.includes("Filesystem scope narrowed"), JSON.stringify(warnings));
    assert.equal(bannerIn(app.sessionScreen.render(80)), null);
    assert.equal(app.scope.kind, "local");
  });
});

describe("S3: mur reports the --unconfined session unconfined", () => {
  const BANNER = containmentBanner(true, { reported: true, unconfined: true });

  test("the banner is in the live frame after launch, with the slash menu and the config overlay open; the header says no scope", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    scriptContainment({ reported: true, unconfined: true });
    const { dir, manifestPath } = project();
    const { app, tui } = await launchApp({ manifestPath, workdir: dir, unconfined: true });
    try {
      assert.equal(bannerIn(app.sessionScreen.render(80)), BANNER);
      assert.ok(headerText(app).replace(/[│\s]+/g, " ").includes(REQUESTED_SCOPE), headerText(app));
      assert.deepEqual(buildScopeLines(app.scope), [REQUESTED_SCOPE]);

      tui.focusedComponent.handleInput(parseKey("/"));
      const withMenu = app.sessionScreen.render(80);
      assert.ok(withMenu.map(stripAnsi).some((l: string) => l.includes("/help")), "the slash menu is open");
      assert.equal(bannerIn(withMenu), BANNER);

      app.sessionScreen.showConfigOverlay(DEFAULT_CONFIG, () => {});
      assert.equal(bannerIn(app.sessionScreen.render(80)), BANNER);
    } finally {
      stop(app);
    }
  });

  test("the banner stays through a turn, while it runs and after it settles", async () => {
    resetFakeCapsuleScripts();
    scriptContainment({ reported: true, unconfined: true });
    const { dir, manifestPath } = project();
    const result = await runScenario(
      [
        { type: "TaskStatusUpdateEvent", taskId: "tsk_u", status: { state: "working" } },
        { type: "TaskTextOutputEvent", taskId: "tsk_u", text: "hi", final: true },
        { type: "TaskStatusUpdateEvent", taskId: "tsk_u", status: { state: "completed" } },
      ],
      "hello",
      300,
      { manifestPath, workdir: dir, unconfined: true },
    );
    assert.equal(bannerIn(result.finalLiveFrame), BANNER);

    // Mid-turn: a task that never settles keeps the working line up.
    resetFakeCapsuleScripts();
    scriptContainment({ reported: true, unconfined: true });
    scriptEvents([{ type: "TaskStatusUpdateEvent", taskId: "tsk_w", status: { state: "working" } }]);
    const { app } = await launchApp({ manifestPath, workdir: dir, unconfined: true });
    try {
      app.handleSend("keep going");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.ok(app.sessionScreen.turnActive || app.sessionScreen.liveTask, "a turn is running");
      assert.equal(bannerIn(app.sessionScreen.render(80)), BANNER);
    } finally {
      app.sessionScreen.clearLiveTask();
      stop(app);
    }
  });

  test("the banner is one row on the warning palette, and the input's click span moves down with it", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    scriptContainment({ reported: true, unconfined: true });
    const { dir, manifestPath } = project();
    const { app } = await launchApp({ manifestPath, workdir: dir, unconfined: true });
    try {
      const screen = app.sessionScreen;
      const frame = screen.render(80);
      const rows = frame.filter((line: string) => line.startsWith(WARNING_BG));
      assert.equal(rows.length, 1, frame.join("\n"));
      for (const row of rows) assert.ok(row.endsWith("\x1b[0m"));
      assert.equal(bannerIn(frame), BANNER);
      const withBanner = screen.inputSpan.start;

      screen.setContainmentBanner(null);
      screen.render(80);
      assert.equal(screen.inputSpan.start, withBanner - rows.length);
    } finally {
      stop(app);
    }
  });

  test("the banner shows while the window watches", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    scriptContainment({ reported: true, unconfined: true });
    const { dir, manifestPath } = project();
    const { app } = await launchApp({ manifestPath, workdir: dir, unconfined: true });
    try {
      app.sessionScreen.setWatch({ phase: "watching", member: "worker", requestPending: false });
      const frame = app.sessionScreen.render(80);
      assert.equal(app.sessionScreen.inputSpan, null, "the watch line replaces the input");
      assert.equal(bannerIn(frame), BANNER);
    } finally {
      stop(app);
    }
  });
});

describe("S4: the flag was given but mur does not report the session unconfined", () => {
  const cases: Array<AchievedContainment | undefined> = [
    { reported: true, unconfined: false },
    { reported: false, reason: "listing-failed", detail: "mur ps --json exited 2" },
    { reported: false, reason: "not-listed", detail: "mur ps --json does not list this session" },
    { reported: false, reason: "no-unconfined-key", detail: "this mur prints no unconfined key" },
    undefined,
  ];
  for (const reported of cases) {
    test(`banner for ${JSON.stringify(reported) ?? "no report"}`, async () => {
      resetFakeCapsuleScripts();
      scriptEvents([]);
      scriptContainment(reported);
      const { dir, manifestPath } = project();
      const { app } = await launchApp({ manifestPath, workdir: dir, unconfined: true });
      try {
        const expected = containmentBanner(true, reported);
        assert.ok(expected?.startsWith("--unconfined was asked for, but mur "));
        assert.equal(bannerIn(app.sessionScreen.render(80)), expected);
        if (reported && !reported.reported) {
          assert.ok(expected!.includes(`(${reported.reason}): ${reported.detail}`));
        }
      } finally {
        stop(app);
      }
    });
  }
});

describe("S5: mur reports unconfined a session nexus launched without the flag", () => {
  test("the banner is the same without the flag, the header says so, and the launch inputs are S2's", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    scriptContainment({ reported: true, unconfined: true });
    const { dir, manifestPath } = project();
    const { app } = await launchApp({ manifestPath, workdir: dir });
    try {
      const banner = bannerIn(app.sessionScreen.render(80));
      assert.equal(banner, containmentBanner(false, { reported: true, unconfined: true }));
      assert.deepEqual(app.scope, { kind: "unconfined", requested: false });
      assert.ok(headerText(app).replace(/[│\s]+/g, " ").includes(REPORTED_SCOPE), headerText(app));

      const options = getLastLaunchOptions()!;
      assert.deepEqual(options, { workdir: dir, detached: true });
      assert.equal("unconfined" in options, false);
      assert.equal(getLastLaunchHome(), process.env.HOME);
      assert.equal(getLastLaunchFilesystemAllow(), `${dir}:${dir}-worktrees`);
      assert.equal(getLastLaunchManifestPath(), path.join(dir, "murmur.nexus-launch.yaml"));
    } finally {
      stop(app);
    }
  });
});

describe("S8: reattaching to a capsule mur lists", () => {
  const base = { url: "http://127.0.0.1:40999", sessionId: "ses_attached", pid: 4821, processStart: "1" };

  test("listed unconfined: the S5 banner and the reported scope line", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { dir, manifestPath } = project();
    const { app } = await launchApp({ attach: { ...base, unconfined: true }, workdir: dir, manifestPath });
    try {
      assert.equal(bannerIn(app.sessionScreen.render(80)), containmentBanner(false, { reported: true, unconfined: true }));
      assert.deepEqual(app.scope, { kind: "unconfined", requested: false });
    } finally {
      stop(app);
    }
  });

  test("listed without unconfined: no banner, the scope as before", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { dir, manifestPath } = project();
    const { app } = await launchApp({ attach: { ...base }, workdir: dir, manifestPath });
    try {
      assert.equal(bannerIn(app.sessionScreen.render(80)), null);
      assert.equal(app.scope.kind, "local");
    } finally {
      stop(app);
    }
  });
});

describe("S12: mur refuses --unconfined over a declared containment floor", () => {
  test("the error screen carries mur's E-RUN-059 and the manifest is left as it was", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const manifest = `name: local/floor-test
version: 0.1.0
${GUARD_DECLARED}capabilities:
  containment: advisory
  filesystem:
    allow:
      - /etc
`;
    const { dir, manifestPath } = project(manifest);
    scriptLaunchError(new Error("error[E-RUN-059]: --unconfined is refused: advisory in the manifest's capabilities.containment"));
    const { app } = await launchApp({ manifestPath, workdir: dir, unconfined: true });
    try {
      assert.ok(app.errorScreen, "the launch ends on the error screen");
      const text = app.errorScreen.render(120).map(stripAnsi).join("\n");
      assert.ok(text.includes("E-RUN-059"), text);
      assert.equal(fs.readFileSync(manifestPath, "utf8"), manifest);
      assert.equal(fs.existsSync(path.join(dir, "murmur.nexus-launch.yaml")), false);
      assert.deepEqual(getLastLaunchOptions(), { workdir: dir, detached: true, unconfined: true });
    } finally {
      stop(app);
    }
  });
});
