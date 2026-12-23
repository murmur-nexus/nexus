import { test } from "node:test";
import assert from "node:assert/strict";

import { TUI } from "../src/tui/tui.js";
import type { Terminal, InputHandler } from "../src/tui/terminal.js";
import type { KeyEvent } from "../src/tui/keys.js";
import { WizardScreen } from "../src/screens/WizardScreen.js";
import type { ScaffoldChoices, ScaffoldProgress, ScaffoldResult } from "../src/scaffold.js";
import { parseMurDiagnostics } from "../src/murDiagnostics.js";
import type { ModelTableEntry } from "../src/modelTable.js";
import type { PreflightResult } from "../src/preflight.js";

class StubTerminal {
  width = 80;
  height = 24;
  writes: string[] = [];
  onResize?: () => void;

  write(data: string): void { this.writes.push(data); }
  start(onResize: () => void): void { this.onResize = onResize; }
  stop(): void {}
  addInputHandler(_handler?: InputHandler): void {}
}

function key(k: string): KeyEvent {
  return { raw: k, key: k, ctrl: false, shift: false, alt: false };
}
const ENTER = key("enter");
const DOWN = key("down");

type ScaffoldFn = (
  dir: string,
  choices: ScaffoldChoices,
  options: { onProgress: (p: ScaffoldProgress) => void },
) => Promise<ScaffoldResult>;

function written(dir: string): ScaffoldResult {
  return {
    status: "written",
    files: { manifestPath: `${dir}/murmur.yaml`, instructionsPath: `${dir}/instructions.md` },
    versions: [],
  };
}

