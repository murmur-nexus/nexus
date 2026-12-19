import os from "node:os";

// Who a person's command or a driver process acts as, on what it writes. Dependency-free, so a
// command that only writes to the board need not load the intervention context.

/** `<user> via nexus transit <command>`, or `nexus transit <command>` when the user cannot be read. */
export function interventionActor(command: string): string {
  try {
    const { username } = os.userInfo();
    if (username !== "") return `${username} via nexus transit ${command}`;
  } catch {
    // No passwd entry for this uid.
  }
  return `nexus transit ${command}`;
}

/**
 * Who a driver process (`tick`, `run`, `daemon`) acts as in board history:
 * `<command> <daemon id> pid <pid>`. Every driver on a project shares one daemon
 * id, so the pid tells two processes apart across a restart.
 */
export function driverActor(command: string, daemonId: string, pid: number): string {
  return `${command} ${daemonId} pid ${pid}`;
}

/**
 * Who a command that is not a driver acts as: `override` when a caller named
 * itself (`TransitCliIo.actor`, e.g. an operator capsule's tool), else
 * {@link interventionActor}. Its history, its events' `actor` column and any
 * payload `actor` it writes all use this one value.
 */
export function commandActor(command: string, override?: string): string {
  return override ?? interventionActor(command);
}
