import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isMap, isSeq, parseDocument } from "yaml";

import { applyMemoryLimitOverride } from "../../manifestOverlay.js";
import { readRoster, RosterReadError, type RosterRead } from "../preset/rosterMembers.js";
import { errorMessage } from "../../util.js";

// The roster a run launches with when the board learned a memory limit for its lead (card
// f3316fa8): mur takes `cgroup_memory_bytes` only from the manifest a member runs, so the raised
// limit reaches mur through a launch copy of the roster. The copy is a private folder under the
// system temp folder, named by a hash of its content:
//
//   nexus-roster-<hash>/
//     roster/roster.yaml          the roster.yaml, each member's `source:` pointing at members/<name>
//     roster/<entry>              a link to every other entry of the roster folder
//     members/<name>/murmur.yaml  the member's manifest; the lead's with the raised limit
//     members/<name>/<entry>      a link to every other entry of the member's folder
//                                 (murmur.lock, instructions.md, .murmur/, .env, …)
//
// Nothing in the project or the installed preset is written. A copy with the same content is
// reused, not rewritten; a new one is built under a temporary name and renamed into place, so
// two runs preparing the same copy at once both end with the same folder.

/** The prefix of a launch copy's folder name under the system temp folder. */
export const LAUNCH_ROSTER_PREFIX = "nexus-roster-";

/** What a launch changes in the roster: the lead's memory limit, in bytes. */
export interface LaunchRosterOverride {
  leadMemoryBytes: number;
}

export type PreparedLaunchRoster =
  /** `dir` is the copy's folder; `rosterDir` the folder holding its roster.yaml, which `mur run --roster` takes. */
  | { ok: true; dir: string; rosterDir: string; rosterFile: string; reused: boolean }
  /** `reason` names the roster file, and the member and file when one is at fault. */
  | { ok: false; reason: string };

interface MemberCopy {
  name: string;
  folder: string;
  manifestText: string;
  links: string[];
}

/** The names in `dir` other than `except`, sorted. */
function entriesOf(dir: string, except: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((name) => name !== except)
    .sort();
}

/** The copy's roster.yaml: `text` with each `source:` member pointing at `../members/<name>`. */
function rewriteRoster(text: string, read: RosterRead): string {
  const doc = parseDocument(text);
  const members = doc.get("members", true);
  if (!isSeq(members)) throw new RosterReadError(read.file, null, "members is not a list");
  for (const item of members.items) {
    if (!isMap(item)) continue;
    const name = item.get("name");
    if (typeof name === "string" && item.has("source")) item.set("source", `../members/${name}`);
  }
  return doc.toString({ lineWidth: 0 });
}

/** Whether `dir` is a launch copy this user made: a real folder, owned by this user, mode 0700. */
function isOwnCopy(dir: string): boolean {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
  return (st.mode & 0o777) === 0o700;
}

function build(into: string, rosterText: string, read: RosterRead, rosterLinks: readonly string[], members: readonly MemberCopy[]): void {
  const rosterDir = path.join(into, "roster");
  fs.mkdirSync(rosterDir, { mode: 0o700 });
  fs.writeFileSync(path.join(rosterDir, "roster.yaml"), rosterText, { mode: 0o600 });
  for (const name of rosterLinks) fs.symlinkSync(path.join(read.dir, name), path.join(rosterDir, name));
  fs.mkdirSync(path.join(into, "members"), { mode: 0o700 });
  for (const m of members) {
    const dir = path.join(into, "members", m.name);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, "murmur.yaml"), m.manifestText, { mode: 0o600 });
    for (const name of m.links) fs.symlinkSync(path.join(m.folder, name), path.join(dir, name));
  }
}

/**
 * The launch copy of the roster at `rosterFile` with `override`: every member must be a
 * `source:` member whose folder holds a murmur.yaml and a murmur.lock. `tmpDir` is where the copy
 * goes (default the system temp folder). Never throws.
 */
