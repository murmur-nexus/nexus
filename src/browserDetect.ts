import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MUR_PROCESS_PACKAGE, readMurPackages, type MurPackagesResult } from "./murPackages.js";

// Finds a browser on this machine that murmur/tool-browser can start inside a capsule,
// and says what the manifest must grant for it. Pure apart from stats and readdirs;
// every input is injectable, so the tests describe a machine instead of reading this one.
//
// The rules come from tool-browser's README ("Requirements", "What the capsule must grant"):
// - The tool needs a mur that serves the murmur:process WIT package; detectBrowserOffer
//   checks that by name in `mur version --json` before it looks for a browser.
// - The tool runs the first of chromium, chromium-browser, google-chrome, chrome that the
//   capsule grants in capabilities.shell.allow and that resolves on the PATH `mur run`
//   started with. A program is always the bare granted name: the tool looks nowhere else,
//   so a browser that is not on PATH under its own name, such as a macOS app bundle, gets
//   a link with the granted name in nexusBinDir(home), which nexus puts first on PATH.
// - On Linux under murmur's containment, full Chrome and full Chromium do not start:
//   their ProcessSingleton binds a unix socket file Landlock refuses. Only Chrome's
//   headless shell starts there, granted as `chromium` through a link, with its own
//   directory, /proc, /sys and the font folders as interpreter_runtime dirs.

export type BrowserGrantName = "chromium" | "chromium-browser" | "google-chrome" | "chrome";

/** The names tool-browser looks for in capabilities.shell.allow, in the order it tries them. */
const BROWSER_GRANT_NAMES: readonly BrowserGrantName[] = ["chromium", "chromium-browser", "google-chrome", "chrome"];

export interface BrowserFound {
  readonly kind: "found";
  /** "Chrome's headless shell", "Google Chrome", "Chromium", or the PATH name. */
  readonly label: string;
  /** Absolute path of what was found. */
  readonly program: string;
  /** The name the manifest grants in capabilities.shell.allow. */
  readonly grant: BrowserGrantName;
  /** A link nexus places in nexusBinDir(home) so `grant` resolves on PATH. */
  readonly link?: { readonly name: BrowserGrantName; readonly target: string };
  /** interpreter_runtime dirs for the grant; [] off Linux. */
  readonly runtimeDirs: readonly string[];
}

export type BrowserDetection =
  | BrowserFound
  | { readonly kind: "unusable"; readonly program: string; readonly hint: string }
  | { readonly kind: "none"; readonly hint: string }
  /** The mur on PATH does not serve murmur:process, so tool-browser cannot run under it. */
  | { readonly kind: "needs-mur"; readonly hint: string };

interface DetectBrowserOptions {
  platform: NodeJS.Platform;
  pathVar: string | undefined;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  /** macOS only: the system Applications folder, then the person's own. */
  applicationsDirs: readonly string[];
}

const HEADLESS_SHELL = "chrome-headless-shell";
const HEADLESS_SHELL_LABEL = "Chrome's headless shell";
const PUPPETEER_INSTALL = "npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer";
const CONFIG_SENTENCE = "/config offers the browser tool once one is installed.";
const NEEDS_MUR_CONFIG_SENTENCE = `/config offers the browser tool once the mur on PATH lists ${MUR_PROCESS_PACKAGE}.`;
const NEEDS_MUR_AND_BROWSER_CONFIG_SENTENCE = `/config offers the browser tool once the mur on PATH lists ${MUR_PROCESS_PACKAGE} and a browser is installed.`;

/**
 * Linux interpreter_runtime dirs the headless shell needs besides its own directory.
 * tool-browser's README lists /proc but not /sys. /sys is here because Chrome's GPU process
 * reads the PCI devices through /sys/bus/pci/devices, whose entries link into /sys/devices;
 * without it, on a host with a PCI GPU, the GPU process exits three times and Chrome quits
 * ("GPU process isn't usable"). Granting only /sys/bus/pci/devices is not enough.
 */
const LINUX_RUNTIME_DIRS = ["/proc", "/sys", "/etc/fonts", "/usr/share/fonts"] as const;

