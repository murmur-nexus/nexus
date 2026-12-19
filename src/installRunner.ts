import { spawn } from "node:child_process";

// Invokes `mur` the same way the displayed instruction tells the user to run it by
// hand — via $PATH, never through the SDK's bundled-binary resolution — so what's
// shown on screen and what actually runs can never diverge.
export interface InstallRunOptions {
  cwd: string;
  onOutput: (chunk: string) => void;
}

export interface InstallRunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
}

// The child inherits this process's environment, HOME included: `mur` reads its
// global store and registry.sources from ~/.murmur.
function runMur(args: string[], cwd: string, onOutput: (chunk: string) => void): Promise<InstallRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("mur", args, { cwd });

    child.stdout?.on("data", (chunk: Buffer) => onOutput(chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => onOutput(chunk.toString()));

    child.on("error", (err) => reject(err));
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
}

/** `mur install` with no arguments: installs every artifact the project's murmur.yaml declares. */
export function runInstall(options: InstallRunOptions): Promise<InstallRunResult> {
  return runMur(["install"], options.cwd, options.onOutput);
}

/**
 * `mur install <name>`: installs into the project store and pins it in murmur.lock.
 * `name` is `<scope>/<name>`, for which mur picks the newest version that fits, or a
 * full `<scope>/<name>@<version>` reference. `cwd` must be at or below the directory
 * holding the project's murmur.yaml.
 */
export function runInstallArtifact(
  name: string,
  cwd: string,
  onOutput: (chunk: string) => void,
): Promise<InstallRunResult> {
  return runMur(["install", name], cwd, onOutput);
}
