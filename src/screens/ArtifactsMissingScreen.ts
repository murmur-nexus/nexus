import type { Component } from "../tui/index.js";
import type { TUI } from "../tui/index.js";
import type { InputHandler } from "../tui/index.js";
import { wrapTextWithAnsi } from "../tui/index.js";
import { renderLaunchWarnings } from "../launchWarnings.js";
import type { LaunchWarning } from "../launchWarnings.js";

// Shown in place of ErrorScreen specifically when the launch failure is `mur run`'s
// E-RUN-008 ("missing artifacts") — a first-run condition every seeded manifest hits,
// not a crash. Deliberately uncolored (no red, no "error" heading, no ✗) so it reads
// as the next setup step rather than a failure.
export class ArtifactsMissingScreen implements Component {
  private handler: InputHandler;

  constructor(
    private tui: TUI,
    private artifacts: readonly string[],
    private instruction: string,
    private warnings: readonly LaunchWarning[] = [],
  ) {
    this.handler = () => { process.exit(1); };
    tui.addInputListener(this.handler);
  }

  destroy(): void {
    this.tui.removeInputListener(this.handler);
  }

  render(width: number): string[] {
    const warningRows = renderLaunchWarnings(this.warnings, width);
    return [
      "",
      "\x1b[1mArtifacts needed\x1b[0m",
      "\x1b[2m─────────────────\x1b[0m",
      ...wrapTextWithAnsi("This capsule's manifest declares artifacts that aren't installed yet:", Math.max(1, width)),
      "",
      ...this.artifacts.map((a) => `  ${a}`),
      "",
      "Install them, then run nexus again:",
      "",
      ...wrapTextWithAnsi(this.instruction, Math.max(1, width - 2)).map((row) => `  \x1b[1m${row}\x1b[0m`),
      "",
      ...warningRows,
      "\x1b[2mPress any key to exit.\x1b[0m",
    ];
  }
}
