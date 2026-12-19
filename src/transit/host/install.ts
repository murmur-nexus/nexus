// The `mur install` commands that give a bound capsule what it pins, and the member
// capsules a roster folder names. `preset install`, `prove` and `target` run these
// commands; HostCommand is the shape each one takes.

import fs from "node:fs";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import type { BoundCapsule } from "../readiness/capsules.js";
import { errorMessage } from "../../util.js";

/** A command to run on the host. `as: "user"` runs it as the board's user, `as: "root"` as root. */
interface HostCommand {
  argv: string[];
  as: "user" | "root";
  cwd?: string;
}

/** The last non-blank line of `text`, or null. */
export function lastLine(text: string): string | null {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  return lines.length === 0 ? null : lines[lines.length - 1];
}

interface InstallPlan {
  commands: HostCommand[];
  /** The install in words, as the reports that list it show it. */
  what: string;
}

/** The member capsules a roster folder's roster.yaml names; a string says why none can be read. */
export function rosterMembers(dir: string): { capsule: string; version: string }[] | string {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, "roster.yaml"), "utf8");
  } catch (err) {
    return unreadableRoster(err);
  }
  return rosterTextMembers(text);
}

function unreadableRoster(err: unknown): string {
  return `its roster.yaml cannot be read: ${errorMessage(err)}`;
}

/** The member capsules the text of a roster.yaml names; a string says why none can be read. */
export function rosterTextMembers(text: string): { capsule: string; version: string }[] | string {
  try {
    const doc = parseYaml(text) as { members?: unknown };
    if (!Array.isArray(doc?.members)) return "its roster.yaml lists no members";
    const out: { capsule: string; version: string }[] = [];
    for (const m of doc.members as Record<string, unknown>[]) {
      if (typeof m?.capsule === "string" && (typeof m.version === "string" || typeof m.version === "number")) {
        out.push({ capsule: m.capsule, version: String(m.version) });
      }
    }
    return out.length === 0 ? "its roster.yaml names no member capsule and version" : out;
  } catch (err) {
    return unreadableRoster(err);
  }
}

/** The installs that give `capsule` what it pins; a string says why none can run. */
export function installPlan(capsule: BoundCapsule): InstallPlan | string {
  if (capsule.kind === "manifest") {
    if (capsule.dir === null) return "mur install reads only a murmur.yaml, and this manifest has another name";
    if (fs.existsSync(path.join(capsule.dir, "murmur.lock"))) {
      return { commands: [{ argv: ["mur", "install", "--frozen"], as: "user", cwd: capsule.dir }], what: "mur install --frozen" };
    }
    return {
      commands: [{ argv: ["mur", "install"], as: "user", cwd: capsule.dir }],
      what: "mur install (no murmur.lock: one was written; commit it so every host installs the same)",
    };
  }
  if (capsule.kind === "installed") {
    const ref = `${capsule.installed!.capsule}@${capsule.installed!.version}`;
    return { commands: [{ argv: ["mur", "install", "-g", ref], as: "user" }], what: `mur install -g ${ref}` };
  }
  const members = rosterMembers(capsule.dir!);
  if (typeof members === "string") return members;
  const refs = members.map((m) => `${m.capsule}@${m.version}`);
  return {
    commands: refs.map((ref) => ({ argv: ["mur", "install", "-g", ref], as: "user" as const })),
    what: refs.map((r) => `mur install -g ${r}`).join("; "),
  };
}