/**
 * A detection before its /config sentence: `advice` is what the person can do about a
 * missing or unusable browser. detectBrowser and detectBrowserOffer end it differently.
 */
type RawDetection =
  | BrowserFound
  | { readonly kind: "unusable"; readonly program: string; readonly advice: string }
  | { readonly kind: "none"; readonly advice: string };

const MAC_BUNDLES: readonly { readonly rel: string; readonly label: string; readonly grant: BrowserGrantName }[] = [
  { rel: "Google Chrome.app/Contents/MacOS/Google Chrome", label: "Google Chrome", grant: "chrome" },
  { rel: "Chromium.app/Contents/MacOS/Chromium", label: "Chromium", grant: "chromium" },
];

/** The folder nexus keeps browser links in: `<home>/.nexus/bin`. */
export function nexusBinDir(home: string = os.homedir()): string {
  return path.join(home, ".nexus", "bin");
}

/**
 * PATH with nexusBinDir(home) first, and any later copy of it dropped, when that folder
 * exists. Otherwise `pathVar` unchanged, `undefined` included.
 */
export function pathWithNexusBin(pathVar: string | undefined, home: string = os.homedir()): string | undefined {
  const bin = nexusBinDir(home);
  if (!isDirectory(bin)) return pathVar;
  const rest = (pathVar ?? "").split(path.delimiter).filter((entry) => entry !== "" && entry !== bin);
  return [bin, ...rest].join(path.delimiter);
}

export function detectBrowser(opts: Partial<DetectBrowserOptions> = {}): BrowserDetection {
  return withConfigSentence(detectRaw(opts));
}

function withConfigSentence(raw: RawDetection): BrowserDetection {
  if (raw.kind === "found") return raw;
  const hint = `${raw.advice} ${CONFIG_SENTENCE}`;
  return raw.kind === "unusable" ? { kind: "unusable", program: raw.program, hint } : { kind: "none", hint };
}

function detectRaw(opts: Partial<DetectBrowserOptions>): RawDetection {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? os.homedir();
  const pathVar = "pathVar" in opts ? opts.pathVar : process.env.PATH;
  const env = opts.env ?? process.env;
  if (platform === "linux") return detectLinux(pathVar, home, env);
  if (platform === "darwin") {
    const applicationsDirs = opts.applicationsDirs ?? ["/Applications", path.join(home, "Applications")];
    return detectMac(pathVar, applicationsDirs);
  }
  return {
    kind: "none",
    advice: `nexus knows no browser location on ${platform}, so it cannot offer the browser tool here.`,
  };
}

function detectLinux(
  pathVar: string | undefined,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): RawDetection {
  const program =
    whichOnPath(HEADLESS_SHELL, pathVar) ??
    playwrightHeadlessShell(env.PLAYWRIGHT_BROWSERS_PATH || path.join(home, ".cache", "ms-playwright")) ??
    puppeteerHeadlessShell(path.join(home, ".cache", "puppeteer", HEADLESS_SHELL));
  if (program !== undefined) {
    const target = fs.realpathSync(program);
    return {
      kind: "found",
      label: HEADLESS_SHELL_LABEL,
      program,
      grant: "chromium",
      link: { name: "chromium", target },
      runtimeDirs: [path.dirname(target), ...LINUX_RUNTIME_DIRS],
    };
  }
  for (const name of BROWSER_GRANT_NAMES) {
    const full = whichOnPath(name, pathVar);
    if (full === undefined) continue;
    return {
      kind: "unusable",
      program: full,
      advice:
        `Found ${full}, but full Chrome and Chromium do not start inside a contained capsule on Linux: ` +
        `their ProcessSingleton needs a socket file murmur's Landlock rules refuse. ` +
        `Install Chrome's headless shell with \`${PUPPETEER_INSTALL}\`.`,
    };
  }
  return {
    kind: "none",
    advice: `No browser found. Install Chrome's headless shell with \`${PUPPETEER_INSTALL}\`.`,
  };
}

