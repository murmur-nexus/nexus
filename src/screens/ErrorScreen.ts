import type { Component } from "../tui/index.js";
import type { TUI } from "../tui/index.js";
import type { InputHandler } from "../tui/index.js";
import { wrapTextWithAnsi } from "../tui/index.js";
import { renderLaunchWarnings } from "../launchWarnings.js";
import type { LaunchWarning } from "../launchWarnings.js";

export class ErrorScreen implements Component {
  private handler: InputHandler;

  constructor(
    private tui: TUI,
    private reason: string,
    private sessionId?: string,
    private manifestPath?: string,
    private stderrTail?: readonly string[],
    private warnings?: readonly LaunchWarning[],
    private stderrDropped?: number,
    // A plain-language line explaining what the reason means, shown above it.
    private headline?: string,
  ) {
    this.handler = () => { process.exit(1); };
    tui.addInputListener(this.handler);
  }

  destroy(): void {
    this.tui.removeInputListener(this.handler);
  }

  render(width: number): string[] {
    const prefixCols = 2; // "✗ "
    const innerWidth = Math.max(1, width - prefixCols);
    const reasonLines = wrapTextWithAnsi(this.reason, innerWidth);

    const tailWidth = Math.max(1, width - 2);
    const dropped = this.stderrDropped ?? 0;
    const tailRows = (this.stderrTail ?? []).flatMap((line) =>
      wrapTextWithAnsi(line, tailWidth).map((row) => `\x1b[2m  ${row}\x1b[0m`),
    );
    const warningRows = renderLaunchWarnings(this.warnings ?? [], width);
    const headlineRows = this.headline
      ? wrapTextWithAnsi(this.headline, Math.max(1, width)).map((row) => `\x1b[1m${row}\x1b[0m`)
      : [];

    return [
      "",
      "\x1b[1mnexus error\x1b[0m",
      "\x1b[2m─────────────────\x1b[0m",
      ...headlineRows,
      ...reasonLines.map((line, i) =>
        i === 0
          ? `\x1b[31m✗ ${line}\x1b[0m`
          : `\x1b[31m  ${line}\x1b[0m`,
      ),
      "",
      ...(this.sessionId  ? [`\x1b[2mSession: ${this.sessionId}\x1b[0m`]          : []),
      ...(this.manifestPath ? [`\x1b[2mManifest: ${this.manifestPath}\x1b[0m`] : []),
      ...(tailRows.length > 0
        ? [
            "",
            "\x1b[2mCapsule stderr (tail):\x1b[0m",
            ...(dropped > 0
              ? [`\x1b[2m  ${dropped} earlier ${dropped === 1 ? "line" : "lines"} not shown\x1b[0m`]
              : []),
            ...tailRows,
          ]
        : []),
      ...(warningRows.length > 0 ? ["", ...warningRows] : []),
      "",
      "\x1b[2mPress any key to exit.\x1b[0m",
    ];
  }
}
