import { providerKey } from "../admission/index.js";
import type { BoardEvent, BoardService, Card, Lease, NeedsHumanEntry } from "../board/index.js";
import type { Preset, Stage, WorkspaceProvider as PresetWorkspaceProvider } from "../preset/index.js";
import {
  DEFAULT_START_POINT,
  redactUrl,
  type KeptBranch,
  type ShelveResult,
  type TeardownMerged,
  type TeardownOptions,
  type TeardownResult,
  type WorkspaceDescription,
  type WorkspaceHandle,
  type WorkspaceKind,
  type WorkspaceProvider,
  type WorkspaceShelf,
} from "../workspace/index.js";
import type { ProviderFor } from "./admit.js";
import { chatHolds, holdCardForChat, type ChatHolder, type ChatHoldResult } from "./chatHold.js";
import type { TickEntry } from "./report.js";
import { errorMessage } from "../../util.js";

// A stage with `release_workspace: true` gives a card's workspace back: each
// pass of the driver tears down, through the provider's own `teardown`, every
// workspace a provider of the preset holds for a card sitting in such a stage.
// A script stage that works in a provider of its own may release too: the pass
// then tears down the card's workspaces under every other provider and never
// the one the stage works in (`releasedProviders`). The pass runs before
// dispatch in every tick, so a card promoted into such a stage gives its
// earlier workspaces back before it is dispatched there.
// It reads where the card is, not how it got there, so every route into the
// stage is covered. A provider's refusal is final for this pass: the workspace
// stays and the card raises a person (`workspace-kept`), and the card is not
// tried again while that item is open. A stage with `release_workspace:
// { keep_branch: source }` asks a git-clone provider to keep the card's branch
// in the source checkout first; the event records where (`keptBranch`), and the
// card's next clone starts from there until `nexus transit restart`.
//
// The same pass shelves the `git-clone` workspace of every parked card that
// nothing holds (`shelveWorkspaces`): its work goes into the provider's shelf
// and the clone is removed, so the card holds no budget place until it runs
// again and provisioning builds the clone back. It reads the card's status, not
// the command that set it, so every route to `parked` is covered.

/** The open needs_human kind that keeps a card out of the release pass until a person resolves it. */
export const WORKSPACE_KEPT = "workspace-kept";

/** Every distinct provider a stage or track of the preset uses, `none` left out. */
export function presetProviders(preset: Preset): PresetWorkspaceProvider[] {
  const found = new Map<string, PresetWorkspaceProvider>();
  for (const stage of preset.stages) {
    const specs = [stage.effectiveWorkspaceProvider];
    if (stage.work.kind === "tracks") specs.push(...stage.work.tracks.map((t) => t.effectiveWorkspaceProvider));
    for (const spec of specs) if (spec.type !== "none" && !found.has(providerKey(spec))) found.set(providerKey(spec), spec);
  }
  return [...found.values()];
}

/** The providers a stage with work runs in: its own effective provider and its tracks', `none` left out. */
function stageWorkProviders(stage: Stage): PresetWorkspaceProvider[] {
  const specs = [stage.effectiveWorkspaceProvider];
  if (stage.work.kind === "tracks") specs.push(...stage.work.tracks.map((t) => t.effectiveWorkspaceProvider));
  return specs.filter((spec) => spec.type !== "none");
}

/**
 * The providers whose workspaces the release pass tears down for a card in `stage`: every
 * provider of the preset where nothing runs; at a stage with work (a script stage with a
 * provider of its own), every provider but the stage's own effective provider and its tracks'.
 */
export function releasedProviders(preset: Preset, stage: Stage): PresetWorkspaceProvider[] {
  const all = presetProviders(preset);
  if (stage.work.kind === "none") return all;
  const own = new Set(stageWorkProviders(stage).map(providerKey));
  return all.filter((spec) => !own.has(providerKey(spec)));
}

/** Up to this many uncommitted paths are written on a `workspace-shelved` event, and ignored untracked ones on a `workspace-released`. */
export const EVENT_PATHS_LIMIT = 20;

