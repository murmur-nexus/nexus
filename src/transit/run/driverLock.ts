import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { pidAlive, processStartToken } from "murmur-sdk-ts";

import type { BoardService } from "../board/index.js";

// One driver per board: `tick`, `run` and `daemon` each hold
// `<board dir>/driver.lock` while they run. The lock names its holder by pid and
// process start token, so a lock left by a process that died is recognised and
// taken over, and a recycled pid is not mistaken for its holder.

export const DRIVER_LOCK_FILE = "driver.lock";

export interface DriverLockHolder {
  pid: number;
  startToken: string | null;
  command: string;
  daemonId: string;
  /** Epoch ms. */
  startedAt: number;
}

export class DriverLockHeldError extends Error {
  readonly holder: DriverLockHolder;
  readonly path: string;

  constructor(holder: DriverLockHolder, lockPath: string) {
    super(
      `another nexus transit ${holder.command} (pid ${holder.pid}, started ${new Date(holder.startedAt).toISOString()}) ` +
        "is driving this board; stop it first",
    );
    this.name = "DriverLockHeldError";
    this.holder = holder;
    this.path = lockPath;
  }
}

export interface DriverLock {
  readonly path: string;
  readonly holder: DriverLockHolder;
  /** Removes the lock if it still holds this process's bytes. Idempotent. */
  release(): void;
}

/**
 * The daemon id a driver uses on this host for this project: `"dmn_"` and the
 * first 32 hex digits of `sha256("nexus-transit-daemon/1\n" + hostname + "\n" +
 * realpath(projectDir))`. Stable across restarts, which is what lets a restarted
 * driver recognise its own leases and reconcile them.
 */
export function daemonIdFor(projectDir: string, hostname: string = os.hostname()): string {
  const real = fs.realpathSync(projectDir);
  const digest = createHash("sha256").update(`nexus-transit-daemon/1\n${hostname}\n${real}`).digest("hex");
  return `dmn_${digest.slice(0, 32)}`;
}

function readHolder(lockPath: string): { bytes: Buffer; holder: DriverLockHolder | null } | null {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const value = JSON.parse(bytes.toString("utf8")) as Partial<DriverLockHolder>;
    if (typeof value.pid === "number" && Number.isSafeInteger(value.pid)) {
      return {
        bytes,
        holder: {
          pid: value.pid,
          startToken: typeof value.startToken === "string" ? value.startToken : null,
          command: typeof value.command === "string" ? value.command : "driver",
          daemonId: typeof value.daemonId === "string" ? value.daemonId : "",
          startedAt: typeof value.startedAt === "number" ? value.startedAt : 0,
        },
      };
    }
  } catch {
    // Unparseable: stale.
  }
  return { bytes, holder: null };
}

function holderAlive(holder: DriverLockHolder): boolean {
  if (!pidAlive(holder.pid)) return false;
  return (processStartToken(holder.pid) ?? null) === holder.startToken;
}

/** The live holder of the board's driver lock, or null when it is free, stale or unreadable. */
export function readDriverLock(board: Pick<BoardService, "paths">): DriverLockHolder | null {
  const seen = readHolder(path.join(board.paths.dir, DRIVER_LOCK_FILE));
  if (seen === null || seen.holder === null) return null;
  return holderAlive(seen.holder) ? seen.holder : null;
}

/** Takes the board's driver lock, or throws DriverLockHeldError naming the live holder. */
export function acquireDriverLock(
  board: Pick<BoardService, "paths">,
  opts: { command: string; daemonId: string; clock?: () => number },
): DriverLock {
  const dir = board.paths.dir;
  const lockPath = path.join(dir, DRIVER_LOCK_FILE);
  const holder: DriverLockHolder = {
    pid: process.pid,
    startToken: processStartToken(process.pid) ?? null,
    command: opts.command,
    daemonId: opts.daemonId,
    startedAt: (opts.clock ?? Date.now)(),
  };
  const bytes = Buffer.from(`${JSON.stringify(holder)}\n`);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${DRIVER_LOCK_FILE}.${process.pid}.${randomBytes(6).toString("hex")}`);
  fs.writeFileSync(temp, bytes, { mode: 0o644 });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.linkSync(temp, lockPath);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const seen = readHolder(lockPath);
      if (seen === null) {
        if (attempt === 0) continue;
      } else if (seen.holder !== null && holderAlive(seen.holder)) {
        throw new DriverLockHeldError(seen.holder, lockPath);
      } else if (attempt === 0) {
        // Stale: remove it only if nobody replaced it since it was read.
        const again = readHolder(lockPath);
        if (again !== null && again.bytes.equals(seen.bytes)) fs.rmSync(lockPath, { force: true });
        continue;
      }
      const now = readHolder(lockPath);
      if (now?.holder) throw new DriverLockHeldError(now.holder, lockPath);
      throw new Error(`could not take the driver lock ${lockPath}; another driver is starting`);
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }

  let released = false;
  return {
    path: lockPath,
    holder,
    release() {
      if (released) return;
      released = true;
      const seen = readHolder(lockPath);
      if (seen !== null && seen.bytes.equals(bytes)) fs.rmSync(lockPath, { force: true });
    },
  };
}
