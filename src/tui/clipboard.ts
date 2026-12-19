import { spawn } from "node:child_process";

// Getting text onto the system clipboard from a TUI has two routes, and neither
// works everywhere:
//
//   - A local helper binary (wl-copy, xclip, pbcopy…). Reliable when nexus runs
//     on the same machine as the display, and unaffected by what the terminal
//     emulator or a multiplexer chooses to allow.
//   - OSC 52, an escape sequence the terminal itself acts on. The only route
//     that survives SSH, but the terminal has to implement it and many gate it
//     behind a setting. tmux in particular swallows it unless `set-clipboard` is
//     on, which is why a copy can silently do nothing under an otherwise capable
//     terminal.
//
// Both are attempted: the helper for the local case, OSC 52 for everything else.
// Setting the same text twice is harmless.

interface ClipboardHelper {
  readonly cmd: string;
  readonly args: readonly string[];
}

/** The clipboard helper this environment calls for, or null if none applies. */
export function helperFor(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): ClipboardHelper | null {
  if (platform === "darwin") return { cmd: "pbcopy", args: [] };
  if (platform === "win32") return { cmd: "clip.exe", args: [] };
  // Wayland first: an Xwayland DISPLAY is usually set alongside WAYLAND_DISPLAY,
  // and xclip talking to Xwayland does not reach a native Wayland client's paste.
  if (env.WAYLAND_DISPLAY) return { cmd: "wl-copy", args: [] };
  if (env.DISPLAY) return { cmd: "xclip", args: ["-selection", "clipboard"] };
  return null;
}

/**
 * Wraps an escape sequence so it survives tmux, which otherwise consumes it
 * rather than passing it to the terminal underneath. Needs `allow-passthrough`
 * on the tmux side; without it the wrapped form is discarded just as the bare
 * one was, so this never makes matters worse.
 */
export function wrapForTmux(sequence: string, env: NodeJS.ProcessEnv): string {
  if (!env.TMUX) return sequence;
  return `\x1bPtmux;${sequence.replace(/\x1b/g, "\x1b\x1b")}\x1b\\`;
}

/** The OSC 52 sequence that asks the terminal to set the clipboard to `text`. */
export function osc52(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;
}

/**
 * Hands `text` to a local clipboard helper. Returns whether one was launched at
 * all — not whether it succeeded, which is asynchronous and not worth blocking
 * a keystroke on. A missing binary surfaces as an ignored `error` event.
 */
export function copyViaHelper(
  text: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const helper = helperFor(env, platform);
  if (!helper) return false;
  try {
    const child = spawn(helper.cmd, [...helper.args], { stdio: ["pipe", "ignore", "ignore"] });
    // wl-copy and xclip both stay resident to own the selection; unref so that
    // owning it is never the reason nexus cannot exit.
    child.unref();
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    child.stdin.end(text);
    return true;
  } catch {
    return false;
  }
}
