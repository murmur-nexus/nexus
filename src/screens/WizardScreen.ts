import { type Component, type TUI, type InputHandler, type KeyEvent, Input, wrapTextWithAnsi } from "../tui/index.js";

import { generateName, validateName } from "../manifestTemplate.js";
import { formatScaffoldFailure, scaffoldCapsule, type ScaffoldChoices, type ScaffoldProgress, type ScaffoldResult } from "../scaffold.js";
import { API_MODEL_CHOICES, MODEL_TABLE, SUBSCRIPTION_MODEL_CHOICE, type AuthPath, type ModelChoice, type ModelTableEntry } from "../modelTable.js";
import { checkEntry, type PreflightResult } from "../preflight.js";
import { detectBrowserOffer, type BrowserDetection } from "../browserDetect.js";
import { browserToolNotAddedWarning } from "../manifestBrowserTool.js";
import { BROWSER_TOOL_ARTIFACT } from "../artifactNames.js";
import type { LaunchWarning } from "../launchWarnings.js";
import { firstRunMurRefusal } from "../firstRunMur.js";
import { errorMessage } from "../util.js";

type Phase = "name" | "auth" | "model" | "browser" | "resolving" | "blocked" | "failed";

/** What the wizard hands on with the manifest path: warnings for the launch that follows. */
export interface WizardNotes {
  readonly warnings: readonly LaunchWarning[];
}

type ScaffoldFn = (
  dir: string,
  choices: ScaffoldChoices,
  options: { onProgress: (p: ScaffoldProgress) => void },
) => Promise<ScaffoldResult>;

const AUTH_PATHS: readonly AuthPath[] = ["subscription", "api"];

// The one line each option carries: what it drives, and what pays for the work.
const AUTH_DESCRIPTIONS: Readonly<Record<AuthPath, string>> = {
  subscription: "drives the claude CLI you are logged into, billed to that subscription",
  api: "calls a provider API with a key from your environment",
};

/** The keys that move the selection within a list of choices. */
function isMoveKey(event: KeyEvent): boolean {
  return event.key === "up" || event.key === "down" || event.key === "left" || event.key === "right" || event.key === "tab";
}

interface WizardScreenOptions {
  cwd: string;
  onComplete: (manifestPath: string, notes?: WizardNotes) => void;
  // Test seams — production code always uses the real implementations.
  generateNameFn?: () => string;
  scaffoldFn?: ScaffoldFn;
  checkEntryFn?: (entry: ModelTableEntry) => PreflightResult;
  // Why the mur on $PATH cannot launch the manifest written for `entry`, as lines; undefined when it can.
  checkMurFn?: (entry: ModelTableEntry) => string[] | undefined;
  detectBrowserFn?: () => BrowserDetection;
  // Set when nexus was started with `--unconfined`: the manifest is written without containment.
  unconfined?: boolean;
}

const BROWSER_CHOICES = ["Yes", "No"] as const;

// First-run wizard: asks for a name, asks how the capsule should reach a model —
// a subscription the developer is logged into, or a provider API key — and on the
// API path which provider, then has `mur` resolve every artifact while it scaffolds
// murmur.yaml, murmur.lock and instructions.md (and compaction.md, where that
// transport reads one), and hands the manifest path back via onComplete —
// mirroring InstallPromptScreen's constructor-injectable seam and App.ts's
// construct-fresh-StartupScreen-and-relaunch pattern for what happens next.
export class WizardScreen implements Component {
  private handler: InputHandler;
  private phase: Phase = "name";

  private nameInput = new Input({ multiline: false });
  private nameError: string | undefined;

  // The confirmed model choice, set by confirmChoice() once its credential checked out.
  private choice: ModelChoice = SUBSCRIPTION_MODEL_CHOICE;

