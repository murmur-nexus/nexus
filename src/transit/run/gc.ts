import fs from "node:fs";
import path from "node:path";

import type { BoardService, GcResult } from "../board/index.js";
import { writeAtomically } from "../cards/atomicWrite.js";

// The daemon's garbage collection of the content file: at most once per
// interval, only when nothing is in flight, and never while another process
// holds the board. When it last ran is kept in the board's gc.json, so a
// restarted daemon does not collect again at once.

/** A day. */
export const GC_INTERVAL_MS = 86_400_000;

export interface GcStamp {
  at: number;
  removedChunks: number;
  keptChunks: number;
  bytesBefore: number;
  bytesAfter: number;
}

export type GcOutcome =
  | { kind: "not-due"; lastAt: number }
  /** Another process held the board; no stamp is written, so the next idle pass tries again. */
  | { kind: "busy" }
  | { kind: "collected"; result: GcResult }
  /** The stamp is written anyway, so a failing GC is tried once per interval, not on every pass. */
  | { kind: "failed"; error: unknown };

export interface GarbageCollector {
  maybeCollect(): Promise<GcOutcome>;
}

function readStampAt(stampFile: string): number | null {
  let text: string;
  try {
    text = fs.readFileSync(stampFile, "utf8");
  } catch {
    return null;
  }
  try {
    const at = (JSON.parse(text) as { at?: unknown }).at;
    return typeof at === "number" && Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

function writeStamp(stampFile: string, stamp: GcStamp): void {
  writeAtomically(path.dirname(stampFile), path.basename(stampFile), `${JSON.stringify(stamp)}\n`);
}

export function createGarbageCollector(opts: {
  board: Pick<BoardService, "collectGarbage">;
  stampFile: string;
  clock?: () => number;
  intervalMs?: number;
}): GarbageCollector {
  const clock = opts.clock ?? Date.now;
  const intervalMs = opts.intervalMs ?? GC_INTERVAL_MS;
  return {
    async maybeCollect(): Promise<GcOutcome> {
      const now = clock();
      const lastAt = readStampAt(opts.stampFile);
      if (lastAt !== null && now - lastAt < intervalMs) return { kind: "not-due", lastAt };
      let result: GcResult | null;
      try {
        result = await opts.board.collectGarbage();
      } catch (error) {
        writeStamp(opts.stampFile, { at: now, removedChunks: 0, keptChunks: 0, bytesBefore: 0, bytesAfter: 0 });
        return { kind: "failed", error };
      }
      if (result === null) return { kind: "busy" };
      const { removedChunks, keptChunks, bytesBefore, bytesAfter } = result;
      writeStamp(opts.stampFile, { at: now, removedChunks, keptChunks, bytesBefore, bytesAfter });
      return { kind: "collected", result };
    },
  };
}

/** `gc: removed <n> chunks, kept <m>; content.doltlite <before> → <after> bytes in <ms> ms` */
export function formatGcLine(result: GcResult): string {
  return (
    `gc: removed ${result.removedChunks} chunks, kept ${result.keptChunks}; ` +
    `content.doltlite ${result.bytesBefore} → ${result.bytesAfter} bytes in ${result.ms} ms`
  );
}