export interface ReleaseCandidateInput {
  preset: Preset;
  cards: readonly Card[];
  live: readonly Lease[];
  /** Open needs_human items; a card whose item is `workspace-kept` is passed over. */
  open: readonly Pick<NeedsHumanEntry, "cardId" | "kind">[];
  /** Live chat holds by card id (`chatHolds`). */
  chatHeld: ReadonlyMap<string, ChatHolder>;
  /** Card ids of this driver's runs in flight. */
  inFlight: ReadonlySet<string>;
  /** Card ids whose push of the card's branch to origin is pending (`push: stage`): passed over until it succeeds. */
  pushPending?: ReadonlySet<string>;
}

/**
 * The non-archived cards in a `release_workspace` stage that nothing holds: not
 * running, no live lease, no run of this driver in flight, no live chat hold,
 * no open `workspace-kept` item, and no pending push. Ordered by stage index,
 * then position, then number. Pure.
 */
export function releaseCandidates(input: ReleaseCandidateInput): Card[] {
  const stages = new Map(input.preset.stages.filter((s) => s.releaseWorkspace).map((s) => [s.name, s.index]));
  if (stages.size === 0) return [];
  const free = unheld(input);
  return input.cards
    .filter((card) => card.archivedAt === null && stages.has(card.stage) && free(card))
    .sort((a, b) => stages.get(a.stage)! - stages.get(b.stage)! || a.position - b.position || a.number - b.number);
}

/** Whether nothing holds the card: not running, no live lease, no run in flight, no live chat hold, no open `workspace-kept` item, no pending push. */
function unheld(input: ReleaseCandidateInput): (card: Card) => boolean {
  const leased = new Set(input.live.map((l) => l.cardId));
  const kept = new Set(input.open.filter((item) => item.kind === WORKSPACE_KEPT).map((item) => item.cardId));
  return (card) =>
    !card.running &&
    !leased.has(card.cardId) &&
    !input.inFlight.has(card.cardId) &&
    !input.chatHeld.has(card.cardId) &&
    !kept.has(card.cardId) &&
    !(input.pushPending?.has(card.cardId) ?? false);
}

/**
 * The non-archived parked cards whose workspace the shelve pass may shelve:
 * not in a `release_workspace` stage (the release pass tears those down) and
 * held by nothing, as `releaseCandidates` decides it. Ordered by stage index,
 * then position, then number. Pure.
 */
export function shelveCandidates(input: ReleaseCandidateInput): Card[] {
  const index = new Map(input.preset.stages.map((s) => [s.name, s.index]));
  const releasing = new Set(input.preset.stages.filter((s) => s.releaseWorkspace).map((s) => s.name));
  const free = unheld(input);
  return input.cards
    .filter((card) => card.archivedAt === null && card.status === "parked" && !releasing.has(card.stage) && free(card))
    .sort((a, b) => (index.get(a.stage) ?? 0) - (index.get(b.stage) ?? 0) || a.position - b.position || a.number - b.number);
}

/** The reason a `workspace-kept` raise carries. The provider's message is verbatim. */
export function keptReason(input: { number: number; kind: string; path: string; stage: string; message: string; during?: "shelve" }): string {
  if (input.during === "shelve") {
    return (
      `card ${input.number}'s ${input.kind} workspace ${input.path} was kept when it was parked in ${input.stage}: ${input.message}. ` +
      `Once that is dealt with, run nexus transit resolve ${input.number}; the next pass shelves it again.`
    );
  }
  return (
    `card ${input.number}'s ${input.kind} workspace ${input.path} was kept when it entered ${input.stage}: ${input.message}. ` +
    `Once that is dealt with, run nexus transit resolve ${input.number}; the next pass tears it down again.`
  );
}

