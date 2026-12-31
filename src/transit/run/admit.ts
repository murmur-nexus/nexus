import { readHeld } from "../forwardMove.js";
import {
  admit,
  type AdmissionWait,
  holdingOf,
  isFinished,
  providerKey,
  type AdmissionDecision,
  type AdmissionFacts,
  type AdmissionPoint,
  type CardHolding,
  inTouchSpan,
  type LockWait,
  type WorkspaceCount,
} from "../admission/index.js";
import type { BoardEvent, BoardService, Card, Lease, MachineCapsuleBudget } from "../board/index.js";
import { providerAt, parseAddress, type Executor, type Preset, type Stage, type WorkspaceProvider as PresetWorkspaceProvider } from "../preset/index.js";
import {
  PROFILE_WINDOW,
  capsOf,
  capsuleKeyOf,
  expectedDemand,
  type HostProbe,
  type LaunchMemory,
  type RunDemand,
  type RunningDemand,
} from "../resources/index.js";
import { createWorkspaceProvider, type WorkspaceProvider } from "../workspace/index.js";
import { currentTrack } from "./addressing.js";
import { cardWorkspacePaths, goneRequiredPath, requiredKinds } from "./deliverableFiles.js";
import { declaredMemberCount } from "./launcher.js";
import { launchMemoryFor } from "./launchMemory.js";
import { defaultPresetLibrary } from "../presetPackage/source.js";
import { standingLockWait } from "./lockWait.js";
import { errorMessage } from "../../util.js";

// The I/O side of admission: the facts the pure rules read, gathered from the
// board, the machine budget and the workspace providers, and the one-card
// explanation `show` and `mv` print.

/** Makes (or returns the cached) provider for a preset's provider spec; null for `none`. */
export type ProviderFor = (spec: PresetWorkspaceProvider) => Promise<WorkspaceProvider | null>;

/** A count this module can still add to. */
type MutableCount = { holders: Set<string> } | { problem: string };

function message(err: unknown): string {
  return errorMessage(err);
}

/**
 * Who holds a workspace of each budgeted provider, counted at most once per
 * tick: a card holds one when the provider describes its workspace as
 * `present` or `missing` (a record exists), whatever the card's state: an
 * archived card's workspace on disk counts until `nexus transit archive`
 * tears it down. A provider that cannot be made or read is a `{ problem }`,
 * which the budget rule refuses on.
 */
export class WorkspaceHolders {
  private readonly counts = new Map<string, MutableCount>();

  constructor(private readonly providerFor: ProviderFor) {}

  /** Forgets every count; the next `count` asks the providers again. */
  reset(): void {
    this.counts.clear();
  }

  /**
   * The card's workspace path under `spec`, as the provider locates it for
   * `stage` (non-blank; the path never depends on it); null for `none` or a
   * provider that cannot be made. Touches nothing on disk.
   */
  async workspacePath(spec: PresetWorkspaceProvider, cardId: string, stage: string): Promise<string | null> {
    if (spec.type === "none") return null;
    try {
      const provider = await this.providerFor(spec);
      return provider === null ? null : provider.locate({ cardId, stage }).path;
    } catch {
      return null;
    }
  }

  /** Counts `cardId` as a holder of `spec`'s provider without asking it again. */
  noteProvisioned(spec: PresetWorkspaceProvider, cardId: string): void {
    const count = this.counts.get(providerKey(spec));
    if (count !== undefined && "holders" in count) count.holders.add(cardId);
  }

  /** The holders among `cards`, archived ones included, or the problem that stopped the count. */
  async count(spec: PresetWorkspaceProvider, cards: readonly Card[]): Promise<WorkspaceCount> {
    const key = providerKey(spec);
    const known = this.counts.get(key);
    if (known !== undefined) return known;
    const counted = await this.countNow(spec, cards);
    this.counts.set(key, counted);
    return counted;
  }

  private async countNow(spec: PresetWorkspaceProvider, cards: readonly Card[]): Promise<MutableCount> {
    let provider: WorkspaceProvider | null;
    try {
      provider = await this.providerFor(spec);
    } catch (err) {
      return { problem: message(err) };
    }
    const holders = new Set<string>();
    if (provider === null) return { holders };
    for (const card of cards) {
      try {
        const { state } = await provider.describe(provider.locate({ cardId: card.cardId, stage: card.stage }));
        if (state === "present" || state === "missing") holders.add(card.cardId);
      } catch (err) {
        return { problem: `card #${card.number}'s workspace could not be described: ${message(err)}` };
      }
    }
    return { holders };
  }
}

