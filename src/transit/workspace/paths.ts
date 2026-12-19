import fs from "node:fs";
import path from "node:path";

import { WorkspaceError } from "./errors.js";
import { WORKSPACE_KEY_PATTERN, type WorkspaceHandle, type WorkspaceKind, type WorkspaceRequest } from "./types.js";

/**
 * The real path of `p`, which need not exist: the longest existing ancestor is
 * resolved with `fs.realpathSync` and the rest appended, so containment is
 * decided on what the filesystem means, not on how the path was spelled.
 */
export function realPathOf(p: string): string {
  const abs = path.resolve(p);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...rest);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/** True when `child` is `parent` or below it. Both must already be real paths. */
export function isInside(child: string, parent: string): boolean {
  if (child === parent) return true;
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return child.startsWith(prefix);
}

/** A config path: relative ones are resolved against the project directory. */
export function resolveConfigPath(value: string, projectDir: string): string {
  return realPathOf(path.resolve(projectDir, value));
}

/**
 * Reads a provider's config as string values. Unknown keys, non-strings and a
 * leading `~` (nothing here expands it) are refused, naming the key.
 */
export function readConfigStrings(
  kind: WorkspaceKind,
  config: unknown,
  allowed: readonly string[],
): Record<string, string | undefined> {
  const allowedText = `allowed keys: ${allowed.join(", ")}`;
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    throw new WorkspaceError("invalid-config", `${kind} config must be a mapping; ${allowedText}`);
  }
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(config as Record<string, unknown>)) {
    if (!allowed.includes(key)) {
      throw new WorkspaceError("invalid-config", `unknown ${kind} config key "${key}"; ${allowedText}`);
    }
    if (typeof value !== "string") {
      throw new WorkspaceError("invalid-config", `${kind} config key "${key}" must be a string; ${allowedText}`);
    }
    if (value.startsWith("~")) {
      throw new WorkspaceError(
        "invalid-config",
        `${kind} config key "${key}" starts with "~", which is not expanded; give an absolute path or one relative to the project directory (${allowedText})`,
      );
    }
    out[key] = value;
  }
  return out;
}

/** Refuses a request whose card id is not one safe path segment, or whose stage is blank. */
export function checkRequest(req: WorkspaceRequest): void {
  if (req === null || typeof req !== "object" || typeof req.cardId !== "string" || !WORKSPACE_KEY_PATTERN.test(req.cardId)) {
    const shown = req !== null && typeof req === "object" ? JSON.stringify(req.cardId) : String(req);
    throw new WorkspaceError(
      "invalid-request",
      `card id ${shown} is not usable as a workspace name: it must be one path segment of letters, digits, "_" or "-", starting with a letter or digit, at most 128 characters`,
    );
  }
  if (typeof req.stage !== "string" || req.stage.trim() === "") {
    throw new WorkspaceError("invalid-request", `stage for card ${req.cardId} must be a non-empty name`);
  }
}

/** Refuses a handle this provider would not itself have made. */
export function checkHandle(
  provider: { kind: WorkspaceKind; locate(req: WorkspaceRequest): WorkspaceHandle },
  handle: WorkspaceHandle,
): void {
  const notOurs = () =>
    new WorkspaceError(
      "invalid-request",
      `this handle was not made by this provider (${provider.kind}): ${JSON.stringify(handle)}`,
      typeof handle?.path === "string" ? handle.path : null,
    );
  if (handle === null || typeof handle !== "object" || handle.kind !== provider.kind) throw notOurs();
  let expected: string;
  try {
    expected = provider.locate({ cardId: handle.cardId, stage: handle.stage }).path;
  } catch {
    throw notOurs();
  }
  if (handle.path !== expected) throw notOurs();
}

/** What is at `p`, without following a final symlink. */
export function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Sorted, deduplicated, `/`-separated. */
export function sortedPaths(paths: Iterable<string>): string[] {
  return [...new Set([...paths].map((p) => p.split(path.sep).join("/")))].sort();
}
