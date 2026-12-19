// Record files: `<root>/.nexus-transit/<cardId>.json`, one per workspace a
// provider made. A record is what tells a provider's own workspace from anything
// else that happens to sit at the same path. A card id cannot start with `.`, so
// `.nexus-transit` never collides with a workspace.
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

import { CARD_ID_PATTERN } from "../cards/index.js";
import { WorkspaceError } from "./errors.js";
import type { WorkspaceKind } from "./types.js";

const RECORD_DIR = ".nexus-transit";

export interface WorkspaceRecord {
  version: 1;
  kind: WorkspaceKind | string;
  cardId: string;
  path: string;
  provisionedBy: string;
  provisionedAt: number;
  detail: Record<string, string>;
}

export function recordDir(root: string): string {
  return path.join(root, RECORD_DIR);
}

export function recordPath(root: string, cardId: string): string {
  return path.join(recordDir(root), `${cardId}.json`);
}

/** The record for `cardId`, or null when there is none. A record this build cannot read throws `provider-failed`. */
export function readRecord(root: string, cardId: string): WorkspaceRecord | null {
  const file = recordPath(root, cardId);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new WorkspaceError("provider-failed", `workspace record ${file} cannot be read: ${(err as Error).message}`, file, {
      cause: err,
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new WorkspaceError("provider-failed", `workspace record ${file} is not valid JSON: ${(err as Error).message}`, file, {
      cause: err,
    });
  }
  const bad = (what: string) => new WorkspaceError("provider-failed", `workspace record ${file} ${what}`, file);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw bad("is not a JSON object");
  const r = raw as Record<string, unknown>;
  if (r.version !== 1) throw bad(`has version ${JSON.stringify(r.version)}; this build reads version 1`);
  for (const key of ["kind", "cardId", "path", "provisionedBy"] as const) {
    if (typeof r[key] !== "string") throw bad(`has no string "${key}"`);
  }
  if (typeof r.provisionedAt !== "number" || !Number.isFinite(r.provisionedAt)) throw bad(`has no numeric "provisionedAt"`);
  const detail = r.detail;
  if (detail === null || typeof detail !== "object" || Array.isArray(detail)) throw bad(`has no "detail" object`);
  for (const [key, value] of Object.entries(detail)) {
    if (typeof value !== "string") throw bad(`has a non-string detail "${key}"`);
  }
  return {
    version: 1,
    kind: r.kind as string,
    cardId: r.cardId as string,
    path: r.path as string,
    provisionedBy: r.provisionedBy as string,
    provisionedAt: r.provisionedAt,
    detail: { ...(detail as Record<string, string>) },
  };
}

/** Writes the record atomically: a temporary file in the same directory, then a rename over the record. */
export function writeRecord(root: string, record: WorkspaceRecord): void {
  const file = recordPath(root, record.cardId);
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * The card whose workspace `dir` is, when it is one: its real path is named by a
 * card id and a record for that id sits beside it in `.nexus-transit/`. Whether
 * the record exists decides; its content is never read, so an unreadable or
 * malformed record still counts. Null for a missing `dir` or anything else.
 */
export function findWorkspaceRecord(dir: string): { cardId: string; recordFile: string } | null {
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return null;
  }
  const cardId = path.basename(real);
  if (!CARD_ID_PATTERN.test(cardId)) return null;
  const recordFile = recordPath(path.dirname(real), cardId);
  try {
    fs.lstatSync(recordFile);
  } catch {
    return null;
  }
  return { cardId, recordFile };
}

export function deleteRecord(root: string, cardId: string): void {
  fs.rmSync(recordPath(root, cardId), { force: true });
}

/**
 * The first way `record` disagrees with what this provider would record for the
 * same workspace, as a `config-mismatch` message, or null when it agrees.
 */
export function recordMismatch(
  record: WorkspaceRecord,
  expected: ReadonlyArray<readonly [key: string, mine: string]>,
): string | null {
  for (const [key, mine] of expected) {
    const recorded = key === "kind" ? record.kind : key === "path" ? record.path : record.detail[key];
    if (recorded !== mine) {
      return (
        `workspace ${record.path} was provisioned by stage "${record.provisionedBy}" with ${key} ` +
        `${JSON.stringify(recorded ?? null)}, but this provider's ${key} is ${JSON.stringify(mine)}; ` +
        `stages sharing a workspace must agree on its configuration`
      );
    }
  }
  return null;
}
