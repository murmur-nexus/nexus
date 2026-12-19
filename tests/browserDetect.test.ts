// Browser detection on a described machine: every location is a temp folder, so the
// result never depends on what the machine running the test has installed.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { detectBrowser, detectBrowserOffer, nexusBinDir, pathWithNexusBin } from "../src/browserDetect.js";
import { MUR_PROCESS_PACKAGE } from "../src/murPackages.js";
import { installMurStub } from "./support/murStub.js";

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-browser-detect-")));
}

/** Writes an executable file (or, with mode 0o644, a plain one) at `p`. */
function exe(p: string, mode = 0o755): string {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "#!/bin/sh\n");
  fs.chmodSync(p, mode);
  return p;
}

const CONFIG_ENDING = "/config offers the browser tool once one is installed.";
const LINUX_DIRS = ["/proc", "/sys", "/etc/fonts", "/usr/share/fonts"];

describe("Linux", () => {
  test("chrome-headless-shell on PATH wins, granted as chromium through a link, with its runtime dirs", () => {
    const root = tmp();
    const home = path.join(root, "home");
    const bin = path.join(root, "bin");
    const shell = exe(path.join(bin, "chrome-headless-shell"));
    exe(path.join(home, ".cache/ms-playwright/chromium_headless_shell-1300/chrome-headless-shell-linux64/chrome-headless-shell"));
    exe(path.join(bin, "google-chrome"));

    const result = detectBrowser({ platform: "linux", pathVar: `/nowhere:${bin}`, home, env: {} });
    assert.deepEqual(result, {
      kind: "found",
      label: "Chrome's headless shell",
      program: shell,
      grant: "chromium",
      link: { name: "chromium", target: shell },
      runtimeDirs: [bin, "/proc", "/sys", "/etc/fonts", "/usr/share/fonts"],
    });
  });

  test("a PATH entry that is a link resolves: the link target and its folder are what is granted", () => {
    const root = tmp();
    const real = exe(path.join(root, "real", "chrome-headless-shell"));
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.symlinkSync(real, path.join(bin, "chrome-headless-shell"));

    const result = detectBrowser({ platform: "linux", pathVar: bin, home: path.join(root, "home"), env: {} });
    assert.equal(result.kind, "found");
    if (result.kind !== "found") return;
    assert.equal(result.program, path.join(bin, "chrome-headless-shell"));
    assert.deepEqual(result.link, { name: "chromium", target: real });
    assert.equal(result.runtimeDirs[0], path.dirname(real));
  });

  test("Playwright's cache: the highest build number, compared as a number", () => {
    const home = tmp();
    const base = path.join(home, ".cache/ms-playwright");
    exe(path.join(base, "chromium_headless_shell-999/chrome-headless-shell-linux64/chrome-headless-shell"));
    const newest = exe(path.join(base, "chromium_headless_shell-1208/chrome-headless-shell-linux64/chrome-headless-shell"));
    // Present but not executable: not a browser.
    exe(path.join(base, "chromium_headless_shell-2000/chrome-headless-shell-linux64/chrome-headless-shell"), 0o644);
    fs.mkdirSync(path.join(base, "chromium-1208"), { recursive: true });

    const result = detectBrowser({ platform: "linux", pathVar: "", home, env: {} });
    assert.equal(result.kind, "found");
    if (result.kind !== "found") return;
    assert.equal(result.program, newest);
    assert.equal(result.grant, "chromium");
    assert.deepEqual(result.runtimeDirs, [path.dirname(newest), "/proc", "/sys", "/etc/fonts", "/usr/share/fonts"]);
  });

  test("PLAYWRIGHT_BROWSERS_PATH replaces the default cache", () => {
    const root = tmp();
    const home = path.join(root, "home");
    exe(path.join(home, ".cache/ms-playwright/chromium_headless_shell-1/chrome-headless-shell-linux64/chrome-headless-shell"));
    const custom = exe(path.join(root, "pw/chromium_headless_shell-5/chrome-headless-shell-linux64/chrome-headless-shell"));

    const result = detectBrowser({ platform: "linux", pathVar: "", home, env: { PLAYWRIGHT_BROWSERS_PATH: path.join(root, "pw") } });
    assert.equal(result.kind === "found" && result.program, custom);
  });

  test("Puppeteer's cache: the newest version by numeric dotted compare", () => {
    const home = tmp();
    const base = path.join(home, ".cache/puppeteer/chrome-headless-shell");
    exe(path.join(base, "linux-131.0.6778.9/chrome-headless-shell-linux64/chrome-headless-shell"));
    const newest = exe(path.join(base, "linux-131.0.6778.10/chrome-headless-shell-linux64/chrome-headless-shell"));
    exe(path.join(base, "linux-99.0.1/chrome-headless-shell-linux64/chrome-headless-shell"));

    const result = detectBrowser({ platform: "linux", pathVar: "", home, env: {} });
    assert.equal(result.kind === "found" && result.program, newest);
  });

  test("Playwright's cache comes before Puppeteer's", () => {
    const home = tmp();
    const pw = exe(path.join(home, ".cache/ms-playwright/chromium_headless_shell-1/chrome-headless-shell-linux64/chrome-headless-shell"));
    exe(path.join(home, ".cache/puppeteer/chrome-headless-shell/linux-200.0.0/chrome-headless-shell-linux64/chrome-headless-shell"));
    const result = detectBrowser({ platform: "linux", pathVar: "", home, env: {} });
    assert.equal(result.kind === "found" && result.program, pw);
  });

  test("full Chrome alone is unusable, and the hint says why and how to get the headless shell", () => {
    const root = tmp();
    const bin = path.join(root, "bin");
    const chrome = exe(path.join(bin, "google-chrome"));

    const result = detectBrowser({ platform: "linux", pathVar: bin, home: path.join(root, "home"), env: {} });
    assert.equal(result.kind, "unusable");
    if (result.kind !== "unusable") return;
    assert.equal(result.program, chrome);
    assert.match(result.hint, /full Chrome and Chromium do not start inside a contained capsule on Linux/);
    assert.match(result.hint, /ProcessSingleton/);
    assert.match(result.hint, /Landlock/);
    assert.ok(result.hint.includes("npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer"));
    assert.ok(result.hint.endsWith(CONFIG_ENDING), result.hint);
  });

  test("nothing at all is none, with the same install line", () => {
    const root = tmp();
    // A directory named like a browser is not one.
    fs.mkdirSync(path.join(root, "bin", "chromium"), { recursive: true });
    const result = detectBrowser({ platform: "linux", pathVar: path.join(root, "bin"), home: path.join(root, "home"), env: {} });
    assert.equal(result.kind, "none");
    if (result.kind !== "none") return;
    assert.ok(result.hint.includes("npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer"));
    assert.ok(result.hint.endsWith(CONFIG_ENDING), result.hint);
  });
});