/** The workspace providers a stage with work can provision from: its own, and each track's. */
function providersOf(stage: Stage): PresetWorkspaceProvider[] {
  if (stage.work.kind === "none") return [];
  if (stage.work.kind === "single") return [stage.effectiveWorkspaceProvider];
  return [stage.effectiveWorkspaceProvider, ...stage.work.tracks.map((t) => t.effectiveWorkspaceProvider)];
}

/**
 * Reads every card (archived ones included), the live leases and the machine's
 * capsules in use, and counts the holders of every budgeted provider a stage
 * with work, or one of its tracks, uses. When some stage has `requires`,
 * `requires_fields` or `skip_if`, also reads what each non-archived card holds:
 * its deliverables' kinds and its filled fields with their values.
 */
export async function gatherAdmissionFacts(opts: {
  board: BoardService;
  preset: Preset;
  machine: MachineCapsuleBudget | null;
  holders: WorkspaceHolders;
  /** Reads the host for the memory and CPU rules; null or absent leaves them off. */
  host?: HostProbe | null;
  /** The running set the host rules read, in place of the machine's or this board's: for commands that read the machine file read-only. */
  running?: readonly RunningDemand[] | null;
  /** Epoch ms for start spacing; default `Date.now`. */
  now?: () => number;
}): Promise<AdmissionFacts> {
  const { board, preset, machine, holders } = opts;
  const cards = await board.listCards({ includeArchived: true });
  const live = await board.liveLeases();
  let machineFacts: AdmissionFacts["machine"] = null;
  if (machine !== null) {
    // Registered here as well as at the claim, so a board this driver has not claimed on yet is counted.
    await machine.attach(board);
    if (machine.maxConcurrentCapsules !== null) {
      const usage = await machine.usage();
      machineFacts = { inUse: usage.inUse, max: machine.maxConcurrentCapsules, boards: usage.boards };
    }
  }
  const workspaces = new Map<string, WorkspaceCount>();
  for (const provider of preset.stages.flatMap(providersOf)) {
    if (provider.type === "none" || provider.budget === null) continue;
    const key = providerKey(provider);
    if (!workspaces.has(key)) workspaces.set(key, await holders.count(provider, cards));
  }
  const holdings = new Map<string, CardHolding>();
  if (preset.stages.some((s) => s.requires.length > 0 || s.requiresFields.length > 0 || s.skipIf !== null)) {
    const required = requiredKinds(preset);
    for (const c of cards) {
      if (c.archivedAt !== null) continue;
      const deliverables = await board.listDeliverables(c.cardId);
      // A required kind's file is checked only when the card holds one: locating its workspaces is otherwise wasted.
      const paths = deliverables.some((d) => d.supersededAt === null && required.has(d.kind))
        ? await cardWorkspacePaths(preset, c.cardId, (spec, cardId, stage) => holders.workspacePath(spec, cardId, stage))
        : new Map<string, string | null>();
      holdings.set(c.cardId, holdingOf(deliverables, await board.getFields(c.cardId), goneRequiredPath(required, paths)));
    }
  }
  let host: AdmissionFacts["host"] = null;
  if (opts.host != null) {
    const running = opts.running ?? (machine !== null ? await machine.running() : boardRunning(live));
    host = { facts: opts.host.read(), limits: preset.capacity, running, now: (opts.now ?? Date.now)() };
  }
  const held = await readHeld(board, preset, cards);
  const lockWaits = await readLockWaits(board, preset, cards);
  return { preset, cards, live, machine: machineFacts, workspaces, holdings, host, held, lockWaits };
}

