import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Write-then-rename. The temporary name starts with "." and does not end in
// ".toml", so a watcher on `dir` never reads it.
export function writeAtomically(dir: string, name: string, text: string | Uint8Array): string {
  const target = path.join(dir, name);
  const temp = path.join(dir, `.${name.replace(/\.toml$/, "")}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const fd = fs.openSync(temp, "wx");
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, target);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
  return target;
}