export interface ReleaseWorkspacesOptions {
  board: BoardService;
  preset: Preset;
  providerFor: ProviderFor;
  /** Recorded on the events written. */
  actor: string;
  /** Card ids of this driver's runs in flight. */
  inFlight: ReadonlySet<string>;
  /** Card ids whose push to origin is pending: their clones are not released (`ReleaseCandidateInput.pushPending`). */
  pushPending?: ReadonlySet<string>;
  /** Default `holdCardForChat`. */
  hold?: (board: BoardService, cardId: string) => ChatHoldResult;
}

/** Why a teardown kept a workspace: the provider's refusal, or `error` for anything thrown. */
export type ReleaseRefusal = Extract<TeardownResult, { outcome: "refused" }>["reason"] | "error";

/** What one `releaseWorkspace` did. Paths are the provider's own. */
export type ReleaseOutcome =
  | { outcome: "absent" }
  | {
      outcome: "removed";
      path: string;
      kind: WorkspaceKind;
      description: WorkspaceDescription;
      kept: string[];
      /** Where the provider kept the card's branch, with `keepBranch`; else null. */
      keptBranch: KeptBranch | null;
      /** Refs the trunk already held (a git-clone's merge check); empty when none. */
      merged: TeardownMerged[];
      /** Untracked paths `ignore_untracked` let go with the workspace; empty when none. */
      ignored: string[];
    }
  | { outcome: "refused"; path: string; kind: WorkspaceKind; refusal: ReleaseRefusal; message: string; paths: string[] };

function message(err: unknown): string {
  return errorMessage(err);
}

/**
 * Gives one workspace back through its provider: describe (`absent` gives
 * `absent`), then `teardown`, which alone decides. Never resets, never forces,
 * never throws: anything thrown is `refused` with refusal `error` and the
 * error's message. Shared by the release pass and `nexus transit archive`;
 * `opts` goes to `teardown` as it is (archive passes none).
 */
export async function releaseWorkspace(provider: WorkspaceProvider, handle: WorkspaceHandle, opts?: TeardownOptions): Promise<ReleaseOutcome> {
  const kind = provider.kind;
  try {
    const description = await provider.describe(handle);
    if (description.state === "absent") return { outcome: "absent" };
    const result = opts === undefined ? await provider.teardown(handle) : await provider.teardown(handle, opts);
    if (result.outcome === "absent") return { outcome: "absent" };
    if (result.outcome === "removed") {
      return {
        outcome: "removed",
        path: result.path,
        kind,
        description,
        kept: result.kept,
        keptBranch: result.keptBranch ?? null,
        merged: result.merged ?? [],
        ignored: result.ignored ?? [],
      };
    }
    return { outcome: "refused", path: result.path, kind, refusal: result.reason, message: result.message, paths: result.paths };
  } catch (err) {
    return { outcome: "refused", path: handle.path, kind, refusal: "error", message: message(err), paths: [] };
  }
}

/**
 * A `workspace-released` event's payload. `source` is set only by archive
 * (`"archive"`); the release pass leaves it out. `keptBranch`, `merged` and
 * `ignoredUntracked` (`{ count, paths }`, the first `EVENT_PATHS_LIMIT`) are
 * written only when set and non-empty, so a payload without them is as it
 * always was.
 */
export function workspaceReleasedPayload(input: {
  stage: string;
  path: string;
  kind: string;
  description: WorkspaceDescription | null;
  kept: string[];
  actor: string;
  source?: "archive";
  keptBranch?: KeptBranch | null;
  merged?: readonly TeardownMerged[];
  ignored?: readonly string[];
}): Record<string, unknown> {
  return {
    stage: input.stage,
    path: input.path,
    kind: input.kind,
    provisionedBy: input.description?.provisionedBy ?? null,
    provisionedAt: input.description?.provisionedAt ?? null,
    detail: eventDetail(input.description?.detail ?? {}),
    kept: input.kept,
    actor: input.actor,
    ...(input.source === undefined ? {} : { source: input.source }),
    ...(input.keptBranch === undefined || input.keptBranch === null
      ? {}
      : { keptBranch: { ref: input.keptBranch.ref, commit: input.keptBranch.commit, repo: input.keptBranch.repo } }),
    ...(input.merged === undefined || input.merged.length === 0
      ? {}
      : { merged: input.merged.map((m) => ({ ref: m.ref, commits: m.commits, target: m.target, source: m.source })) }),
    ...(input.ignored === undefined || input.ignored.length === 0
      ? {}
      : { ignoredUntracked: { count: input.ignored.length, paths: input.ignored.slice(0, EVENT_PATHS_LIMIT) } }),
  };
}