/** The standing touch-lock waits of the cards that can still take the lock: `complete`, or idle inside it. */
async function readLockWaits(board: BoardService, preset: Preset, cards: readonly Card[]): Promise<Map<string, LockWait>> {
  const waits = new Map<string, LockWait>();
  if (preset.touchLock === null) return waits;
  const waiting = cards.filter(
    (c) =>
      c.archivedAt === null &&
      !isFinished(preset, c) &&
      c.touches.length > 0 &&
      (c.status === "complete" || (c.status === "idle" && inTouchSpan(preset, c.stage))),
  );
  if (waiting.length === 0) return waits;
  const needsHuman = new Set((await board.needsHuman()).map((item) => item.cardId));
  for (const card of waiting) {
    const events = await board.listEvents({ cardId: card.cardId });
    const standing = standingLockWait(events);
    if (standing === null) continue;
    waits.set(card.cardId, { since: standing.eventId, next: needsHuman.has(card.cardId) ? null : await nextOf(board, preset, card, events) });
  }
  return waits;
}

/** The stage a waiting card would enter, or start in when idle. */
async function nextOf(board: BoardService, preset: Preset, card: Card, events: readonly BoardEvent[]): Promise<LockWait["next"]> {
  if (card.status === "idle") {
    const stage = preset.stages.find((s) => s.name === card.stage);
    return stage === undefined ? null : { destination: stage, provider: (await idleClaim(board, stage, card.cardId)).provider };
  }
  const promotion = promotionOf(preset, card, events);
  return promotion === null ? null : { destination: promotion.to, provider: providerAt(promotion.to, promotion.toTrack) };
}

/**
 * The key the tick would claim for an idle card in `stage`: the stage's own, a
 * branch card's current track, or a fan-out stage's first track.
 */
async function idleClaim(
  board: BoardService,
  stage: Stage,
  cardId: string,
): Promise<{ executor: Executor | null; provider: PresetWorkspaceProvider; address: string }> {
  const own = { executor: null, provider: stage.effectiveWorkspaceProvider, address: stage.name };
  if (stage.work.kind === "none") return own;
  if (stage.work.kind === "single") return { ...own, executor: stage.work.executor };
  const chosen = stage.work.mode === "branch" ? currentTrack(stage, await board.visitCounts(cardId)) : { track: stage.work.tracks[0] ?? null };
  if (!("track" in chosen) || chosen.track === null) return own;
  const { executor, effectiveWorkspaceProvider, name } = chosen.track;
  return { executor, provider: effectiveWorkspaceProvider, address: `${stage.name}.${name}` };
}

/** This board's live leases that carry a demand, as the host rules read them without a machine file. */
export function boardRunning(live: readonly Lease[]): RunningDemand[] {
  return live
    .filter((l) => l.memoryExpectedBytes !== null)
    .map((l) => ({
      cardId: l.cardId,
      track: l.track,
      leaseFile: null,
      memoryExpectedBytes: l.memoryExpectedBytes!,
      memoryCurrentBytes: l.memoryCurrentBytes,
      coresExpected: (l.coresExpectedMilli ?? 0) / 1000,
      acquiredAt: l.acquiredAt ?? 0,
    }));
}

/**
 * What a run of `executor` at `address` is expected to need, or
 * null for a script: the stage's `expected_memory` (when set) or its capsule's
 * caps until PROFILE_MIN_RUNS runs of it at this address were measured, then
 * their PROFILE_PERCENTILE; spacing from the
 * stage's `start_spacing_secs`, else learned. `stage` is the address's stage
 * (a track's spacing is its stage's). A `launchMemory` the board learned
 * (`learned` or `learned-capped`) replaces the lead's declared memory in the caps: the lead
 * launches with it.
 */
export async function demandFor(opts: {
  board: BoardService;
  stage: Stage;
  address: string;
  executor: Executor;
  capsules: number;
  /** The run's launch memory (launchMemory.ts); absent or null leaves the caps as the manifest declares them. */
  launchMemory?: LaunchMemory | null;
}): Promise<RunDemand | null> {
  const { board, stage, address, executor } = opts;
  if (executor.type !== "roster") return null;
  const roster = executor.roster;
  const capsuleKey = capsuleKeyOf(roster);
  const profiles = await board.listRunProfiles({ address, capsuleKey, limit: PROFILE_WINDOW });
  const caps = capsOf(roster, opts.capsules);
  // A learned limit replaces the lead's declared one in the members' sum: the lead launches with it.
  const launch = opts.launchMemory;
  const learned = launch != null && (launch.source === "learned" || launch.source === "learned-capped") && launch.declaredBytes !== null;
  return expectedDemand({
    caps: learned ? { ...caps, memoryBytes: caps.memoryBytes - launch.declaredBytes! + launch.bytes } : caps,
    profiles,
    spacingSetting: stage.startSpacingSecs,
    memorySetting: stage.expectedMemoryBytes,
    key: { address, capsuleKey },
  });
}

