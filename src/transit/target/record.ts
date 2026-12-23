// The record `target provision` keeps for a board it made: `.nexus/transit/board/target.json`,
// host-local and gitignored with the rest of `board/`. It holds what provision decided and
// started, and digests of the `--set` values (`sha256(name + "\0" + value)`), never a
// `--set` value itself.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { boardPaths } from "../board/paths.js";
import { writeAtomically } from "../cards/atomicWrite.js";
import type { OperatorState, TargetHostCheck, TargetLastProvision, TargetParameter } from "./document.js";
import type { UnfinishedInstall } from "./retry.js";

export interface OperatorRecord {
  name: string;
  state: Exclude<OperatorState, "not-requested">;
  /** The words of a failure, or what the person is waited for; null when running or stopped. */
  why: string | null;
  /** Whether `operator init` wrote the operator capsule. */
  initialized: boolean;
  toolPort: number;
  keyFile: string;
  servePid: number | null;
  capsulePid: number | null;
  door: string | null;
  /** The subscriber name its door is registered under; null until subscribed. */
  subscriber: string | null;
}

export interface TargetRecord {
  schema: 1;
  board: string;
  boardId: string;
  state: "provisioned" | "archived";
  preset: { name: string; version: string | null };
  /** The installed preset file, absolute; the daemon is started with `--preset` when it is not `.nexus/transit/preset.yaml`. */
  presetFile: string;
  /** `--set` value digests by parameter name. */
  valueDigests: Record<string, string>;
  /** Each parameter's name, where its value came from, and the value when the cloned repository recorded it. */
  parameters: TargetParameter[];
  operator: OperatorRecord | null;
  /** The pid of the daemon provision last started; null when it started none. */
  daemonPid: number | null;
  /**
   * The project the board folder was cloned from, `--repo` as given at the first provision
   * (it never holds a password); absent or null for a board made without `--repo`.
   */
  repo?: string | null;
  /**
   * The names of the variables the preset's `start_command` set for the daemon `daemonPid`
   * (`[]` without a start command); absent or null when provision started no daemon. Never a value.
   */
  daemonEnv?: string[] | null;
  /**
   * The control group of the provision process that started `daemonPid`, read from
   * `/proc/self/cgroup` when it started it; null when that did not read, absent on records
   * written before it was kept (read as null).
   */
  provisionGroup?: string | null;
  /**
   * The systemd user unit `daemonPid` was started in, `nexus-transit-<board>.service`; null
   * when provision started it without one, absent on records written before it was kept (read
   * as null).
   */
  daemonUnit?: string | null;
  /**
   * The last run of the preset's `host_check` (redacted, as the document carries it); absent
   * or null when the preset has none or no check has run.
   */
  hostCheck?: TargetHostCheck | null;
  /**
   * Each capsule whose artifact install did not finish the last time provision ran it, in
   * preset order: `failed` (the install command exited non-zero) or `to-do` (no install
   * command can run for it). A repeat provision runs the `failed` ones again. Absent on
   * records written before it was kept: then it is read from `lastProvision.handOver`.
   */
  unfinishedInstalls?: UnfinishedInstall[];
  createdAt: number;
  archivedAt: number | null;
  lastProvision: TargetLastProvision;
}

/** `sha256(name + "\0" + value)` in hex. */
export function valueDigest(name: string, value: string): string {
  return createHash("sha256").update(`${name}\0${value}`).digest("hex");
}

/** Each `--set` value's digest, by name. */
export function valueDigests(sets: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(sets).sort()) out[name] = valueDigest(name, sets[name]);
  return out;
}

export class TargetRecordError extends Error {}

/** The board's record, or null when there is none. A record that does not read throws TargetRecordError. */
export function readTargetRecord(projectDir: string): TargetRecord | null {
  const file = boardPaths(projectDir).targetFile;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new TargetRecordError(`${file} could not be read: ${(err as Error).message}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new TargetRecordError(`${file} is not JSON: ${(err as Error).message}`);
  }
  const d = doc as Partial<TargetRecord>;
  if (typeof doc !== "object" || doc === null || d.schema !== 1 || (d.state !== "provisioned" && d.state !== "archived") || typeof d.board !== "string") {
    throw new TargetRecordError(`${file} is not a target record of schema 1`);
  }
  return doc as TargetRecord;
}

/** Writes the record: a temporary file renamed into place. */
export function writeTargetRecord(projectDir: string, record: TargetRecord): void {
  const file = boardPaths(projectDir).targetFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomically(path.dirname(file), path.basename(file), `${JSON.stringify(record, null, 2)}\n`);
}
