import type { Component } from "../tui/index.js";
import type { TUI } from "../tui/index.js";
import type { InputHandler } from "../tui/index.js";
import type { KeyEvent } from "../tui/index.js";
import { wrapTextWithAnsi } from "../tui/index.js";
import { renderLaunchWarnings } from "../launchWarnings.js";
import type { LaunchWarning } from "../launchWarnings.js";
import { runInstall as defaultRunInstall } from "../installRunner.js";
import type { InstallRunOptions, InstallRunResult } from "../installRunner.js";
import { buildRateLimitGuidance, detectGitHubRateLimit, githubTokenState } from "../githubRateLimit.js";
import { registryUnreachable } from "../artifactSetup.js";

type Selection = "install" | "quit";

const UNREACHABLE_LINE = "The artifact registry could not be reached. Check the network connection, then run nexus again.";
type Phase = "prompt" | "running" | "failed";

interface InstallPromptScreenOptions {
  artifacts: readonly string[];
  instruction: string;
  cwd: string;
  onInstalled: () => void;
  warnings?: readonly LaunchWarning[];
  // Test-only seam: production code always uses installRunner's real runInstall.
  runInstall?: (options: InstallRunOptions) => Promise<InstallRunResult>;
  // Test-only seam: the environment `mur install` inherits, read only to report which
  // GitHub token a rate-limited install had available. Production reads process.env.
  env?: NodeJS.ProcessEnv;
}

// Shown in place of ArtifactsMissingScreen when stdin is a TTY: offers to run
// `mur install` on the spot rather than only naming the command. Quit is the default
// selection (a bare Enter quits, mirroring ArtifactsMissingScreen's/ErrorScreen's
// press-any-key-to-exit convention) so the interactive path never runs anything
// without an explicit choice.
export class InstallPromptScreen implements Component {
  private handler: InputHandler;
  private runInstall: (options: InstallRunOptions) => Promise<InstallRunResult>;
  private selection: Selection = "quit";
  private phase: Phase = "prompt";
  private outputLines: string[] = [];

  constructor(
    private tui: TUI,
    private opts: InstallPromptScreenOptions,
  ) {
    this.runInstall = opts.runInstall ?? defaultRunInstall;
    this.handler = (event) => this.handleKey(event);
    tui.addInputListener(this.handler);
  }

  destroy(): void {
    this.tui.removeInputListener(this.handler);
  }

  private handleKey(event: KeyEvent): { consume: boolean } | void {
    if (this.phase === "running") {
      // Swallow input while `mur install` is in flight — no retry, no cancel.
      return { consume: true };
    }

    if (this.phase === "failed") {
      process.exit(1);
    }

    if (event.key === "up" || event.key === "down" || event.key === "left" || event.key === "right" || event.key === "tab") {
      this.selection = this.selection === "quit" ? "install" : "quit";
      this.tui.requestRender();
      return { consume: true };
    }

    if (event.key === "enter") {
      if (this.selection === "quit") {
        process.exit(1);
      } else {
        this.startInstall();
      }
      return { consume: true };
    }
  }

  private startInstall(): void {
    this.phase = "running";
    this.outputLines = [];
    this.tui.requestRender();

    void this.runInstall({
      cwd: this.opts.cwd,
      onOutput: (chunk) => {
        const lines = chunk.split("\n").filter((l) => l.length > 0);
        this.outputLines.push(...lines);
        this.tui.requestRender();
      },
    }).then((result) => {
      if (result.code === 0 && !result.signal) {
        this.opts.onInstalled();
      } else {
        this.phase = "failed";
        this.tui.requestRender();
      }
    });
  }

  render(width: number): string[] {
    const header = [
      "",
      "\x1b[1mArtifacts needed\x1b[0m",
      "\x1b[2m─────────────────\x1b[0m",
      ...wrapTextWithAnsi("This capsule's manifest declares artifacts that aren't installed yet:", Math.max(1, width)),
      "",
      ...this.opts.artifacts.map((a) => `  ${a}`),
      "",
      ...wrapTextWithAnsi(this.opts.instruction, Math.max(1, width - 2)).map((row) => `  \x1b[1m${row}\x1b[0m`),
      "",
      ...renderLaunchWarnings(this.opts.warnings ?? [], width),
    ];

    if (this.phase === "prompt") {
      return [
        ...header,
        this.selection === "install" ? "\x1b[1m› Install now\x1b[0m" : "  Install now",
        this.selection === "quit" ? "\x1b[1m› Quit\x1b[0m" : "  Quit",
        "",
        "\x1b[2mUp/down to choose, Enter to confirm.\x1b[0m",
      ];
    }

    const outputSection = [
      "\x1b[2mmur install output:\x1b[0m",
      ...this.outputLines,
      "",
    ];

    if (this.phase === "running") {
      return [...header, ...outputSection, "\x1b[2mInstalling…\x1b[0m"];
    }

    // phase === "failed". A rate limit is the one failure with a fix the user can carry
    // out right now, so it gets named and answered instead of leaving `mur`'s own
    // `hint: run mur doctor` as the last word — doctor reports no source credentials.
    // A source that did not answer at all is named too, so a network failure does not
    // read like a broken manifest.
    const output = this.outputLines.join("\n");
    const rateLimited = detectGitHubRateLimit(output);
    const diagnosis = rateLimited
      ? ["", ...buildRateLimitGuidance(githubTokenState(this.opts.env ?? process.env), this.opts.instruction)]
      : [];
    const unreachable = registryUnreachable(output) ? wrapTextWithAnsi(UNREACHABLE_LINE, Math.max(1, width)) : [];

    return [
      ...header,
      ...outputSection,
      "\x1b[31mInstall failed.\x1b[0m",
      ...unreachable,
      ...diagnosis,
      "",
      "\x1b[2mPress any key to exit.\x1b[0m",
    ];
  }
}