describe("macOS", () => {
  test("a name on PATH is granted as itself, in tool-browser's order, with no link", () => {
    const root = tmp();
    const bin = path.join(root, "bin");
    exe(path.join(bin, "chrome"));
    const gc = exe(path.join(bin, "google-chrome"));
    const apps = path.join(root, "Applications");
    exe(path.join(apps, "Google Chrome.app/Contents/MacOS/Google Chrome"));

    const result = detectBrowser({ platform: "darwin", pathVar: bin, home: root, env: {}, applicationsDirs: [apps] });
    assert.deepEqual(result, { kind: "found", label: "google-chrome", program: gc, grant: "google-chrome", runtimeDirs: [] });
  });

  test("Google Chrome in /Applications: granted as chrome through a chrome link", () => {
    const root = tmp();
    const apps = path.join(root, "Applications");
    const own = path.join(root, "home", "Applications");
    const program = exe(path.join(apps, "Google Chrome.app/Contents/MacOS/Google Chrome"));
    exe(path.join(apps, "Chromium.app/Contents/MacOS/Chromium"));

    const result = detectBrowser({ platform: "darwin", pathVar: "", home: path.join(root, "home"), env: {}, applicationsDirs: [apps, own] });
    assert.deepEqual(result, {
      kind: "found",
      label: "Google Chrome",
      program,
      grant: "chrome",
      link: { name: "chrome", target: program },
      runtimeDirs: [],
    });
  });

  test("Chromium in /Applications: granted as chromium through a chromium link", () => {
    const root = tmp();
    const apps = path.join(root, "Applications");
    const program = exe(path.join(apps, "Chromium.app/Contents/MacOS/Chromium"));
    const result = detectBrowser({ platform: "darwin", pathVar: "", home: root, env: {}, applicationsDirs: [apps, path.join(root, "own")] });
    assert.deepEqual(result, {
      kind: "found",
      label: "Chromium",
      program,
      grant: "chromium",
      link: { name: "chromium", target: program },
      runtimeDirs: [],
    });
  });

  test("Google Chrome in ~/Applications: the same chrome link", () => {
    const root = tmp();
    const own = path.join(root, "Applications");
    const program = exe(path.join(own, "Google Chrome.app/Contents/MacOS/Google Chrome"));
    const result = detectBrowser({ platform: "darwin", pathVar: "", home: root, env: {}, applicationsDirs: [path.join(root, "sys"), own] });
    assert.deepEqual(result, {
      kind: "found",
      label: "Google Chrome",
      program,
      grant: "chrome",
      link: { name: "chrome", target: program },
      runtimeDirs: [],
    });
  });

  test("Chromium in ~/Applications: a chromium link", () => {
    const root = tmp();
    const own = path.join(root, "Applications");
    const program = exe(path.join(own, "Chromium.app/Contents/MacOS/Chromium"));
    const result = detectBrowser({ platform: "darwin", pathVar: "", home: root, env: {}, applicationsDirs: [path.join(root, "sys"), own] });
    assert.deepEqual(result, {
      kind: "found",
      label: "Chromium",
      program,
      grant: "chromium",
      link: { name: "chromium", target: program },
      runtimeDirs: [],
    });
  });

  test("every bundle found is linked: nothing relies on tool-browser finding a bundle itself", () => {
    const root = tmp();
    const sys = path.join(root, "sys");
    const own = path.join(root, "own");
    for (const [dir, rel] of [
      [sys, "Google Chrome.app/Contents/MacOS/Google Chrome"],
      [sys, "Chromium.app/Contents/MacOS/Chromium"],
      [own, "Google Chrome.app/Contents/MacOS/Google Chrome"],
      [own, "Chromium.app/Contents/MacOS/Chromium"],
    ] as const) {
      const case_ = tmp();
      const program = exe(path.join(case_, path.basename(dir), rel));
      const result = detectBrowser({
        platform: "darwin",
        pathVar: "",
        home: case_,
        env: {},
        applicationsDirs: [path.join(case_, "sys"), path.join(case_, "own")],
      });
      assert.ok(result.kind === "found", JSON.stringify(result));
      assert.deepEqual(result.link, { name: result.grant, target: program });
      assert.ok(result.grant === "chrome" || result.grant === "chromium");
      assert.deepEqual(result.runtimeDirs, []);
    }
  });

  test("the default Applications folders are /Applications and <home>/Applications", () => {
    const home = tmp();
    const program = exe(path.join(home, "Applications/Chromium.app/Contents/MacOS/Chromium"));
    const result = detectBrowser({ platform: "darwin", pathVar: "", home, env: {} });
    // /Applications on a Linux test machine holds no Chrome, so the person's own folder is found.
    if (fs.existsSync("/Applications")) return;
    assert.deepEqual(result.kind === "found" && result.link, { name: "chromium", target: program });
  });

  test("nothing is none, naming brew and the download page", () => {
    const root = tmp();
    const result = detectBrowser({ platform: "darwin", pathVar: "", home: root, env: {}, applicationsDirs: [path.join(root, "a"), path.join(root, "b")] });
    assert.equal(result.kind, "none");
    if (result.kind !== "none") return;
    assert.ok(result.hint.includes("brew install --cask google-chrome"));
    assert.ok(result.hint.includes("https://www.google.com/chrome/"));
    assert.ok(result.hint.endsWith(CONFIG_ENDING), result.hint);
  });
});

