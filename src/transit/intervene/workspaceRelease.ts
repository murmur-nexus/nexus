import type { BoardEvent, Card } from "../board/index.js";
import { cleanText } from "../cleanText.js";
import { presetProviders, utcMinute } from "../run/index.js";
import type { WorkspaceState } from "../workspace/index.js";
import type { InterventionContext } from "./context.js";
import { workspaceUnder } from "./workspaces.js";

// Whether a card's workspace was given back on purpose: released by a
// `release_workspace` stage (or `archive`, or the shelve pass), and not made
// again since. A workspace counts as released only while its provider holds
// no record of it (`describe` gives `absent`) and `standingRelease` finds a
// release of its path; every other provider state reports itself.

/** The latest `workspace-released` event of a path that nothing has ended since. */
export interface StandingRelease {
  /** The stage the card was in when its workspace was released. */
  stage: string;
  at: number;
  path: string;
  /** The provider kind the release payload names, or `unknown`. */
  kind: string;
  /** Released by `nexus transit archive` (payload `source: "archive"`). */
  archived: boolean;
}

/**
 * The standing release of `path` in `events` (oldest first), or null. Walks
 * newest first. `card-restarted` ends every release (as
 * `keptBranchOf` does), as do, for `path` only, `workspace-entered` (payload
 * `workspace`) and `workspace-restored`, `workspace-unshelved` and
 * `workspace-shelved` (payload `path`). A release payload whose `stage` or
 * `path` is not a string is skipped. Pure.
 */
export function standingRelease(events: readonly Pick<BoardEvent, "kind" | "payload" | "at">[], path: string): StandingRelease | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind === "card-restarted") return null;
    const payload = (typeof event.payload === "object" && event.payload !== null ? event.payload : {}) as Record<string, unknown>;
    if (event.kind === "workspace-entered") {
      if (payload.workspace === path) return null;
      continue;
    }
    if (event.kind === "workspace-restored" || event.kind === "workspace-unshelved" || event.kind === "workspace-shelved") {
      if (payload.path === path) return null;
      continue;
    }
    if (event.kind !== "workspace-released") continue;
    if (typeof payload.stage !== "string" || typeof payload.path !== "string" || payload.path !== path) continue;
    return {
      stage: payload.stage,
      at: event.at,
      path,
      kind: typeof payload.kind === "string" ? payload.kind : "unknown",
      archived: payload.source === "archive",
    };
  }
  return null;
}

/** One workspace of a card as `deliverables` reports it. */
export interface DeliverablesWorkspace {
  path: string;
  /** The provider's kind (`tmpdir`, `git-clone`, `git-worktree`). */
  kind: string;
  state: Exclude<WorkspaceState, "absent"> | "released";
  /** Set exactly when `state` is `released`. */
  released: StandingRelease | null;
}

/**
 * The released rule for one located workspace: its standing release when the
 * provider holds no record of it (`absent`), else null. Pure.
 */
export function releaseOf(state: WorkspaceState, path: string, events: readonly Pick<BoardEvent, "kind" | "payload" | "at">[]): StandingRelease | null {
  return state === "absent" ? standingRelease(events, path) : null;
}

/**
 * Every workspace a provider of the preset holds for the card (`present`,
 * `missing`, `shelved`, `foreign`) or has released (`absent` with a standing
 * release), in `presetProviders` order, located at the card's stage and
 * deduplicated by path. A provider that throws is left out; a null preset
 * gives none. Reads no board: `events` are the card's, oldest first.
 */
export async function cardWorkspaceStates(
  ctx: InterventionContext,
  card: Pick<Card, "cardId" | "stage">,
  events: readonly Pick<BoardEvent, "kind" | "payload" | "at">[],
): Promise<DeliverablesWorkspace[]> {
  if (ctx.preset === null) return [];
  const out: DeliverablesWorkspace[] = [];
  const seen = new Set<string>();
  for (const spec of presetProviders(ctx.preset)) {
    let entry: DeliverablesWorkspace | null = null;
    try {
      const ws = await workspaceUnder(ctx, card, spec, card.stage);
      if (ws === null) continue;
      const { state } = ws.description;
      const path = ws.handle.path;
      if (state === "absent") {
        const released = standingRelease(events, path);
        if (released !== null) entry = { path, kind: ws.provider.kind, state: "released", released };
      } else {
        entry = { path, kind: ws.provider.kind, state, released: null };
      }
    } catch {
      continue;
    }
    if (entry === null || seen.has(entry.path)) continue;
    seen.add(entry.path);
    out.push(entry);
  }
  return out;
}

/** The release of the `released` entry with the greatest `at`, else null. Pure. */
export function latestRelease(workspaces: readonly DeliverablesWorkspace[]): StandingRelease | null {
  let latest: StandingRelease | null = null;
  for (const w of workspaces) {
    if (w.state !== "released" || w.released === null) continue;
    if (latest === null || w.released.at > latest.at) latest = w.released;
  }
  return latest;
}

/**
 * `deliverables`' first line: `workspace ` and one part per entry, joined with
 * `; `. A released entry reads `released at <stage> <time> · was <path>`
 * (`released when archived at …` for an archive), any other `<state> · <path>`.
 * Null for no entries. Pure.
 */
export function workspaceLine(states: readonly DeliverablesWorkspace[]): string | null {
  if (states.length === 0) return null;
  const parts = states.map((w) => {
    const path = cleanText(w.path);
    if (w.state === "released" && w.released !== null) {
      const r = w.released;
      return `released ${r.archived ? "when archived " : ""}at ${cleanText(r.stage)} ${utcMinute(r.at)} · was ${path}`;
    }
    return `${w.state} · ${path}`;
  });
  return `workspace ${parts.join("; ")}`;
}
