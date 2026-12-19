// `/config` and the settings it holds. The one setting so far chooses how a
// turn's working steps are laid out, and both layouts have to keep working.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadConfig, saveConfig, DEFAULT_CONFIG, CONFIG_SETTINGS } from "../src/config.js";
import { ConfigOverlay } from "../src/components/ConfigOverlay.js";
import { stripAnsi } from "../src/tui/utils.js";
import type { KeyEvent } from "../src/tui/keys.js";

function tmpFile(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-config-")), "nexus-config.json");
}
const key = (k: string): KeyEvent => ({ raw: k, key: k, ctrl: false, shift: false, alt: false });

describe("saved settings", () => {
  test("wrap is the default, so an untouched install reads as it always did", () => {
    assert.equal(DEFAULT_CONFIG.thinkingLayout, "wrap");
  });

  test("a saved choice survives a restart", () => {
    const file = tmpFile();
    const saved = { ...DEFAULT_CONFIG, thinkingLayout: "linear", helperRemarks: "off", agentsSkills: "on", claudeSkills: "off" } as const;
    assert.equal(saveConfig(saved, file), true);
    assert.deepEqual(loadConfig(file), saved);
  });

  test("skill folders: Claude Code's are read by default, the others only once switched on", () => {
    assert.equal(DEFAULT_CONFIG.claudeSkills, "on");
    assert.equal(DEFAULT_CONFIG.agentsSkills, "off");
    assert.equal(DEFAULT_CONFIG.codexSkills, "off");
    assert.equal(DEFAULT_CONFIG.piSkills, "off");
  });

  test("a file written before the skill settings existed loads with their defaults", () => {
    const file = tmpFile();
    fs.writeFileSync(file, JSON.stringify({ thinkingLayout: "linear", helperRemarks: "off" }));
    assert.deepEqual(loadConfig(file), { ...DEFAULT_CONFIG, thinkingLayout: "linear", helperRemarks: "off" });
  });

  test("no file yet means defaults, not a failure to start", () => {
    assert.deepEqual(loadConfig(path.join(os.tmpdir(), "nexus-config-absent", "x.json")), DEFAULT_CONFIG);
  });

  test("a corrupt or hand-edited file falls back rather than throwing", () => {
    const file = tmpFile();
    fs.writeFileSync(file, "{ not json");
    assert.deepEqual(loadConfig(file), DEFAULT_CONFIG);

    // A value this build does not know — an older setting, or a typo.
    fs.writeFileSync(file, JSON.stringify({ thinkingLayout: "sideways", helperRemarks: "maybe" }));
    assert.deepEqual(loadConfig(file), DEFAULT_CONFIG);
  });

  test("every setting's declared default is one of its own options", () => {
    for (const setting of CONFIG_SETTINGS) {
      const values = setting.options.map((o) => o.value);
      assert.ok(values.includes(DEFAULT_CONFIG[setting.key] as string), `${setting.key} defaults to an option it offers`);
    }
  });
});

describe("the config panel", () => {
  test("shows the current value and what the other one would do", () => {
    const rendered = new ConfigOverlay(DEFAULT_CONFIG).render(72).map(stripAnsi);
    const body = rendered.join("\n");
    assert.match(body, /Thinking layout/);
    assert.match(body, /\[wrap\]/, "the value in force is the one marked");
    assert.match(body, /the whole turn folds into one line/, "and it says what that means");
  });

  test("left and right move through a setting's choices, reporting each change", () => {
    const overlay = new ConfigOverlay(DEFAULT_CONFIG);
    const seen: string[] = [];
    overlay.onChange = (c) => seen.push(c.thinkingLayout);

    overlay.handleInput(key("right"));
    overlay.handleInput(key("right"));
    overlay.handleInput(key("left"));

    assert.deepEqual(seen, ["linear", "wrap", "linear"], "the choices cycle");
    assert.match(overlay.render(72).map(stripAnsi).join("\n"), /\[linear\]/);
  });

  test("escape closes it, and a change is already in force by then", () => {
    const overlay = new ConfigOverlay(DEFAULT_CONFIG);
    let closed = 0;
    let latest = DEFAULT_CONFIG.thinkingLayout;
    overlay.onClose = () => { closed++; };
    overlay.onChange = (c) => { latest = c.thinkingLayout; };

    overlay.handleInput(key("right"));
    assert.equal(latest, "linear", "applied as it was made, not on a save that could be forgotten");
    overlay.handleInput(key("escape"));
    assert.equal(closed, 1);
  });

  test("lists the four skill-folder settings, and toggling .agents skills reports it on", () => {
    const overlay = new ConfigOverlay(DEFAULT_CONFIG);
    const body = overlay.render(80).map(stripAnsi).join("\n");
    for (const label of ["Claude Code skills", ".agents skills", "Codex skills", "pi skills"]) {
      assert.ok(body.includes(label), `the panel lists ${label}`);
    }
    let latest = DEFAULT_CONFIG;
    overlay.onChange = (c) => { latest = c; };
    const row = CONFIG_SETTINGS.findIndex((s) => s.label === ".agents skills");
    for (let i = 0; i < row; i++) overlay.handleInput(key("down"));
    overlay.handleInput(key("right"));
    assert.equal(latest.agentsSkills, "on");
    assert.match(overlay.render(80).map(stripAnsi).join("\n"), /\.agents\/skills/, "the selected setting's hint names its folder");
  });

  test("every setting still fits a 24-row terminal", () => {
    assert.ok(CONFIG_SETTINGS.length >= 7);
    const overlay = new ConfigOverlay(DEFAULT_CONFIG);
    for (let i = 0; i < CONFIG_SETTINGS.length; i++) {
      assert.ok(overlay.render(80).length <= 24, `render(80) is ${overlay.render(80).length} lines with row ${i} selected`);
      overlay.handleInput(key("down"));
    }
  });

  test("a stray keystroke is swallowed rather than typed into the input behind it", () => {
    const overlay = new ConfigOverlay(DEFAULT_CONFIG);
    assert.deepEqual(overlay.handleInput(key("x")), { consume: true });
  });
});

