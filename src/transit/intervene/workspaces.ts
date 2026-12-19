import { providerKey } from "../admission/index.js";
import type { Card, VisitCounts } from "../board/index.js";
import { addressOf, type Preset, type Stage, type WorkspaceProvider as PresetWorkspaceProvider, providerAt } from "../preset/index.js";
import { currentTrack, presetProviders } from "../run/index.js";
import { WorkspaceError, type ResetOptions, type ResetResult, type WorkspaceDescription, type WorkspaceHandle, type WorkspaceProvider } from "../workspace/index.js";
import type { InterventionContext } from "./context.js";
import type { PlannedRelease, PlannedWorkspace } from "./plan.js";
import { errorMessage } from "../../util.js";

// A card's workspaces, as an intervention sees them: the one its current
// stage works in, and every one any stage of the preset could have made.

export interface CardWorkspace {
  spec: PresetWorkspaceProvider;
  provider: WorkspaceProvider;
  handle: WorkspaceHandle;
  description: WorkspaceDescription;
}

/** Makes (once per command) the provider for a preset's provider spec; null for `none`. */
export function providerFor(ctx: InterventionContext, spec: PresetWorkspaceProvider): Promise<WorkspaceProvider | null> {
  if (spec.type === "none") return Promise.resolve(null);
  ctx.providers ??= new Map();
  const key = providerKey(spec);
  let made = ctx.providers.get(key);
  if (made === undefined) {
    made = ctx.deps.workspace({ type: spec.type, config: spec.config }, { projectDir: ctx.projectDir });
    ctx.providers.set(key, made);
  }
  return made;
}

/** The card's workspace under `spec`, located (the path depends on the provider and the card) and described. */
export async function workspaceUnder(
  ctx: InterventionContext,
  card: Pick<Card, "cardId">,
  spec: PresetWorkspaceProvider,
  address: string,
): Promise<CardWorkspace | null> {
  const provider = await providerFor(ctx, spec);
  if (provider === null) return null;
  const handle = provider.locate({ cardId: card.cardId, stage: address });
  return { spec, provider, handle, description: await provider.describe(handle) };
}

/** The track whose provider the card's current stage works under: a branch card's track, else null. */
function trackNow(stage: Stage, counts: VisitCounts): string | null {
  const chosen = currentTrack(stage, counts);
  return "track" in chosen ? (chosen.track?.name ?? null) : null;
}

/**
 * The card's workspace under the provider of its current stage or track
 * (`providerAt`). Null when the stage is not in the preset or provisions none.
 */
export async function stageWorkspace(
  preset: Preset,
  card: Card,
  counts: VisitCounts,
  ctx: InterventionContext,
): Promise<CardWorkspace | null> {
  const stage = preset.stages.find((s) => s.name === card.stage);
  if (stage === undefined) return null;
  const track = trackNow(stage, counts);
  return workspaceUnder(ctx, card, providerAt(stage, track), addressOf(stage.name, track));
}

/** The provider spec of the card's current stage or track; null when the stage is not in the preset. */
export function stageProviderSpec(preset: Preset, card: Card, counts: VisitCounts): PresetWorkspaceProvider | null {
  const stage = preset.stages.find((s) => s.name === card.stage);
  return stage === undefined ? null : providerAt(stage, trackNow(stage, counts));
}

export function foreignLine(card: Card, path: string, command: string): string {
  return `card ${card.number}'s workspace ${path} holds something its provider did not make; nexus transit ${command} will not touch it`;
}

/** The refusal of anything that needs a shelved workspace present for more than a reset (a reverse script, `shell`, `--from-main`). */
export function shelvedLine(card: Pick<Card, "number">, path: string): string {
  return `card ${card.number}'s workspace ${path} is shelved while the card is parked; nexus transit retry ${card.number} restores it when the card next runs`;
}

/** Where a shelved workspace's work is kept (`describe`'s `shelfStore`), or null when it is not shelved. */
export function shelfStoreOf(ws: CardWorkspace): string | null {
  if (ws.description.state !== "shelved") return null;
  return ws.description.detail.shelfStore ?? "its provider's shelf";
}

/**
 * Whether a reset of `ws` is planned without a preview: the card has a live run
 * (`live`) and the workspace is a present git one, whose `.git` the run's
 * capsule may still be writing. The executor reads and resets it once the run
 * has stopped.
 */
function resetAfterStop(ws: CardWorkspace, live: boolean): boolean {
  return live && ws.description.state === "present" && (ws.provider.kind === "git-clone" || ws.provider.kind === "git-worktree");
}

/**
 * Every workspace of the card any provider of the preset holds a record of
 * (`present` or `missing`) or keeps in its shelf (`shelved`), planned for
 * removal: a reset first when present, then teardown. A `foreign` workspace
 * refuses the plan. With `live`, a present git workspace is not previewed
 * (`resetAfterStop`). A shelved one is restored from its shelf first
 * (`unshelve`) and reset without a preview.
 */
export async function cardWorkspaces(
  preset: Preset,
  card: Card,
  ctx: InterventionContext,
  live: boolean,
): Promise<{ workspaces: PlannedWorkspace[] } | { refused: string }> {
  const workspaces: PlannedWorkspace[] = [];
  for (const spec of presetProviders(preset)) {
    const ws = await workspaceUnder(ctx, card, spec, card.stage);
    if (ws === null) continue;
    const { state } = ws.description;
    if (state === "foreign") return { refused: foreignLine(card, ws.handle.path, ctx.command) };
    if (state !== "present" && state !== "missing" && state !== "shelved") continue;
    const deferred = resetAfterStop(ws, live);
    const reset = state === "present" && !deferred ? await ws.provider.previewReset(ws.handle) : null;
    const detail = ws.description.detail;
    workspaces.push({
      path: ws.handle.path,
      kind: ws.provider.kind,
      provider: ws.provider,
      handle: ws.handle,
      reset,
      resetTo: null,
      resetAfterStop: deferred,
      unshelve: state === "shelved",
      shelfStore: shelfStoreOf(ws),
      remove: true,
      branch: detail.createdBranch === "true" && detail.branch !== undefined ? detail.branch : null,
    });
  }
  return { workspaces };
}