function detectMac(pathVar: string | undefined, applicationsDirs: readonly string[]): RawDetection {
  for (const name of BROWSER_GRANT_NAMES) {
    const program = whichOnPath(name, pathVar);
    if (program !== undefined) return { kind: "found", label: name, program, grant: name, runtimeDirs: [] };
  }
  for (const dir of applicationsDirs) {
    for (const bundle of MAC_BUNDLES) {
      const program = path.join(dir, bundle.rel);
      if (!isExecutable(program)) continue;
      return {
        kind: "found",
        label: bundle.label,
        program,
        grant: bundle.grant,
        link: { name: bundle.grant, target: program },
        runtimeDirs: [],
      };
    }
  }
  return {
    kind: "none",
    advice:
      "No browser found. Install Google Chrome with `brew install --cask google-chrome` or from " +
      "https://www.google.com/chrome/.",
  };
}

interface DetectBrowserOfferOptions extends Partial<DetectBrowserOptions> {
  /** What the mur on PATH serves; defaults to one `mur version --json`. */
  murPackages?: () => MurPackagesResult;
}

/**
 * What the wizard and /config offer: detectBrowser's answer when the mur on PATH serves
 * murmur:process, and `needs-mur` otherwise, still saying what browser was found.
 */
export function detectBrowserOffer(opts: DetectBrowserOfferOptions = {}): BrowserDetection {
  const { murPackages = () => readMurPackages(), ...detectOpts } = opts;
  const served = murPackages();
  const browser = detectRaw(detectOpts);
  if (served.ok && served.packages.has(MUR_PROCESS_PACKAGE)) return withConfigSentence(browser);
  const why = served.ok
    ? `The browser tool needs a mur whose \`mur version\` lists ${MUR_PROCESS_PACKAGE}, and the mur on PATH does not.`
    : `The browser tool needs a mur whose \`mur version\` lists ${MUR_PROCESS_PACKAGE}, and nexus could not read which packages the mur on PATH serves: ${served.error}.`;
  const what =
    browser.kind === "found"
      ? `Found ${browser.label} at ${browser.program}. ${NEEDS_MUR_CONFIG_SENTENCE}`
      : `${browser.advice} ${NEEDS_MUR_AND_BROWSER_CONFIG_SENTENCE}`;
  return { kind: "needs-mur", hint: `${why} ${what}` };
}

/** The first `<dir>/<name>` on PATH that is executable, as written (not resolved). */
function whichOnPath(name: string, pathVar: string | undefined): string | undefined {
  for (const dir of (pathVar ?? "").split(path.delimiter)) {
    if (dir === "" || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/** `<root>/chromium_headless_shell-<n>/chrome-headless-shell-*\/chrome-headless-shell`, highest `<n>` first. */
function playwrightHeadlessShell(root: string): string | undefined {
  const builds = readDir(root)
    .map((name) => ({ name, n: /^chromium_headless_shell-(\d+)$/.exec(name)?.[1] }))
    .filter((b): b is { name: string; n: string } => b.n !== undefined)
    .sort((a, b) => Number(b.n) - Number(a.n));
  for (const build of builds) {
    const found = shellIn(path.join(root, build.name));
    if (found !== undefined) return found;
  }
  return undefined;
}

/** `<root>/linux-<ver>/chrome-headless-shell-*\/chrome-headless-shell`, newest `<ver>` first. */
function puppeteerHeadlessShell(root: string): string | undefined {
  const builds = readDir(root)
    .map((name) => ({ name, ver: /^linux-(\d+(?:\.\d+)*)$/.exec(name)?.[1] }))
    .filter((b): b is { name: string; ver: string } => b.ver !== undefined)
    .sort((a, b) => compareDotted(b.ver, a.ver));
  for (const build of builds) {
    const found = shellIn(path.join(root, build.name));
    if (found !== undefined) return found;
  }
  return undefined;
}

/** `<buildDir>/chrome-headless-shell-*\/chrome-headless-shell`, in name order. */
function shellIn(buildDir: string): string | undefined {
  for (const sub of readDir(buildDir).filter((name) => name.startsWith(`${HEADLESS_SHELL}-`)).sort()) {
    const candidate = path.join(buildDir, sub, HEADLESS_SHELL);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

function compareDotted(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** A regular file, after following links, with any execute bit. */
function isExecutable(p: string): boolean {
  try {
    const st = fs.statSync(p);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