/** A `workspace-released` payload's `keptBranch` when `ref`, `commit` and `repo` are all non-empty strings; else null. */
export function keptBranchFromPayload(payload: unknown): KeptBranch | null {
  if (payload === null || typeof payload !== "object") return null;
  const kept = (payload as Record<string, unknown>).keptBranch;
  if (kept === null || typeof kept !== "object" || Array.isArray(kept)) return null;
  const { ref, commit, repo } = kept as Record<string, unknown>;
  const ok = (v: unknown): v is string => typeof v === "string" && v !== "";
  return ok(ref) && ok(commit) && ok(repo) ? { ref, commit, repo } : null;
}

/**
 * Where a card's next workspace should start from: the branch its latest
 * release kept, unless `nexus transit restart` ran since (`card-restarted`),
 * which throws the old line of work away. Walks
 * `events` newest first; they are in the board's order, oldest first. Null
 * when the latest release kept no branch, or there was none. Pure.
 */
export function keptBranchOf(events: readonly Pick<BoardEvent, "kind" | "payload">[]): KeptBranch | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind === "card-restarted") return null;
    if (event.kind === "workspace-released") return keptBranchFromPayload(event.payload);
  }
  return null;
}

/**
 * One release pass: tears down the workspace of every `releaseCandidates` card
 * under every provider `releasedProviders` gives for the card's stage, holding
 * the card's chat hold meanwhile. At a stage with work, a released provider
 * whose workspace for the card is the same directory as one the stage works in
 * (two git-clone specs with one repo and base) is left alone: that workspace is
 * the stage's own. Returns a `released` entry per removed workspace and a
 * `kept` entry per refusal. One card's failure never fails the pass. A preset
 * with no `release_workspace` stage reads nothing beyond its stages.
 */
export async function releaseWorkspaces(opts: ReleaseWorkspacesOptions): Promise<TickEntry[]> {
  const { board, preset } = opts;
  if (!preset.stages.some((s) => s.releaseWorkspace)) return [];
  if (presetProviders(preset).length === 0) return [];
  const stages = new Map(preset.stages.map((s) => [s.name, s]));
  const cards = await board.listCards();
  // Read after the cards, as dispatch does: a chat writes its hold before it reads the card.
  const candidates = releaseCandidates({
    preset,
    cards,
    live: await board.liveLeases(),
    open: await board.needsHuman(),
    chatHeld: chatHolds(board),
    inFlight: opts.inFlight,
    ...(opts.pushPending === undefined ? {} : { pushPending: opts.pushPending }),
  });
  const hold = opts.hold ?? holdCardForChat;
  const entries: TickEntry[] = [];
  for (const card of candidates) {
    let held: ChatHoldResult;
    try {
      held = hold(board, card.cardId);
    } catch {
      continue;
    }
    if (held.kind === "busy") continue;
    try {
      const stage = stages.get(card.stage)!;
      const own = stage.work.kind === "none" ? new Set<string>() : await ownPaths(opts, card, stage);
      for (const spec of releasedProviders(preset, stage)) entries.push(...(await releaseUnder(opts, card, spec, own)));
    } catch {
      // A board write that failed leaves the card for the next pass.
    } finally {
      held.hold.release();
    }
  }
  return entries;
}

