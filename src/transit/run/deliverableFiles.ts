// Whether a deliverable's local file is still there. Admission's `requires`
// rule and `nexus transit deliverables` both ask here, so the two never
// disagree about a file that is gone.
import fs from "node:fs";

import type { Deliverable } from "../board/index.js";
import { addressOf, type Preset, type WorkspaceProvider as PresetWorkspaceProvider, providerAt } from "../preset/index.js";
import { resolveDeliverableUri } from "./postConditions.js";

/**
 * The path of `d`'s file when it resolves to a local path that does not exist;
 * null when the file is there, or the uri names no local file (another scheme,
 * or a relative path with no workspace). `workspace` is the producer's
 * workspace, which a relative uri resolves against. Synchronous: admission
 * calls it inside a board transaction.
 */
export function deliverableGonePath(d: Pick<Deliverable, "uri">, workspace: string | null): string | null {
  const resolved = resolveDeliverableUri(d.uri, workspace);
  if ("problem" in resolved) return null;
  return fs.existsSync(resolved.path) ? null : resolved.path;
}

/**
 * Every stage and track address of `preset` mapped to the card's workspace path
 * under the provider there (`providerAt`), as `workspacePath` locates it; null
 * where none is provisioned. Locating touches nothing on disk.
 */
export async function cardWorkspacePaths(
  preset: Preset,
  cardId: string,
  workspacePath: (spec: PresetWorkspaceProvider, cardId: string, stage: string) => Promise<string | null>,
): Promise<Map<string, string | null>> {
  const paths = new Map<string, string | null>();
  for (const stage of preset.stages) {
    paths.set(stage.name, await workspacePath(providerAt(stage, null), cardId, stage.name));
    if (stage.work.kind !== "tracks") continue;
    for (const track of stage.work.tracks) {
      const address = addressOf(stage.name, track.name);
      paths.set(address, await workspacePath(providerAt(stage, track.name), cardId, address));
    }
  }
  return paths;
}

/**
 * The kinds whose files admission checks: every kind any stage of `preset`
 * requires, and every kind a stage's `skip_if` names under `has` or `lacks`, so
 * a deliverable whose file is gone is not held for the rule either.
 */
export function requiredKinds(preset: Preset): Set<string> {
  return new Set(preset.stages.flatMap((s) => [...s.requires, ...(s.skipIf === null ? [] : [...s.skipIf.has, ...s.skipIf.lacks])]));
}

/**
 * The `gonePath` admission's `holdingOf` takes for one card: a deliverable of a
 * kind in `required` (`requiredKinds`) whose file is gone, resolved against its producer's workspace
 * in `paths` (`cardWorkspacePaths`). Synchronous.
 */
export function goneRequiredPath(
  required: ReadonlySet<string>,
  paths: ReadonlyMap<string, string | null>,
): (d: Pick<Deliverable, "kind" | "uri" | "producedBy">) => string | null {
  return (d) => (required.has(d.kind) ? deliverableGonePath(d, paths.get(d.producedBy) ?? null) : null);
}
