// Test helpers for Transit card files: write a file the way an agent should
// (write, then rename), age a file past the watcher's settle wait, and snapshot
// a folder to prove nothing but the test wrote to it.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

/** A valid `crd_` v7 id, distinct per `n`. */
export function cid(n: number): string {
  return `crd_0192a4b8c9d07abc8${n.toString(16).padStart(15, "0")}`;
}

/** A valid lowercase v4 UUID, distinct per `n`. */
export function lid(n: number): string {
  return `3f2b1c4d-5e6f-4a7b-8c9d-${n.toString(16).padStart(12, "0")}`;
}

/** Writes `<dir>/<id>.toml` under a temporary dot-name, then renames it into place. Returns the path. */
export function writeCardFile(dir: string, id: string, body: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${id}.toml`);
  const temp = path.join(dir, `.${id}.${randomBytes(4).toString("hex")}.tmp`);
  fs.writeFileSync(temp, body);
  fs.renameSync(temp, target);
  return target;
}

/** Sets the file's mtime (and atime) `ms` into the past. */
export function ageFile(file: string, ms: number): void {
  const t = new Date(Date.now() - ms);
  fs.utimesSync(file, t, t);
}

export interface FileSnapshot {
  size: number;
  mtimeMs: number;
  sha256: string;
}

/** Every entry directly in `dir`, dot-files included, by name. */
export function snapshotDir(dir: string): Record<string, FileSnapshot> {
  const out: Record<string, FileSnapshot> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const stat = fs.statSync(full);
    out[name] = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      sha256: stat.isFile() ? createHash("sha256").update(fs.readFileSync(full)).digest("hex") : "",
    };
  }
  return out;
}

/** Polls `predicate` until it holds, or rejects after `timeoutMs`. */
export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(20);
  }
}
