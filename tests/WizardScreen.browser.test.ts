// The wizard's browser step: after the model choice, before anything is resolved. Yes
// scaffolds with the browser, No with no browser key at all, nothing found continues on
// Enter, and a browser the scaffold could not add reaches onComplete as a warning.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Terminal } from "../src/tui/terminal.js";
import { stripAnsi } from "../src/tui/index.js";
import { WizardScreen } from "../src/screens/WizardScreen.js";
import type { WizardNotes } from "../src/screens/WizardScreen.js";
import type { ScaffoldChoices, ScaffoldResult } from "../src/scaffold.js";
import type { BrowserDetection, BrowserFound } from "../src/browserDetect.js";
import { KeyTerminal } from "./support/keyTerminal.js";

const FOUND: BrowserFound = {
  kind: "found",
  label: "Chrome's headless shell",
  program: "/home/you/.cache/ms-playwright/chromium_headless_shell-1/chrome-headless-shell-linux64/chrome-headless-shell",
  grant: "chromium",
  link: { name: "chromium", target: "/home/you/.cache/ms-playwright/chromium_headless_shell-1/chrome-headless-shell-linux64/chrome-headless-shell" },
  runtimeDirs: ["/x", "/proc", "/sys", "/etc/fonts", "/usr/share/fonts"],
};

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function makeWizard(detection: BrowserDetection, result?: Partial<Extract<ScaffoldResult, { status: "written" }>>) {
  const term = new KeyTerminal();
  const tui = new TUI(term as unknown as Terminal);
  tui.start();
  const calls: ScaffoldChoices[] = [];
  const completed: { path: string; notes?: WizardNotes }[] = [];
  let detects = 0;
  const screen = new WizardScreen(tui, {
    cwd: "/tmp/wizard-browser",
    onComplete: (p, notes) => completed.push({ path: p, ...(notes ? { notes } : {}) }),
    generateNameFn: () => "cap",
    checkEntryFn: () => ({ ok: true }),
    checkMurFn: () => undefined,
    detectBrowserFn: () => {
      detects++;
      return detection;
    },
    scaffoldFn: async (dir, choices) => {
      calls.push(choices);
      return {
        status: "written",
        files: { manifestPath: `${dir}/murmur.yaml`, instructionsPath: `${dir}/instructions.md` },
        versions: [],
        ...result,
      };
    },
  });
  tui.addChild(screen);
  const text = () => screen.render(100).map(stripAnsi).join("\n");
  const toBrowserStep = () => {
    term.press("enter"); // the name
    term.press("enter"); // Subscription
  };
  return { term, screen, calls, completed, text, toBrowserStep, detects: () => detects, stop: () => tui.stop() };
}

describe("found", () => {
  test("after the model choice, detection runs once and the step says what it found, with Yes selected", async () => {
    const w = makeWizard(FOUND);
    w.term.press("enter");
    assert.equal(w.detects(), 0, "not before the model is chosen");
    w.term.press("enter");
    assert.equal(w.detects(), 1);
    const text = w.text();
    assert.ok(text.includes("Give this capsule a browser?"));
    // A long path wraps; joined back up, the line is whole.
    assert.ok(text.replace(/\n/g, "").includes(`Found Chrome's headless shell at${FOUND.program}.`), text);
    assert.match(text.replace(/\s+/g, " "), /Yes adds murmur\/tool-browser and grants it as chromium \(linked from ~\/\.nexus\/bin\), and raises the capsule's memory limits so Chrome can start\./);
    assert.ok(text.includes("› Yes"));
    assert.ok(text.includes("  No"));
    assert.ok(text.includes("Up/down to choose, Enter to confirm."));
    assert.equal(w.calls.length, 0, "nothing resolved yet");
    w.term.press("down");
    w.term.press("down");
    assert.equal(w.detects(), 1);
    w.stop();
  });

  test("Enter on Yes scaffolds with the browser", async () => {
    const w = makeWizard(FOUND);
    w.toBrowserStep();
    w.term.press("enter");
    await settle();
    assert.deepEqual(w.calls, [{ name: "cap", model: "claude-subscription", browser: FOUND }]);
    assert.deepEqual(w.completed, [{ path: "/tmp/wizard-browser/murmur.yaml" }]);
    w.stop();
  });

  test("Enter on No scaffolds with no browser key at all", async () => {
    const w = makeWizard(FOUND);
    w.toBrowserStep();
    w.term.press("down");
    assert.ok(w.text().includes("› No"));
    w.term.press("enter");
    await settle();
    assert.equal(w.calls.length, 1);
    assert.deepEqual(w.calls[0], { name: "cap", model: "claude-subscription" });
    assert.equal("browser" in w.calls[0], false);
    w.stop();
  });

  test("no link: the dim line says nothing about ~/.nexus/bin", () => {
    const w = makeWizard({ ...FOUND, link: undefined, label: "Google Chrome", grant: "google-chrome" });
    w.toBrowserStep();
    assert.ok(!w.text().includes("~/.nexus/bin"));
    assert.ok(w.text().includes("grants it as google-chrome, and raises"));
    w.stop();
  });

  test("a browser the scaffold could not add reaches onComplete as a Browser tool not added warning", async () => {
    const w = makeWizard(FOUND, { browserNotAdded: { output: "error: no fit\n" } });
    w.toBrowserStep();
    w.term.press("enter");
    await settle();
    assert.equal(w.completed.length, 1);
    const warnings = w.completed[0].notes?.warnings ?? [];
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].title, "Browser tool not added");
    assert.match(warnings[0].detail, /no fit/);
    w.stop();
  });
});

describe("none, unusable and needs-mur", () => {
  for (const detection of [
    {
      kind: "needs-mur",
      hint: "The browser tool needs a mur whose `mur version` lists murmur:process, and the mur on PATH does not. Found Chrome's headless shell at /h/hs/chrome-headless-shell. /config offers the browser tool once the mur on PATH lists murmur:process.",
    },
    { kind: "none", hint: "No browser found. Install it with a long command that has to wrap across the width of this narrow terminal. /config offers the browser tool once one is installed." },
    { kind: "unusable", program: "/usr/bin/google-chrome", hint: "Found /usr/bin/google-chrome, but full Chrome does not start. /config offers the browser tool once one is installed." },
  ] as const) {
    test(`${detection.kind}: says so with the hint wrapped, offers nothing, and Enter scaffolds with no browser`, async () => {
      const w = makeWizard(detection);
      w.toBrowserStep();
      const rows = w.screen.render(40).map(stripAnsi);
      assert.ok(rows.includes("No browser for this capsule."));
      assert.ok(rows.every((r) => r.length <= 40), JSON.stringify(rows));
      assert.ok(rows.join(" ").replace(/\s+/g, " ").includes(detection.hint));
      assert.ok(rows.includes("Enter to continue."));
      assert.ok(!rows.some((r) => r.includes("Yes")));
      w.term.press("down");
      assert.equal(w.calls.length, 0);
      w.term.press("enter");
      await settle();
      assert.deepEqual(w.calls, [{ name: "cap", model: "claude-subscription" }]);
      w.stop();
    });
  }
});