export function prepareLaunchRoster(rosterFile: string, override: LaunchRosterOverride, opts: { tmpDir?: string } = {}): PreparedLaunchRoster {
  let read: RosterRead;
  let text: string;
  try {
    text = fs.readFileSync(rosterFile, "utf8");
    read = readRoster(rosterFile);
  } catch (err) {
    return { ok: false, reason: err instanceof RosterReadError ? err.message : `${rosterFile}: ${errorMessage(err)}` };
  }

  const members: MemberCopy[] = [];
  for (const member of read.members) {
    const at = `${read.file}: member ${member.name}`;
    if (member.form !== "source") {
      return { ok: false, reason: `${at}: is the installed capsule ${member.capsule}@${member.version}, and a launch copy carries source: members only` };
    }
    let manifestText: string;
    try {
      manifestText = fs.readFileSync(member.manifest, "utf8");
    } catch (err) {
      return { ok: false, reason: `${at}: ${member.manifest} cannot be read, and the launch copy writes it: ${errorMessage(err)}` };
    }
    if (!fs.existsSync(path.join(member.folder, "murmur.lock"))) {
      return { ok: false, reason: `${at}: ${member.folder} holds no murmur.lock, which the launch copy links; run mur install in ${member.folder}` };
    }
    if (member.entry) {
      const overlay = applyMemoryLimitOverride(manifestText, override.leadMemoryBytes);
      if (overlay.refused !== undefined) return { ok: false, reason: `${at}: ${member.manifest}: ${overlay.refused}` };
      manifestText = overlay.text;
    }
    let links: string[];
    try {
      links = entriesOf(member.folder, "murmur.yaml");
    } catch (err) {
      return { ok: false, reason: `${at}: ${member.folder} cannot be listed: ${errorMessage(err)}` };
    }
    members.push({ name: member.name, folder: member.folder, manifestText, links });
  }

  let rosterText: string;
  let rosterLinks: string[];
  try {
    rosterText = rewriteRoster(text, read);
    rosterLinks = entriesOf(read.dir, "roster.yaml");
  } catch (err) {
    return { ok: false, reason: err instanceof RosterReadError ? err.message : `${rosterFile}: ${errorMessage(err)}` };
  }

  const content = JSON.stringify({
    roster: { dir: read.dir, text: rosterText, links: rosterLinks },
    members: members.map((m) => ({ name: m.name, folder: m.folder, manifest: m.manifestText, links: m.links })),
  });
  const hash = crypto.createHash("sha256").update(content).digest("hex").slice(0, 24);
  const root = opts.tmpDir ?? os.tmpdir();
  const dir = path.join(root, `${LAUNCH_ROSTER_PREFIX}${hash}`);
  const done = (reused: boolean): PreparedLaunchRoster => ({
    ok: true,
    dir,
    rosterDir: path.join(dir, "roster"),
    rosterFile: path.join(dir, "roster", "roster.yaml"),
    reused,
  });
  const reuse = (): PreparedLaunchRoster =>
    isOwnCopy(dir) ? done(true) : { ok: false, reason: `${dir} is there and is not a launch copy this user made (a folder of its own, mode 0700)` };

  try {
    if (fs.existsSync(dir)) return reuse();
    // mkdtemp makes the folder mode 0700.
    const tmp = fs.mkdtempSync(path.join(root, `.${LAUNCH_ROSTER_PREFIX}${hash}-`));
    try {
      build(tmp, rosterText, read, rosterLinks, members);
      fs.renameSync(tmp, dir);
    } catch (err) {
      fs.rmSync(tmp, { recursive: true, force: true });
      // Another run renamed the same copy into place first.
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === "ENOTEMPTY" || code === "EEXIST") && fs.existsSync(dir)) return reuse();
      throw err;
    }
    return done(false);
  } catch (err) {
    return { ok: false, reason: `the launch copy ${dir} could not be written: ${errorMessage(err)}` };
  }
}