/**
 * Capsules a run of `executor` reserves: the roster's declared
 * member count, at least 1, or 0 for a script. Throws when the roster
 * file cannot be read.
 */
export function reservationFor(executor: Executor): number {
  // A script is not a capsule: it holds no place under max_concurrent_capsules or --max-capsules.
  if (executor.type !== "roster") return 0;
  return Math.max(1, declaredMemberCount(executor.roster.file));
}

function isRunning(card: Card, live: readonly Lease[]): boolean {
  return card.running || live.some((l) => l.cardId === card.cardId);
}

/** Where a `complete` card goes once admission lets it, and how it got held. */
export interface Promotion {
  from: Stage;
  /** The card's branch track in `from`, as the move that was refused named it; else null. */
  fromTrack: string | null;
  to: Stage;
  /** The track entered: the refused move's, else a branch stage's `default_track`, else null. */
  toTrack: string | null;
  /** Set when the refused move was a forward `on_outcome` exit; `chosenBy` when a `to_chosen` exit's deliverable chose it. */
  route: { exit: "to" | "return_to" | "to_chosen"; direction: "forward"; chosenBy: ChosenBy | null } | null;
}

/** The deliverable whose `Track:` line chose a `to_chosen` move, as `card-routed` and `card-waiting` carry it. */
export interface ChosenBy {
  deliverableId: string;
  name: string;
  kind: string;
  uri: string;
}

/** A payload's `chosenBy`, or null when it is missing or malformed. */
export function chosenByOf(value: unknown): ChosenBy | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const { deliverableId, name, kind, uri } = v;
  if (typeof deliverableId !== "string" || typeof name !== "string" || typeof kind !== "string" || typeof uri !== "string") return null;
  return { deliverableId, name, kind, uri };
}

/** Events that say where a card's last move left it; the last of them decides whether a `card-waiting` still stands. */
const MOVE_EVENTS = new Set([
  "card-waiting",
  "card-claimed",
  "card-advanced",
  "card-routed",
  "card-parent-reset",
  "card-held",
  "card-completed",
  "card-awaiting",
  "card-stalled",
]);

interface WaitingPayload {
  from?: unknown;
  to?: unknown;
  exit?: unknown;
  direction?: unknown;
  chosenBy?: unknown;
}

function defaultTrackOf(stage: Stage): string | null {
  return stage.work.kind === "tracks" && stage.work.mode === "branch" ? stage.work.defaultTrack : null;
}

/**
 * Where a `complete` card is promoted once admission lets it, or null when it
 * is not waiting to move. A card whose last move event is a `card-waiting`
 * from its stage goes where that refused move was going. Any other complete
 * card goes to the next stage, when its stage is in the preset, is not the
 * last, and does not advance by hand. Archived cards are never promoted.
 * `events` are the card's, oldest first.
 */
export function promotionOf(preset: Preset, card: Card, events: readonly BoardEvent[] = []): Promotion | null {
  if (card.status !== "complete" || card.archivedAt !== null) return null;
  const from = preset.stages.find((s) => s.name === card.stage);
  if (from === undefined) return null;
  let last: BoardEvent | undefined;
  for (const event of events) if (MOVE_EVENTS.has(event.kind)) last = event;
  if (last?.kind === "card-waiting") {
    const payload = (last.payload ?? {}) as WaitingPayload;
    if (typeof payload.from === "string" && typeof payload.to === "string" && parseAddress(payload.from).stage === from.name) {
      const target = parseAddress(payload.to);
      const to = preset.stages.find((s) => s.name === target.stage);
      if (to !== undefined && to.index > from.index) {
        const exit = payload.exit === "to" || payload.exit === "return_to" || payload.exit === "to_chosen" ? payload.exit : null;
        return {
          from,
          fromTrack: parseAddress(payload.from).track,
          to,
          toTrack: target.track ?? defaultTrackOf(to),
          route: exit === null ? null : { exit, direction: "forward", chosenBy: exit === "to_chosen" ? chosenByOf(payload.chosenBy) : null },
        };
      }
    }
  }
  if (from.advanceOn === "manual") return null;
  const to = preset.stages[from.index + 1];
  return to === undefined ? null : { from, fromTrack: null, to, toTrack: defaultTrackOf(to), route: null };
}