/** Where the providers a stage with work runs in place the card's workspaces; a provider that cannot say is left out. */
async function ownPaths(opts: ReleaseWorkspacesOptions, card: Card, stage: Stage): Promise<Set<string>> {
  const paths = new Set<string>();
  for (const spec of stageWorkProviders(stage)) {
    try {
      const provider = await opts.providerFor(spec);
      if (provider !== null) paths.add(provider.locate({ cardId: card.cardId, stage: card.stage }).path);
    } catch {
      // Nothing to compare against: a released provider can still not share a path it never gave.
    }
  }
  return paths;
}

/** The configured `start_point` of a preset provider spec, as the provider reads it. */
function startPointOf(spec: PresetWorkspaceProvider): string {
  const named = spec.config?.start_point;
  return typeof named === "string" ? named : DEFAULT_START_POINT;
}

/** The tick's `released` entry, with the kept branch, merged refs and ignored untracked paths only when there are any. */
function releasedEntry(
  ref: { cardId: string; number: number; stage: string },
  path: string,
  kind: string,
  spec: PresetWorkspaceProvider,
  removed: { keptBranch: KeptBranch | null; merged: TeardownMerged[]; ignored: string[] },
): TickEntry {
  return {
    kind: "released",
    ...ref,
    path,
    provider: kind,
    ...(removed.keptBranch === null ? {} : { keptBranch: removed.keptBranch }),
    ...(removed.merged.length === 0 ? {} : { merged: removed.merged, startPoint: startPointOf(spec) }),
    ...(removed.ignored.length === 0 ? {} : { ignored: removed.ignored.length }),
  };
}

async function releaseUnder(
  opts: ReleaseWorkspacesOptions,
  card: Card,
  spec: PresetWorkspaceProvider,
  own: ReadonlySet<string>,
): Promise<TickEntry[]> {
  const { board, actor } = opts;
  const ref = { cardId: card.cardId, number: card.number, stage: card.stage };
  let outcome: ReleaseOutcome;
  try {
    const provider = await opts.providerFor(spec);
    if (provider === null) return [];
    const handle = provider.locate({ cardId: card.cardId, stage: card.stage });
    if (own.has(handle.path)) return [];
    const keepBranch = opts.preset.stages.find((s) => s.name === card.stage)?.keepBranch ?? null;
    outcome =
      keepBranch === "source" ? await releaseWorkspace(provider, handle, { keepBranch: "source" }) : await releaseWorkspace(provider, handle);
  } catch (err) {
    // The provider could not be made, or could not say where the workspace is.
    outcome = { outcome: "refused", path: "", kind: spec.type as WorkspaceKind, refusal: "error", message: message(err), paths: [] };
  }
  if (outcome.outcome === "absent") return [];
  const { path, kind } = outcome;

  if (outcome.outcome === "removed") {
    const removed = outcome;
    await board.write((tx) => {
      // The removal happened wherever the card is now; only a deleted card has nowhere to record it.
      if (tx.getCard(card.cardId) === null) return;
      tx.appendEvent({
        cardId: card.cardId,
        kind: "workspace-released",
        payload: workspaceReleasedPayload({
          stage: card.stage,
          path,
          kind,
          description: removed.description,
          kept: removed.kept,
          actor,
          keptBranch: removed.keptBranch,
          merged: removed.merged,
          ignored: removed.ignored,
        }),
        needsHuman: false,
      });
    });
    return [releasedEntry(ref, path, kind, spec, removed)];
  }

  const refused = outcome;
  const written = await board.write((tx) => {
    const now = tx.getCard(card.cardId);
    if (now === null || now.archivedAt !== null || now.stage !== card.stage) return false;
    tx.appendEvent({
      cardId: card.cardId,
      kind: "workspace-kept",
      payload: { stage: card.stage, path, kind, refusal: refused.refusal, message: refused.message, paths: refused.paths, actor },
      needsHuman: true,
      reason: keptReason({ number: card.number, kind, path, stage: card.stage, message: refused.message }),
    });
    return true;
  });
  return written ? [{ kind: "kept", ...ref, path, refusal: refused.refusal, message: refused.message }] : [];
}

// ── The shelve pass ──────────────────────────────────────────────────────────

