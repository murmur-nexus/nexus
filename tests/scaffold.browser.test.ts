// The scaffold with an accepted browser: installed after the required artifacts, written
// into murmur.yaml and instructions.md; a failed install or a refused link leaves it out
// without failing the scaffold; and with no browser the scaffold is exactly what it was.
// Every home is a temp folder.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scaffoldCapsule } from "../src/scaffold.js";
import type { InstallArtifactFn, ScaffoldProgress } from "../src/scaffold.js";
import { buildGitignore, buildInstructionsMd, buildManifestYaml, requiredArtifacts } from "../src/manifestTemplate.js";
import { BROWSER_TOOL_ARTIFACT } from "../src/artifactNames.js";
import { nexusBinDir } from "../src/browserDetect.js";
import type { BrowserFound } from "../src/browserDetect.js";
import type { ModelChoice } from "../src/modelTable.js";

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-scaffold-browser-")));
}

function versionFor(name: string): string {
  if (name.endsWith("/hook-diff-summary")) return "0.13.2";
  if (name === BROWSER_TOOL_ARTIFACT) return "0.4.2";
  return "0.2.5";
}

// Stands in for `mur install <name>`: appends the lock entry mur would write, or fails.
function fakeInstall(opts: { failOn?: string; spawnOn?: string } = {}): { install: InstallArtifactFn; calls: string[] } {
  const calls: string[] = [];
  const install: InstallArtifactFn = async (name, cwd, onOutput) => {
    calls.push(name);
    if (name === opts.spawnOn) throw new Error("spawn mur ENOENT");
    if (name === opts.failOn) {
      onOutput("error[E-REG-001]: no version of murmur/tool-browser fits this platform\n");
      return { code: 1, signal: null };
    }
    const lock = path.join(cwd, "murmur.lock");
    if (!fs.existsSync(lock)) fs.writeFileSync(lock, "lock_version: 3\nartifacts:\n");
    fs.appendFileSync(lock, `- name: ${name}\n  resolved_version: ${versionFor(name)}\n`);
    return { code: 0, signal: null };
  };
  return { install, calls };
}

function found(target: string): BrowserFound {
  return {
    kind: "found",
    label: "Chrome's headless shell",
    program: target,
    grant: "chromium",
    link: { name: "chromium", target },
    runtimeDirs: [path.dirname(target), "/proc", "/sys", "/etc/fonts", "/usr/share/fonts"],
  };
}

function expectedValues(model: ModelChoice) {
  return {
    name: "cap",
    model,
    artifactVersions: Object.fromEntries(requiredArtifacts(model).map((n) => [n, versionFor(n)])),
  };
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

describe("accepted", () => {
  for (const model of ["anthropic", "claude-subscription"] as const) {
    test(`${model}: the link, then the tool installed after every required artifact, written into both files`, async () => {
      const dir = tmp();
      const home = tmp();
      const f = found("/opt/hs/chrome-headless-shell");
      const { install, calls } = fakeInstall();
      const progress: ScaffoldProgress[] = [];

      const result = await scaffoldCapsule(dir, { name: "cap", model, browser: f }, { installArtifact: install, home, onProgress: (p) => progress.push(p) });

      assert.equal(result.status, "written");
      if (result.status !== "written") return;
      assert.equal(result.browserNotAdded, undefined);
      assert.deepEqual(calls, [...requiredArtifacts(model), BROWSER_TOOL_ARTIFACT]);
      assert.deepEqual(progress.slice(-2), [
        { kind: "resolving", name: BROWSER_TOOL_ARTIFACT },
        { kind: "resolved", name: BROWSER_TOOL_ARTIFACT, version: "0.4.2" },
      ]);
      assert.equal(fs.readlinkSync(path.join(nexusBinDir(home), "chromium")), "/opt/hs/chrome-headless-shell");
      const browser = { version: "0.4.2", grant: "chromium" as const, runtimeDirs: f.runtimeDirs };
      assert.equal(fs.readFileSync(path.join(dir, "murmur.yaml"), "utf8"), buildManifestYaml({ ...expectedValues(model), browser }));
      assert.equal(fs.readFileSync(path.join(dir, "instructions.md"), "utf8"), buildInstructionsMd({ ...expectedValues(model), browser }));
      assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), buildGitignore({ browser: true }));
    });
  }

  test("an existing .gitignore gains /.tool-browser/ (and /logs/) once; one that covers both is left alone", async () => {
    {
      const dir = tmp();
      fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules\n");
      await scaffoldCapsule(dir, { name: "cap", model: "anthropic", browser: found("/opt/hs/chs") }, { installArtifact: fakeInstall().install, home: tmp() });
      assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), "node_modules\n\n# Nexus\n/logs/\n/.tool-browser/\n");
    }
    {
      const dir = tmp();
      fs.writeFileSync(path.join(dir, ".gitignore"), "logs/\n.tool-browser/\n");
      await scaffoldCapsule(dir, { name: "cap", model: "anthropic", browser: found("/opt/hs/chs") }, { installArtifact: fakeInstall().install, home: tmp() });
      assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), "logs/\n.tool-browser/\n");
    }
  });

  test("a browser with no link (a name on PATH) places nothing under the home", async () => {
    const dir = tmp();
    const home = tmp();
    const mac: BrowserFound = { kind: "found", label: "google-chrome", program: "/usr/local/bin/google-chrome", grant: "google-chrome", runtimeDirs: [] };
    const result = await scaffoldCapsule(dir, { name: "cap", model: "anthropic", browser: mac }, { installArtifact: fakeInstall().install, home });
    assert.equal(result.status, "written");
    assert.equal(fs.existsSync(path.join(home, ".nexus")), false);
    assert.match(fs.readFileSync(path.join(dir, "murmur.yaml"), "utf8"), /\n {6}- google-chrome\n/);
  });
});