/** Where a card would be admitted next, and admission's decision there. */
export interface CardAdmission {
  point: AdmissionPoint;
  destination: Stage;
  decision: AdmissionDecision;
}

/**
 * Admission's decision for one card, as the next tick would make it:
 * `dispatch` into its stage for an idle card at a stage with work, `enter` into
 * the next stage for a `complete` card waiting to be promoted. Null for a card
 * admission has nothing to say about: archived, finished, running, stalled,
 * awaiting, blocked or parked, held at a `manual` stage, or idle where nothing
 * runs or at a stage the preset does not have.
 */
export async function explainAdmission(opts: {
  board: BoardService;
  preset: Preset;
  cardId: string;
  machine?: MachineCapsuleBudget | null;
  providerFor?: ProviderFor;
  /** Reads the host for the memory and CPU rules; null or absent leaves them off. */
  host?: HostProbe | null;
  /** See `gatherAdmissionFacts`. */
  running?: readonly RunningDemand[] | null;
}): Promise<CardAdmission | null> {
  const { board, preset } = opts;
  const card = await board.getCard(opts.cardId);
  const facts = await gatherAdmissionFacts({
    board,
    preset,
    machine: opts.machine ?? null,
    holders: new WorkspaceHolders(await defaultProviderFor(board, opts.providerFor)),
    host: opts.host ?? null,
    running: opts.running ?? null,
  });
  return admissionIn(board, preset, card, facts);
}

async function defaultProviderFor(board: BoardService, given: ProviderFor | undefined): Promise<ProviderFor> {
  if (given !== undefined) return given;
  const { projectDir } = (await board.info()).paths;
  return (spec) => createWorkspaceProvider({ type: spec.type, config: spec.config }, { projectDir });
}

/** An idle card admission holds at dispatch, as `explainAdmission` explains it. */
export interface IdleAdmissionWait {
  card: Card;
  stage: Stage;
  wait: AdmissionWait;
}

/** A card waiting on capacity: an `IdleAdmissionWait` whose rule is `capacity`. */
export type CapacityWaiting = IdleAdmissionWait;

/** What `idleAdmissionWaits` and `capacityWaits` read. */
export interface IdleAdmissionWaitsOptions {
  board: BoardService;
  preset: Preset;
  host?: HostProbe | null;
  running?: readonly RunningDemand[] | null;
  providerFor?: ProviderFor;
}

/**
 * Every idle card whose dispatch admission, as the next tick would decide it,
 * refuses, by card number. The facts are read once for all of them.
 */
export async function idleAdmissionWaits(opts: IdleAdmissionWaitsOptions): Promise<IdleAdmissionWait[]> {
  const { board, preset } = opts;
  const facts = await gatherAdmissionFacts({
    board,
    preset,
    machine: null,
    holders: new WorkspaceHolders(await defaultProviderFor(board, opts.providerFor)),
    host: opts.host ?? null,
    running: opts.running ?? null,
  });
  const out: IdleAdmissionWait[] = [];
  for (const card of [...facts.cards].sort((a, b) => a.number - b.number)) {
    if (card.status !== "idle") continue;
    const explained = await admissionIn(board, preset, card, facts);
    if (explained === null || explained.decision.admitted) continue;
    out.push({ card, stage: explained.destination, wait: explained.decision.wait });
  }
  return out;
}

/**
 * A card admission holds, at the point the next tick would decide it: an idle
 * card at `dispatch` into its own stage, or a `complete` card at `enter` into
 * the stage it is promoted to. `from` is the stage the card is in.
 */
export interface CardAdmissionWait {
  card: Card;
  point: AdmissionPoint;
  /** The stage the card is in. */
  from: Stage;
  /** Where admission decides: the card's own stage at `dispatch`, its promotion's at `enter`. */
  to: Stage;
  wait: AdmissionWait;
}

/**
 * Every idle or `complete` card whose next admission, as the next tick would
 * decide it, refuses, by card number: idle cards at `dispatch`, `complete`
 * cards waiting to be promoted at `enter`. The facts are read once for all of
 * them. For idle cards alone this is `idleAdmissionWaits`.
 */