  private authIndex = 0;
  private modelIndex = 0;
  // The failed credential check that keeps the current phase from advancing.
  // Cleared on every move, so it always describes the option now selected.
  private preflightError: PreflightResult | undefined;
  // The mur on $PATH's refusal of the selected option, kept and cleared like preflightError.
  private murRefusal: readonly string[] | undefined;
  private blockedExisting: readonly string[] = [];
  // Each artifact mur has been asked for so far, with its version once pinned.
  private resolving: { name: string; version?: string }[] = [];
  // What the browser step found, read once on entering it.
  private browser: BrowserDetection | undefined;
  private browserIndex = 0;
  private failureLines: readonly string[] = [];

  private scaffoldFn: ScaffoldFn;
  private checkEntryFn: (entry: ModelTableEntry) => PreflightResult;
  private checkMurFn: (entry: ModelTableEntry) => string[] | undefined;

  constructor(
    private tui: TUI,
    private opts: WizardScreenOptions,
  ) {
    this.scaffoldFn = opts.scaffoldFn ?? scaffoldCapsule;
    this.checkEntryFn = opts.checkEntryFn ?? ((entry) => checkEntry(entry));
    this.checkMurFn = opts.checkMurFn ?? ((entry) => firstRunMurRefusal(entry));

    this.nameInput.focused = true;
    this.nameInput.onChange = () => {
      this.nameError = undefined;
    };

    const suggested = (opts.generateNameFn ?? generateName)();
    for (const ch of suggested) {
      this.nameInput.handleInput({ raw: ch, key: ch, ctrl: false, shift: false, alt: false });
    }

    this.handler = (event) => this.handleKey(event);
    tui.addInputListener(this.handler);
  }

  destroy(): void {
    this.tui.removeInputListener(this.handler);
  }

  private handleKey(event: KeyEvent): { consume: boolean } | void {
    if (this.phase === "blocked" || this.phase === "failed") {
      process.exit(1);
    }

    if (this.phase === "resolving") {
      // `mur install` is in flight — no retry, no cancel.
      return { consume: true };
    }

    if (this.phase === "browser") {
      const browser = this.browser;
      if (browser?.kind === "found" && isMoveKey(event)) {
        this.browserIndex = (this.browserIndex + 1) % BROWSER_CHOICES.length;
        this.tui.requestRender();
        return { consume: true };
      }
      if (event.key === "enter") {
        const accepted = browser?.kind === "found" && BROWSER_CHOICES[this.browserIndex] === "Yes" ? browser : undefined;
        this.finish(accepted);
      }
      return { consume: true };
    }

    if (this.phase === "name") {
      if (event.key === "enter") {
        const value = this.nameInput.getValue();
        const validation = validateName(value);
        if (!validation.valid) {
          this.nameError = validation.reason;
          this.tui.requestRender();
          return { consume: true };
        }
        this.nameError = undefined;
        this.phase = "auth";
        this.tui.requestRender();
        return { consume: true };
      }
      const result = this.nameInput.handleInput(event);
      if (result?.consume) this.tui.requestRender();
      return result;
    }

    if (this.phase === "auth") {
      if (isMoveKey(event)) {
        this.authIndex = (this.authIndex + 1) % AUTH_PATHS.length;
        this.clearErrors();
        this.tui.requestRender();
        return { consume: true };
      }
      if (event.key === "enter") {
        if (AUTH_PATHS[this.authIndex] === "api") {
          // Which provider, and so which key, is the next question — the check
          // that matters here is made on that answer rather than on this one.
          this.clearErrors();
          this.phase = "model";
          this.tui.requestRender();
          return { consume: true };
        }
        this.confirmChoice(SUBSCRIPTION_MODEL_CHOICE);
        return { consume: true };
      }
      return { consume: true };
    }

    if (this.phase === "model") {
      if (isMoveKey(event)) {
        this.modelIndex = (this.modelIndex + 1) % API_MODEL_CHOICES.length;
        this.clearErrors();
        this.tui.requestRender();
        return { consume: true };
      }
      if (event.key === "enter") {
        this.confirmChoice(API_MODEL_CHOICES[this.modelIndex]);
        return { consume: true };
      }
      return { consume: true };
    }
  }

