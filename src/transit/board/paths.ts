import path from "node:path";

import type { BoardPaths } from "./types.js";

/** Where a project's board files live. Pure: touches nothing on disk. */
export function boardPaths(projectDir: string): BoardPaths {
  const resolved = path.resolve(projectDir);
  const transitDir = path.join(resolved, ".nexus", "transit");
  const dir = path.join(transitDir, "board");
  return {
    projectDir: resolved,
    transitDir,
    gitignoreFile: path.join(transitDir, ".gitignore"),
    dir,
    contentFile: path.join(dir, "content.doltlite"),
    leaseFile: path.join(dir, "leases.sqlite"),
    gcStampFile: path.join(dir, "gc.json"),
    capFile: path.join(dir, "cap.json"),
    movedOutFile: path.join(dir, "moved-out.json"),
    targetFile: path.join(dir, "target.json"),
  };
}
