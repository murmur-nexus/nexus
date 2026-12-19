// The browser tool through a real App on a fake capsule: PATH at launch() with and
// without the tool, contained and unconfined; the wizard's warning reaching the session;
// and `/config`'s Browser tool row adding the tool with a fake install. Every home is a
// temp folder: no test touches the real ~/.nexus.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import { nexusBinDir } from "../src/browserDetect.js";
import type { BrowserDetection, BrowserFound } from "../src/browserDetect.js";
import { BROWSER_TOOL_ARTIFACT } from "../src/artifactNames.js";
import { manifestHasBrowserTool } from "../src/manifestBrowserTool.js";
import { overlayManifestPath } from "../src/manifestOverlay.js";
import type { InstallArtifactFn } from "../src/scaffold.js";
import { stripAnsi } from "../src/tui/index.js";
import { keyEvent } from "./support/keyTerminal.js";
import { launchApp, resetFakeCapsuleScripts, scriptEvents, getLastLaunchPath, getLaunchCallCount } from "./support/streamHarness.js";

// An unconfined launch adds murmur/hook-command-guard to a manifest that has none; these
// declare one, so no launch here installs anything it was not asked to.
const BASE = `name: local/browser-app
version: 0.1.0
artifacts:
  - name: local/hook-command-guard
    runtime: hook
    version: "0.1.0"
    config: {}
EXTRA
capabilities:
  shell:
    allow:
      - bash
`;
const WITH_BROWSER = BASE.replace("EXTRA\n", `  - name: ${BROWSER_TOOL_ARTIFACT}\n    runtime: tool\n    version: "0.4.2"\n`);
const WITHOUT_BROWSER = BASE.replace("EXTRA\n", "");

function tmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function project(manifest: string): { dir: string; manifestPath: string; home: string } {
  const dir = tmp("nexus-browser-app-");
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, manifest);
  const home = tmp("nexus-browser-home-");
  return { dir, manifestPath, home };
}