/** What one `shelveWorkspace` did; `description` is the workspace as it was before. */
export type ShelveOutcome =
  | { outcome: "absent" }
  | { outcome: "shelved"; path: string; kind: WorkspaceKind; result: Extract<ShelveResult, { outcome: "shelved" }> }
  | { outcome: "discarded"; path: string; kind: WorkspaceKind; description: WorkspaceDescription; why: "missing" | "every-run" }
  | { outcome: "refused"; path: string; kind: WorkspaceKind; refusal: Extract<ShelveResult, { outcome: "refused" }>["reason"] | "error"; message: string; paths: string[] };

/**
 * Shelves one workspace through its provider: describe (nothing to shelve
 * unless it is `present` or `missing`), then `shelve`, which alone decides.
 * Never throws: anything thrown is `refused` with refusal `error`. A provider
 * without a shelf gives `absent`.
 */
export async function shelveWorkspace(provider: WorkspaceProvider, handle: WorkspaceHandle): Promise<ShelveOutcome> {
  const kind = provider.kind;
  try {
    const description = await provider.describe(handle);
    if (description.state !== "present" && description.state !== "missing" && description.state !== "foreign") return { outcome: "absent" };
    const result = await provider.shelve(handle);
    if (result === null || result.outcome === "absent") return { outcome: "absent" };
    if (result.outcome === "shelved") return { outcome: "shelved", path: result.path, kind, result };
    if (result.outcome === "discarded") return { outcome: "discarded", path: result.path, kind, description, why: result.why };
    return { outcome: "refused", path: result.path, kind, refusal: result.reason, message: result.message, paths: result.paths };
  } catch (err) {
    return { outcome: "refused", path: handle.path, kind, refusal: "error", message: message(err), paths: [] };
  }
}

/**
 * A workspace record's detail as a board event carries it: each value with any
 * URL userinfo redacted, so an origin's password never reaches board history
 * (and so never a board backup).
 */
function eventDetail(detail: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(detail).map(([key, value]) => [key, redactUrl(value)]));
}

/** A `workspace-shelved` event's payload. */
export function workspaceShelvedPayload(input: {
  stage: string;
  path: string;
  kind: string;
  shelf: WorkspaceShelf;
  tip: string | null;
  saved: number;
  changed: readonly string[];
  detail: Readonly<Record<string, string>>;
  actor: string;
}): Record<string, unknown> {
  return {
    stage: input.stage,
    path: input.path,
    kind: input.kind,
    store: input.shelf.store,
    name: input.shelf.name,
    head: input.shelf.head,
    tip: input.tip,
    saved: input.saved,
    changed: input.changed.length,
    changedPaths: input.changed.slice(0, EVENT_PATHS_LIMIT),
    detail: eventDetail(input.detail),
    actor: input.actor,
  };
}

/** A `workspace-unshelved` event's payload: `source` is `dispatch`, or the intervention's command. */
export function workspaceUnshelvedPayload(input: {
  stage: string;
  path: string;
  kind: string;
  shelf: WorkspaceShelf;
  actor: string;
  source: string;
}): Record<string, unknown> {
  return {
    stage: input.stage,
    path: input.path,
    kind: input.kind,
    store: input.shelf.store,
    name: input.shelf.name,
    head: input.shelf.head,
    actor: input.actor,
    source: input.source,
  };
}

/** The workspace provider types that keep a shelf; the pass asks no other provider anything. */
const SHELF_KINDS: ReadonlySet<string> = new Set(["git-clone"]);

/**
 * One shelve pass: shelves the workspace of every `shelveCandidates` card
 * under every provider of the preset that keeps a shelf, holding the card's
 * chat hold meanwhile. `shelved` writes `workspace-shelved` and a `shelved`
 * entry; `discarded` writes `workspace-released` and a `released` entry; a
 * refusal or error writes `workspace-kept` (needs_human, `during: "shelve"`)
 * and a `kept` entry. One card's failure never fails the pass. With no parked
 * card, or no provider that keeps a shelf, no provider is asked anything.
 */
