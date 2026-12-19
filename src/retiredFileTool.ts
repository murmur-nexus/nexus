import path from "node:path";

import { parse } from "yaml";

import { DEFAULT_ARTIFACTS, RETIRED_FILE_TOOL } from "./artifactNames.js";

// A manifest that still declares the single file tool murmur-artifacts v0.33.0
// replaced with four is refused before launch. Launching it would either run the
// capsule on a tool nexus no longer teaches or renders, or — once mur reports it
// missing — have the install prompt fetch it again, since the registry still
// serves the old versions. The manifest is the developer's own file, so nexus
// never rewrites it; regenerating it is theirs to do.

/**
 * Whether `manifestText` declares RETIRED_FILE_TOOL: its top-level `artifacts` is a
 * list holding an entry whose `name` is exactly that. A manifest that does not parse,
 * or has any other shape, reads as not declaring it — reporting it is launch()'s part.
 */
export function declaresRetiredFileTool(manifestText: string): boolean {
  let doc: unknown;
  try {
    doc = parse(manifestText);
  } catch {
    return false;
  }
  if (typeof doc !== "object" || doc === null) return false;
  const artifacts = (doc as Record<string, unknown>).artifacts;
  if (!Array.isArray(artifacts)) return false;
  return artifacts.some(
    (a) => typeof a === "object" && a !== null && (a as Record<string, unknown>).name === RETIRED_FILE_TOOL,
  );
}

/**
 * The refusal shown for a manifest at `manifestPath` that declares RETIRED_FILE_TOOL.
 * The file it says to move is the manifest's own name, beside the companions nexus
 * scaffolds with it, in the manifest's folder as an absolute path. `nexus` writes its
 * new manifest as murmur.yaml, so a manifest launched by any other name also gets told
 * to rename the new one.
 */
export function retiredFileToolRefusal(manifestPath: string): string {
  const { toolRead, toolWrite, toolEdit, toolFind, hookDiffSummary } = DEFAULT_ARTIFACTS;
  const name = path.basename(manifestPath);
  const dir = path.dirname(path.resolve(manifestPath));
  const rename = name === "murmur.yaml" ? "" : `, named murmur.yaml: rename it to ${name} to launch it with --manifest as before`;
  return (
    `${manifestPath} declares ${RETIRED_FILE_TOOL}, which Murmur's default artifacts replaced in v0.33.0 ` +
    `with four tools: ${toolRead}, ${toolWrite}, ${toolEdit} and ${toolFind}. ` +
    `Nexus does not launch a capsule built on ${RETIRED_FILE_TOOL}, and it has not changed the manifest.\n\n` +
    `To regenerate it, move ${name}, murmur.lock, instructions.md and compaction.md (if there is one) ` +
    `out of ${dir}, then run \`nexus\` in that folder. It writes a new manifest with the four tools and a ` +
    `${hookDiffSummary} that pairs with them${rename}. Copy back anything you had added to the old files.`
  );
}