/**
 * Every workspace of the card a provider of the preset holds a record of
 * (`present` or `missing`), located at the card's stage, for `archive` to tear
 * down. `foreign` and `absent` are left out; `shelved` ones are listed apart
 * (`shelved`), their shelf left alone. A provider that cannot be made or read
 * is left out with a warning; the archive goes on without it.
 */
export async function cardReleases(
  preset: Preset,
  card: Card,
  ctx: InterventionContext,
): Promise<{ releases: PlannedRelease[]; warnings: string[]; shelved: { path: string; store: string }[] }> {
  const releases: PlannedRelease[] = [];
  const warnings: string[] = [];
  const shelved: { path: string; store: string }[] = [];
  for (const spec of presetProviders(preset)) {
    let ws: CardWorkspace | null;
    try {
      ws = await workspaceUnder(ctx, card, spec, card.stage);
    } catch (err) {
      const why = errorMessage(err);
      warnings.push(`warning: card ${card.number}'s ${spec.type} workspace could not be read: ${why}; it is not torn down`);
      continue;
    }
    if (ws === null) continue;
    const { state } = ws.description;
    // A shelved workspace holds no budget place; archive leaves its shelf as it is.
    if (state === "shelved") shelved.push({ path: ws.handle.path, store: shelfStoreOf(ws)! });
    if (state !== "present" && state !== "missing") continue;
    releases.push({
      path: ws.handle.path,
      kind: ws.provider.kind,
      provider: ws.provider,
      handle: ws.handle,
      state,
      budgeted: spec.budget !== null,
    });
  }
  return { releases, warnings, shelved };
}

/** Whether `ws` is a git workspace, whose rerun resets to the visit's entry point. */
export function isGitWorkspace(ws: CardWorkspace): boolean {
  return ws.provider.kind === "git-clone" || ws.provider.kind === "git-worktree";
}

/**
 * A reset of `ws` when it is present and a reset would discard something, or
 * always when `to.asBase` (the reset moves the workspace's base even when it
 * discards nothing); null otherwise. With `to`, to that entry point, else to the base. With `live`, a
 * present git workspace is planned for a reset without a preview
 * (`resetAfterStop`). A shelved workspace is always planned, restored from its
 * shelf first (`unshelve`) and reset without a preview. A preview the provider refuses refuses the plan; one
 * refused because the saved uncommitted paths are gone (`snapshot-gone`)
 * refuses with `refuseGone(<why>)` when given.
 */
export async function plannedReset(
  ws: CardWorkspace | null,
  card: Card,
  command: string,
  live: boolean,
  to: PlannedWorkspace["resetTo"] = null,
  refuseGone?: (why: string) => string,
): Promise<{ workspace: PlannedWorkspace | null } | { refused: string }> {
  if (ws === null) return { workspace: null };
  if (ws.description.state === "foreign") return { refused: foreignLine(card, ws.handle.path, command) };
  const shelved = ws.description.state === "shelved";
  if (ws.description.state !== "present" && !shelved) return { workspace: null };
  const planned = {
    path: ws.handle.path,
    kind: ws.provider.kind,
    provider: ws.provider,
    handle: ws.handle,
    resetTo: to,
    unshelve: shelved,
    shelfStore: shelfStoreOf(ws),
    remove: false,
    branch: null,
  };
  // A shelved workspace is restored by the executor, then reset there: nothing can be previewed before.
  if (shelved) return { workspace: { ...planned, reset: null, resetAfterStop: false } };
  if (resetAfterStop(ws, live)) return { workspace: { ...planned, reset: null, resetAfterStop: true } };
  let reset: ResetResult;
  try {
    reset = await ws.provider.previewReset(ws.handle, resetOptions(to));
  } catch (err) {
    if (to === null || !(err instanceof WorkspaceError)) throw err;
    if (err.reason === "foreign") return { refused: foreignLine(card, ws.handle.path, command) };
    if (err.reason === "snapshot-gone" && refuseGone !== undefined) return { refused: refuseGone(err.detail ?? err.message) };
    return { refused: workspaceRefusal(card, ws.handle.path, err.message) };
  }
  if (to?.asBase !== true && reset.discarded.length === 0 && reset.commits.length === 0 && Number(reset.detail.droppedCommits ?? "0") === 0) {
    return { workspace: null };
  }
  return { workspace: { ...planned, reset, resetAfterStop: false } };
}

/** What a reset to `to` asks the provider for: the revision, the saved uncommitted paths to put back, and whether it becomes the base. */
export function resetOptions(to: PlannedWorkspace["resetTo"]): ResetOptions | undefined {
  if (to === null) return undefined;
  const opts: ResetOptions = to.restore === null ? { to: to.commit } : { to: to.commit, restore: { id: to.restore.id, ref: to.restore.ref } };
  if (to.asBase === true) opts.asBase = true;
  return opts;
}

/** `card <n>'s workspace <path> …`: a provider's message about `path`, said of the card. */
export function workspaceRefusal(card: Pick<Card, "number">, path: string, message: string): string {
  const lead = `workspace ${path} `;
  return message.startsWith(lead)
    ? `card ${card.number}'s workspace ${path} ${message.slice(lead.length)}`
    : `card ${card.number}'s workspace ${path}: ${message}`;
}
