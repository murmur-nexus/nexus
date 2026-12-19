import type { Focusable, KeyEvent } from "../tui/index.js";
import { truncateToWidth, wrapTextWithAnsi } from "../tui/index.js";
import { CONFIG_SETTINGS } from "../config.js";
import { APPROVAL_SETTING_KEY, UNCONFINED_APPROVAL_HINT } from "../triggers/words.js";
import type { NexusConfig } from "../config.js";
import type { BrowserFound } from "../browserDetect.js";
import { BROWSER_TOOL_ARTIFACT } from "../artifactNames.js";

/**
 * The `Browser tool` row: what /config found when it opened, and where adding it got to.
 * A project setting rather than a personal one, so it is never part of NexusConfig and
 * never saved with it: `on` edits the project's murmur.yaml.
 */
export type BrowserRowState =
  | { kind: "offer"; found: BrowserFound }
  | { kind: "adding" }
  | { kind: "added" }
  /** `name` is the declared entry's, `murmur/tool-browser` when absent. */
  | { kind: "declared"; name?: string }
  | { kind: "failed"; reason: string; found: BrowserFound }
  | { kind: "none"; hint: string }
  | { kind: "unusable"; hint: string }
  /** The mur on PATH does not serve murmur:process, so tool-browser cannot run under it. */
  | { kind: "needs-mur"; hint: string };

const BROWSER_ROW_LABEL = "Browser tool";

const UNCONFINED_HINT = UNCONFINED_APPROVAL_HINT;

const OFF_ON = "\x1b[1m[off]\x1b[0m \x1b[2m on \x1b[0m";
const ON = "\x1b[1m[on]\x1b[0m";

function browserChoices(state: BrowserRowState): string {
  switch (state.kind) {
    case "offer":
    case "failed":
      return OFF_ON;
    case "adding":
      return "\x1b[2madding…\x1b[0m";
    case "added":
    case "declared":
      return ON;
    case "none":
    case "unusable":
      return "\x1b[2mnot found\x1b[0m";
    case "needs-mur":
      return "\x1b[2mnot available\x1b[0m";
  }
}

function browserHint(state: BrowserRowState): string {
  switch (state.kind) {
    case "offer":
      return `Found ${state.found.label} at ${state.found.program}; on adds ${BROWSER_TOOL_ARTIFACT} to murmur.yaml`;
    case "adding":
      return "";
    case "added":
      return "added to murmur.yaml; takes effect at the next launch";
    case "declared":
      return `murmur.yaml declares ${state.name ?? BROWSER_TOOL_ARTIFACT}; remove it there by hand to turn it off`;
    case "failed":
      return state.reason;
    case "none":
    case "unusable":
    case "needs-mur":
      return state.hint;
  }
}

/**
 * The `/config` panel: the settings this build has, the value each is on, and
 * what choosing the other one would mean.
 *
 * Every setting is a small closed set of choices, so there is no text to type
 * and nothing to validate — up and down move between settings, left and right
 * move between a setting's choices, and a change takes effect as it is made
 * rather than on a save that could be forgotten.
 */
export class ConfigOverlay implements Focusable {
  focused = true;
  private row = 0;

  onChange?: (config: NexusConfig) => void;
  onClose?: () => void;
  /** Called when the browser row is turned on from `offer` or `failed`. */
  onAddBrowser?: () => void;

  private browser: BrowserRowState | undefined;
  /** This session runs unconfined: settings that only govern contained sessions show it instead of their value. */
  private readonly unconfined: boolean;

  constructor(
    private config: NexusConfig,
    options: { browser?: BrowserRowState; unconfined?: boolean } = {},
  ) {
    this.browser = options.browser;
    this.unconfined = options.unconfined === true;
  }

  setBrowserState(state: BrowserRowState): void {
    this.browser = state;
  }

  /** Whether this session being unconfined decides `key`, so the setting is not what applies. */
  private overridden(key: keyof NexusConfig): boolean {
    return this.unconfined && key === APPROVAL_SETTING_KEY;
  }

  /** Every row: the settings, then the browser row when there is one. */
  private rowCount(): number {
    return CONFIG_SETTINGS.length + (this.browser ? 1 : 0);
  }

