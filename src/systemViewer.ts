import { spawn } from "node:child_process";
import { errorMessage } from "./util.js";

/** How to open a file in the system's own viewer, or why there is none. */
type SystemViewerCommand = { command: string; args: string[] } | { refusal: string };

/**
 * The command that opens `path` with the desktop's viewer on `platform`. A Linux session
 * with no display, and in particular an SSH session without one, has nowhere to show it.
 */
export function systemViewerCommand(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  path = "",
): SystemViewerCommand {
  if (platform === "darwin") return { command: "open", args: [path] };
  if (platform === "linux" || platform === "freebsd" || platform === "openbsd") {
    if (env.DISPLAY || env.WAYLAND_DISPLAY) return { command: "xdg-open", args: [path] };
    if (env.SSH_CONNECTION || env.SSH_TTY) return { refusal: "this is an SSH session with no display" };
    return { refusal: "there is no display to open it on (neither DISPLAY nor WAYLAND_DISPLAY is set)" };
  }
  return { refusal: `nexus does not know how to open a file in a viewer on ${platform}` };
}

interface OpenWithSystemViewerDeps {
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  spawn?: typeof spawn;
  /** Told when the viewer could not be started, for a notice. */
  onError?: (message: string) => void;
}

/**
 * Opens `path` in the system viewer, detached and unwaited: the viewer belongs to the
 * desktop, not to nexus. Returns the refusal when there is no viewer to open it with.
 */
export function openWithSystemViewer(path: string, deps: OpenWithSystemViewerDeps = {}): { opened: true } | { refusal: string } {
  const command = systemViewerCommand(deps.platform ?? process.platform, deps.env ?? process.env, path);
  if ("refusal" in command) return command;
  try {
    const child = (deps.spawn ?? spawn)(command.command, command.args, { detached: true, stdio: "ignore" });
    child.on("error", (err) => deps.onError?.(`${command.command} could not open ${path}: ${err.message}`));
    child.unref();
  } catch (err) {
    deps.onError?.(`${command.command} could not open ${path}: ${errorMessage(err)}`);
  }
  return { opened: true };
}