function withBin(home: string): string {
  const bin = nexusBinDir(home);
  fs.mkdirSync(bin, { recursive: true });
  return bin;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stop(app: any): void {
  if (app.aliveTimer) clearInterval(app.aliveTimer);
  app.aliveTimer = null;
  for (const unregister of app.unregisterBindings?.splice(0) ?? []) unregister();
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe("PATH at launch()", () => {
  for (const unconfined of [false, true]) {
    const how = unconfined ? "unconfined" : "contained";

    test(`${how}: a manifest declaring the browser tool launches with ~/.nexus/bin first, and PATH is restored after`, async (t) => {
      resetFakeCapsuleScripts();
      scriptEvents([]);
      const { dir, manifestPath, home } = project(WITH_BROWSER);
      const bin = withBin(home);
      const before = process.env.PATH;
      let detects = 0;
      const { app } = await launchApp({
        manifestPath,
        workdir: dir,
        browserHome: home,
        detectBrowser: () => {
          detects++;
          return { kind: "none", hint: "h" };
        },
        ...(unconfined ? { unconfined: true } : {}),
      });
      t.after(() => stop(app));
      stop(app);
      assert.equal(getLaunchCallCount() > 0, true);
      assert.equal(getLastLaunchPath(), [bin, ...(before ?? "").split(path.delimiter).filter((e) => e !== "" && e !== bin)].join(path.delimiter));
      assert.equal(process.env.PATH, before);
      assert.equal(detects, 0, "no detection at launch");
    });

    test(`${how}: a manifest without the browser tool launches with PATH as it was`, async (t) => {
      resetFakeCapsuleScripts();
      scriptEvents([]);
      const { dir, manifestPath, home } = project(WITHOUT_BROWSER);
      withBin(home);
      const before = process.env.PATH;
      const { app } = await launchApp({ manifestPath, workdir: dir, browserHome: home, ...(unconfined ? { unconfined: true } : {}) });
      t.after(() => stop(app));
      stop(app);
      assert.equal(getLastLaunchPath(), before);
      assert.equal(process.env.PATH, before);
    });
  }

  test("the tool declared but no ~/.nexus/bin: PATH as it was", async (t) => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { dir, manifestPath, home } = project(WITH_BROWSER);
    const before = process.env.PATH;
    const { app } = await launchApp({ manifestPath, workdir: dir, browserHome: home });
    t.after(() => stop(app));
    stop(app);
    assert.equal(getLastLaunchPath(), before);
    assert.equal(fs.existsSync(path.join(home, ".nexus")), false);
  });
});

test("the wizard's Browser tool not added warning reaches the session's launch warnings", async (t) => {
  resetFakeCapsuleScripts();
  scriptEvents([]);
  const { dir, manifestPath, home } = project(WITHOUT_BROWSER);
  const warnings: string[] = [];
  const original = SessionScreen.prototype.showWarning;
  SessionScreen.prototype.showWarning = function (title: string, detail: string) {
    warnings.push(`${title}: ${detail}`);
    return original.call(this, title, detail);
  };
  try {
    const { app } = await launchApp({ runWizard: true, workdir: dir, browserHome: home });
    t.after(() => stop(app));
    assert.equal(getLaunchCallCount(), 0, "the wizard is showing; nothing launched yet");
    app.continueAfterWizard(manifestPath, { warnings: [{ title: "Browser tool not added", detail: "mur install failed. This session has no browser; /config offers it again." }] });
    await settle();
    stop(app);
    assert.ok(warnings.some((w) => w.startsWith("Browser tool not added: mur install failed.")), JSON.stringify(warnings));
    assert.equal(app.pendingWizardWarnings.length, 0, "handed on once");
  } finally {
    SessionScreen.prototype.showWarning = original;
  }
});

describe("/config Browser tool row", () => {
  function found(home: string): BrowserFound {
    const target = path.join(home, "hs", "chrome-headless-shell");
    return {
      kind: "found",
      label: "Chrome's headless shell",
      program: target,
      grant: "chromium",
      link: { name: "chromium", target },
      runtimeDirs: [path.dirname(target), "/proc", "/sys", "/etc/fonts", "/usr/share/fonts"],
    };
  }

  // Wide, so a hint holding a temp path is never cut at the overlay's width - 6,
  // however long TMPDIR is.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function overlayText(app: any): string {
    return app.sessionScreen.render(400).map(stripAnsi).join("\n");
  }

  test("offer → on: installs with the fake mur, splices the original manifest (not the overlay copy), places the link, says it applies next launch", async (t) => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { dir, manifestPath, home } = project(WITHOUT_BROWSER);
    fs.writeFileSync(path.join(dir, "instructions.md"), "# x\n\nmine\n\n## Model\n\nm\n");
    const calls: { name: string; cwd: string }[] = [];
    const install: InstallArtifactFn = async (name, cwd) => {
      calls.push({ name, cwd });
      fs.writeFileSync(path.join(cwd, "murmur.lock"), `lock_version: 3\nartifacts:\n- name: ${name}\n  resolved_version: 0.4.2\n`);
      return { code: 0, signal: null };
    };
    let detects = 0;
    const f = found(home);
    const { app } = await launchApp({
      manifestPath,
      workdir: dir,
      browserHome: home,
      installArtifact: install,
      detectBrowser: (): BrowserDetection => {
        detects++;
        return f;
      },
    });
    t.after(() => stop(app));
    const overlayCopy = overlayManifestPath(manifestPath);
    const overlayBefore = fs.existsSync(overlayCopy) ? fs.readFileSync(overlayCopy, "utf8") : undefined;
    assert.equal(detects, 0);

    app.openConfig();
    assert.equal(detects, 1, "detection runs when /config opens");
    assert.ok(overlayText(app).includes("Browser tool"));
    const overlay = app.sessionScreen.overlay;
    overlay.handleInput(keyEvent("up")); // wraps to the browser row
    assert.ok(overlayText(app).includes(`Found Chrome's headless shell at ${f.program}`));
    overlay.handleInput(keyEvent("right"));
    await settle();
    stop(app);

    assert.deepEqual(calls, [{ name: BROWSER_TOOL_ARTIFACT, cwd: dir }]);
    const text = fs.readFileSync(manifestPath, "utf8");
    assert.ok(manifestHasBrowserTool(text));
    assert.match(text, /\n {6}- chromium\n/);
    assert.match(text, /\n {2}resources:\n {4}memory_bytes: 274877906944\n/);
    assert.ok(fs.readFileSync(path.join(dir, "instructions.md"), "utf8").includes("## A browser"));
    assert.equal(fs.readlinkSync(path.join(nexusBinDir(home), "chromium")), f.link!.target);
    if (overlayBefore !== undefined) assert.equal(fs.readFileSync(overlayCopy, "utf8"), overlayBefore);
    const shown = overlayText(app);
    assert.ok(shown.includes("added to murmur.yaml; takes effect at the next launch"), shown);
  });

  test("a failed install shows failed with the warning's detail, and the manifest is unchanged", async (t) => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { dir, manifestPath, home } = project(WITHOUT_BROWSER);
    const f = found(home);
    const { app } = await launchApp({
      manifestPath,
      workdir: dir,
      browserHome: home,
      installArtifact: async (_name, _cwd, onOutput) => {
        onOutput("error: nothing fits this platform\n");
        return { code: 1, signal: null };
      },
      detectBrowser: () => f,
    });
    t.after(() => stop(app));
    app.openConfig();
    const overlay = app.sessionScreen.overlay;
    overlay.handleInput(keyEvent("up"));
    overlay.handleInput(keyEvent("right"));
    await settle();
    stop(app);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), WITHOUT_BROWSER);
    assert.ok(overlayText(app).includes("nothing fits this platform"), overlayText(app));
    assert.equal(fs.existsSync(path.join(nexusBinDir(home), "chromium")), false);
  });

  test("a manifest that declares the tool shows declared, and detection does not run", async (t) => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { dir, manifestPath, home } = project(WITH_BROWSER);
    let detects = 0;
    const { app } = await launchApp({ manifestPath, workdir: dir, browserHome: home, detectBrowser: () => (detects++, { kind: "none", hint: "h" }) });
    t.after(() => stop(app));
    app.openConfig();
    app.sessionScreen.overlay.handleInput(keyEvent("up"));
    stop(app);
    assert.equal(detects, 0);
    assert.ok(overlayText(app).includes("murmur.yaml declares murmur/tool-browser"));
  });

  test("needs-mur: not available with its hint, and on does nothing", async (t) => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { dir, manifestPath, home } = project(WITHOUT_BROWSER);
    const hint = "The browser tool needs a mur whose `mur version` lists murmur:process, and the mur on PATH does not.";
    const calls: string[] = [];
    const { app } = await launchApp({
      manifestPath,
      workdir: dir,
      browserHome: home,
      installArtifact: async (name) => (calls.push(name), { code: 0, signal: null }),
      detectBrowser: () => ({ kind: "needs-mur", hint }),
    });
    t.after(() => stop(app));
    app.openConfig();
    const overlay = app.sessionScreen.overlay;
    overlay.handleInput(keyEvent("up"));
    overlay.handleInput(keyEvent("right"));
    overlay.handleInput(keyEvent(" "));
    await settle();
    const shown = overlayText(app);
    assert.ok(shown.includes("not available"), shown);
    assert.ok(shown.includes(hint), shown);
    assert.deepEqual(calls, []);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), WITHOUT_BROWSER);
    assert.equal(fs.existsSync(path.join(home, ".nexus")), false);
  });

  test("a local/tool-browser shows declared, detection does not run, and launch puts ~/.nexus/bin first", async (t) => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { dir, manifestPath, home } = project(BASE.replace("EXTRA\n", `  - name: local/tool-browser\n    runtime: tool\n    version: "0.2.0"\n`));
    const bin = withBin(home);
    const before = process.env.PATH;
    let detects = 0;
    const { app } = await launchApp({ manifestPath, workdir: dir, browserHome: home, detectBrowser: () => (detects++, { kind: "none", hint: "h" }) });
    t.after(() => stop(app));
    assert.equal(getLastLaunchPath(), [bin, ...(before ?? "").split(path.delimiter).filter((e) => e !== "" && e !== bin)].join(path.delimiter));
    assert.equal(process.env.PATH, before);
    app.openConfig();
    app.sessionScreen.overlay.handleInput(keyEvent("up"));
    assert.equal(detects, 0);
    assert.ok(overlayText(app).includes("murmur.yaml declares local/tool-browser; remove it there by hand"), overlayText(app));
  });

  test("a --url session has no Browser tool row", async (t) => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    let detects = 0;
    const { app } = await launchApp({ url: "http://127.0.0.1:9", detectBrowser: () => (detects++, { kind: "none", hint: "h" }) });
    t.after(() => stop(app));
    app.openConfig();
    stop(app);
    assert.equal(detects, 0);
    assert.ok(!overlayText(app).includes("Browser tool"));
  });
});
