// The `/config` Browser tool row: listed after every setting when a state is given, its
// choices and hint per state, and its keys, which only ever ask to add the tool.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ConfigOverlay } from "../src/components/ConfigOverlay.js";
import type { BrowserRowState } from "../src/components/ConfigOverlay.js";
import { CONFIG_SETTINGS, DEFAULT_CONFIG } from "../src/config.js";
import { detectBrowser, detectBrowserOffer, type BrowserFound } from "../src/browserDetect.js";
import { stripAnsi, visibleWidth } from "../src/tui/index.js";
import { keyEvent } from "./support/keyTerminal.js";

const FOUND: BrowserFound = {
  kind: "found",
  label: "Chrome's headless shell",
  program: "/opt/hs/chrome-headless-shell",
  grant: "chromium",
  link: { name: "chromium", target: "/opt/hs/chrome-headless-shell" },
  runtimeDirs: ["/opt/hs", "/proc", "/sys", "/etc/fonts", "/usr/share/fonts"],
};

function rows(overlay: ConfigOverlay, width = 200): string[] {
  return overlay.render(width).map((l) => stripAnsi(l));
}

/** Moves to the browser row: up once from the first row wraps to the last. */
function toBrowserRow(overlay: ConfigOverlay): void {
  overlay.handleInput(keyEvent("up"));
}

/** The browser row's choices line and, when selected, its hint. */
function browserBlock(overlay: ConfigOverlay, width = 200): { label: string; choices: string; hint?: string } {
  const r = rows(overlay, width);
  const at = r.findIndex((l) => l.trim().endsWith("Browser tool"));
  assert.ok(at !== -1, r.join("\n"));
  const hint = r[at + 2]?.trim() === "" ? undefined : r[at + 2]?.slice(6);
  return { label: r[at], choices: r[at + 1].slice(6), ...(hint !== undefined ? { hint } : {}) };
}

test("without a browser state there is no row, and up/down wrap over the settings alone", () => {
  const overlay = new ConfigOverlay(DEFAULT_CONFIG);
  assert.ok(!rows(overlay).some((l) => l.includes("Browser tool")));
  overlay.handleInput(keyEvent("up"));
  assert.ok(rows(overlay).some((l) => l.includes(`› ${CONFIG_SETTINGS.at(-1)!.label}`)));
});

test("the row comes after every setting, and up/down wrap over all rows", () => {
  const overlay = new ConfigOverlay(DEFAULT_CONFIG, { browser: { kind: "declared" } });
  const r = rows(overlay);
  const last = r.findIndex((l) => l.includes(CONFIG_SETTINGS.at(-1)!.label));
  const browser = r.findIndex((l) => l.includes("Browser tool"));
  assert.ok(last !== -1 && browser > last);
  toBrowserRow(overlay);
  assert.ok(browserBlock(overlay).label.includes("› Browser tool"));
  overlay.handleInput(keyEvent("down"));
  assert.ok(rows(overlay).some((l) => l.includes(`› ${CONFIG_SETTINGS[0].label}`)));
});

describe("choices and hint per state", () => {
  const cases: [BrowserRowState, string, string | undefined][] = [
    [{ kind: "offer", found: FOUND }, "[off]  on ", `Found Chrome's headless shell at /opt/hs/chrome-headless-shell; on adds murmur/tool-browser to murmur.yaml`],
    [{ kind: "adding" }, "adding…", undefined],
    [{ kind: "added" }, "[on]", "added to murmur.yaml; takes effect at the next launch"],
    [{ kind: "declared" }, "[on]", "murmur.yaml declares murmur/tool-browser; remove it there by hand to turn it off"],
    [{ kind: "failed", reason: "`mur install murmur/tool-browser` failed: no fit.", found: FOUND }, "[off]  on ", "`mur install murmur/tool-browser` failed: no fit."],
    [{ kind: "none", hint: "No browser found. Install one." }, "not found", "No browser found. Install one."],
    [{ kind: "unusable", hint: "Full Chrome does not start." }, "not found", "Full Chrome does not start."],
    [
      { kind: "needs-mur", hint: "The browser tool needs a mur whose `mur version` lists murmur:process." },
      "not available",
      "The browser tool needs a mur whose `mur version` lists murmur:process.",
    ],
    [{ kind: "declared", name: "local/tool-browser" }, "[on]", "murmur.yaml declares local/tool-browser; remove it there by hand to turn it off"],
  ];
  for (const [state, choices, hint] of cases) {
    test(state.kind, () => {
      const overlay = new ConfigOverlay(DEFAULT_CONFIG, { browser: state });
      toBrowserRow(overlay);
      const block = browserBlock(overlay);
      assert.equal(block.choices, choices);
      assert.equal(block.hint, hint);
    });
  }

  test("adding has no hint line", () => {
    const overlay = new ConfigOverlay(DEFAULT_CONFIG, { browser: { kind: "adding" } });
    toBrowserRow(overlay);
    const r = rows(overlay);
    const at = r.findIndex((l) => l.trim().endsWith("Browser tool"));
    assert.equal(r[at + 2], "");
  });

  test("setBrowserState changes what the row shows", () => {
    const overlay = new ConfigOverlay(DEFAULT_CONFIG, { browser: { kind: "offer", found: FOUND } });
    overlay.setBrowserState({ kind: "added" });
    toBrowserRow(overlay);
    assert.equal(browserBlock(overlay).choices, "[on]");
  });
});

