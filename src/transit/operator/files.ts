import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { writeAtomically } from "../cards/atomicWrite.js";
import { readRegularFile } from "../presetPackage/files.js";
import type { RecordedGrant } from "./grant.js";

// How `nexus transit operator init` places its files without ever touching one a
// person changed. The record holds the sha256 of each file as init last wrote
// it; a file whose bytes still hash to that is init's to replace, and anything
// else is the person's: it stays, and the fresh render goes beside it as
// `<file>.new`. Every write is a temporary file renamed into place, so a
// symlink is replaced rather than written through, and nothing is deleted.

/** The record of what init last wrote, in the operator folder. */
export const OPERATOR_RECORD = ".operator-init.json";

type FileOutcome =
  | { file: string; action: "wrote" | "unchanged" | "refreshed" }
  | { file: string; action: "kept"; alongside: string };

/**
 * `{"operatorInit":1,"files":{"<name>":"sha256:<hex>",...},"grant":{"verbs":[…],"protect":[…]}}`.
 * `grant` is the grant the files were rendered from; a record written before it existed has none.
 */
interface OperatorRecord {
  operatorInit: 1;
  files: Record<string, string>;
  grant?: RecordedGrant;
}

function readRecordJson(dir: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(dir, OPERATOR_RECORD), "utf8"));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if ((parsed as { operatorInit?: unknown }).operatorInit !== 1) return null;
  return parsed as Record<string, unknown>;
}

function sha256(bytes: string | Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** The recorded hashes by file name; an absent, unreadable or malformed record is none. */
function readRecord(dir: string): Record<string, string> {
  const parsed = readRecordJson(dir);
  if (parsed === null) return {};
  const files = parsed.files;
  if (files === null || typeof files !== "object" || Array.isArray(files)) return {};
  const out: Record<string, string> = {};
  for (const [name, hash] of Object.entries(files)) {
    if (typeof hash === "string" && /^sha256:[0-9a-f]{64}$/.test(hash)) out[name] = hash;
  }
  return out;
}

function stringList(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? [...(v)] : null;
}

/** The grant the last init recorded; null for an absent or malformed record, or one without a well-formed grant. */
export function readRecordedGrant(dir: string): RecordedGrant | null {
  const grant = readRecordJson(dir)?.grant;
  if (grant === null || typeof grant !== "object" || Array.isArray(grant)) return null;
  const g = grant as Record<string, unknown>;
  const verbs = stringList(g.verbs);
  const protect = stringList(g.protect);
  if (verbs === null || protect === null) return null;
  return { verbs, protect };
}

/**
 * Whether init owns `name` in `dir`: the file is absent, or it is a regular file
 * whose bytes still hash to the record, so the next init replaces it.
 */
export function initOwns(dir: string, name: string): boolean {
  const onDisk = readRegularFile(path.join(dir, name));
  if (onDisk === "absent") return true;
  if (onDisk === null) return false;
  const recorded = readRecord(dir)[name];
  return recorded !== undefined && recorded === sha256(onDisk);
}

/**
 * Places each of `files` (name → fresh text) in `dir`, which must exist, and
 * rewrites the record last. Per file: absent is written; the same bytes are
 * left (`unchanged`); bytes whose hash is the record's are replaced
 * (`refreshed`); anything else (no record, another hash, a symlink, not a
 * regular file, unreadable) is kept, the fresh text written to `<file>.new`.
 * A kept file keeps its previously recorded hash, or none. `grant`, when given, is
 * recorded as the grant the files describe. Deletes nothing.
 */
export function placeOperatorFiles(dir: string, files: Readonly<Record<string, string>>, grant?: RecordedGrant): FileOutcome[] {
  const recorded = readRecord(dir);
  const next: Record<string, string> = {};
  const outcomes: FileOutcome[] = [];
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name);
    const fresh = Buffer.from(text, "utf8");
    const onDisk = readRegularFile(file);
    if (onDisk === "absent") {
      writeAtomically(dir, name, text);
      next[name] = sha256(fresh);
      outcomes.push({ file, action: "wrote" });
    } else if (onDisk !== null && onDisk.equals(fresh)) {
      next[name] = sha256(fresh);
      outcomes.push({ file, action: "unchanged" });
    } else if (onDisk !== null && recorded[name] !== undefined && recorded[name] === sha256(onDisk)) {
      writeAtomically(dir, name, text);
      next[name] = sha256(fresh);
      outcomes.push({ file, action: "refreshed" });
    } else {
      const alongside = writeAtomically(dir, `${name}.new`, text);
      if (recorded[name] !== undefined) next[name] = recorded[name];
      outcomes.push({ file, action: "kept", alongside });
    }
  }
  const record: OperatorRecord = { operatorInit: 1, files: next };
  if (grant !== undefined) record.grant = { verbs: [...grant.verbs], protect: [...grant.protect] };
  writeAtomically(dir, OPERATOR_RECORD, `${JSON.stringify(record)}\n`);
  return outcomes;
}

/** The line init prints for one outcome. */
export function formatFileOutcome(o: FileOutcome): string {
  switch (o.action) {
    case "wrote":
      return `wrote     ${o.file}`;
    case "unchanged":
      return `unchanged ${o.file}`;
    case "refreshed":
      return `refreshed ${o.file}`;
    case "kept":
      return `kept      ${o.file} (changed since operator init wrote it); the fresh copy is ${o.alongside} — compare with diff`;
  }
}