describe("config and the test suite", () => {
  test("an App is given its settings rather than reading whoever's home directory", async () => {
    // The entry point loads the file; App takes the result. Before that, a
    // developer who had switched their own layout changed what the suite drew,
    // and the transcript fixture regenerated differently on their machine.
    const source = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("../src/App.ts", import.meta.url), "utf8"),
    );
    assert.ok(!source.includes("loadConfig("), "App must not read the config file itself");
  });
});

describe("helper remarks", () => {
  test("on by default — the asides are worth having until they are known", () => {
    assert.equal(DEFAULT_CONFIG.helperRemarks, "on");
  });

  test("turning them off leaves the fold line saying only what it stands for", async () => {
    const { launchApp, resetFakeCapsuleScripts, scriptEvents } = await import("./support/streamHarness.js");
    resetFakeCapsuleScripts();
    scriptEvents([
      { type: "TaskArtifactUpdateEvent", taskId: "t1", artifact: { tool_name: "shell", content: "$ ls -la\nout" }, final: false },
      { type: "TaskTextOutputEvent", taskId: "t1", text: "Done.", final: true },
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true },
    ] as never);

    const { app, tui } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    appAny.handleSend("look at it");
    await new Promise((resolve) => setTimeout(resolve, 300));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const history = () => ((tui as any).history as string[]).map(stripAnsi);

    const withRemarks = history().find((l) => /Worked for/.test(l));
    assert.match(withRemarks ?? "", /\[Thinking layout ➜ \/config\]/);

    appAny.sessionScreen.setConfig({ ...DEFAULT_CONFIG, thinkingLayout: "wrap", helperRemarks: "off" });
    const without = history().find((l) => /Worked for/.test(l));
    assert.ok(without, "the fold line is still there");
    assert.ok(!without.includes("["), `no aside left, got ${without}`);
    assert.match(without, /\+ Worked for/, "still says what it stands for, and still opens");

    appAny.sessionScreen.clearLiveTask();
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });
});

describe("the capsule header's mark", () => {
  const capsule = {
    name: "coding-agent",
    version: "1.0.0",
    pid: 4821,
    sessionId: "session-abcdef01",
  } as unknown as import("../src/client.js").CapsuleHandle;

  test("every frame is one column, so the box does not breathe with it", async () => {
    const { renderCapsuleHeader } = await import("../src/screens/SessionScreen.js");
    const { visibleWidth } = await import("../src/tui/utils.js");
    const widths = new Set<number>();
    for (const frame of ["∞", "ʚ", "ϑ", "θ"]) {
      const lines = renderCapsuleHeader(capsule, "/w", { kind: "remote" }, 62, undefined, frame);
      const named = lines.find((l) => stripAnsi(l).includes("coding-agent"));
      assert.ok(named, `the name line is drawn on frame ${frame}`);
      assert.ok(stripAnsi(named).includes(`${frame} coding-agent`), "the mark is the frame given");
      widths.add(visibleWidth(named));
    }
    assert.equal(widths.size, 1, `the box stays one width, got ${[...widths].join(", ")}`);
  });

  test("the mark is green", async () => {
    const { renderCapsuleHeader } = await import("../src/screens/SessionScreen.js");
    const line = renderCapsuleHeader(capsule, "/w", { kind: "remote" }, 62, undefined, "θ")
      .find((l) => l.includes("coding-agent"));
    assert.match(line ?? "", /\x1b\[32mθ\x1b\[0m/);
  });

  test("it turns in and back out, holding at each extreme", async () => {
    const src = await import("node:fs").then((fs) =>
      fs.readFileSync(new URL("../src/screens/SessionScreen.ts", import.meta.url), "utf8"),
    );
    const declared = /\bMARK_FRAMES = \[([^\]]+)\]/.exec(src);
    assert.ok(declared, "the sequence is declared");
    const frames = declared[1].split(",").map((f) => f.trim().replace(/"/g, ""));
    assert.deepEqual(frames, ["∞", "ʚ", "ϑ", "θ", "θ", "ϑ", "ʚ", "∞"]);
    // ∞ and θ each appear twice, which is the hold — and it makes the loop
    // symmetric, since the last ∞ runs straight into the first.
    assert.equal(frames.filter((f) => f === "∞").length, 2);
    assert.equal(frames.filter((f) => f === "θ").length, 2);
  });
});
