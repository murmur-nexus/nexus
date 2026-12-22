// The registry scopes a preset's capsules need, and which of them mur allows. Mur
// refuses an artifact from a scope its allow list does not name (E-REG-018); only the
// global config can widen the list, and provision never writes mur's config: each
// missing scope is handed to a person with the command that grants it.

import fs from "node:fs";

import { rosterMembers } from "../host/install.js";
import type { Preset } from "../preset/index.js";
import { manifestArtifactNames } from "../preset/manifest.js";
import { boundCapsules } from "../readiness/index.js";
import type { HandOverItem } from "./document.js";

/** The words of a failed check when `mur config scopes` gave no allow list. */
export const SCOPES_UNREADABLE = 'mur config scopes printed no "Allowed scopes:" line';

/**
 * The allow list from the first line of `mur config scopes`, which mur prints in one of
 * four forms:
 *
 * - `Allowed scopes: murmur (no config file sets registry.scopes.allow)`: the default list;
 * - `Allowed scopes: <a>, <b>`: the scopes every file allows, sorted;
 * - `Allowed scopes: every scope`: every file that sets the key holds `*`;
 * - `Allowed scopes: no scope`: the files leave no scope in common, or one holds `[]`.
 *
 * Gives the scopes, sorted (`[]` for no scope), or `"*"` when every scope is allowed; null
 * when there is no such line. A `*` in the list is read as every scope too.
 */
export function parseAllowedScopes(text: string): string[] | "*" | null {
  const first = text.split(/\r?\n/).find((l) => l.trim() !== "");
  if (first === undefined) return null;
  const m = /^\s*Allowed scopes:\s*(.*)$/.exec(first);
  if (m === null) return null;
  const list = m[1].replace(/\s*\(.*\)\s*$/, "").trim();
  if (list === "every scope") return "*";
  if (list === "no scope") return [];
  const scopes = list === "" ? [] : list.split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (scopes.includes("*")) return "*";
  return [...new Set(scopes)].sort();
}

function scopeOf(name: string): string | null {
  const slash = name.indexOf("/");
  return slash > 0 ? name.slice(0, slash) : null;
}

/**
 * The scopes the capsules `preset` binds need, sorted: the `<scope>` of each `<scope>/<name>`
 * artifact a bound manifest declares, of each installed capsule's name, and of each member
 * capsule a bound roster names.
 */
export function neededScopes(preset: Preset, projectDir: string): string[] {
  const out = new Set<string>();
  const add = (name: string) => {
    const s = scopeOf(name);
    if (s !== null) out.add(s);
  };
  for (const capsule of boundCapsules(preset, projectDir)) {
    if (capsule.kind === "manifest" && capsule.path !== null) {
      let text: string;
      try {
        text = fs.readFileSync(capsule.path, "utf8");
      } catch {
        continue;
      }
      for (const name of manifestArtifactNames(text)) add(name);
    } else if (capsule.kind === "installed" && capsule.installed !== undefined) {
      add(capsule.installed.capsule);
    } else if (capsule.kind === "roster" && capsule.dir !== null) {
      const members = rosterMembers(capsule.dir);
      if (typeof members === "string") continue;
      for (const m of members) {
        if (m.form === "installed") add(m.capsule);
        else {
          try {
            for (const name of manifestArtifactNames(fs.readFileSync(m.manifest, "utf8"))) add(name);
          } catch {
            // mur's doctor reports a member manifest it cannot read.
          }
        }
      }
    }
  }
  return [...out].sort();
}

/** The command that allows `scopes` in mur's global config. */
function allowScopesCommand(scopes: readonly string[]): string {
  return `mur config set -g registry.scopes.allow ${[...new Set(scopes)].sort().join(",")}`;
}

/**
 * One `scope` hand-over item for each of `missing`, each with the command that allows the
 * union of `allowed` and every missing scope; with `allowed` unknown (null), no command,
 * since a list that left out what is allowed now would narrow it.
 */
export function scopeHandOver(missing: readonly string[], allowed: readonly string[] | null, runOn: string, why: (scope: string) => string): HandOverItem[] {
  const command = allowed === null ? null : allowScopesCommand([...allowed, ...missing]);
  return [...new Set(missing)].sort().map((scope) => ({ kind: "scope", code: "E-REG-018", subject: scope, why: why(scope), command, runOn }));
}

/** The scopes of `needed` that `allowed` does not allow. */
export function missingScopes(needed: readonly string[], allowed: readonly string[] | "*"): string[] {
  if (allowed === "*") return [];
  return needed.filter((s) => !allowed.includes(s));
}

