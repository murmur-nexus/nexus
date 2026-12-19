import fs from "node:fs";

import type { Component } from "../tui/index.js";
import type { TUI } from "../tui/index.js";
import type { InputHandler } from "../tui/index.js";
import type { KeyEvent } from "../tui/index.js";
import { wrapTextWithAnsi } from "../tui/index.js";
import { renderLaunchWarnings } from "../launchWarnings.js";
import type { LaunchWarning } from "../launchWarnings.js";
import { checkGithubToken as defaultCheckGithubToken } from "../preflight.js";
import type { GithubTokenCheckOptions, PreflightResult } from "../preflight.js";
import {
  removeGithubToolFromInstructions,
  removeGithubToolFromLock,
  removeGithubToolFromManifest,
} from "../manifestGithubTool.js";

type Selection = "check" | "remove";
type Phase = "choice" | "confirm";
type ConfirmSelection = "no" | "yes";

export interface GithubTokenScreenPaths {
  readonly manifestPath: string;
  readonly instructionsPath: string;
  readonly lockPath: string;
}

interface GithubTokenScreenOptions {
  readonly paths: GithubTokenScreenPaths;
  readonly reason: string;
  readonly hint: string;
  readonly onResolved: () => void;
  readonly onRemoved: () => void;
  readonly warnings?: readonly LaunchWarning[];
  // Test-only seams: production code always uses the real implementations.
  readonly checkGithubToken?: (opts: GithubTokenCheckOptions) => PreflightResult;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly applyRemoval?: (paths: GithubTokenScreenPaths) => void;
}

function defaultApplyRemoval(paths: GithubTokenScreenPaths): void {
  const manifestText = fs.readFileSync(paths.manifestPath, "utf8");
  const manifestResult = removeGithubToolFromManifest(manifestText);
  if (manifestResult.changed) fs.writeFileSync(paths.manifestPath, manifestResult.text);

  const instructionsText = fs.readFileSync(paths.instructionsPath, "utf8");
  const instructionsResult = removeGithubToolFromInstructions(instructionsText);
  if (instructionsResult.changed) fs.writeFileSync(paths.instructionsPath, instructionsResult.text);

  try {
    const lockText = fs.readFileSync(paths.lockPath, "utf8");
    const lockResult = removeGithubToolFromLock(lockText);
    if (lockResult.changed) fs.writeFileSync(paths.lockPath, lockResult.text);
  } catch {
    // No lock file yet (nothing installed) — nothing to remove from it.
  }
}

const CONFIRM_TEXT =
  "Remove the GitHub tool from this capsule? Nexus won't be able to push branches or open and merge pull requests for you.";

// Blocks a launch whose manifest declares murmur/tool-github but whose GITHUB_TOKEN
// does not currently resolve — mirrors InstallPromptScreen's shape (options object with
// injectable test seams, an internal selection enum, completion callbacks App.ts wires
// up), with a second nested confirmation sub-state InstallPromptScreen does not need.
export class GithubTokenScreen implements Component {
  private handler: InputHandler;
  private checkGithubToken: (opts: GithubTokenCheckOptions) => PreflightResult;
  private applyRemoval: (paths: GithubTokenScreenPaths) => void;

  private phase: Phase = "choice";
  private selection: Selection = "check";
  private confirmSelection: ConfirmSelection = "no";
  private reason: string;
  private hint: string;

  constructor(
    private tui: TUI,
    private opts: GithubTokenScreenOptions,
  ) {
    this.checkGithubToken = opts.checkGithubToken ?? defaultCheckGithubToken;
    this.applyRemoval = opts.applyRemoval ?? defaultApplyRemoval;
    this.reason = opts.reason;
    this.hint = opts.hint;
    this.handler = (event) => this.handleKey(event);
    tui.addInputListener(this.handler);
  }

  destroy(): void {
    this.tui.removeInputListener(this.handler);
  }

  private handleKey(event: KeyEvent): { consume: boolean } | void {
    if (event.key === "escape") {
      process.exit(1);
      return { consume: true };
    }

    if (this.phase === "confirm") {
      if (event.key === "up" || event.key === "down" || event.key === "left" || event.key === "right" || event.key === "tab") {
        this.confirmSelection = this.confirmSelection === "no" ? "yes" : "no";
        this.tui.requestRender();
        return { consume: true };
      }
      if (event.key === "enter") {
        if (this.confirmSelection === "no") {
          this.phase = "choice";
          this.tui.requestRender();
        } else {
          this.applyRemoval(this.opts.paths);
          this.opts.onRemoved();
        }
        return { consume: true };
      }
      return { consume: true };
    }

    // phase === "choice"
    if (event.key === "up" || event.key === "down" || event.key === "left" || event.key === "right" || event.key === "tab") {
      this.selection = this.selection === "check" ? "remove" : "check";
      this.tui.requestRender();
      return { consume: true };
    }

    if (event.key === "enter") {
      if (this.selection === "check") {
        const result = this.checkGithubToken({ env: this.opts.env, home: this.opts.home });
        if (result.ok) {
          this.opts.onResolved();
        } else {
          this.reason = result.reason;
          this.hint = result.hint;
          this.tui.requestRender();
        }
      } else {
        this.phase = "confirm";
        this.confirmSelection = "no";
        this.tui.requestRender();
      }
      return { consume: true };
    }
  }

  render(width: number): string[] {
    const header = [
      "",
      "\x1b[1mGitHub token needed\x1b[0m",
      "\x1b[2m────────────────────\x1b[0m",
      ...wrapTextWithAnsi(this.reason, Math.max(1, width)).map((line) => `\x1b[31m${line}\x1b[0m`),
      "",
      ...this.hint.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width))).map((line) => `\x1b[2m${line}\x1b[0m`),
      "",
      ...renderLaunchWarnings(this.opts.warnings ?? [], width),
    ];

    if (this.phase === "confirm") {
      return [
        ...header,
        ...wrapTextWithAnsi(CONFIRM_TEXT, Math.max(1, width)),
        "",
        this.confirmSelection === "no" ? "\x1b[1m› No\x1b[0m" : "  No",
        this.confirmSelection === "yes" ? "\x1b[1m› Yes\x1b[0m" : "  Yes",
        "",
        "\x1b[2mUp/down to choose, Enter to confirm.\x1b[0m",
      ];
    }

    return [
      ...header,
      this.selection === "check" ? "\x1b[1m› Check again\x1b[0m" : "  Check again",
      this.selection === "remove" ? "\x1b[1m› Remove the GitHub tool\x1b[0m" : "  Remove the GitHub tool",
      "",
      "\x1b[2mUp/down to choose, Enter to confirm.\x1b[0m",
    ];
  }
}