  private clearErrors(): void {
    this.preflightError = undefined;
    this.murRefusal = undefined;
  }

  // A choice is confirmed only once the mur on $PATH can launch the manifest it
  // writes and its credential is actually there. A failed check leaves the phase
  // exactly where it was, so fixing the mur or the credential and pressing Enter
  // again re-runs it rather than restarting the wizard.
  private confirmChoice(choice: ModelChoice): void {
    const entry = MODEL_TABLE[choice];
    const refusal = this.checkMurFn(entry);
    if (refusal !== undefined) {
      this.preflightError = undefined;
      this.murRefusal = refusal;
      this.tui.requestRender();
      return;
    }
    this.murRefusal = undefined;
    const result = this.checkEntryFn(entry);
    if (!result.ok) {
      this.preflightError = result;
      this.tui.requestRender();
      return;
    }
    this.preflightError = undefined;
    this.choice = choice;
    this.enterBrowserPhase();
  }

  // Asked once the model is settled and before anything is written: a "No" writes the
  // manifest exactly as it would be without this step.
  private enterBrowserPhase(): void {
    this.browser = (this.opts.detectBrowserFn ?? (() => detectBrowserOffer()))();
    this.browserIndex = 0;
    this.phase = "browser";
    this.tui.requestRender();
  }

  private finish(browser?: Extract<BrowserDetection, { kind: "found" }>): void {
    this.phase = "resolving";
    this.resolving = [];
    this.tui.requestRender();

    const choices: ScaffoldChoices = {
      name: this.nameInput.getValue(),
      model: this.choice,
      ...(browser ? { browser } : {}),
      ...(this.opts.unconfined ? { unconfined: true } : {}),
    };
    const onProgress = (p: ScaffoldProgress): void => {
      if (p.kind === "resolving") {
        this.resolving.push({ name: p.name });
      } else {
        const row = this.resolving.find((r) => r.name === p.name && r.version === undefined);
        if (row) row.version = p.version;
        else this.resolving.push({ name: p.name, version: p.version });
      }
      this.tui.requestRender();
    };

    void this.scaffoldFn(this.opts.cwd, choices, { onProgress }).then((result) => {
      if (result.status === "written") {
        if (result.browserNotAdded) {
          this.opts.onComplete(result.files.manifestPath, { warnings: [browserToolNotAddedWarning(result.browserNotAdded)] });
        } else {
          this.opts.onComplete(result.files.manifestPath);
        }
        return;
      }
      if (result.status === "blocked") {
        this.phase = "blocked";
        this.blockedExisting = result.existing;
      } else {
        this.phase = "failed";
        this.failureLines = formatScaffoldFailure(result);
      }
      this.tui.requestRender();
    }, (err: unknown) => {
      // A filesystem error rather than a refusal from mur; the scaffold has
      // already removed what it wrote.
      this.phase = "failed";
      this.failureLines = [`Could not write the capsule: ${errorMessage(err)}`];
      this.tui.requestRender();
    });
  }

  private browserLines(width: number): string[] {
    const browser = this.browser;
    if (browser?.kind !== "found") {
      const hint = browser?.hint ?? "";
      return [
        "No browser for this capsule.",
        "",
        ...wrapTextWithAnsi(hint, Math.max(1, width)),
        "",
        "\x1b[2mEnter to continue.\x1b[0m",
      ];
    }
    const linked = browser.link ? " (linked from ~/.nexus/bin)" : "";
    const what =
      `Yes adds ${BROWSER_TOOL_ARTIFACT} and grants it as ${browser.grant}${linked}, ` +
      "and raises the capsule's memory limits so Chrome can start.";
    const choices = BROWSER_CHOICES.map((choice, i) => (i === this.browserIndex ? `\x1b[1m› ${choice}\x1b[0m` : `  ${choice}`));
    return [
      "Give this capsule a browser?",
      "",
      ...wrapTextWithAnsi(`Found ${browser.label} at ${browser.program}.`, Math.max(1, width)),
      ...wrapTextWithAnsi(what, Math.max(1, width)).map((row) => `\x1b[2m${row}\x1b[0m`),
      "",
      ...choices,
      "",
      "\x1b[2mUp/down to choose, Enter to confirm.\x1b[0m",
    ];
  }

