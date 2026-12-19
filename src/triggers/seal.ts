// A person's approval, made so a file in the work folder cannot forge it.
//
// The capsule can write the work folder, so nothing in a trigger file can say on its
// own that a person approved it. A person's add or approval seals the file with an
// HMAC keyed by a file in the person's home, `~/.nexus/<noun>-approval.key`, which a
// contained capsule's synthetic home cannot reach. A file whose seal is missing or no
// longer matches its values never runs until a person approves it again.
//
// The seal is computed over values, not bytes: the canonical JSON of the decoded
// record, keys sorted at every depth, null and absent keys left out. Reformatting the
// TOML keeps it; changing any value breaks it.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { TriggerApproval } from "./file.js";
import type { TriggerRecord } from "./record.js";
import { KEY_FILE_ENV, KEY_FILE_NAME, SEAL_CONTEXT, keyInsideWorkdir, keyRefusedContent, keyRefusedMode, keyRefusedNotFile } from "./words.js";

/** `$NEXUS_…_KEY_FILE`, else `<home>/.nexus/<noun>-approval.key`. */
export function approvalKeyPath(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  const override = env[KEY_FILE_ENV];
  return override ? path.resolve(override) : path.join(home, ".nexus", KEY_FILE_NAME);
}

/** The real path of `p`, or of its nearest existing parent with the rest appended. */
function realish(p: string): string {
  const rest: string[] = [];
  let dir = path.resolve(p);
  for (;;) {
    try {
      return path.join(fs.realpathSync(dir), ...rest.reverse());
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return path.resolve(p);
      rest.push(path.basename(dir));
      dir = parent;
    }
  }
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * The approval key of one process, read from its file on first need and kept. A key
 * file that is a link, not a regular file, open to group or others, or inside the work
 * folder is refused, and a refused key seals and verifies nothing.
 */
export class ApprovalKey {
  private key: Buffer | null = null;

  constructor(
    readonly file: string,
    /** The work folder the key must stay out of; null for a process with none. */
    private readonly workdir: string | null,
  ) {}

  /** Why the key cannot be used, or null when it can (or is missing and may be made). Reads, never writes. */
  refusal(): string | null {
    if (this.workdir !== null && inside(realish(this.file), realish(this.workdir))) return keyInsideWorkdir(this.file);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(this.file);
    } catch {
      return null; // made on first need
    }
    if (!stat.isFile()) return keyRefusedNotFile(this.file);
    if ((stat.mode & 0o077) !== 0) return keyRefusedMode(this.file, (stat.mode & 0o777).toString(8).padStart(4, "0"));
    return null;
  }

  /**
   * The key's 32 bytes. With `create`, a missing key file is made (`wx`, mode 0600); a
   * process that loses the race reads the winner's. Without it, a missing key is null.
   * Throws with the refusal when the file is refused.
   */
  get(create: boolean): Buffer | null {
    if (this.key) return this.key;
    const refused = this.refusal();
    if (refused !== null) throw new Error(refused);
    let text = this.read();
    if (text === null) {
      if (!create) return null;
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      try {
        fs.writeFileSync(this.file, crypto.randomBytes(32).toString("hex") + "\n", { flag: "wx", mode: 0o600 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const again = this.refusal();
      if (again !== null) throw new Error(again);
      text = this.read();
      if (text === null) throw new Error(keyRefusedContent(this.file));
    }
    const hex = text.trim();
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error(keyRefusedContent(this.file));
    this.key = Buffer.from(hex, "hex");
    return this.key;
  }

  private read(): string | null {
    let fd: number;
    try {
      fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error(keyRefusedNotFile(this.file));
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new Error(keyRefusedNotFile(this.file));
      const buf = Buffer.alloc(Math.min(stat.size, 4096));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  }
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v === null || v === undefined) continue;
      out[key] = canonical(v);
    }
    return out;
  }
  return value;
}

/** The record as the seal covers it: sorted keys at every depth, null and absent keys left out. */
export function canonicalJson(record: TriggerRecord): string {
  return JSON.stringify(canonical(record));
}

function mac(key: Buffer, record: TriggerRecord): string {
  return crypto.createHmac("sha256", key).update(SEAL_CONTEXT + canonicalJson(record)).digest("hex");
}

export function sealRecord(key: Buffer, record: TriggerRecord, at: number): TriggerApproval {
  return { at, mac: mac(key, record) };
}

/** Whether `approval` is a seal of exactly these values under `key`. */
export function verifySeal(key: Buffer | null, record: TriggerRecord, approval: TriggerApproval | null): boolean {
  if (!key || !approval) return false;
  const expected = Buffer.from(mac(key, record), "hex");
  const got = Buffer.from(approval.mac, "hex");
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}
