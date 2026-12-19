import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../../util.js";

// A board backup folder's manifest, `backup.json`, and the files it lists. A backup is a
// plain directory (format version 1):
//
//   backup.json            this manifest, written last
//   content.doltlite       the board's content file, history included
//   transit/<rel>          the board's process files, <rel> relative to .nexus/transit/
//   scripts/<cardId>/<f>   each card's script logs and deliverables files
//   work/<cardId>.git/     a bare repository holding one card's clone, laid out as the shelf
//   work/<cardId>.json     its pack record
//   restored.json          each restore of it, appended by restore; never listed in files
//
// `files` lists every regular file under the folder but backup.json and restored.json,
// with its sha256 and size, so a restore can tell a whole backup from a damaged one.

export const BACKUP_FORMAT = "nexus-transit-board-backup";
export const BACKUP_VERSION = 1;
/** The manifest's file name in a backup folder. */
const BACKUP_MANIFEST_FILE = "backup.json";
/** The file each restore of a backup is appended to, in the backup folder. */
const RESTORED_FILE = "restored.json";

/** A host and folder: the host name, the login user (null when unknown) and a real path. */
interface BackupPlace {
  host: string;
  user: string | null;
  dir: string;
}

/** What a backup does with a card's work: carries its clone, leaves it to start over (`fetch: every_run`), or has none. */
export type BackupWorkMode = "carried" | "starts-over" | "none";

export interface BackupCard {
  cardId: string;
  number: number;
  title: string;
  stage: string;
  status: string;
  work: BackupWorkMode;
}

/** One carried clone: its bare repository and pack record, relative to the backup folder. */
export interface BackupWork {
  cardId: string;
  number: number;
  /** The stage or track address whose git-clone provider made the clone. */
  address: string;
  kind: "git-clone";
  /** `work/<cardId>.git` */
  repo: string;
  /** `work/<cardId>.json` */
  record: string;
}

export interface BackupFile {
  /** Relative to the backup folder, `/` separated. */
  path: string;
  sha256: string;
  size: number;
  /** For `transit/` and `scripts/` files: the source file's permission bits, which restore gives the file it writes. */
  mode?: number;
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  boardId: string;
  /** Epoch ms. */
  takenAt: number;
  actor: string;
  /** Taken with `--move`: the copy it came from was marked moved out. */
  move: boolean;
  /** The project it was taken from; `dir` is its real path. */
  from: BackupPlace;
  nexusVersion: string;
  /** The content schema of the copied content file (the content migration count). */
  contentSchema: number;
  /** The content's head hash and commit count. */
  head: string;
  commits: number;
  cards: BackupCard[];
  work: BackupWork[];
  /** The names of the board's subscribers, which stay behind: they subscribe again where the board is restored. */
  subscribers: string[];
  files: BackupFile[];
}

/** One restore of a backup, as `restored.json` lists it. */
export interface RestoreEntry {
  host: string;
  user: string | null;
  dir: string;
  /** Epoch ms. */
  at: number;
}

/** A backup folder whose manifest cannot be read as a version 1 board backup; `message` is the one-line reason. */
export class BackupManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupManifestError";
  }
}

function place(v: unknown, what: string): BackupPlace {
  if (!isRecord(v) || typeof v.host !== "string" || typeof v.dir !== "string" || !(v.user === null || typeof v.user === "string")) {
    throw new BackupManifestError(`its "${what}" is not { host, user, dir }`);
  }
  return { host: v.host, user: v.user, dir: v.dir };
}

