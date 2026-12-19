import { spawn } from "node:child_process";
import fs from "node:fs";

// Starting `nexus transit daemon` for a board as a process of its own, detached from
// the command that starts it: `target provision`.

export interface StartDaemonOptions {
  projectDir: string;
  /** Passed as `--preset`; null leaves the daemon on the project's preset file. */
  presetFile: string | null;
  /** The daemon's stdout and stderr are appended here. */
  logFile: string;
  /** Passed as `--max-capsules`; null or absent passes nothing. */
  maxCapsules?: string | null;
  /** The daemon's environment; absent inherits this process's. */
  env?: NodeJS.ProcessEnv;
  /**
   * The program and its leading arguments, in place of this process's node, flags and
   * script (`[process.execPath, ...process.execArgv, process.argv[1]]`). For tests.
   */
  entry?: readonly string[];
}

/** The daemon's full argv, program first: the entry, then `transit daemon --project <dir> [--preset <file>] [--max-capsules <v>]`. */
export function daemonArgv(opts: StartDaemonOptions): string[] {
  const entry = opts.entry ?? [process.execPath, ...process.execArgv, process.argv[1]];
  return [
    ...entry,
    "transit",
    "daemon",
    "--project",
    opts.projectDir,
    ...(opts.presetFile === null ? [] : ["--preset", opts.presetFile]),
    ...(opts.maxCapsules == null ? [] : ["--max-capsules", opts.maxCapsules]),
  ];
}

/**
 * Starts `daemonArgv(opts)` in `projectDir` and returns its pid. The daemon gets its own
 * session and process group (`setsid`), so it has no controlling terminal, and the end of
 * the caller's terminal, ssh session or process group does not reach it. Its stdin is
 * `/dev/null`, and its stdout and stderr are appended to `logFile`. It outlives this
 * process, but not a systemd service whose control group it shares (../target/daemonGroup.ts).
 */
export function startDaemonDetached(opts: StartDaemonOptions): number {
  const fd = fs.openSync(opts.logFile, "a");
  try {
    const argv = daemonArgv(opts);
    const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: ["ignore", fd, fd], cwd: opts.projectDir, ...(opts.env === undefined ? {} : { env: opts.env }) });
    child.unref();
    if (child.pid === undefined) throw new Error("the daemon did not start");
    return child.pid;
  } finally {
    fs.closeSync(fd);
  }
}
