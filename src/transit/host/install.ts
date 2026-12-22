// The `mur install` commands that give a bound capsule what it pins, and the members a
// roster folder names: installed ones from the registry, `source:` ones in their folders.
// `preset install`, `prove` and `target` run these commands; HostCommand is the shape each
// one takes.

import fs from "node:fs";
import path from "node:path";

import { readRoster, readRosterText, type RosterMember } from "../preset/rosterMembers.js";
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

/** Every member of a roster folder's roster.yaml, with its form, in roster order; a string says why none can be read. */
export function rosterMembers(dir: string): RosterMember[] | string {
  try {
    return readRoster(path.join(dir, "roster.yaml")).members;
  } catch (err) {
    return errorMessage(err);
  }
}

/** Every member of the roster.yaml text read as `rosterFile`, with its form, in roster order; a string says why none can be read. */
export function rosterTextMembers(text: string, rosterFile: string): RosterMember[] | string {
  try {
    return readRosterText(text, rosterFile).members;
  } catch (err) {
    return errorMessage(err);
  }
}

/** The install of a manifest's pins in `dir`: frozen when it has a murmur.lock, else one that writes it. */
function manifestInstall(dir: string): InstallPlan {
  if (fs.existsSync(path.join(dir, "murmur.lock"))) {
    return { commands: [{ argv: ["mur", "install", "--frozen"], as: "user", cwd: dir }], what: "mur install --frozen" };
  }
  return {
    commands: [{ argv: ["mur", "install"], as: "user", cwd: dir }],
    what: "mur install (no murmur.lock: one was written; commit it so every host installs the same)",
  };
}

/** The installs that give `capsule` what it pins; a string says why none can run. */
export function installPlan(capsule: BoundCapsule): InstallPlan | string {
  if (capsule.kind === "manifest") {
    if (capsule.dir === null) return "mur install reads only a murmur.yaml, and this manifest has another name";
    return manifestInstall(capsule.dir);
  }
  if (capsule.kind === "installed") {
    const ref = `${capsule.installed!.capsule}@${capsule.installed!.version}`;
    return { commands: [{ argv: ["mur", "install", "-g", ref], as: "user" }], what: `mur install -g ${ref}` };
  }
  const members = rosterMembers(capsule.dir!);
  if (typeof members === "string") return members;
  // In roster order: an installed member from the registry, a `source:` member's pins in its own folder, each folder once.
  const plans: InstallPlan[] = [];
  const folders = new Set<string>();
  for (const m of members) {
    if (m.form === "installed") {
      const ref = `${m.capsule}@${m.version}`;
      plans.push({ commands: [{ argv: ["mur", "install", "-g", ref], as: "user" }], what: `mur install -g ${ref}` });
    } else if (!folders.has(m.folder)) {
      folders.add(m.folder);
      const plan = manifestInstall(m.folder);
      plans.push({ commands: plan.commands, what: `${plan.what} in ${m.source}` });
    }
  }
  return { commands: plans.flatMap((p) => p.commands), what: plans.map((p) => p.what).join("; ") };
}