/** Whether `rel` is a plain relative path inside the folder: `/` separated, no empty, `.` or `..` part. */
function isInsidePath(rel: string): boolean {
  if (rel === "" || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0")) return false;
  return rel.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * The manifest of the backup folder `dir`. Throws BackupManifestError, with a
 * one-line reason, when backup.json is missing or unreadable, its `format` or
 * `version` is not this build's, or a field is missing or of the wrong type.
 */
export function readBackupManifest(dir: string): BackupManifest {
  const file = path.join(dir, BACKUP_MANIFEST_FILE);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new BackupManifestError(code === "ENOENT" ? `it has no ${BACKUP_MANIFEST_FILE}` : `${BACKUP_MANIFEST_FILE} cannot be read: ${(err as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new BackupManifestError(`${BACKUP_MANIFEST_FILE} is not JSON: ${(err as Error).message}`);
  }
  if (!isRecord(raw)) throw new BackupManifestError(`${BACKUP_MANIFEST_FILE} is not a JSON object`);
  if (raw.format !== BACKUP_FORMAT) throw new BackupManifestError(`its format is ${JSON.stringify(raw.format)}, not "${BACKUP_FORMAT}"`);
  if (raw.version !== BACKUP_VERSION) throw new BackupManifestError(`it is version ${JSON.stringify(raw.version)}; this nexus reads version ${BACKUP_VERSION}`);
  const need = (key: string, type: "string" | "number" | "boolean") => {
    if (typeof raw[key] !== type) throw new BackupManifestError(`its "${key}" is not a ${type}`);
  };
  for (const key of ["boardId", "actor", "nexusVersion", "head"]) need(key, "string");
  for (const key of ["takenAt", "contentSchema", "commits"]) need(key, "number");
  need("move", "boolean");
  if (!Array.isArray(raw.cards) || !Array.isArray(raw.work) || !Array.isArray(raw.files)) {
    throw new BackupManifestError(`its "cards", "work" or "files" is not a list`);
  }
  const cards = raw.cards.map((c): BackupCard => {
    if (
      !isRecord(c) ||
      typeof c.cardId !== "string" ||
      typeof c.number !== "number" ||
      typeof c.title !== "string" ||
      typeof c.stage !== "string" ||
      typeof c.status !== "string" ||
      (c.work !== "carried" && c.work !== "starts-over" && c.work !== "none")
    ) {
      throw new BackupManifestError(`a card in "cards" is not { cardId, number, title, stage, status, work }`);
    }
    return { cardId: c.cardId, number: c.number, title: c.title, stage: c.stage, status: c.status, work: c.work };
  });
  const work = raw.work.map((w): BackupWork => {
    if (
      !isRecord(w) ||
      typeof w.cardId !== "string" ||
      !/^crd_[A-Za-z0-9]+$/.test(w.cardId) ||
      typeof w.number !== "number" ||
      typeof w.address !== "string" ||
      w.kind !== "git-clone" ||
      w.repo !== `work/${w.cardId}.git` ||
      w.record !== `work/${w.cardId}.json`
    ) {
      throw new BackupManifestError(`an entry in "work" is not { cardId, number, address, kind: "git-clone", repo, record }`);
    }
    return { cardId: w.cardId, number: w.number, address: w.address, kind: "git-clone", repo: w.repo, record: w.record };
  });
  const files = raw.files.map((f): BackupFile => {
    if (!isRecord(f) || typeof f.path !== "string" || typeof f.sha256 !== "string" || typeof f.size !== "number" || !isInsidePath(f.path)) {
      throw new BackupManifestError(`an entry in "files" is not { path, sha256, size } with a path inside the backup`);
    }
    if (!(f.mode === undefined || (typeof f.mode === "number" && Number.isInteger(f.mode) && f.mode >= 0 && f.mode <= 0o777))) {
      throw new BackupManifestError(`the "mode" of ${f.path} in "files" is not a permission`);
    }
    return { path: f.path, sha256: f.sha256, size: f.size, ...(f.mode === undefined ? {} : { mode: f.mode }) };
  });
  const subscribers = raw.subscribers === undefined ? [] : raw.subscribers;
  if (!Array.isArray(subscribers) || subscribers.some((n) => typeof n !== "string")) throw new BackupManifestError(`its "subscribers" is not a list of names`);
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    boardId: raw.boardId as string,
    takenAt: raw.takenAt as number,
    actor: raw.actor as string,
    move: raw.move as boolean,
    from: place(raw.from, "from"),
    nexusVersion: raw.nexusVersion as string,
    contentSchema: raw.contentSchema as number,
    head: raw.head as string,
    commits: raw.commits as number,
    cards,
    work,
    subscribers: subscribers as string[],
    files,
  };
}

/** Writes `text` to `file` (0600) through a synced temporary file and a rename. */
function writeFileAtomic(file: string, text: string): void {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(6).toString("hex")}`);
  const fd = fs.openSync(temp, "w", 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

/** Writes `m` as `<dir>/backup.json`: a temporary file, synced, then renamed into place. */
export function writeBackupManifest(dir: string, m: BackupManifest): void {
  writeFileAtomic(path.join(dir, BACKUP_MANIFEST_FILE), `${JSON.stringify(m, null, 2)}\n`);
}

/** The sha256 and size of the file at `file`, read in chunks. */
export function hashFile(file: string): { sha256: string; size: number } {
  const hash = createHash("sha256");
  const fd = fs.openSync(file, "r");
  const buffer = Buffer.alloc(1 << 20);
  let size = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      hash.update(buffer.subarray(0, n));
      size += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { sha256: hash.digest("hex"), size };
}

/** Each entry under `dir` (not following symlinks), as `/`-separated relative paths, sorted, with its lstat. */
function walk(dir: string, rel = ""): Array<{ rel: string; st: fs.Stats }> {
  const out: Array<{ rel: string; st: fs.Stats }> = [];
  const names = fs.readdirSync(path.join(dir, rel)).sort();
  for (const name of names) {
    const r = rel === "" ? name : `${rel}/${name}`;
    const st = fs.lstatSync(path.join(dir, r));
    out.push({ rel: r, st });
    if (st.isDirectory()) out.push(...walk(dir, r));
  }
  return out;
}

/** Whether `rel` is one of the two files a backup folder holds outside `files`. */
function unlisted(rel: string): boolean {
  return rel === BACKUP_MANIFEST_FILE || rel === RESTORED_FILE;
}

/** Every regular file under the backup folder `dir` but backup.json and restored.json, with its hash and size, sorted by path. */
export function listBackupFiles(dir: string): BackupFile[] {
  const files: BackupFile[] = [];
  for (const { rel, st } of walk(dir)) {
    if (!st.isFile() || unlisted(rel)) continue;
    files.push({ path: rel, ...hashFile(path.join(dir, rel)) });
  }
  return files;
}

/**
 * The first problem with the backup folder `dir` against its manifest `m`, or
 * null when every listed file is there with its size and sha256 and nothing
 * else is: a missing file, a size or sha256 mismatch, a file `files` does not
 * list, a symlink, or a special file.
 */
export function verifyBackupFiles(dir: string, m: Pick<BackupManifest, "files">): string | null {
  const listed = new Map(m.files.map((f) => [f.path, f]));
  const seen = new Set<string>();
  for (const { rel, st } of walk(dir)) {
    if (st.isSymbolicLink()) return `${rel} is a symlink`;
    if (st.isDirectory()) continue;
    if (!st.isFile()) return `${rel} is not a regular file`;
    if (unlisted(rel)) continue;
    const entry = listed.get(rel);
    if (entry === undefined) return `${rel} is not listed in ${BACKUP_MANIFEST_FILE}`;
    seen.add(rel);
    if (st.size !== entry.size) return `${rel} is ${st.size} bytes, not ${entry.size}`;
    if (hashFile(path.join(dir, rel)).sha256 !== entry.sha256) return `${rel} does not match its sha256`;
  }
  for (const f of m.files) if (!seen.has(f.path)) return `${f.path} is missing`;
  return null;
}

/** The restores `<dir>/restored.json` lists, oldest first; none when it is missing or cannot be read. */
export function readRestored(dir: string): RestoreEntry[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, RESTORED_FILE), "utf8"));
  } catch {
    return [];
  }
  const list = isRecord(raw) && Array.isArray(raw.restores) ? raw.restores : [];
  return list.flatMap((r): RestoreEntry[] =>
    isRecord(r) && typeof r.host === "string" && typeof r.dir === "string" && typeof r.at === "number"
      ? [{ host: r.host, user: typeof r.user === "string" ? r.user : null, dir: r.dir, at: r.at }]
      : [],
  );
}

/** Appends `entry` to `<dir>/restored.json` (a temporary file, then a rename). Throws when the folder cannot be written. */
export function appendRestored(dir: string, entry: RestoreEntry): void {
  const restores = [...readRestored(dir), entry];
  writeFileAtomic(path.join(dir, RESTORED_FILE), `${JSON.stringify({ restores }, null, 2)}\n`);
}