  /**
   * The failed check, its first line in red and the rest dim, or nothing at all when the
   * selected option is usable. A line wider than the screen wraps onto rows of its own.
   */
  private errorLines(width: number): string[] {
    const refusal = this.murRefusal;
    if (refusal !== undefined) {
      const rows = refusal.flatMap((line, i) =>
        wrapTextWithAnsi(line, Math.max(1, width)).map((row) => (i === 0 ? `\x1b[31m${row}\x1b[0m` : `\x1b[2m${row}\x1b[0m`)),
      );
      return ["", ...rows];
    }
    const error = this.preflightError;
    if (!error || error.ok) return [];
    return ["", `\x1b[31m${error.reason}\x1b[0m`, `\x1b[2m${error.hint}\x1b[0m`];
  }

  render(width: number): string[] {
    const header = ["", "\x1b[1mnexus — first run\x1b[0m", "\x1b[2m────────────────────────\x1b[0m", ""];

    if (this.phase === "name") {
      return [
        ...header,
        "What should this capsule be called?",
        ...this.nameInput.render(width),
        ...(this.nameError ? ["", `\x1b[31m${this.nameError}\x1b[0m`] : []),
        "",
        "\x1b[2mEnter to confirm.\x1b[0m",
      ];
    }


    if (this.phase === "auth") {
      const lines = AUTH_PATHS.map((path, i) => {
        const label = path === "subscription" ? "Subscription" : "API key";
        const row = `${label} — ${AUTH_DESCRIPTIONS[path]}`;
        return i === this.authIndex ? `\x1b[1m› ${row}\x1b[0m` : `  ${row}`;
      });
      return [
        ...header,
        "How should this capsule reach a model?",
        "",
        ...lines,
        ...this.errorLines(width),
        "",
        "\x1b[2mUp/down to choose, Enter to confirm.\x1b[0m",
      ];
    }

    if (this.phase === "model") {
      const lines = API_MODEL_CHOICES.map((choice, i) => {
        const entry = MODEL_TABLE[choice];
        const name =
          entry.transport !== "http"
            ? entry.label
            : entry.thinking !== undefined
              ? `${entry.label} (${entry.model}, thinking ${entry.thinking})`
              : `${entry.label} (${entry.model})`;
        return i === this.modelIndex ? `\x1b[1m› ${name}\x1b[0m` : `  ${name}`;
      });
      return [
        ...header,
        "Which model should this capsule use?",
        "",
        ...lines,
        ...this.errorLines(width),
        "",
        "\x1b[2mUp/down to choose, Enter to confirm.\x1b[0m",
      ];
    }

    if (this.phase === "browser") {
      return [...header, ...this.browserLines(width)];
    }

    if (this.phase === "resolving") {
      return [
        ...header,
        "Resolving artifacts with mur…",
        "",
        ...this.resolving.map((r) => `  ${r.name} ${r.version ?? "…"}`),
        "",
        "\x1b[2mmur picks the newest version of each that fits it.\x1b[0m",
      ];
    }

    if (this.phase === "failed") {
      const rows = this.failureLines.flatMap((line, i) =>
        wrapTextWithAnsi(line, Math.max(1, width)).map((row) => (i === 0 ? `\x1b[31m${row}\x1b[0m` : row)),
      );
      return [...header, ...rows, "", "\x1b[2mPress any key to exit.\x1b[0m"];
    }

    // phase === "blocked"
    return [
      ...header,
      "\x1b[31mCouldn't write the manifest: the following already exist:\x1b[0m",
      "",
      ...this.blockedExisting.map((p) => `  ${p}`),
      "",
      "\x1b[2mPress any key to exit.\x1b[0m",
    ];
  }
}