test("any other platform: none, saying nexus knows no browser location there", () => {
  const result = detectBrowser({ platform: "win32", pathVar: "", home: tmp(), env: {} });
  assert.equal(result.kind, "none");
  if (result.kind !== "none") return;
  assert.match(result.hint, /knows no browser location/);
  assert.ok(result.hint.endsWith(CONFIG_ENDING));
});

describe("pathWithNexusBin", () => {
  test("nexusBinDir is <home>/.nexus/bin", () => {
    assert.equal(nexusBinDir("/h"), "/h/.nexus/bin");
  });

  test("no folder: PATH unchanged, undefined included", () => {
    const home = tmp();
    assert.equal(pathWithNexusBin("/usr/bin:/bin", home), "/usr/bin:/bin");
    assert.equal(pathWithNexusBin(undefined, home), undefined);
  });

  test("with the folder: first, and a later copy dropped", () => {
    const home = tmp();
    const bin = nexusBinDir(home);
    fs.mkdirSync(bin, { recursive: true });
    assert.equal(pathWithNexusBin(`/usr/bin:${bin}:/bin`, home), `${bin}:/usr/bin:/bin`);
    assert.equal(pathWithNexusBin(undefined, home), bin);
  });

  test("a file where the folder should be is not a folder", () => {
    const home = tmp();
    fs.mkdirSync(path.join(home, ".nexus"));
    fs.writeFileSync(nexusBinDir(home), "");
    assert.equal(pathWithNexusBin("/usr/bin", home), "/usr/bin");
  });
});