/** Lets a resolved scaffold promise's continuation run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

function makeWizard(opts?: {
  onComplete?: (manifestPath: string) => void;
  scaffoldFn?: ScaffoldFn;
  checkEntryFn?: (entry: ModelTableEntry) => PreflightResult;
  checkMurFn?: (entry: ModelTableEntry) => string[] | undefined;
}) {
  const stub = new StubTerminal();
  const terminal = stub as unknown as Terminal;
  const tui = new TUI(terminal);

  let handler: InputHandler | undefined;
  const originalAdd = tui.addInputListener.bind(tui);
  tui.addInputListener = (h: InputHandler) => {
    handler = h;
    originalAdd(h);
  };

  let capturedChoices: ScaffoldChoices | undefined;
  let capturedDir: string | undefined;
  const scaffoldFn: ScaffoldFn =
    opts?.scaffoldFn ??
    ((dir, choices) => {
      capturedDir = dir;
      capturedChoices = choices;
      return Promise.resolve(written(dir));
    });

  const screen = new WizardScreen(tui, {
    cwd: "/tmp/fake-wizard-dir",
    onComplete: opts?.onComplete ?? (() => {}),
    generateNameFn: () => "suggested-name",
    scaffoldFn,
    // Production reads the real environment; a test that did would pass or fail
    // by whether the machine running it happens to hold a key or a login.
    checkEntryFn: opts?.checkEntryFn ?? (() => ({ ok: true })),
    // Likewise the mur on $PATH: production asks it through the SDK.
    checkMurFn: opts?.checkMurFn ?? (() => undefined),
    // The browser step has its own tests (WizardScreen.browser.test.ts). Here it finds
    // nothing, and the Enter that continues past it is pressed with each confirmation.
    detectBrowserFn: () => ({ kind: "none", hint: "no browser in this test" }),
  });

  const dispatch = (event: KeyEvent) => {
    const result = handler!(event);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((screen as any).phase === "browser") handler!(ENTER);
    return result;
  };
  return { screen, dispatch, getCapturedChoices: () => capturedChoices, getCapturedDir: () => capturedDir };
}

test("starts on the name phase, pre-filled with the generated suggestion", () => {
  const { screen } = makeWizard();
  const rendered = screen.render(80).join("\n");
  assert.ok(rendered.includes("What should this capsule be called?"));
  assert.ok(rendered.includes("suggested-name"));
});

test("rejects an invalid name and stays on the name phase", async () => {
  const { screen, dispatch } = makeWizard();
  // Clear the pre-filled suggestion, then type an invalid name.
  for (let i = 0; i < "suggested-name".length; i++) dispatch(key("backspace"));
  for (const ch of "Not Valid!") dispatch(key(ch));
  dispatch(ENTER);

  const rendered = screen.render(80).join("\n");
  assert.ok(rendered.includes("What should this capsule be called?"));
  assert.ok(/lowercase|start|character/i.test(rendered));
});

test("advances name -> auth with no version step, and the API path then asks which model", async () => {
  let completedPath: string | undefined;
  const { screen, dispatch, getCapturedChoices, getCapturedDir } = makeWizard({
    onComplete: (path) => { completedPath = path; },
  });

  dispatch(ENTER); // accept the generated name, straight to the auth phase
  let rendered = screen.render(80).join("\n");
  assert.ok(!rendered.includes("mur_version"));
  assert.ok(rendered.includes("How should this capsule reach a model?"));
  assert.ok(rendered.includes("Subscription"));
  assert.ok(rendered.includes("API key"));

  dispatch(DOWN); // subscription -> API key
  dispatch(ENTER);
  rendered = screen.render(80).join("\n");
  assert.ok(rendered.includes("Which model should this capsule use?"));
  assert.ok(rendered.includes("Anthropic"));
  assert.ok(rendered.includes("OpenAI"));

  dispatch(DOWN); // switch selection to the other model
  dispatch(ENTER); // confirm
  await settle();

  assert.equal(completedPath, "/tmp/fake-wizard-dir/murmur.yaml");
  assert.equal(getCapturedDir(), "/tmp/fake-wizard-dir");
  assert.equal(getCapturedChoices()?.name, "suggested-name");
  assert.equal(getCapturedChoices()?.model, "openai");
});

test("the subscription path scaffolds without asking for a model", async () => {
  let completedPath: string | undefined;
  const { dispatch, getCapturedChoices } = makeWizard({
    onComplete: (path) => { completedPath = path; },
  });

  dispatch(ENTER); // name
  dispatch(ENTER); // subscription, the first option
  await settle();

  assert.ok(completedPath?.endsWith("murmur.yaml"));
  assert.equal(getCapturedChoices()?.model, "claude-subscription");
});

test("shows each artifact as mur resolves it, and swallows keys meanwhile", async () => {
  let completed = false;
  let finish: ((r: ScaffoldResult) => void) | undefined;
  let progress: ((p: ScaffoldProgress) => void) | undefined;
  const { screen, dispatch } = makeWizard({
    onComplete: () => { completed = true; },
    scaffoldFn: (_dir, _choices, options) => {
      progress = options.onProgress;
      return new Promise((resolve) => { finish = resolve; });
    },
  });

  dispatch(ENTER); // name
  dispatch(ENTER); // subscription
  progress!({ kind: "resolving", name: "murmur/driver-claude-code" });
  progress!({ kind: "resolved", name: "murmur/driver-claude-code", version: "0.4.0" });
  progress!({ kind: "resolving", name: "murmur/tool-editor" });

  const lines = screen.render(80);
  const rendered = lines.join("\n");
  assert.ok(rendered.includes("Resolving artifacts with mur…"));
  assert.ok(lines.includes("  murmur/driver-claude-code 0.4.0"));
  assert.ok(lines.includes("  murmur/tool-editor …"));
  assert.ok(rendered.includes("mur picks the newest version of each that fits it."));

  assert.deepEqual(dispatch(key("q")), { consume: true });
  assert.ok(screen.render(80).join("\n").includes("Resolving artifacts with mur…"));

  finish!(written("/tmp/fake-wizard-dir"));
  await settle();
  assert.equal(completed, true);
});

test("a credential that is not there keeps the phase and says what to do about it", async () => {
  let completed = false;
  const { screen, dispatch, getCapturedChoices } = makeWizard({
    onComplete: () => { completed = true; },
    checkEntryFn: () => ({ ok: false, reason: "`claude` is not on PATH, so there is no harness to drive.", hint: "Install Claude Code, then press Enter to check again." }),
  });

  dispatch(ENTER); // name
  dispatch(ENTER); // subscription — refused
  await settle();

  const rendered = screen.render(80).join("\n");
  assert.ok(rendered.includes("How should this capsule reach a model?"), "stays on the auth phase");
  assert.ok(rendered.includes("`claude` is not on PATH"));
  assert.ok(rendered.includes("Install Claude Code"));
  assert.equal(completed, false);
  assert.equal(getCapturedChoices(), undefined);
});

test("a failing check on one option is cleared by moving to the other", async () => {
  const { screen, dispatch } = makeWizard({
    checkEntryFn: () => ({ ok: false, reason: "`claude` is not on PATH", hint: "Install Claude Code" }),
  });

  dispatch(ENTER); // name
  dispatch(ENTER); // subscription — refused
  assert.ok(screen.render(80).join("\n").includes("`claude` is not on PATH"));

  dispatch(DOWN); // move to the API key option
  assert.ok(!screen.render(80).join("\n").includes("`claude` is not on PATH"));
});

test("a blocked scaffold shows the conflicting paths instead of completing", async () => {
  let completed = false;
  const { screen, dispatch } = makeWizard({
    onComplete: () => { completed = true; },
    scaffoldFn: () => Promise.resolve({ status: "blocked", existing: ["/tmp/fake-wizard-dir/murmur.yaml"] }),
  });

  dispatch(ENTER); // name
  dispatch(ENTER); // subscription -> scaffold
  await settle();

  const rendered = screen.render(80).join("\n");
  assert.ok(rendered.includes("already exist"));
  assert.ok(rendered.includes("/tmp/fake-wizard-dir/murmur.yaml"));
  assert.equal(completed, false);
});

test("a failed scaffold shows mur's diagnostic and that the directory is as it was", async () => {
  let completed = false;
  const output =
    "error[E-REG-001]: no version of murmur/tool-editor in github:murmur-nexus/murmur-artifacts fits WIT level 1, the level this mur serves; the newest is 0.7.0\n" +
    "  hint: pin a version that fits\n";
  const { screen, dispatch } = makeWizard({
    onComplete: () => { completed = true; },
    scaffoldFn: () =>
      Promise.resolve({
        status: "failed",
        artifact: "murmur/tool-editor",
        command: "mur install murmur/tool-editor",
        output,
        diagnostics: parseMurDiagnostics(output),
        leftovers: { notRemoved: [], changed: [] },
      }),
  });

  dispatch(ENTER); // name
  dispatch(ENTER); // subscription -> scaffold
  await settle();

  const lines = screen.render(200);
  const rendered = lines.join("\n");
  assert.ok(lines.some((l) => l.startsWith("\x1b[31m") && l.includes("Could not resolve murmur/tool-editor")));
  assert.ok(rendered.includes("No published version of this artifact fits the installed mur."));
  assert.ok(rendered.includes("error[E-REG-001]: no version of murmur/tool-editor"));
  assert.ok(rendered.includes("  hint: pin a version that fits"));
  assert.ok(rendered.includes("Removed what this run added; the directory is as it was."));
  assert.ok(rendered.includes("Press any key to exit."));
  assert.equal(completed, false);
});

test("a scaffold that throws ends on the failed view rather than resolving forever", async () => {
  const { screen, dispatch } = makeWizard({
    scaffoldFn: () => Promise.reject(new Error("EACCES: permission denied, open '/tmp/fake-wizard-dir/murmur.yaml'")),
  });

  dispatch(ENTER); // name
  dispatch(ENTER); // subscription -> scaffold
  await settle();

  const rendered = screen.render(200).join("\n");
  assert.ok(rendered.includes("Could not write the capsule: EACCES"));
  assert.ok(rendered.includes("Press any key to exit."));
});

// What murCannotListLines gives for a mur that serves explain-scope at an older schema.
const MUR_REFUSAL = [
  "The mur on $PATH, /opt/old/mur (mur_version older-stub), serves `mur run --explain-scope --json` at schema 2, and nexus reads schema 4.",
  "Nexus needs a mur that serves `mur run --explain-scope --json` at schema 4.",
  "To use one, put its directory first on $PATH:",
  "  PATH=<directory holding that mur>:$PATH nexus",
];

test("S12: the model list names each API model's thinking", () => {
  const { screen, dispatch } = makeWizard();
  dispatch(ENTER); // name
  dispatch(DOWN); // API key
  dispatch(ENTER);
  const lines = screen.render(120);
  assert.ok(lines.includes("\x1b[1m› Anthropic (claude-sonnet-5, thinking enabled)\x1b[0m"));
  assert.ok(lines.includes("  OpenAI (gpt-5.6-luna, thinking enabled)"));
});

test("S10: a mur that cannot launch the chosen model's manifest keeps the phase, shows its lines, and scaffolds nothing", async () => {
  let completed = false;
  const asked: string[] = [];
  let credentialChecks = 0;
  let refuse = true;
  const { screen, dispatch, getCapturedChoices } = makeWizard({
    onComplete: () => { completed = true; },
    checkMurFn: (entry) => {
      asked.push(entry.label);
      return refuse && entry.label === "Anthropic" ? MUR_REFUSAL : undefined;
    },
    checkEntryFn: () => {
      credentialChecks++;
      return { ok: true };
    },
  });

  dispatch(ENTER); // name
  dispatch(DOWN); // API key
  dispatch(ENTER);
  dispatch(ENTER); // Anthropic — refused by the mur
  await settle();

  const lines = screen.render(200);
  assert.ok(lines.includes("Which model should this capsule use?"), "stays on the model phase");
  assert.ok(lines.includes(`\x1b[31m${MUR_REFUSAL[0]}\x1b[0m`), "the first line is red");
  for (const line of MUR_REFUSAL.slice(1)) assert.ok(lines.includes(`\x1b[2m${line}\x1b[0m`), `dim: ${line}`);
  assert.ok(lines.every((row) => !row.includes("\n")), "no row holds a newline");
  assert.equal(credentialChecks, 0, "the mur is checked before the credential");
  assert.equal(completed, false);
  assert.equal(getCapturedChoices(), undefined);

  dispatch(ENTER); // the same mur, asked again
  assert.deepEqual(asked, ["Anthropic", "Anthropic"]);
  assert.ok(screen.render(200).includes(`\x1b[31m${MUR_REFUSAL[0]}\x1b[0m`));

  refuse = false; // a newer mur first on $PATH
  dispatch(ENTER);
  await settle();
  assert.equal(credentialChecks, 1);
  assert.equal(completed, true);
  assert.equal(getCapturedChoices()?.model, "anthropic");
});

test("S10: the refusal wraps onto rows of its own on a narrow screen, and moving clears it", () => {
  const { screen, dispatch } = makeWizard({ checkMurFn: () => MUR_REFUSAL });
  dispatch(ENTER); // name
  dispatch(DOWN); // API key
  dispatch(ENTER);
  dispatch(ENTER); // Anthropic — refused
  const lines = screen.render(60);
  const red = lines.filter((row) => row.startsWith("\x1b[31m"));
  assert.ok(red.length > 1, "the first line wraps, each row red");
  assert.ok(lines.every((row) => !row.includes("\n")));
  dispatch(DOWN);
  assert.ok(!screen.render(60).join("\n").includes("explain-scope"));
});

test("S10: the subscription path asks the mur too, before its credential", async () => {
  const asked: string[] = [];
  const { screen, dispatch } = makeWizard({
    checkMurFn: (entry) => {
      asked.push(entry.label);
      return MUR_REFUSAL;
    },
    checkEntryFn: () => assert.fail("the credential is not checked once the mur refuses"),
  });
  dispatch(ENTER); // name
  dispatch(ENTER); // subscription
  assert.deepEqual(asked, ["Claude Code"]);
  assert.ok(screen.render(200).includes("How should this capsule reach a model?"));
});
