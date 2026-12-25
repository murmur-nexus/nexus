// What a stall says of a run that mur stopped at its size ceiling (E-RUN-013,
// `capabilities.resources.workdir_max_bytes`): the ceiling, the largest folders
// in the card's work folder, and what to do. Nothing here removes or changes
// anything in that folder.
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";

import { errorMessage } from "../../util.js";
import { shellQuote } from "../host/shell.js";
import { formatGB, formatSize } from "../resources/units.js";
import { BUILD_OUTPUT_MARKERS } from "./buildOutput.js";

/** What mur said of the breach; a number it did not give is null. */
export interface SizeStop {
  observedBytes: number | null;
  ceilingBytes: number | null;
}

const SIZE_STOP = "error[E-RUN-013]";
const SIZE_STOP_NUMBERS = /grew to (\d+) bytes, past the (\d+) byte ceiling/;

/** The E-RUN-013 a run's first error line names; null for any other line. */
export function sizeStopOf(firstError: string | null): SizeStop | null {
  if (firstError === null || !firstError.startsWith(SIZE_STOP)) return null;
  const numbers = SIZE_STOP_NUMBERS.exec(firstError);
  if (numbers === null) return { observedBytes: null, ceilingBytes: null };
  return { observedBytes: Number(numbers[1]), ceilingBytes: Number(numbers[2]) };
}

export interface FolderSize {
  name: string;
  bytes: number;
  /** The folder directly holds one of BUILD_OUTPUT_MARKERS. */
  buildOutput: boolean;
}

export interface FolderSizes {
  /** Largest first, at most three, none of 0 bytes. */
  folders: FolderSize[];
  /** The whole folder; null when du did not get to it. */
  totalBytes: number | null;
  /** Why the measurement is missing or not whole; null when it is whole. */
  problem: string | null;
}

export const FOLDER_SIZES_TIMEOUT_MS = 10_000;
const FOLDERS_NAMED = 3;

/** What `du` printed, and why it did not end well; null when it did. */
function runDu(du: string, dir: string, timeoutMs: number): Promise<{ stdout: string; problem: string | null }> {
  return new Promise((resolve) => {
    const options = { env: { ...process.env, LC_ALL: "C" }, timeout: timeoutMs, killSignal: "SIGKILL" as const, encoding: "utf8" as const };
    try {
      execFile(du, ["-k", "-l", "-d", "1", dir], options, (err, stdout, stderr) => {
        if (err === null) return resolve({ stdout, problem: null });
        const why = stderr.split("\n").find((line) => line.trim() !== "")?.trim();
        let problem: string;
        if (err.killed === true && err.signal === "SIGKILL") problem = `du was stopped after ${timeoutMs / 1000} s`;
        else if (typeof err.code === "string") problem = err.code === "ENOENT" ? "du was not found" : `du failed (${err.code})`;
        else problem = `du failed${why === undefined ? "" : `: ${why}`}`;
        resolve({ stdout, problem });
      });
    } catch (err) {
      resolve({ stdout: "", problem: `du did not start: ${errorMessage(err)}` });
    }
  });
}

async function holdsMarker(dir: string): Promise<boolean> {
  const found = await Promise.all(BUILD_OUTPUT_MARKERS.map((marker) => access(path.join(dir, marker)).then(() => true, () => false)));
  return found.includes(true);
}

/**
 * The largest folders directly in `dir`, from `du`, which follows no link below
 * it. `du` is killed after `timeoutMs`, and what it printed until then counts.
 * Never rejects.
 */
export async function largestFolders(dir: string, opts: { du?: string; timeoutMs?: number } = {}): Promise<FolderSizes> {
  const root = path.resolve(dir);
  const { stdout, problem } = await runDu(opts.du ?? "du", root, opts.timeoutMs ?? FOLDER_SIZES_TIMEOUT_MS);
  let totalBytes: number | null = null;
  const folders: Omit<FolderSize, "buildOutput">[] = [];
  // The part after the last newline is a line du was stopped in.
  for (const line of stdout.split("\n").slice(0, -1)) {
    const parsed = /^(\d+)\t(.+)$/.exec(line);
    if (parsed === null) continue;
    const bytes = Number(parsed[1]) * 1024;
    if (parsed[2] === root) totalBytes = bytes;
    else if (path.dirname(parsed[2]) === root && bytes > 0) folders.push({ name: path.basename(parsed[2]), bytes });
  }
  folders.sort((a, b) => b.bytes - a.bytes);
  const named = await Promise.all(folders.slice(0, FOLDERS_NAMED).map(async (f) => ({ ...f, buildOutput: await holdsMarker(path.join(root, f.name)) })));
  return { folders: named, totalBytes, problem };
}

function folderSize(bytes: number): string {
  return bytes >= 1e9 ? formatGB(bytes) : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

/** What to do next, the last part of the text. */
function advice(stop: SizeStop, workspace: string | null, sizes: FolderSizes | null, retry: string): string {
  // Only a whole measurement can say that the size was elsewhere.
  const elsewhere = sizes !== null && sizes.problem === null && sizes.totalBytes !== null && stop.ceilingBytes !== null && sizes.totalBytes < stop.ceilingBytes / 2;
  if (elsewhere) {
    return `Most of the size was in the run's own home and temporary folders, which the next run starts without: run ${retry}, and raise the ceiling in the stage's capsule manifest if it stops here again`;
  }
  if (workspace === null) return `The run had no work folder that nexus can measure: run ${retry}`;
  const largest = sizes?.folders[0];
  if (largest === undefined) return `Look in ${workspace} and remove what is not needed, then run ${retry}`;
  const folder = path.join(workspace, largest.name);
  if (largest.buildOutput) return `${largest.name}/ is build output: remove it with ${shellQuote(["rm", "-r", folder])}, then run ${retry}`;
  return `Look in ${folder} and remove what is not needed, then run ${retry}`;
}

/** The start of the stall reason of a run stopped at its size ceiling, with no full stop at its end. `sizes`: null when nothing was measured. */
export function sizeStopText(input: { stop: SizeStop; workspace: string | null; sizes: FolderSizes | null; cardNumber: number }): string {
  const { stop, workspace, sizes } = input;
  const ceiling = stop.ceilingBytes === null ? "" : ` of ${formatSize(stop.ceilingBytes)}`;
  const parts = [
    `the run was stopped at its size ceiling${ceiling} (capabilities.resources.workdir_max_bytes): the card's work folder and the run's own home and temporary folders count together`,
  ];
  if (workspace !== null && sizes !== null) {
    if (sizes.folders.length > 0) {
      const partly = sizes.problem === null ? "" : ` (${sizes.problem}, so there may be larger ones)`;
      parts.push(`Largest folders in ${workspace}: ${sizes.folders.map((f) => `${f.name}/ ${folderSize(f.bytes)}`).join(", ")}${partly}`);
    } else if (sizes.problem !== null) {
      parts.push(`The folders in ${workspace} could not be measured: ${sizes.problem}`);
    }
  }
  parts.push(advice(stop, workspace, sizes, `nexus transit retry ${input.cardNumber}`));
  return parts.join(". ");
}