describe("failed", () => {
  for (const [name, opts] of [["install exits non-zero", { failOn: BROWSER_TOOL_ARTIFACT }], ["mur cannot start", { spawnOn: BROWSER_TOOL_ARTIFACT }]] as const) {
    test(`${name}: written without the browser, the link removed, the reason handed on`, async () => {
      const dir = tmp();
      const home = tmp();
      const result = await scaffoldCapsule(dir, { name: "cap", model: "anthropic", browser: found("/opt/hs/chs") }, { installArtifact: fakeInstall(opts).install, home });
      assert.equal(result.status, "written");
      if (result.status !== "written") return;
      assert.ok(result.browserNotAdded);
      if ("spawnOn" in opts) assert.match(result.browserNotAdded.spawnError ?? "", /ENOENT/);
      else assert.match(result.browserNotAdded.output, /E-REG-001/);
      assert.equal(isLink(path.join(nexusBinDir(home), "chromium")), false);
      assert.equal(fs.readFileSync(path.join(dir, "murmur.yaml"), "utf8"), buildManifestYaml(expectedValues("anthropic")));
      assert.equal(fs.readFileSync(path.join(dir, "instructions.md"), "utf8"), buildInstructionsMd(expectedValues("anthropic")));
      assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), buildGitignore());
    });
  }

  test("a failed add leaves an existing .gitignore as it would be without the browser", async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules\n");
    await scaffoldCapsule(dir, { name: "cap", model: "anthropic", browser: found("/opt/hs/chs") }, { installArtifact: fakeInstall({ failOn: BROWSER_TOOL_ARTIFACT }).install, home: tmp() });
    assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), "node_modules\n\n# Nexus\n/logs/\n");
  });

  test("a link refusal: no install, written without the browser, the file in the way untouched", async () => {
    const dir = tmp();
    const home = tmp();
    fs.mkdirSync(nexusBinDir(home), { recursive: true });
    const inTheWay = path.join(nexusBinDir(home), "chromium");
    fs.writeFileSync(inTheWay, "mine");
    const { install, calls } = fakeInstall();
    const result = await scaffoldCapsule(dir, { name: "cap", model: "anthropic", browser: found("/opt/hs/chs") }, { installArtifact: install, home });
    assert.equal(result.status, "written");
    if (result.status !== "written") return;
    assert.ok(result.browserNotAdded?.reason?.includes(inTheWay));
    assert.ok(!calls.includes(BROWSER_TOOL_ARTIFACT));
    assert.equal(fs.readFileSync(inTheWay, "utf8"), "mine");
    assert.equal(fs.readFileSync(path.join(dir, "murmur.yaml"), "utf8"), buildManifestYaml(expectedValues("anthropic")));
  });

  test("a required artifact failing still fails the scaffold, and the browser is never tried", async () => {
    const dir = tmp();
    const home = tmp();
    const { install, calls } = fakeInstall({ failOn: "murmur/tool-read" });
    const result = await scaffoldCapsule(dir, { name: "cap", model: "anthropic", browser: found("/opt/hs/chs") }, { installArtifact: install, home });
    assert.equal(result.status, "failed");
    assert.ok(!calls.includes(BROWSER_TOOL_ARTIFACT));
    assert.equal(fs.existsSync(path.join(home, ".nexus")), false);
  });

  test("a writeWizardFiles failure rolls the link back too", async () => {
    const dir = tmp();
    const home = tmp();
    // instructions.md appearing after the existence check makes writeWizardFiles refuse.
    const { install } = fakeInstall();
    const racing: InstallArtifactFn = async (name, cwd, onOutput) => {
      const r = await install(name, cwd, onOutput);
      if (name === BROWSER_TOOL_ARTIFACT) fs.writeFileSync(path.join(cwd, "instructions.md"), "someone else's\n");
      return r;
    };
    const result = await scaffoldCapsule(dir, { name: "cap", model: "anthropic", browser: found("/opt/hs/chs") }, { installArtifact: racing, home });
    assert.equal(result.status, "blocked");
    assert.equal(isLink(path.join(nexusBinDir(home), "chromium")), false);
  });
});

describe("control: no browser", () => {
  for (const model of ["anthropic", "claude-subscription"] as const) {
    test(`${model}: no tool-browser install, nothing under the home, the files as without this step`, async () => {
      const dir = tmp();
      const home = tmp();
      const { install, calls } = fakeInstall();
      const result = await scaffoldCapsule(dir, { name: "cap", model }, { installArtifact: install, home });
      assert.equal(result.status, "written");
      if (result.status !== "written") return;
      assert.equal("browserNotAdded" in result, false);
      assert.deepEqual(calls, [...requiredArtifacts(model)]);
      assert.deepEqual(fs.readdirSync(home), []);
      assert.equal(fs.readFileSync(path.join(dir, "murmur.yaml"), "utf8"), buildManifestYaml(expectedValues(model)));
      assert.equal(fs.readFileSync(path.join(dir, "instructions.md"), "utf8"), buildInstructionsMd(expectedValues(model)));
      assert.ok(!fs.readFileSync(path.join(dir, "murmur.lock"), "utf8").includes(BROWSER_TOOL_ARTIFACT));
      assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), buildGitignore());
    });
  }
});