export async function shelveWorkspaces(opts: ReleaseWorkspacesOptions): Promise<TickEntry[]> {
  const { board, preset } = opts;
  const specs = presetProviders(preset).filter((spec) => SHELF_KINDS.has(spec.type));
  if (specs.length === 0) return [];
  const cards = await board.listCards();
  if (!cards.some((card) => card.status === "parked" && card.archivedAt === null)) return [];
  const candidates = shelveCandidates({
    preset,
    cards,
    live: await board.liveLeases(),
    open: await board.needsHuman(),
    chatHeld: chatHolds(board),
    inFlight: opts.inFlight,
    ...(opts.pushPending === undefined ? {} : { pushPending: opts.pushPending }),
  });
  const hold = opts.hold ?? holdCardForChat;
  const entries: TickEntry[] = [];
  for (const card of candidates) {
    let held: ChatHoldResult;
    try {
      held = hold(board, card.cardId);
    } catch {
      continue;
    }
    if (held.kind === "busy") continue;
    try {
      for (const spec of specs) entries.push(...(await shelveUnder(opts, card, spec)));
    } catch {
      // A board write that failed leaves the card for the next pass.
    } finally {
      held.hold.release();
    }
  }
  return entries;
}

async function shelveUnder(opts: ReleaseWorkspacesOptions, card: Card, spec: PresetWorkspaceProvider): Promise<TickEntry[]> {
  const { board, actor } = opts;
  const ref = { cardId: card.cardId, number: card.number, stage: card.stage };
  let outcome: ShelveOutcome;
  try {
    const provider = await opts.providerFor(spec);
    if (provider === null) return [];
    outcome = await shelveWorkspace(provider, provider.locate({ cardId: card.cardId, stage: card.stage }));
  } catch (err) {
    outcome = { outcome: "refused", path: "", kind: spec.type as WorkspaceKind, refusal: "error", message: message(err), paths: [] };
  }
  if (outcome.outcome === "absent") return [];
  const { path, kind } = outcome;
  // Each write lands only while the card is still parked where the pass found it.
  const stillParked = (now: Pick<Card, "archivedAt" | "stage" | "status"> | null): boolean => now !== null && now.archivedAt === null && now.stage === card.stage && now.status === "parked";

  if (outcome.outcome === "shelved") {
    const { result } = outcome;
    await board.write((tx) => {
      if (tx.getCard(card.cardId) === null) return;
      tx.appendEvent({
        cardId: card.cardId,
        kind: "workspace-shelved",
        payload: workspaceShelvedPayload({ stage: card.stage, path, kind, shelf: result.shelf, tip: result.tip, saved: result.saved, changed: result.changed, detail: result.detail, actor }),
        needsHuman: false,
      });
    });
    return [{ kind: "shelved", ...ref, path, provider: kind, store: result.shelf.store, changed: result.changed.length }];
  }

  if (outcome.outcome === "discarded") {
    const { description } = outcome;
    await board.write((tx) => {
      if (tx.getCard(card.cardId) === null) return;
      tx.appendEvent({
        cardId: card.cardId,
        kind: "workspace-released",
        payload: workspaceReleasedPayload({ stage: card.stage, path, kind, description, kept: [], actor }),
        needsHuman: false,
      });
    });
    return [{ kind: "released", ...ref, path, provider: kind }];
  }

  const refused = outcome;
  const written = await board.write((tx) => {
    if (!stillParked(tx.getCard(card.cardId))) return false;
    tx.appendEvent({
      cardId: card.cardId,
      kind: "workspace-kept",
      payload: { stage: card.stage, path, kind, refusal: refused.refusal, message: refused.message, paths: refused.paths, actor, during: "shelve" },
      needsHuman: true,
      reason: keptReason({ number: card.number, kind, path, stage: card.stage, message: refused.message, during: "shelve" }),
    });
    return true;
  });
  return written ? [{ kind: "kept", ...ref, path, refusal: refused.refusal, message: refused.message }] : [];
}