  private onBrowserRow(): boolean {
    return this.browser !== undefined && this.row === CONFIG_SETTINGS.length;
  }

  handleInput(event: KeyEvent): { consume: boolean } | void {
    const { key } = event;
    if (key === "escape" || key === "enter" || (key === "q" && !event.super)) {
      this.onClose?.();
      return { consume: true };
    }
    if (key === "up" || key === "down") {
      const delta = key === "up" ? -1 : 1;
      this.row = (this.row + delta + this.rowCount()) % this.rowCount();
      return { consume: true };
    }
    // parseKey reports the space bar as " ", never as "space".
    if (key === "left" || key === "right" || key === "space" || key === " " || key === "tab") {
      if (this.onBrowserRow()) {
        if (this.browser?.kind === "offer" || this.browser?.kind === "failed") this.onAddBrowser?.();
        return { consume: true };
      }
      this.cycle(key === "left" ? -1 : 1);
      return { consume: true };
    }
    // Nothing else means anything here, and letting a keystroke through would
    // type it into the input area hiding behind this panel.
    return { consume: true };
  }

  private cycle(delta: number): void {
    const setting = CONFIG_SETTINGS[this.row];
    // Shown as `unconfined`, not as a value: changing it here would only change what a
    // contained session does, and this one is not.
    if (this.overridden(setting.key)) return;
    const values = setting.options.map((o) => o.value);
    const current = values.indexOf(this.config[setting.key]);
    const next = values[(current + delta + values.length) % values.length];
    // Every value came from this setting's own option list, which is typed to
    // the field it sets — the cast restates what the declaration already knows.
    this.config = { ...this.config, [setting.key]: next };
    this.onChange?.(this.config);
  }

  render(width: number): string[] {
    const lines: string[] = ["", "  \x1b[1mConfig\x1b[0m", ""];
    for (let i = 0; i < CONFIG_SETTINGS.length; i++) {
      const setting = CONFIG_SETTINGS[i];
      const selected = i === this.row;
      const marker = selected ? "\x1b[38;5;214m›\x1b[0m" : " ";
      const label = selected ? `\x1b[1m${setting.label}\x1b[0m` : setting.label;
      lines.push(`  ${marker} ${label}`);

      const current = this.config[setting.key] as string;
      const overridden = this.overridden(setting.key);
      const choices = overridden
        ? "\x1b[1m[unconfined]\x1b[0m"
        : setting.options
            .map((o) => (o.value === current ? `\x1b[1m[${o.label}]\x1b[0m` : `\x1b[2m ${o.label} \x1b[0m`))
            .join(" ");
      lines.push(`      ${choices}`);

      // Only the selected setting says what its value means, so the panel stays
      // within a 24-row terminal however many settings it lists.
      if (selected) {
        const hint = overridden
          ? UNCONFINED_HINT
          : (setting.options.find((o) => o.value === current)?.hint ?? "");
        lines.push(`      \x1b[2m${truncateToWidth(hint, Math.max(0, width - 6))}\x1b[0m`);
      }
      // A blank row sets the selected setting (and its hint) apart; between the
      // rest it is dropped, which keeps seven settings inside 24 rows.
      if (selected) lines.push("");
    }
    if (this.browser) {
      const selected = this.onBrowserRow();
      const marker = selected ? "\x1b[38;5;214m›\x1b[0m" : " ";
      const label = selected ? `\x1b[1m${BROWSER_ROW_LABEL}\x1b[0m` : BROWSER_ROW_LABEL;
      lines.push(`  ${marker} ${label}`);
      lines.push(`      ${browserChoices(this.browser)}`);
      // Wrapped, not cut: the hint can carry an install command or a path the reader needs whole.
      const hint = selected ? browserHint(this.browser) : "";
      if (hint !== "") {
        for (const row of wrapTextWithAnsi(hint, Math.max(1, width - 6))) {
          lines.push(`      \x1b[2m${row.trimEnd()}\x1b[0m`);
        }
      }
      lines.push("");
    }
    lines.push("  \x1b[2mUp/down to choose a setting, left/right to change it, Esc to close.\x1b[0m");
    lines.push("");
    return lines;
  }
}
