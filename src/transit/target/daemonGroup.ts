// The control group a board's daemon runs in, read from `/proc/<pid>/cgroup` (Linux only),
// and whether it is still the group of the provision process that started it. A daemon is
// started in its own session (../run/daemonStart.ts), so a hang-up does not reach it, but
// systemd stops every process in a service's control group when the service ends
// (`KillMode=control-group`): a daemon started by a provision that ran in a systemd service
// dies with that service. Nexus prints the `systemd-run --user` line that moves the daemon
// into a unit of its own and never runs it.

import fs from "node:fs";
import path from "node:path";

import { shellQuote } from "../host/shell.js";
import { cgroupV2Path } from "../resources/host.js";
import type { HandOverItem, TargetDaemonGroup } from "./document.js";

/** The `daemon` hand-over code of a daemon in the control group of a systemd service it shares with provision. */
export const SHARED_GROUP_CODE = "shared-group";
/** The `daemon` hand-over code of a daemon provision started that exited, before or just after it took the board. */
export const DAEMON_EXITED_CODE = "daemon-exited";

/** The systemd unit the printed command starts the board's daemon under. Board ids are valid unit names. */
function ownUnitName(board: string): string {
  return `nexus-transit-${board}`;
}

/** The control group path in a `/proc/<pid>/cgroup` text: the cgroup v2 `0::` line, else v1's `name=systemd` line; null without either. */
export function parseControlGroup(text: string): string | null {
  const v2 = cgroupV2Path(text);
  if (v2 !== null) return v2;
  for (const line of text.split("\n")) {
    // `<id>:<controllers>:<path>`; the path may itself hold a colon.
    const first = line.indexOf(":");
    const second = first < 0 ? -1 : line.indexOf(":", first + 1);
    if (second < 0) continue;
    if (line.slice(first + 1, second) === "name=systemd") return line.slice(second + 1).trim();
  }
  return null;
}

/** The control group of `pid` under `procRoot`; null when it cannot be read (no such process, not Linux). */
export function controlGroupOf(procRoot: string, pid: number | "self"): string | null {
  try {
    return parseControlGroup(fs.readFileSync(path.join(procRoot, String(pid), "cgroup"), "utf8"));
  } catch {
    return null;
  }
}

/** The innermost systemd unit of a control group path: its last component ending in `.service` or `.scope`; null without one. */
export function innermostUnit(group: string): string | null {
  const parts = group.split("/").filter((p) => p !== "");
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].endsWith(".service") || parts[i].endsWith(".scope")) return parts[i];
  }
  return null;
}

interface OwnUnitCommandInput {
  /** The live daemon's pid. */
  pid: number;
  board: string;
  project: string;
  /** The argv the daemon is started with (`daemonArgv`). */
  daemonArgv: readonly string[];
  /** The preset's `start_command`, which then starts the daemon instead; null without one. */
  startCommand: string | null;
  /** Whether NEXUS_TRANSIT_MACHINE_FILE is set, so its name is passed on. */
  machineFileSet: boolean;
}

/**
 * The line that stops the daemon `pid`, waits for it to be gone, and starts it again under a
 * transient systemd user unit of its own. The `;` separators let it run when the daemon is
 * already dead. Only variable names are in it (`-E NAME` copies the value from the shell that
 * runs it), never a value.
 */
export function ownUnitCommand(input: OwnUnitCommandInput): string {
  const tail = input.startCommand !== null ? shellQuote(["/bin/sh", "-c", input.startCommand]) : shellQuote(input.daemonArgv);
  return [
    `kill ${input.pid} 2>/dev/null; while kill -0 ${input.pid} 2>/dev/null; do sleep 1; done; `,
    `systemd-run --user --unit=${ownUnitName(input.board)} --collect --working-directory=${shellQuote([input.project])} -E PATH`,
    input.machineFileSet ? " -E NEXUS_TRANSIT_MACHINE_FILE" : "",
    ` -- ${tail}`,
  ].join("");
}

/**
 * The daemon `pid`'s control group, its innermost unit, and whether it is `provisionGroup`
 * (the group of the provision process that started it; null when unknown, which is never
 * shared). Null when the group cannot be read.
 */
export function daemonGroupOf(opts: { procRoot: string; pid: number; provisionGroup: string | null; commandInput: OwnUnitCommandInput }): TargetDaemonGroup | null {
  const groupPath = controlGroupOf(opts.procRoot, opts.pid);
  if (groupPath === null) return null;
  const shared = opts.provisionGroup !== null && groupPath === opts.provisionGroup;
  return { path: groupPath, unit: innermostUnit(groupPath), shared, command: shared ? ownUnitCommand(opts.commandInput) : null };
}

/**
 * The `shared-group` item of a daemon in the control group of a systemd service it shares with
 * provision; null otherwise. A shared scope (an ssh session, a terminal, tmux) is not one: a
 * scope is not stopped when the process that ran provision ends.
 */
export function sharedGroupHandOver(group: TargetDaemonGroup | null, pid: number, host: string): HandOverItem | null {
  if (group === null || !group.shared || group.unit === null || !group.unit.endsWith(".service")) return null;
  return {
    kind: "daemon",
    code: SHARED_GROUP_CODE,
    subject: group.unit,
    why: `the daemon (pid ${pid}) is in the control group ${group.path} of ${group.unit}, which the process that ran provision shares; systemd stops every process in that group when ${group.unit} ends, the daemon with it`,
    command: group.command,
    runOn: host,
  };
}
