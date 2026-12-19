import fs from "node:fs";
import path from "node:path";

import { WorkspaceError } from "./errors.js";
import type { WorkspaceProviderSpec } from "./types.js";
import { isRecord } from "../../util.js";

// A project can pin where its workspaces live, whatever its preset says: a
// workspace locations file names, per provider type, the config keys that place a
// workspace (the keys of WorkspaceLocations), each an absolute path. `nexus transit prove`
// writes one into its scratch project, so every command run later on a kept prove
// board finds each workspace where the run made it. A normal board has no such file,
// and its providers read the preset's config unchanged.

/** The workspace locations file, relative to the project. */
export const WORKSPACE_LOCATIONS_FILE = path.join(".nexus", "transit", "workspace-locations.json");

/** Per provider type, the config keys a locations file pins; a key left out keeps the preset's value. */
export interface WorkspaceLocations {
  "git-clone"?: { repo: string; base: string; origin: string };
  "git-worktree"?: { repo: string; base: string };
  tmpdir?: { root: string };
}

const ALLOWED: { readonly [T in keyof WorkspaceLocations]-?: { readonly [K in keyof NonNullable<WorkspaceLocations[T]>]-?: true } } = {
  "git-clone": { repo: true, base: true, origin: true },
  "git-worktree": { repo: true, base: true },
  tmpdir: { root: true },
};

export function workspaceLocationsPath(projectDir: string): string {
  return path.join(projectDir, WORKSPACE_LOCATIONS_FILE);
}

/**
 * The project's workspace locations, or null when it has no locations file. A file
 * that exists but cannot be used throws `WorkspaceError("invalid-config")` naming the
 * file: it is never ignored, and the preset's locations never stand in for it.
 */
export function readWorkspaceLocations(projectDir: string): WorkspaceLocations | null {
  const file = workspaceLocationsPath(projectDir);
  const refuse = (what: string): WorkspaceError =>
    new WorkspaceError("invalid-config", `workspace locations file ${file} ${what}`, file);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw refuse(`cannot be read: ${(err as Error).message}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw refuse(`is not JSON: ${(err as Error).message}`);
  }
  if (!isRecord(doc)) throw refuse("is not a JSON object");
  if (doc.version !== 1) throw refuse(`has version ${JSON.stringify(doc.version) ?? "missing"}; expected 1`);
  const locations: WorkspaceLocations = {};
  for (const [type, entry] of Object.entries(doc)) {
    if (type === "version") continue;
    if (!Object.hasOwn(ALLOWED, type)) {
      throw refuse(`has unknown key ${JSON.stringify(type)}; accepted: version, ${Object.keys(ALLOWED).join(", ")}`);
    }
    const allowed = Object.keys(ALLOWED[type as keyof WorkspaceLocations]);
    if (!isRecord(entry)) throw refuse(`has ${JSON.stringify(type)} that is not an object`);
    for (const [key, value] of Object.entries(entry)) {
      if (!allowed.includes(key)) {
        throw refuse(`has unknown key ${JSON.stringify(key)} under ${JSON.stringify(type)}; accepted: ${allowed.join(", ")}`);
      }
      if (typeof value !== "string") throw refuse(`has ${type}.${key} that is not a string`);
      if (!path.isAbsolute(value)) throw refuse(`has ${type}.${key} ${JSON.stringify(value)} that is not an absolute path`);
    }
    (locations as Record<string, unknown>)[type] = { ...entry };
  }
  return locations;
}

/** Writes `<projectDir>/.nexus/transit/workspace-locations.json` (version 1) and returns its path. */
export function writeWorkspaceLocations(projectDir: string, locations: WorkspaceLocations): string {
  const file = workspaceLocationsPath(projectDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, ...locations }, null, 2) + "\n");
  return file;
}

/** `spec` with the keys `locations` pins for its type put over its config; `spec` itself when nothing is pinned for its type. */
export function locatedSpec(spec: WorkspaceProviderSpec, locations: WorkspaceLocations | null): WorkspaceProviderSpec {
  const entry = locations === null || !Object.hasOwn(ALLOWED, spec.type) ? undefined : locations[spec.type as keyof WorkspaceLocations];
  if (entry === undefined) return spec;
  return { type: spec.type, config: { ...(spec.config ?? {}), ...entry } };
}