describe("keys on the browser row", () => {
  for (const key of ["left", "right", "space", "tab"]) {
    test(`${key} on offer and failed asks to add once; never onChange`, () => {
      for (const state of [{ kind: "offer", found: FOUND }, { kind: "failed", reason: "x", found: FOUND }] as BrowserRowState[]) {
        const overlay = new ConfigOverlay(DEFAULT_CONFIG, { browser: state });
        let adds = 0;
        let changes = 0;
        overlay.onAddBrowser = () => adds++;
        overlay.onChange = () => changes++;
        toBrowserRow(overlay);
        assert.deepEqual(overlay.handleInput(keyEvent(key)), { consume: true });
        assert.equal(adds, 1);
        assert.equal(changes, 0);
      }
    });
  }

  test("every other state does nothing", () => {
    for (const state of [
      { kind: "adding" },
      { kind: "added" },
      { kind: "declared" },
      { kind: "none", hint: "h" },
      { kind: "unusable", hint: "h" },
      { kind: "needs-mur", hint: "h" },
    ] as BrowserRowState[]) {
      const overlay = new ConfigOverlay(DEFAULT_CONFIG, { browser: state });
      let calls = 0;
      overlay.onAddBrowser = () => calls++;
      overlay.onChange = () => calls++;
      toBrowserRow(overlay);
      overlay.handleInput(keyEvent("right"));
      overlay.handleInput(keyEvent("left"));
      overlay.handleInput(keyEvent("space"));
      overlay.handleInput(keyEvent(" "));
      overlay.handleInput(keyEvent("tab"));
      assert.equal(calls, 0, state.kind);
    }
  });

  test("a setting row still cycles its own value and never asks to add", () => {
    const overlay = new ConfigOverlay(DEFAULT_CONFIG, { browser: { kind: "offer", found: FOUND } });
    let adds = 0;
    const seen: unknown[] = [];
    overlay.onAddBrowser = () => adds++;
    overlay.onChange = (c) => seen.push(c);
    overlay.handleInput(keyEvent("right"));
    assert.equal(adds, 0);
    assert.equal(seen.length, 1);
  });

  test("Esc and Enter still close", () => {
    const overlay = new ConfigOverlay(DEFAULT_CONFIG, { browser: { kind: "offer", found: FOUND } });
    let closes = 0;
    overlay.onClose = () => closes++;
    toBrowserRow(overlay);
    overlay.handleInput(keyEvent("enter"));
    overlay.handleInput(keyEvent("escape"));
    assert.equal(closes, 2);
  });
});

describe("the browser hint wraps instead of being cut", () => {
  const PUPPETEER = "npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer";
  const NEEDS_MUR_ENDING = "/config offers the browser tool once the mur on PATH lists murmur:process.";
  const withoutProcess = () => ({ ok: true as const, packages: new Set(["murmur:tool"]) });

  function tmpHome(t: { after: (fn: () => void) => void }): string {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-config-hint-")));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    return home;
  }

  /** The browser row's hint rows at `width`, after asserting no rendered line is wider than it. */
  function hintRows(state: BrowserRowState, width: number): string[] {
    const overlay = new ConfigOverlay(DEFAULT_CONFIG, { browser: state });
    toBrowserRow(overlay);
    const lines = overlay.render(width);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${stripAnsi(line)}`);
    const r = lines.map((l) => stripAnsi(l));
    const at = r.findIndex((l) => l.trim().endsWith("Browser tool"));
    const end = r.indexOf("", at + 2);
    const hint = r.slice(at + 2, end);
    for (const row of hint) assert.ok(row.startsWith("      ") && row[6] !== " ", JSON.stringify(row));
    return hint;
  }
  const joined = (hint: string[]): string => hint.map((row) => row.trim()).join(" ");

  test("none: the whole Linux install command shows at 80 columns", (t) => {
    const state = detectBrowser({ platform: "linux", home: tmpHome(t), pathVar: "", env: {} });
    assert.ok(state.kind === "none" && state.hint.includes(PUPPETEER));
    const hint = hintRows(state, 80);
    assert.ok(hint.length > 1);
    assert.ok(joined(hint).includes(state.hint), joined(hint));
  });

  test("needs-mur with no browser: the whole install command and the whole /config sentence show", (t) => {
    const state = detectBrowserOffer({ platform: "linux", home: tmpHome(t), pathVar: "", env: {}, murPackages: withoutProcess });
    assert.equal(state.kind, "needs-mur");
    assert.ok(state.kind === "needs-mur" && state.hint.includes(PUPPETEER));
    const hint = hintRows(state, 80);
    assert.ok(joined(hint).includes(state.hint), joined(hint));
  });

  test("needs-mur with a headless shell at a long path: nothing is cut, the /config sentence shows whole", (t) => {
    const home = tmpHome(t);
    const dir = path.join(home, ".cache/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-linux64");
    fs.mkdirSync(dir, { recursive: true });
    const program = path.join(dir, "chrome-headless-shell");
    fs.writeFileSync(program, "#!/bin/sh\n", { mode: 0o755 });
    const state = detectBrowserOffer({ platform: "linux", home, pathVar: "", env: {}, murPackages: withoutProcess });
    assert.ok(state.kind === "needs-mur" && state.hint.includes(program) && state.hint.endsWith(NEEDS_MUR_ENDING), JSON.stringify(state));
    const hint = hintRows(state, 80);
    // A path wider than a row is broken after a `/` with no space, so compare without whitespace.
    assert.equal(hint.join("").replace(/\s+/g, ""), state.hint.replace(/\s+/g, ""));
    assert.ok(joined(hint).endsWith(NEEDS_MUR_ENDING), joined(hint));
    assert.ok(joined(hint).startsWith("The browser tool needs a mur whose `mur version` lists murmur:process, and the mur on PATH does not."));
  });
});