export async function cardAdmissionWaits(opts: IdleAdmissionWaitsOptions): Promise<CardAdmissionWait[]> {
  const { board, preset } = opts;
  const facts = await gatherAdmissionFacts({
    board,
    preset,
    machine: null,
    holders: new WorkspaceHolders(await defaultProviderFor(board, opts.providerFor)),
    host: opts.host ?? null,
    running: opts.running ?? null,
  });
  const out: CardAdmissionWait[] = [];
  for (const card of [...facts.cards].sort((a, b) => a.number - b.number)) {
    if (card.status !== "idle" && card.status !== "complete") continue;
    const from = preset.stages.find((s) => s.name === card.stage);
    if (from === undefined) continue;
    const explained = await admissionIn(board, preset, card, facts);
    if (explained === null || explained.decision.admitted) continue;
    out.push({ card, point: explained.point, from, to: explained.destination, wait: explained.decision.wait });
  }
  return out;
}

/** The waits of `waits` on `touch-lock`, in order. Pure. */
export function lockWaitsIn(waits: readonly CardAdmissionWait[]): CardAdmissionWait[] {
  return waits.filter((w) => w.wait.rule === "touch-lock");
}

/** The idle cards' waits of `waits`, as `idleAdmissionWaits` gives them. Pure. */
export function idleWaitsOf(waits: readonly CardAdmissionWait[]): IdleAdmissionWait[] {
  return waits.filter((w) => w.card.status === "idle").map((w) => ({ card: w.card, stage: w.to, wait: w.wait }));
}

/** The waits of `waits` on `capacity`, in order. Pure. */
export function capacityWaitsIn(waits: readonly IdleAdmissionWait[]): IdleAdmissionWait[] {
  return waits.filter((w) => w.wait.rule === "capacity");
}

/** The waits of `waits` on `dependencies`, in order. Pure. */
export function dependencyWaitsIn(waits: readonly IdleAdmissionWait[]): IdleAdmissionWait[] {
  return waits.filter((w) => w.wait.rule === "dependencies");
}

/**
 * Every idle card whose dispatch admission, as the next tick would decide it,
 * waits on `capacity`, by card number. The facts are read once for all of them.
 */
export async function capacityWaits(opts: IdleAdmissionWaitsOptions): Promise<CapacityWaiting[]> {
  return capacityWaitsIn(await idleAdmissionWaits(opts));
}

async function admissionIn(board: BoardService, preset: Preset, card: Card, facts: AdmissionFacts): Promise<CardAdmission | null> {
  const current = facts.cards.find((c) => c.cardId === card.cardId) ?? card;
  if (current.archivedAt !== null || isFinished(preset, current) || isRunning(current, facts.live)) return null;

  if (current.status === "idle") {
    const stage = preset.stages.find((s) => s.name === current.stage);
    if (stage === undefined || stage.work.kind === "none") return null;
    const { executor, provider, address } = await idleClaim(board, stage, current.cardId);
    let capsules = 1;
    try {
      if (executor !== null) capsules = reservationFor(executor);
    } catch {
      // The tick claims with 1 and then stalls the card on the unreadable roster.
    }
    const launchMemory =
      facts.host !== null && executor !== null && executor.type === "roster"
        ? launchMemoryFor(executor.roster, address, {
            transitDir: board.paths.transitDir,
            library: defaultPresetLibrary(),
            facts: facts.host.facts,
            limits: facts.host.limits,
          }).memory
        : null;
    const demand =
      facts.host !== null && executor !== null ? await demandFor({ board, stage, address, executor, capsules, launchMemory }) : null;
    return {
      point: "dispatch",
      destination: stage,
      decision: admit({ card: current, destination: stage, point: "dispatch", capsules, provider, demand }, facts),
    };
  }

  const promotion = promotionOf(preset, current, await board.listEvents({ cardId: current.cardId }));
  if (promotion === null) return null;
  return {
    point: "enter",
    destination: promotion.to,
    decision: admit(
      { card: current, destination: promotion.to, point: "enter", capsules: 0, provider: providerAt(promotion.to, promotion.toTrack) },
      facts,
    ),
  };
}
