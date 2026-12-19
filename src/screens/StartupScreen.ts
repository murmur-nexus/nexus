import type { Component } from "../tui/index.js";
import type { TUI } from "../tui/index.js";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

interface StartupScreenOptions {
  mode: "local" | "remote";
  remoteUrl?: string;
  manifestPath?: string;
  onManifestSubmit?: (path: string) => void;
}

export class StartupScreen implements Component {
  private frame = 0;
  private timer: ReturnType<typeof setInterval>;

  constructor(
    private tui: TUI,
    private opts: StartupScreenOptions,
  ) {
    this.timer = setInterval(() => {
      this.frame = (this.frame + 1) % FRAMES.length;
      this.tui.requestRender();
    }, 100);
  }

  destroy(): void {
    clearInterval(this.timer);
  }

  render(_width: number): string[] {
    const spinner = FRAMES[this.frame];
    const detail =
      this.opts.mode === "remote"
        ? `${spinner} Connecting to ${this.opts.remoteUrl}...`
        : `${spinner} Launching capsule…`;

    return [
      "",
      "\x1b[1mnexus\x1b[0m",
      "\x1b[2m───────────\x1b[0m",
      detail,
      "",
    ];
  }
}