describe("detectBrowserOffer", () => {
  const served = (...names: string[]) => () => ({ ok: true as const, packages: new Set(names) });
  const unreadable = () => ({ ok: false as const, error: "mur version --json could not run: mur is not on $PATH" });
  const OPENING = "The browser tool needs a mur whose `mur version` lists murmur:process, and the mur on PATH does not.";
  const UNREADABLE_OPENING =
    "The browser tool needs a mur whose `mur version` lists murmur:process, and nexus could not read which packages " +
    "the mur on PATH serves: mur version --json could not run: mur is not on $PATH.";
  const FOUND_ENDING = "/config offers the browser tool once the mur on PATH lists murmur:process.";
  const NONE_ENDING = "/config offers the browser tool once the mur on PATH lists murmur:process and a browser is installed.";
  const PUPPETEER = "npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer";

  function linuxHomeWithShell(): { home: string; program: string } {
    const home = tmp();
    const program = exe(path.join(home, ".cache/ms-playwright/chromium_headless_shell-1/chrome-headless-shell-linux64/chrome-headless-shell"));
    return { home, program };
  }

  /** A needs-mur hint holds exactly one /config sentence and never the browser-only ending. */
  function assertOneConfigSentence(hint: string): void {
    assert.equal(hint.split("/config").length, 2, hint);
    assert.ok(!hint.includes("once one is installed"), hint);
  }

  test("with murmur:process served it is exactly detectBrowser", () => {
    const { home } = linuxHomeWithShell();
    const opts = { platform: "linux" as const, home, pathVar: "", env: {} };
    const found = detectBrowserOffer({ ...opts, murPackages: served(MUR_PROCESS_PACKAGE) });
    assert.deepEqual(found, detectBrowser(opts));
    assert.equal(found.kind, "found");
    assert.deepEqual(found.kind === "found" && found.runtimeDirs.slice(1), LINUX_DIRS);
    const none = { platform: "linux" as const, home: path.join(home, "nowhere"), pathVar: "", env: {} };
    const noneOffer = detectBrowserOffer({ ...none, murPackages: served(MUR_PROCESS_PACKAGE) });
    assert.deepEqual(noneOffer, detectBrowser(none));
    assert.ok(noneOffer.kind === "none" && noneOffer.hint.endsWith(CONFIG_ENDING), JSON.stringify(noneOffer));
  });

  test("without it, a browser found: names it, and ends with the mur that is missing", () => {
    const { home, program } = linuxHomeWithShell();
    const r = detectBrowserOffer({ platform: "linux", home, pathVar: "", env: {}, murPackages: served("murmur:tool") });
    assert.ok(r.kind === "needs-mur");
    assert.equal(r.hint, `${OPENING} Found Chrome's headless shell at ${program}. ${FOUND_ENDING}`);
    assertOneConfigSentence(r.hint);
  });

  test("without it and no browser on Linux: the install advice, then mur and browser both", () => {
    const r = detectBrowserOffer({ platform: "linux", home: path.join(tmp(), "home"), pathVar: "", env: {}, murPackages: served() });
    assert.ok(r.kind === "needs-mur");
    assert.equal(r.hint, `${OPENING} No browser found. Install Chrome's headless shell with \`${PUPPETEER}\`. ${NONE_ENDING}`);
    assertOneConfigSentence(r.hint);
  });

  test("without it and only full Chrome on Linux: the unusable advice, then mur and browser both", () => {
    const root = tmp();
    const chrome = exe(path.join(root, "bin", "google-chrome"));
    const r = detectBrowserOffer({ platform: "linux", home: path.join(root, "home"), pathVar: path.join(root, "bin"), env: {}, murPackages: served() });
    assert.ok(r.kind === "needs-mur");
    assert.ok(r.hint.startsWith(`${OPENING} Found ${chrome}, but full Chrome and Chromium do not start`), r.hint);
    assert.ok(r.hint.endsWith(`Install Chrome's headless shell with \`${PUPPETEER}\`. ${NONE_ENDING}`), r.hint);
    assertOneConfigSentence(r.hint);
  });

  test("without it and no browser on macOS: brew and the download page, then mur and browser both", () => {
    const root = tmp();
    const r = detectBrowserOffer({
      platform: "darwin",
      home: root,
      pathVar: "",
      env: {},
      applicationsDirs: [path.join(root, "a")],
      murPackages: served(),
    });
    assert.ok(r.kind === "needs-mur");
    assert.equal(
      r.hint,
      `${OPENING} No browser found. Install Google Chrome with \`brew install --cask google-chrome\` or from https://www.google.com/chrome/. ${NONE_ENDING}`,
    );
    assertOneConfigSentence(r.hint);
  });

  test("an unreadable mur: says nexus could not read which packages it serves, with either ending", () => {
    const { home, program } = linuxHomeWithShell();
    const found = detectBrowserOffer({ platform: "linux", home, pathVar: "", env: {}, murPackages: unreadable });
    assert.ok(found.kind === "needs-mur");
    assert.equal(found.hint, `${UNREADABLE_OPENING} Found Chrome's headless shell at ${program}. ${FOUND_ENDING}`);
    assertOneConfigSentence(found.hint);

    const none = detectBrowserOffer({ platform: "linux", home: path.join(home, "nowhere"), pathVar: "", env: {}, murPackages: unreadable });
    assert.ok(none.kind === "needs-mur");
    assert.ok(none.hint.startsWith(`${UNREADABLE_OPENING} No browser found.`), none.hint);
    assert.ok(none.hint.endsWith(NONE_ENDING), none.hint);
    assertOneConfigSentence(none.hint);
  });

  test("detectBrowser's own none and unusable hints keep their ending", () => {
    const root = tmp();
    exe(path.join(root, "bin", "google-chrome"));
    const unusable = detectBrowser({ platform: "linux", home: path.join(root, "home"), pathVar: path.join(root, "bin"), env: {} });
    assert.ok(unusable.kind === "unusable" && unusable.hint.endsWith(` ${CONFIG_ENDING}`), JSON.stringify(unusable));
    const none = detectBrowser({ platform: "linux", home: path.join(root, "home"), pathVar: "", env: {} });
    assert.ok(none.kind === "none" && none.hint.endsWith(`\`. ${CONFIG_ENDING}`), JSON.stringify(none));
  });

  test("the default reads the mur on PATH (the stub)", (t) => {
    const { home } = linuxHomeWithShell();
    const stub = installMurStub({ servedPackages: [{ package: MUR_PROCESS_PACKAGE, version: "0.1.0" }] });
    t.after(() => stub.restore());
    assert.equal(detectBrowserOffer({ platform: "linux", home, pathVar: "", env: {} }).kind, "found");
  });

  test("no hint prints a version or WIT level number", () => {
    const { home } = linuxHomeWithShell();
    const r = detectBrowserOffer({ platform: "linux", home, pathVar: "", env: {}, murPackages: served() });
    assert.ok(r.kind === "needs-mur");
    assert.ok(!/WIT level|\d+\.\d+\.\d+/.test(r.hint.replace(home, "")), r.hint);
  });
});
